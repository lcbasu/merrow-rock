// CallSession: one Durable Object per phone call. It speaks the Conversation Relay
// WebSocket protocol (https://www.twilio.com/docs/voice/conversationrelay/websocket-messages):
// Twilio sends setup / prompt / interrupt / dtmf / error; we stream back text tokens and
// finally an end message. Uses the WebSocket Hibernation API, so the object can sleep
// between turns and the state lives in its own storage.

import { DurableObject } from "cloudflare:workers";
import { type Env, num } from "./env";
import { eventsForCall, recordEvents, safeNews } from "./island";
import { complete, type Hedged, hedge, type Msg, neurons, streamChat } from "./llm";
import {
  addNeurons,
  applyOutcome,
  type Bucket,
  forgetCaller,
  loadCaller,
  neuronsToday,
  type Progress,
  saveCaller,
  saveProgress,
} from "./memory";
import {
  type CallerMemory,
  cueFor,
  FILLERS,
  greeting,
  isReturning,
  LINES,
  NEW_CALLER,
  pick,
  systemPrompt,
  wrapUpDirective,
} from "./story";
import { island } from "./switchboard";
import {
  classify,
  echoOverlap,
  extractName,
  extractPuffinName,
  isBackchannel,
  nameCutOff,
  parseJsonObject,
  SpokenFilter,
  speechMs,
  tidy,
} from "./text";

type Phase = "talk" | "ending" | "ended";

interface CallState {
  callSid: string;
  key: string | null;
  /** Cap bucket the call was admitted under (simulator neurons are also counted on their own). */
  bucket: Bucket;
  /** Shared-island news spoken in the greeting ("" for none). */
  news: string;
  /** Public origin, for sound-cue URLs. */
  origin: string;
  /** What this call did to the shared island (anonymous: kinds and counts only). */
  island: { firstCall: boolean; puffinNamed: boolean; bellRings: number };
  /** Sound cues already played this call. */
  cued: string[];
  /** Other callers on the line when this call was answered (mentioned in the greeting). */
  others: number;
  /** The live island: bells from other callers heard on this call. */
  farBells: number;
  lastFarBellAt: number;
  /** A far bell rang while Wick was talking: he mentions it in his next reply. */
  farBellPending: boolean;
  memory: CallerMemory;
  history: Msg[];
  turns: number;
  gibberish: number;
  silence: number;
  phase: Phase;
  startedAt: number;
  model: string;
  neurons: number;
  forget: boolean;
  finalized: boolean;
  lastDigitAt: number;
  alarm: "silence" | "end" | "hard" | null;
  /** Hard stop for the whole call (epoch ms), whatever is happening: bounds Twilio spend. */
  hardEndAt: number;
  ttft: number[];
  /** Estimated time Wick's last reply finishes playing (TTS lags token streaming). */
  speakingUntil: number;
  /** Wick's last full reply, and whether it streamed to the end (not cancelled). */
  lastReply: string;
  lastReplyComplete: boolean;
  /** The last barge-in: lets a false interrupt (echo, "uh-huh") resume instead of derailing. */
  lastInterrupt: { at: number; full: string; heard: string } | null;
  /** The caller ended a turn on "my name is": the next prompt probably starts with the name. */
  awaitingName: boolean;
  /** Turn at which the last mid-call memory extraction ran. */
  extractedAtTurn: number;
  /** What has already been written to D1 this call. */
  saved: { name: string | null; keepsakes: string[] };
  /** Counters for the end-of-call log (no transcript text). */
  stats: { prompts: number; echoes: number; resumes: number; backchannel: number; gibberish: number };
}

type Incoming =
  | { type: "setup"; callSid?: string; from?: string }
  | { type: "prompt"; voicePrompt?: string; last?: boolean }
  | { type: "interrupt"; utteranceUntilInterrupt?: string; durationUntilInterruptMs?: number }
  | { type: "dtmf"; digit?: string }
  | { type: "error"; description?: string };

const HISTORY_WINDOW = 12;

export class CallSession extends DurableObject<Env> {
  private s: CallState | null = null;
  /** The reply being generated right now (never persisted: a sleeping object generates nothing). */
  private active: { id: number; cancel: () => void } | null = null;
  private seq = 0;
  /** Background memory writes; finalize waits for them so nothing is lost on hang-up. */
  private bg: Promise<void> = Promise.resolve();
  /** Setup loads memory from D1; later messages wait for it so turns never race the greeting. */
  private setupDone: Promise<void> | null = null;

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") return new Response("expected websocket", { status: 426 });
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server);
    this.s = {
      callSid: request.headers.get("x-call-sid") ?? "unknown",
      key: request.headers.get("x-caller-key") || null,
      bucket: (["phone", "unverified", "sim"] as const).find((b) => b === request.headers.get("x-bucket")) ?? "phone",
      news: safeNews(decodeURIComponent(request.headers.get("x-news") ?? "")),
      origin: /^https?:\/\/[\w.:-]+$/.test(request.headers.get("x-origin") ?? "")
        ? (request.headers.get("x-origin") as string)
        : "",
      island: { firstCall: true, puffinNamed: false, bellRings: 0 },
      cued: [],
      others: Math.min(Math.max(Number(request.headers.get("x-others")) || 0, 0), 99),
      farBells: 0,
      lastFarBellAt: 0,
      farBellPending: false,
      memory: { ...NEW_CALLER },
      history: [],
      turns: 0,
      gibberish: 0,
      silence: 0,
      phase: "talk",
      startedAt: Date.now(),
      model: this.env.MODEL,
      neurons: 0,
      forget: false,
      finalized: false,
      lastDigitAt: 0,
      alarm: null,
      hardEndAt: Date.now() + num(this.env.HARD_MAX_CALL_SECONDS, 360) * 1000,
      ttft: [],
      speakingUntil: 0,
      lastReply: "",
      lastReplyComplete: false,
      lastInterrupt: null,
      awaitingName: false,
      extractedAtTurn: 0,
      saved: { name: null, keepsakes: [] },
      stats: { prompts: 0, echoes: 0, resumes: 0, backchannel: 0, gibberish: 0 },
    };
    await this.save();
    return new Response(null, { status: 101, webSocket: client });
  }

  // ---------------------------------------------------------------- state

  private async state(): Promise<CallState> {
    if (!this.s) this.s = (await this.ctx.storage.get<CallState>("s")) ?? null;
    if (!this.s) throw new Error("no call state");
    return this.s;
  }

  private async save(): Promise<void> {
    if (this.s) await this.ctx.storage.put("s", this.s);
  }

  private send(msg: Record<string, unknown>): void {
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(JSON.stringify(msg));
      } catch {
        // socket already closing
      }
    }
  }

  /** One alarm slot: the sooner of the requested timer and the call's hard stop. */
  private async schedule(kind: "silence" | "end", inMs: number): Promise<void> {
    const s = await this.state();
    const at = Date.now() + inMs;
    // Once past the hard stop (saying the time-up goodbye), let the end timer run.
    if (at < s.hardEndAt || Date.now() >= s.hardEndAt) {
      s.alarm = kind;
      await this.ctx.storage.setAlarm(at);
    } else {
      s.alarm = "hard";
      await this.ctx.storage.setAlarm(s.hardEndAt);
    }
  }

  /** No turn timer pending, but the hard stop always stays armed. */
  private async clearAlarm(): Promise<void> {
    const s = await this.state();
    s.alarm = "hard";
    await this.ctx.storage.setAlarm(s.hardEndAt);
  }

  // ---------------------------------------------------------------- protocol

  async webSocketMessage(_ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    let msg: Incoming;
    try {
      msg = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw)) as Incoming;
    } catch {
      return;
    }
    try {
      if (msg.type !== "setup" && this.setupDone) await this.setupDone.catch(() => {});
      switch (msg.type) {
        case "setup":
          this.setupDone = this.onSetup();
          return await this.setupDone;
        case "prompt":
          if (msg.last === false) return; // partial transcript; wait for the final one
          return await this.onPrompt(msg.voicePrompt ?? "");
        case "interrupt":
          return await this.onInterrupt(msg.utteranceUntilInterrupt ?? "");
        case "dtmf":
          return await this.onDigit(msg.digit ?? "");
        case "error":
          console.warn(JSON.stringify({ ev: "relay_error", description: msg.description }));
          return;
      }
    } catch (err) {
      console.error(JSON.stringify({ ev: "message_error", type: msg.type, error: String(err) }));
    }
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    await this.finalize();
    try {
      ws.close(code === 1005 ? 1000 : code, "bye");
    } catch {
      // already closed
    }
  }

  async webSocketError(): Promise<void> {
    await this.finalize();
  }

  private async onSetup(): Promise<void> {
    const s = await this.state();
    s.memory = await loadCaller(this.env.DB, s.key);
    s.island.firstCall = !isReturning(s.memory);
    const spent = await neuronsToday(this.env.DB, Date.now());
    if (spent >= num(this.env.NEURON_SOFT_BUDGET, 6000)) s.model = this.env.FALLBACK_MODEL;
    // Twilio already spoke the welcome greeting from TwiML; seed it so the model knows.
    const hello = greeting(s.memory, s.news, s.others);
    s.history = [{ role: "assistant", content: hello }];
    s.lastReply = hello;
    s.lastReplyComplete = true;
    s.speakingUntil = Date.now() + speechMs(hello);
    await this.schedule("silence", speechMs(hello) + num(this.env.SILENCE_MS, 8000));
    await this.save();
    // On the live island's switchboard, so other callers' bells reach this call.
    await island(this.env)
      .join(s.callSid)
      .catch((err) => console.error(JSON.stringify({ ev: "island_join", ok: false, error: String(err) })));
  }

  private async onPrompt(utterance: string): Promise<void> {
    const s = await this.state();
    if (s.phase !== "talk") return;
    const now = Date.now();
    s.stats.prompts++;
    const intent = classify(utterance);
    const words = utterance.trim().split(/\s+/).filter(Boolean).length;
    const wickSpeaking = now < s.speakingUntil;
    const overlap = echoOverlap(utterance, s.lastReply);
    const echo = overlap >= 0.7;
    const backchannel = isBackchannel(utterance);
    const recent = s.lastInterrupt && now - s.lastInterrupt.at < 5000 ? s.lastInterrupt : null;
    console.log(
      JSON.stringify({
        ev: "prompt",
        call: s.callSid,
        turn: s.turns,
        words,
        intent,
        wickSpeaking,
        sinceInterruptMs: recent ? now - recent.at : null,
        overlap: Math.round(overlap * 100) / 100,
        backchannel,
        ...(this.env.DEBUG_TRANSCRIPTS === "1" ? { text: utterance.slice(0, 200) } : {}),
      }),
    );

    // A false barge-in: Wick's own voice (speakerphone echo), an "uh-huh", or line noise cut him
    // off. Finish his sentence instead of answering it.
    if (recent && (echo || backchannel || intent === "gibberish")) {
      const rest = recent.full.slice(recent.heard.length).trim();
      if (rest && recent.full.startsWith(recent.heard)) {
        this.cancelActive();
        s.stats.resumes++;
        s.lastInterrupt = null;
        const last = [...s.history].reverse().find((m) => m.role === "assistant");
        if (last) last.content = recent.full;
        await this.clearAlarm();
        this.send({ type: "text", token: rest, last: true });
        s.speakingUntil = now + speechMs(rest);
        s.lastReply = recent.full;
        await this.schedule("silence", speechMs(rest) + num(this.env.SILENCE_MS, 8000));
        return this.save();
      }
    }
    // Wick hearing himself, with no interruption to repair: not a turn at all.
    if (echo) {
      s.stats.echoes++;
      return this.save();
    }
    // "Mm-hm" while Wick is still talking is listening, not a turn.
    if (backchannel && wickSpeaking) {
      s.stats.backchannel++;
      return this.save();
    }

    this.cancelActive();
    await this.clearAlarm();
    s.silence = 0;
    if (intent === "gibberish") {
      s.gibberish++;
      s.stats.gibberish++;
      return this.speak(pick(LINES.crackle, s.gibberish - 1));
    }
    if (intent === "forget") {
      s.forget = true;
      return this.speak(LINES.forget, true);
    }

    // Learn what we can right away and save it now, not only when the call ends.
    const lastWick = s.lastReply;
    const name = extractName(utterance, s.awaitingName ? "what's your name" : lastWick);
    s.awaitingName = !name && nameCutOff(utterance);
    const puffin = s.memory.chapter === 0 ? extractPuffinName(utterance, lastWick) : null;
    const progress: Progress = {};
    if (name && name !== s.memory.name) {
      s.memory.name = name;
      progress.name = name;
    }
    if (puffin) {
      s.island.puffinNamed = true;
      const k = `${puffin} the puffin`;
      if (!s.memory.keepsakes.includes(k)) s.memory.keepsakes = [k, ...s.memory.keepsakes];
      progress.keepsakes = [k];
    }
    if (progress.name || progress.keepsakes) this.persist(s, progress, "heuristic");

    s.history.push({ role: "user", content: tidy(utterance).slice(0, 400) });
    s.turns++;
    if (s.turns - s.extractedAtTurn >= 3) {
      s.extractedAtTurn = s.turns;
      this.midCallExtract(s);
    }
    const elapsed = (now - s.startedAt) / 1000;
    const wrap =
      intent === "goodbye" || s.turns >= num(this.env.WRAP_TURNS, 8) || elapsed >= num(this.env.MAX_CALL_SECONDS, 300);
    return this.respond(wrap);
  }

  private async onInterrupt(heard: string): Promise<void> {
    const s = await this.state();
    const wasStreaming = !!this.active;
    this.cancelActive();
    const now = Date.now();
    s.speakingUntil = now;
    // Keep only what the caller actually heard, so Wick never "remembers" saying the rest.
    for (let i = s.history.length - 1; i >= 0; i--) {
      const m = s.history[i];
      if (m?.role !== "assistant") continue;
      const kept = tidy(heard);
      // Remember the full line so a false interrupt (echo, "uh-huh") can finish it.
      s.lastInterrupt =
        s.lastReplyComplete && !wasStreaming && kept ? { at: now, full: tidy(m.content), heard: kept } : null;
      console.log(
        JSON.stringify({
          ev: "interrupt",
          call: s.callSid,
          heardWords: kept ? kept.split(" ").length : 0,
          wasStreaming,
        }),
      );
      if (kept) m.content = `${kept}...`;
      else s.history.splice(i, 1);
      break;
    }
    if (s.phase === "ending") await this.schedule("end", 1200);
    else await this.clearAlarm();
    await this.save();
  }

  private async onDigit(digit: string): Promise<void> {
    const s = await this.state();
    const now = Date.now();
    if (s.phase !== "talk" || !/^[0-9*#]$/.test(digit) || now - s.lastDigitAt < 1500) return;
    s.lastDigitAt = now;
    this.cancelActive();
    await this.clearAlarm();
    const rings = /[1-9]/.test(digit) ? Number(digit) : 1;
    s.island.bellRings += rings;
    // The caller hears the real bell before Wick reacts to it (twice for two or more rings).
    this.cue("bell", rings >= 2 ? 2 : 1);
    // ...and every other caller on the island hears it faintly from the far shore.
    const callSid = s.callSid;
    island(this.env)
      .ring(callSid, rings)
      .then((heard) => console.log(JSON.stringify({ ev: "island_ring", call: callSid, heard })))
      .catch((err) => console.error(JSON.stringify({ ev: "island_ring", ok: false, error: String(err) })));
    s.history.push({
      role: "user",
      content: `(The caller pressed ${digit} on their phone keypad, and out on Merrow Rock the old signal bell rang ${rings === 1 ? "once" : `${rings} times`}.)`,
    });
    s.turns++;
    return this.respond(s.turns >= num(this.env.WRAP_TURNS, 8));
  }

  /**
   * The live island (RPC from the Island object): another caller just rang the signal bell. This
   * call hears it faintly from the far shore, and Wick reacts. Only a ring count arrives here,
   * never anything about the other caller. Returns "gone" if this call can no longer hear.
   */
  async farBell(rings: number): Promise<"heard" | "muted" | "gone"> {
    if (this.setupDone) await this.setupDone.catch(() => {});
    const s = this.s ?? (await this.ctx.storage.get<CallState>("s")) ?? null;
    if (!s || s.finalized || s.phase === "ended") return "gone";
    this.s = s;
    const now = Date.now();
    // At most three far bells a call, 15 s apart, so nobody can drown out someone else's story.
    if (s.phase !== "talk" || s.farBells >= 3 || now - s.lastFarBellAt < 15_000) return "muted";
    s.farBells++;
    s.lastFarBellAt = now;
    this.cue("farbell");
    console.log(JSON.stringify({ ev: "far_bell", call: s.callSid, n: s.farBells, rings: Math.min(rings, 9) }));
    s.farBellPending = true;
    await this.save();
    // Wick reacts as soon as he is free: now if he is listening, or once his current line ends.
    // If the caller speaks first, his next reply mentions the bell instead (see respond()).
    const n = s.farBells;
    setTimeout(
      () => this.farBellLine(n).catch(() => {}),
      Math.max(0, s.speakingUntil - now) + (this.active ? 1500 : 300),
    );
    return "heard";
  }

  private async farBellLine(n: number): Promise<void> {
    const s = await this.state();
    if (!s.farBellPending || s.farBells !== n || s.phase !== "talk") return;
    if (this.active || Date.now() < s.speakingUntil) {
      // Still talking (a longer reply than expected): try again shortly.
      setTimeout(() => this.farBellLine(n).catch(() => {}), 800);
      return;
    }
    s.farBellPending = false;
    await this.clearAlarm();
    await this.speak(pick(LINES.farBell, n - 1));
  }

  async alarm(): Promise<void> {
    const s = await this.state();
    const kind = s.alarm;
    s.alarm = null;
    if (kind === "end") return this.hangUp("goodbye");
    if (kind === "hard") {
      this.cancelActive();
      if (s.phase === "talk") return this.speak(LINES.timeUp, true);
      return this.hangUp("time-limit");
    }
    if (kind !== "silence" || s.phase !== "talk" || this.active) return this.save();
    s.silence++;
    if (s.silence >= 3) return this.speak(LINES.lostLine, true);
    return this.speak(pick(LINES.nudge, s.silence - 1));
  }

  // ---------------------------------------------------------------- speaking

  /**
   * A sound cue through Conversation Relay's "play" message, served from this Worker's static
   * assets (no paid service). Not preemptible, so Wick's next words follow it; the caller can
   * still talk over it.
   */
  private cue(name: "bell" | "storm" | "farbell", loop = 1): void {
    if (this.env.SOUND_CUES === "off" || !this.s?.origin) return;
    this.send({
      type: "play",
      source: `${this.s.origin}/audio/${name}.mp3`,
      loop,
      preemptible: false,
      interruptible: true,
    });
  }

  private cancelActive(): void {
    if (this.active) {
      this.active.cancel();
      this.active = null;
    }
  }

  /** A fixed line (no model call): one text message with last=true. */
  private async speak(text: string, thenEnd = false): Promise<void> {
    const s = await this.state();
    this.send({ type: "text", token: text, last: true });
    s.history.push({ role: "assistant", content: text });
    s.lastReply = text;
    s.lastReplyComplete = true;
    s.speakingUntil = Date.now() + speechMs(text);
    if (thenEnd) {
      s.phase = "ending";
      await this.schedule("end", speechMs(text) + 400);
    } else {
      await this.schedule("silence", speechMs(text) + num(this.env.SILENCE_MS, 8000));
    }
    await this.save();
  }

  /** Stream a model reply token by token, the way Conversation Relay wants it. */
  private async respond(wrap: boolean): Promise<void> {
    const s = await this.state();
    if (wrap) s.phase = "ending";
    const messages: Msg[] = [
      { role: "system", content: systemPrompt(s.memory, s.turns, s.news) },
      ...s.history.slice(-HISTORY_WINDOW),
    ];
    if (wrap) messages.push({ role: "system", content: wrapUpDirective(s.memory) });
    if (s.farBellPending) {
      s.farBellPending = false;
      messages.push({
        role: "system",
        content:
          "Just now, faintly across the water, another caller's signal bell rang on the far shore, and this caller heard it too. Mention it in a few words: they are not alone out there tonight.",
      });
    }
    const storm = wrap ? null : cueFor(s.memory, s.turns);
    if (storm && !s.cued.includes(storm)) {
      s.cued.push(storm);
      this.cue(storm);
    }

    const id = ++this.seq;
    const opts = { maxTokens: wrap ? 110 : 90, temperature: 0.8 };
    const fallbackModel = this.env.FALLBACK_MODEL;
    const stream: Hedged = hedge(
      () => streamChat(this.env, s.model, messages, opts),
      () => streamChat(this.env, fallbackModel, messages, opts),
      s.model === fallbackModel ? 60_000 : num(this.env.HEDGE_MS, 1500),
    );
    this.active = { id, cancel: () => stream.cancel() };
    const reply: Msg = { role: "assistant", content: "" };
    s.history.push(reply);
    s.lastReplyComplete = false;

    const t0 = Date.now();
    const filter = new SpokenFilter();
    let text = "";
    let failed = false;
    // A slow model never leaves dead air: after FILLER_MS Wick says a short "Hmm." first.
    const filler = setTimeout(
      () => {
        if (this.active?.id !== id || text) return;
        text = pick(FILLERS, s.turns);
        reply.content = text;
        s.ttft.push(Date.now() - t0);
        this.send({ type: "text", token: text, last: false });
      },
      num(this.env.FILLER_MS, 1100),
    );
    let modelFirst = 0;
    try {
      for await (const token of stream.tokens) {
        if (this.active?.id !== id) break;
        const clean = filter.push(token);
        if (!clean) continue;
        if (!text.trim() && !clean.trim()) continue;
        if (!modelFirst) {
          modelFirst = Date.now() - t0;
          clearTimeout(filler);
          console.log(JSON.stringify({ ev: "ttft", ms: modelFirst, model: stream.winner(), call: s.callSid }));
          if (!text) s.ttft.push(modelFirst);
        }
        text += clean;
        reply.content = text;
        this.send({ type: "text", token: clean, last: false });
      }
    } catch (err) {
      failed = true;
      console.error(JSON.stringify({ ev: "llm_error", error: String(err), call: s.callSid }));
    }
    clearTimeout(filler);
    const u = stream.usages();
    const spent = neurons(s.model, u.primary) + (u.fallback ? neurons(fallbackModel, u.fallback) : 0);

    if (this.active?.id !== id) {
      // Barged in: onInterrupt (or a newer prompt) already owns the history.
      s.neurons += spent;
      return this.save();
    }
    this.active = null;
    s.neurons += spent;

    const isFiller = (FILLERS as readonly string[]).includes(text);
    if (failed || !text.trim() || isFiller) {
      const fallback = wrap ? LINES.lostLine : LINES.modelDown;
      this.send({ type: "text", token: (text ? " " : "") + fallback, last: true });
      text = `${text} ${fallback}`;
    } else {
      this.send({ type: "text", token: "", last: true });
    }
    reply.content = tidy(text);
    s.lastReply = reply.content;
    s.lastReplyComplete = true;
    s.speakingUntil = Date.now() + speechMs(text);

    if (s.phase === "ending") await this.schedule("end", speechMs(text) + 500);
    else await this.schedule("silence", speechMs(text) + num(this.env.SILENCE_MS, 8000));
    await this.save();
  }

  private async hangUp(reason: string): Promise<void> {
    const s = await this.state();
    if (s.phase === "ended") return;
    s.phase = "ended";
    this.send({ type: "end", handoffData: JSON.stringify({ reason, turns: s.turns }) });
    await this.save();
    await this.finalize();
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(1000, "call ended");
      } catch {
        // already closed
      }
    }
  }

  // ---------------------------------------------------------------- memory

  /** Queue a mid-call D1 write. Never blocks the conversation; finalize waits for the queue. */
  private persist(s: CallState, p: Progress, source: string): void {
    this.bg = this.bg.then(() => this.writeProgress(s, p, source));
  }

  private async writeProgress(s: CallState, p: Progress, source: string): Promise<void> {
    const key = s.key;
    if (!key) return;
    try {
      const m = await saveProgress(this.env.DB, key, p, Date.now());
      s.saved = { name: m.name, keepsakes: m.keepsakes };
      console.log(
        JSON.stringify({
          ev: "memory_write",
          ok: true,
          phase: "mid-call",
          source,
          call: s.callSid,
          caller: key.slice(0, 8),
          name: !!p.name,
          facts: p.facts?.length ?? 0,
          keepsakes: p.keepsakes?.length ?? 0,
        }),
      );
    } catch (err) {
      console.error(
        JSON.stringify({
          ev: "memory_write",
          ok: false,
          phase: "mid-call",
          source,
          call: s.callSid,
          error: String(err),
        }),
      );
    }
  }

  /** Every few turns, a cheap model pass pulls facts and keepsakes out of the call so far. */
  private midCallExtract(s: CallState): void {
    if (!s.key) return;
    const snapshot = { ...s, history: [...s.history] };
    this.bg = this.bg.then(async () => {
      const x = await this.extract(snapshot, this.env.FALLBACK_MODEL, "mid-call");
      s.neurons += x.neurons;
      if (x.name && !s.memory.name) s.memory.name = x.name;
      if (x.name || x.facts.length || x.keepsakes.length) {
        await this.writeProgress(s, { name: s.memory.name ?? x.name, facts: x.facts, keepsakes: x.keepsakes }, "llm");
      }
    });
  }

  /** Once per call: write what Wick learned, move the story on, and record spend. */
  private async finalize(): Promise<void> {
    // A hang-up can arrive while setup is still reading D1 (an answer-and-drop). Let setup finish
    // first, or this call would be finalised without its profile and leave no summary.
    if (this.setupDone) await this.setupDone.catch(() => {});
    const s = await this.state().catch(() => null);
    if (!s || s.finalized) return;
    s.finalized = true;
    this.cancelActive();
    await this.ctx.storage.deleteAlarm();
    await this.save();
    await island(this.env)
      .leave(s.callSid)
      .catch((err) => console.error(JSON.stringify({ ev: "island_leave", ok: false, error: String(err) })));
    // Mid-call writes land first (the queue can grow while we wait).
    for (let p = this.bg; ; p = this.bg) {
      await p;
      if (p === this.bg) break;
    }
    const now = Date.now();
    let wrote = false;
    try {
      if (s.key && s.forget) {
        await forgetCaller(this.env.DB, s.key);
        wrote = true;
      } else if (s.key) {
        let facts: string[] = [];
        let keepsakes: string[] = [...s.memory.keepsakes];
        let summary: string | null = null;
        let name = s.memory.name;
        if (s.turns > 0) {
          const x = await this.extract(s, s.model, "final");
          s.neurons += x.neurons;
          facts = x.facts;
          keepsakes = [...keepsakes, ...x.keepsakes]; // what the caller said outright wins over the model
          if (s.memory.chapter === 0 && x.keepsakes.some((k) => /\bthe puffin$/i.test(k))) s.island.puffinNamed = true;
          summary = x.summary;
          name = name ?? x.name;
        }
        const before = await loadCaller(this.env.DB, s.key);
        const next = applyOutcome(before, { name, facts, keepsakes, summary, advance: s.turns >= 3 });
        await saveCaller(this.env.DB, s.key, next, now);
        wrote = true;
        console.log(
          JSON.stringify({
            ev: "memory_write",
            ok: true,
            phase: "final",
            call: s.callSid,
            caller: s.key.slice(0, 8),
            name: !!next.name,
            facts: next.facts.length,
            keepsakes: next.keepsakes.length,
            chapter: next.chapter,
            calls: next.calls,
          }),
        );
      }
    } catch (err) {
      console.error(
        JSON.stringify({ ev: "memory_write", ok: false, phase: "final", call: s.callSid, error: String(err) }),
      );
    }
    // The shared island: anonymous world events from this call, for the next callers to hear.
    if (!s.forget) {
      const events = eventsForCall({
        chapter: s.memory.chapter,
        firstCall: s.island.firstCall,
        advanced: s.turns >= 3,
        puffinNamed: s.island.puffinNamed,
        bellRings: s.island.bellRings,
      });
      try {
        await recordEvents(this.env.DB, events, now);
        if (events.length)
          console.log(JSON.stringify({ ev: "island_write", call: s.callSid, kinds: events.map((e) => e.kind) }));
      } catch (err) {
        console.error(JSON.stringify({ ev: "island_write", ok: false, error: String(err) }));
      }
    }
    try {
      if (s.neurons > 0) await addNeurons(this.env.DB, now, s.neurons, s.bucket);
    } catch (err) {
      console.error(JSON.stringify({ ev: "neurons_write", ok: false, error: String(err) }));
    }
    console.log(
      JSON.stringify({
        ev: "call_end",
        call: s.callSid,
        turns: s.turns,
        ...s.stats,
        memoryWritten: wrote,
        neurons: Math.round(s.neurons),
        ttft: s.ttft,
        seconds: Math.round((now - s.startedAt) / 1000),
      }),
    );
    await this.ctx.storage.deleteAll();
    this.s = null;
  }

  private async extract(
    s: CallState,
    model: string,
    phase: string,
  ): Promise<{ name: string | null; facts: string[]; keepsakes: string[]; summary: string | null; neurons: number }> {
    const transcript = s.history
      .filter((m) => m.role !== "system")
      .map((m) => `${m.role === "user" ? "Caller" : "Wick"}: ${m.content}`)
      .join("\n")
      .slice(-6000);
    try {
      const { text, usage } = await complete(
        this.env,
        model,
        [
          {
            role: "system",
            content:
              'You read a phone call between Wick, a lighthouse-keeper story character, and a caller. Reply with JSON only, no prose, with exactly these keys: "name" (the caller\'s first name, or null), "facts" (list of up to 3 short phrases about the caller\'s own real life that Wick could kindly ask about next time; [] if they shared none), "keepsakes" (list of up to 2 things the caller named or decided in the story, each a short phrase such as "<name> the puffin" or "<what they decided>"; [] if none), "summary" (one sentence addressed to Wick as "you", saying what happened on this call). Use only what the caller actually said. Never invent anything and never mention what was not said.',
          },
          { role: "user", content: transcript },
        ],
        220,
      );
      const spent = neurons(model, usage);
      const parsed = parseJsonObject(text);
      const j = parsed ?? {};
      const list = (v: unknown, n: number) =>
        Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length > 1).slice(0, n) : [];
      const name = typeof j.name === "string" && /^[\p{L}' -]{2,24}$/u.test(j.name) ? j.name : null;
      const out = {
        name,
        facts: list(j.facts, 3),
        keepsakes: list(j.keepsakes, 2),
        summary: typeof j.summary === "string" ? j.summary.slice(0, 240) : null,
        neurons: spent,
      };
      console.log(
        JSON.stringify({
          ev: "memory_extract",
          phase,
          call: s.callSid,
          parsed: !!parsed,
          name: !!out.name,
          facts: out.facts.length,
          keepsakes: out.keepsakes.length,
          turns: s.turns,
        }),
      );
      return out;
    } catch (err) {
      console.error(JSON.stringify({ ev: "memory_extract", phase, ok: false, call: s.callSid, error: String(err) }));
      return { name: null, facts: [], keepsakes: [], summary: null, neurons: 0 };
    }
  }
}
