#!/usr/bin/env node
// End-to-end: boots `wrangler dev --env test` (mock model, local D1, real Durable Objects)
// and plays whole phone calls through the Conversation Relay simulator.
//   npm run test:e2e                     # boots wrangler itself
//   E2E_BASE=http://localhost:8788 npm run test:e2e   # against a server you started
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { rmSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { dial, twilioSignature } from "../../sim/relay.mjs";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const port = 8788;
let base = process.env.E2E_BASE;
let server = null;

const run = Math.floor(Math.random() * 9000 + 1000);
const num = (n) => `+1555${run}${String(n).padStart(3, "0")}`;

async function boot() {
  const persist = path.join(root, ".wrangler", "e2e");
  rmSync(persist, { recursive: true, force: true });
  const wr = path.join(root, "node_modules", ".bin", "wrangler");
  const env = { ...process.env, WRANGLER_HIDE_BANNER: "true", WRANGLER_SEND_METRICS: "false", CI: "1" };
  execFileSync(wr, ["d1", "migrations", "apply", "DB", "--local", "--env", "test", "--persist-to", persist], {
    cwd: root,
    env,
    stdio: "ignore",
  });
  server = spawn(
    wr,
    ["dev", "--env", "test", "--port", String(port), "--persist-to", persist, "--show-interactive-dev-session=false"],
    {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let log = "";
  server.stdout.on("data", (d) => {
    log += d;
  });
  server.stderr.on("data", (d) => {
    log += d;
  });
  base = `http://localhost:${port}`;
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`${base}/health`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`wrangler dev did not start:\n${log}`);
}

// Matches TWILIO_AUTH_TOKEN in wrangler.jsonc env.test: the suite signs webhooks like Twilio.
const TOKEN = "test-only-twilio-token";
const form = (p) => new URLSearchParams(p);

const results = [];
async function test(name, fn) {
  const t0 = performance.now();
  try {
    const info = await fn();
    results.push({ name, ok: true, ms: performance.now() - t0, info });
    console.log(`  ok   ${name}${info ? ` (${info})` : ""}`);
  } catch (err) {
    results.push({ name, ok: false, ms: performance.now() - t0, err });
    console.log(`  FAIL ${name}\n       ${err.stack ?? err}`);
  }
}

const ttfts = [];
const track = (r) => {
  if (r.ttftMs != null) ttfts.push(r.ttftMs);
  return r;
};

async function main() {
  if (!base) await boot();
  console.log(`e2e against ${base}`);

  await test("health and TwiML shape", async () => {
    const h = await (await fetch(`${base}/health`)).json();
    assert.equal(h.ok, true);
    const call = await dial(base, { authToken: TOKEN, from: num(99) });
    assert.match(call.twiml, /<Connect><ConversationRelay /);
    assert.match(call.twiml, /url="ws:\/\/localhost:\d+\/ws\?t=/);
    assert.match(call.twiml, /interruptible="any"/);
    assert.match(call.twiml, /dtmfDetection="true"/);
    assert.match(call.twiml, /ttsProvider="ElevenLabs"/);
    call.hangup();
  });

  await test("a storm plays before Wick picks up, served as a static asset", async () => {
    const call = await dial(base, { authToken: TOKEN, from: num(96) });
    const src = /<Play>([^<]+)<\/Play><Connect>/.exec(call.twiml)?.[1];
    assert.match(src ?? "", /^http:\/\/localhost:\d+\/audio\/storm\.mp3$/);
    call.hangup();
    for (const f of ["storm", "bell"]) {
      const r = await fetch(`${base}/audio/${f}.mp3`);
      assert.equal(r.status, 200, f);
      assert.match(r.headers.get("content-type") ?? "", /audio\/mpeg/);
      assert.ok((await r.arrayBuffer()).byteLength > 5000);
    }
  });

  await test("/ws rejects a forged token", async () => {
    const status = await new Promise((resolve) => {
      const req = http.get(`${base}/ws?t=abc.def`, {
        headers: {
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Version": "13",
          "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        },
      });
      req.on("response", (res) => resolve(res.statusCode));
      req.on("upgrade", () => resolve(101));
      req.on("error", () => resolve(0));
    });
    assert.equal(status, 401);
  });

  await test("scripted multi-turn call ends with a cliffhanger", async () => {
    const call = await dial(base, { authToken: TOKEN, from: num(1) });
    assert.match(call.greeting, /hasn't rung in eleven years/);
    const a = track(await call.ask("Hello there, my name is Asha."));
    assert.match(a.text, /Asha/);
    track(await call.ask("I have a maths exam on Friday."));
    track(await call.ask("Let's call the puffin Pebble."));
    const last = track(await call.ask("Tell me more about the island."));
    assert.match(last.text, /Ring me back tomorrow/);
    const end = await call.waitEnd();
    assert.equal(end.type, "end");
    assert.equal(JSON.parse(end.handoffData).reason, "goodbye");
    await call.waitClosed();
    return `${4} turns`;
  });

  await test("second call: Wick remembers name, puffin, and the exam", async () => {
    const call = await dial(base, { authToken: TOKEN, from: num(1) });
    assert.match(call.greeting, /^Asha! You rang back!/);
    assert.match(call.greeting, /Pebble the puffin says hello/);
    assert.match(call.greeting, /fog/); // story moved on to chapter 2
    const r = track(await call.ask("Hello again Wick!"));
    assert.match(r.text, /Asha/);
    assert.match(r.text, /maths exam on Friday/);
    call.hangup();
    await call.waitClosed();
  });

  await test("barge-in keeps only what the caller heard", async () => {
    const call = await dial(base, { authToken: TOKEN, from: num(2) });
    call.say("Tell me about the storm, Wick.");
    const heard = await call.bargeIn(3);
    assert.ok(heard.split(/\s+/).length >= 3);
    await new Promise((r) => setTimeout(r, 300));
    call.drain();
    const r = track(await call.ask("Sorry, what did you say?"));
    assert.ok(r.text.includes(heard), `expected "${heard}" in "${r.text}"`);
    assert.ok(!r.text.includes("Old Bess burns bright"), "history must not keep unspoken words");
    call.hangup();
    return `heard "${heard}"`;
  });

  await test("Deepgram-style lowercase call: bare name after the greeting, puffin named, recalled next call", async () => {
    let call = await dial(base, { authToken: TOKEN, from: num(10) });
    const a = await call.ask("lokesh");
    assert.match(a.text, /Lokesh/);
    const b = await call.ask("i just got back from work");
    assert.match(b.text, /name it/);
    await call.ask("let's call it biscuit");
    call.hangup();
    await call.waitClosed();
    await new Promise((r) => setTimeout(r, 300));
    call = await dial(base, { authToken: TOKEN, from: num(10) });
    assert.match(call.greeting, /^Lokesh! You rang back! Biscuit the puffin says hello/);
    call.hangup();
  });

  await test("name split across two prompts ('my name is' | 'omar')", async () => {
    let call = await dial(base, { authToken: TOKEN, from: num(11) });
    await call.ask("hi wick my name is");
    const r = await call.ask("omar");
    assert.match(r.text, /Omar/);
    call.hangup();
    await call.waitClosed();
    call = await dial(base, { authToken: TOKEN, from: num(11) });
    assert.match(call.greeting, /^Omar!/);
    call.hangup();
  });

  await test("memory is saved mid-call, before the call ends", async () => {
    const first = await dial(base, { authToken: TOKEN, from: num(12) });
    await first.ask("hello this is priya calling from denver");
    await new Promise((r) => setTimeout(r, 500));
    // Same number rings again while the first call is still open.
    const second = await dial(base, { authToken: TOKEN, from: num(12) });
    assert.match(second.greeting, /^Priya!/);
    second.hangup();
    first.hangup();
  });

  await test("hang-up in the middle of Wick's reply still saves the caller", async () => {
    let call = await dial(base, { authToken: TOKEN, from: num(13) });
    call.say("i'm theo and i have a piano recital on sunday");
    await call.next((m) => m.type === "text" && m.token.trim());
    call.hangup(); // mid-stream
    await new Promise((r) => setTimeout(r, 1500));
    call = await dial(base, { authToken: TOKEN, from: num(13) });
    assert.match(call.greeting, /^Theo!/);
    call.hangup();
  });

  await test("false barge-in by speakerphone echo: Wick finishes his sentence", async () => {
    const call = await dial(base, { authToken: TOKEN, from: num(14) });
    const full = (await call.ask("tell me about old bess")).text;
    const heard = full.split(" ").slice(0, 5).join(" ");
    call.send({ type: "interrupt", utteranceUntilInterrupt: heard, durationUntilInterruptMs: 1500 });
    // Deepgram transcribes Wick's own voice coming back through the caller's speaker.
    call.say(full.split(" ").slice(2, 9).join(" "));
    const r = await call.reply();
    assert.equal(r.text, full.slice(heard.length).trim());
    call.hangup();
    return `resumed "${r.text.slice(0, 30)}..."`;
  });

  await test("'uh-huh' while Wick is talking is not a turn", async () => {
    const call = await dial(base, { authToken: TOKEN, from: num(15) });
    await call.ask("hello there wick");
    call.say("uh huh");
    await assert.rejects(
      call.next((m) => m.type === "text", 1500),
      /timed out/,
    );
    const r = await call.ask("what should we do about the storm");
    assert.ok(r.text.length > 10);
    call.hangup();
  });

  await test("gibberish gets a crackly-line reply without the model", async () => {
    const call = await dial(base, { authToken: TOKEN, from: num(3) });
    const r = await call.ask("...");
    assert.match(r.text, /line crackled|half of that|chewing up the line/);
    assert.ok(r.ttftMs < 500, `canned reply should be instant, got ${r.ttftMs}`);
    call.hangup();
    return `${r.ttftMs.toFixed(0)} ms`;
  });

  await test("keypad press rings the signal bell: a real bell plays, then Wick reacts", async () => {
    const call = await dial(base, { authToken: TOKEN, from: num(4) });
    call.press("3");
    const play = await call.next((m) => m.type === "play" || m.type === "text");
    assert.equal(play.type, "play", "the bell must play before Wick speaks");
    assert.match(play.source, /\/audio\/bell\.mp3$/);
    assert.equal(play.loop, 2);
    assert.equal(play.preemptible, false);
    const r = track(await call.reply());
    assert.ok(r.text.length > 10);
    call.hangup();
  });

  await test("silence: two nudges, then a warm goodbye and hang-up", async () => {
    const call = await dial(base, { authToken: TOKEN, from: num(5) });
    const n1 = await call.reply(30000);
    assert.match(n1.text, /still there/i);
    const n2 = await call.reply(30000);
    assert.match(n2.text, /Still with me/);
    const bye = await call.reply(30000);
    assert.match(bye.text, /storm's taken the line/);
    const end = await call.waitEnd(20000);
    assert.equal(end.type, "end");
  });

  await test("hard call-length limit ends even a busy call (HARD_MAX_CALL_SECONDS=35 in test env)", async () => {
    const call = await dial(base, { authToken: TOKEN, from: num(8) });
    const t0 = performance.now();
    let last = "";
    // Keep the line busy with noise: never silent, never a story turn, so only the hard stop can end it.
    while (!call.ended && performance.now() - t0 < 50000) {
      call.say("...");
      const r = await call.reply(10000);
      last = r.text;
      if (/battery's nearly flat/.test(last) || r.ended) break;
      await new Promise((res) => setTimeout(res, 2500));
    }
    assert.match(last, /battery's nearly flat/);
    const end = call.ended ?? (await call.waitEnd(20000));
    assert.equal(end.type, "end");
    const secs = (performance.now() - t0) / 1000;
    assert.ok(secs >= 30 && secs < 50, `ended after ${secs.toFixed(1)} s`);
    return `${secs.toFixed(1)} s`;
  });

  await test("'forget me' erases the caller", async () => {
    let call = await dial(base, { authToken: TOKEN, from: num(6) });
    await call.ask("My name is Theo.");
    call.hangup();
    await call.waitClosed();
    call = await dial(base, { authToken: TOKEN, from: num(6) });
    assert.match(call.greeting, /^Theo!/);
    const r = await call.ask("Please forget me.");
    assert.match(r.text, /tide wash it all away/);
    await call.waitEnd();
    await call.waitClosed();
    call = await dial(base, { authToken: TOKEN, from: num(6) });
    assert.match(call.greeting, /hasn't rung in eleven years/);
    call.hangup();
  });

  await test("shared island: what one caller does, the next caller hears about, anonymously", async () => {
    // Bea rings first, so she is a returning caller next time.
    let bea = await dial(base, { authToken: TOKEN, from: num(30) });
    await bea.ask("hello wick my name is bea");
    bea.hangup();
    await bea.waitClosed();
    await new Promise((r) => setTimeout(r, 600));
    // Zed, a stranger, names a puffin and rings the bell.
    const zed = await dial(base, { authToken: TOKEN, from: num(31) });
    await zed.ask("zed");
    await zed.ask("i just got back from work");
    await zed.ask("let's call it marmalade");
    zed.press("2");
    await zed.reply();
    zed.hangup();
    await zed.waitClosed();
    await new Promise((r) => setTimeout(r, 600));
    bea = await dial(base, { authToken: TOKEN, from: num(30) });
    assert.match(bea.greeting, /^Bea! You rang back! Since you last rang, /);
    assert.match(bea.greeting, /someone named a new puffin chick/);
    assert.match(bea.greeting, /signal bell rang/);
    assert.doesNotMatch(bea.greeting, /marmalade|zed/i, "nothing personal from another caller");
    bea.hangup();
    return bea.greeting.slice(0, 120);
  });

  await test("/twiml refuses GET (no personal greeting from a query string)", async () => {
    const r = await fetch(`${base}/twiml?From=${encodeURIComponent(num(1))}`);
    assert.equal(r.status, 405);
    assert.equal(r.headers.get("allow"), "POST");
    assert.doesNotMatch(await r.text(), /Asha/);
  });

  await test("/twiml refuses an unsigned or forged POST once the auth token is set", async () => {
    const params = { CallSid: `CA${"0".repeat(32)}`, From: num(1), To: "+15550109999" };
    const unsigned = await fetch(`${base}/twiml`, { method: "POST", body: form(params) });
    assert.equal(unsigned.status, 403);
    assert.doesNotMatch(await unsigned.text(), /Asha/);
    // A signature made for a different caller does not carry over.
    const other = { ...params, From: num(98) };
    const forged = await fetch(`${base}/twiml`, {
      method: "POST",
      body: form(params),
      headers: { "X-Twilio-Signature": twilioSignature(TOKEN, `${base}/twiml`, other) },
    });
    assert.equal(forged.status, 403);
    const wrongKey = await fetch(`${base}/twiml`, {
      method: "POST",
      body: form(params),
      headers: { "X-Twilio-Signature": twilioSignature("not-the-token", `${base}/twiml`, params) },
    });
    assert.equal(wrongKey.status, 403);
  });

  await test("simulator door: own memory, never a phone caller's", async () => {
    const simId = `e2e${run}simulatoraaaa`;
    // Same From as Asha's phone: the sim door ignores it.
    let call = await dial(base, { simId, from: num(1) });
    assert.match(call.greeting, /hasn't rung in eleven years/);
    await call.ask("my name is zara");
    call.hangup();
    await call.waitClosed();
    call = await dial(base, { simId });
    assert.match(call.greeting, /^Zara!/);
    call.hangup();
    // Asha's phone memory is untouched by the sim call.
    const phone = await dial(base, { authToken: TOKEN, from: num(1) });
    assert.match(phone.greeting, /^Asha!/);
    phone.hangup();
    const bad = await fetch(`${base}/sim/twiml`, { method: "POST", body: form({ SimId: "short" }) });
    assert.equal(bad.status, 400);
  });

  await test("simulator has its own daily bucket (MAX_CALLS_SIM=3): phone calls still get through", async () => {
    // Two sim calls already happened above; the third is allowed, the fourth is turned away.
    const third = await dial(base, { simId: `e2e${run}simulatorbbbb` });
    assert.ok(!third.rejected);
    third.hangup();
    const fourth = await dial(base, { simId: `e2e${run}simulatorcccc` });
    assert.equal(fourth.rejected, true);
    assert.match(fourth.say, /line's very busy/);
    const phone = await dial(base, { authToken: TOKEN, from: num(97) });
    assert.ok(!phone.rejected, "a sim flood must not close the phone line");
    phone.hangup();
  });

  await test("per-caller daily cap answers with <Say> and no relay session", async () => {
    // MAX_CALLS_PER_CALLER=4 in the test env; number 7 calls five times.
    for (let i = 0; i < 4; i++) {
      const c = await dial(base, { authToken: TOKEN, from: num(7) });
      assert.ok(!c.rejected);
      c.hangup();
    }
    const fifth = await dial(base, { authToken: TOKEN, from: num(7) });
    assert.equal(fifth.rejected, true);
    assert.match(fifth.say, /rung a lot today/);
  });

  const failed = results.filter((r) => !r.ok);
  const s = [...ttfts].sort((a, b) => a - b);
  console.log(
    `\n${results.length - failed.length}/${results.length} passed. First token (mock model, local): median ${s[Math.floor(s.length / 2)]?.toFixed(0)} ms over ${s.length} turns.`,
  );
  return failed.length;
}

let code = 1;
try {
  code = (await main()) ? 1 : 0;
} catch (err) {
  console.error(err);
} finally {
  server?.kill("SIGTERM");
}
process.exit(code);
