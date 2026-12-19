// A local stand-in for Twilio Conversation Relay. It does what Twilio does on a real call:
// POSTs the voice webhook to /twiml, reads <ConversationRelay url=...>, opens the WebSocket,
// sends "setup", then sends caller speech as "prompt" messages and collects the streamed
// "text" tokens. It can also barge in ("interrupt"), press keys ("dtmf") and stay silent.
// Protocol: https://www.twilio.com/docs/voice/conversationrelay/websocket-messages

const xmlDecode = (s) =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
const attr = (xml, name) => {
  const m = new RegExp(`${name}="([^"]*)"`).exec(xml);
  return m ? xmlDecode(m[1]) : null;
};

import { createHmac } from "node:crypto";

/** X-Twilio-Signature: base64(HMAC-SHA1(authToken, url + sorted key+value pairs)). */
export function twilioSignature(authToken, url, params) {
  const data = Object.keys(params)
    .sort()
    .reduce((acc, k) => acc + k + params[k], url);
  return createHmac("sha1", authToken).update(data).digest("base64");
}

/**
 * Place a call.
 *   { simId }      POST /sim/twiml: the simulator's own door and cap bucket. Memory is keyed
 *                  by the sim id, never by a phone number.
 *   { authToken }  POST /twiml signed exactly as Twilio signs it (local or self-hosted only).
 *   neither        POST /twiml unsigned: the server treats it as an anonymous first call.
 */
export async function dial(base, { from = "+15550100001", to = "+15550109999", callSid, simId, authToken } = {}) {
  const sid = callSid ?? `CA${crypto.randomUUID().replace(/-/g, "")}`;
  const params = {
    CallSid: sid,
    AccountSid: "ACsimulator",
    From: from,
    To: to,
    CallStatus: "ringing",
    Direction: "inbound",
  };
  if (simId) params.SimId = simId;
  const endpoint = `${base}${simId ? "/sim/twiml" : "/twiml"}`;
  const headers = authToken && !simId ? { "X-Twilio-Signature": twilioSignature(authToken, endpoint, params) } : {};
  const res = await fetch(endpoint, { method: "POST", body: new URLSearchParams(params), headers });
  const twiml = await res.text();
  if (!res.ok) throw new Error(`/twiml ${res.status}: ${twiml}`);
  const url = attr(twiml, "url");
  if (!url) return { rejected: true, twiml, say: xmlDecode(/<Say[^>]*>([^<]*)<\/Say>/.exec(twiml)?.[1] ?? "") };
  const call = new Call(sid, from, url, attr(twiml, "welcomeGreeting") ?? "", twiml);
  await call.connect();
  return call;
}

export class Call {
  constructor(callSid, from, url, greeting, twiml) {
    Object.assign(this, { callSid, from, url, greeting, twiml });
    this.inbox = [];
    this.waiters = [];
    this.closed = false;
    this.ended = null;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      ws.addEventListener("open", () => {
        this.send({
          type: "setup",
          sessionId: `VX${this.callSid.slice(2)}`,
          accountSid: "ACsimulator",
          callSid: this.callSid,
          from: this.from,
          to: "+15550109999",
          direction: "inbound",
          callType: "PSTN",
          callStatus: "RINGING",
          customParameters: {},
        });
        resolve();
      });
      ws.addEventListener("error", (e) => reject(new Error(`websocket error: ${e.message ?? e.type}`)));
      ws.addEventListener("message", (e) => {
        const msg = JSON.parse(String(e.data));
        msg.at = performance.now();
        if (msg.type === "end") this.ended = msg;
        this.inbox.push(msg);
        for (const w of this.waiters.splice(0)) w();
      });
      ws.addEventListener("close", () => {
        this.closed = true;
        for (const w of this.waiters.splice(0)) w();
      });
    });
  }

  send(obj) {
    this.ws.send(JSON.stringify(obj));
  }

  /** Wait for the next message matching `pred` (consumes everything before it). */
  async next(pred = () => true, timeoutMs = 15000) {
    const deadline = performance.now() + timeoutMs;
    while (true) {
      const i = this.inbox.findIndex(pred);
      if (i >= 0) return this.inbox.splice(0, i + 1).pop();
      if (this.closed) return null;
      const left = deadline - performance.now();
      if (left <= 0) throw new Error("timed out waiting for message");
      await new Promise((r) => {
        const t = setTimeout(r, left);
        this.waiters.push(() => {
          clearTimeout(t);
          r();
        });
      });
    }
  }

  /** Collect one full reply (text tokens until last=true). */
  async reply(timeoutMs = 15000, onToken) {
    const t0 = this.lastSent ?? performance.now();
    let text = "";
    let first = null;
    while (true) {
      const m = await this.next((x) => x.type === "text" || x.type === "end", timeoutMs);
      if (!m || m.type === "end") return { text, ttftMs: first, ended: true };
      if (m.token && first === null && m.token.trim()) first = m.at - t0;
      text += m.token;
      onToken?.(m.token);
      if (m.last) return { text: text.trim(), ttftMs: first, totalMs: m.at - t0 };
    }
  }

  /** Caller speaks: one final transcript, as Deepgram would deliver it. */
  say(text) {
    this.lastSent = performance.now();
    this.send({ type: "prompt", voicePrompt: text, lang: "en-US", last: true });
  }

  async ask(text, timeoutMs) {
    this.say(text);
    return this.reply(timeoutMs);
  }

  /** Barge in after `afterTokens` tokens: TTS heard only those words. */
  async bargeIn(afterTokens = 3) {
    let heard = "";
    let n = 0;
    while (n < afterTokens) {
      const m = await this.next((x) => x.type === "text");
      if (!m) break;
      heard += m.token;
      if (m.token.trim()) n++;
      if (m.last) break;
    }
    this.send({ type: "interrupt", utteranceUntilInterrupt: heard.trim(), durationUntilInterruptMs: 900 });
    return heard.trim();
  }

  press(digit) {
    this.lastSent = performance.now();
    this.send({ type: "dtmf", digit });
  }

  /** Drop any tokens already received (e.g. the rest of a reply we talked over). */
  drain() {
    this.inbox = this.inbox.filter((m) => m.type === "end");
  }

  async waitEnd(timeoutMs = 20000) {
    return this.next((x) => x.type === "end", timeoutMs);
  }

  hangup() {
    try {
      this.ws.close(1000, "caller hung up");
    } catch {}
  }
}

/** Resolve once the server has closed the socket (memory is written by then). */
Call.prototype.waitClosed = async function (timeoutMs = 15000) {
  const deadline = performance.now() + timeoutMs;
  while (!this.closed && performance.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  return this.closed;
};
