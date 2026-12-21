// Twilio plumbing: request signature validation, the call-scoped WebSocket token, and TwiML.

const enc = new TextEncoder();

async function hmac(alg: "SHA-1" | "SHA-256", key: string, data: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: alg }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, enc.encode(data));
}

function b64(buf: ArrayBuffer | Uint8Array): string {
  let s = "";
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s);
}

function b64url(buf: ArrayBuffer | string): string {
  const s = b64(typeof buf === "string" ? enc.encode(buf) : buf);
  return s.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(s: string): string {
  const pad = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  return new TextDecoder().decode(Uint8Array.from(atob(pad), (c) => c.charCodeAt(0)));
}

export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Twilio's X-Twilio-Signature: base64(HMAC-SHA1(authToken, url + sorted(key+value)...)).
 * For GET requests the params live in the URL and `params` is empty.
 * https://www.twilio.com/docs/usage/security#validating-requests
 */
export async function twilioSignature(authToken: string, url: string, params: Record<string, string>): Promise<string> {
  const data = Object.keys(params)
    .sort()
    .reduce((acc, k) => acc + k + params[k], url);
  return b64(await hmac("SHA-1", authToken, data));
}

export async function validTwilioRequest(
  authToken: string,
  url: string,
  params: Record<string, string>,
  signature: string | null,
): Promise<boolean> {
  if (!signature) return false;
  const expected = await twilioSignature(authToken, url, params);
  return safeEqual(expected, signature);
}

/** Pseudonymous caller key: HMAC-SHA256(salt, E.164 number). The number itself is never stored. */
export async function callerKey(salt: string, phone: string): Promise<string> {
  return b64url(await hmac("SHA-256", salt, phone.replace(/[^\d+]/g, "")));
}

/**
 * Simulator key: HMAC over a separate namespace, so a simulator id can never collide with,
 * or read, a phone caller's memory.
 */
export async function simKey(salt: string, simId: string): Promise<string> {
  return b64url(await hmac("SHA-256", salt, `sim:${simId}`));
}

export interface WsClaims {
  /** Call SID: names the Durable Object for this call. */
  c: string;
  /** Caller key (hash) or null for withheld numbers (no memory). */
  k: string | null;
  /** Expiry, epoch seconds. */
  e: number;
  /** Cap bucket the call was admitted under ("phone" | "unverified" | "sim"). */
  b?: string;
  /** Island news spoken in the greeting, so the call's Durable Object rebuilds the same line. */
  n?: string;
  /** Other callers on the line when this call was answered (the greeting mentions them). */
  o?: number;
}

/** Short-lived token minted by /twiml so only Twilio-initiated calls can open /ws. */
export async function signWsToken(secret: string, claims: WsClaims): Promise<string> {
  const body = b64url(JSON.stringify(claims));
  return `${body}.${b64url(await hmac("SHA-256", secret, body))}`;
}

export async function verifyWsToken(secret: string, token: string, nowSec: number): Promise<WsClaims | null> {
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  const expected = b64url(await hmac("SHA-256", secret, body));
  if (!safeEqual(expected, sig)) return null;
  try {
    const claims = JSON.parse(fromB64url(body)) as WsClaims;
    if (typeof claims.c !== "string" || typeof claims.e !== "number" || claims.e < nowSec) return null;
    return claims;
  } catch {
    return null;
  }
}

export function xmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export interface RelayOptions {
  wsUrl: string;
  greeting: string;
  ttsProvider: string;
  voice: string;
  language: string;
  hints: string;
  /** Optional sound played before Wick picks up (TwiML <Play> ahead of <Connect>). */
  introUrl?: string;
  /**
   * Record this call (dual channel: caller and Wick on separate tracks) and POST the result here.
   * Only ever set for the author's own numbers (FILM_NUMBERS), for the demo film.
   */
  recordingCallback?: string;
}

/**
 * <Connect><ConversationRelay>. Attributes per
 * https://www.twilio.com/docs/voice/twiml/connect/conversationrelay
 */
export function relayTwiml(o: RelayOptions): string {
  const attrs: Record<string, string> = {
    url: o.wsUrl,
    welcomeGreeting: o.greeting,
    welcomeGreetingInterruptible: "any",
    language: o.language,
    ttsProvider: o.ttsProvider,
    voice: o.voice,
    transcriptionProvider: "Deepgram",
    speechModel: "nova-3-general",
    interruptible: "any",
    interruptSensitivity: "medium",
    ignoreBackchannel: "true",
    // Drop transcript words that match Wick's own speech (speakerphone echo).
    echoPromptFiltering: "true",
    dtmfDetection: "true",
    hints: o.hints,
  };
  const a = Object.entries(attrs)
    .filter(([, v]) => v !== "")
    .map(([k, v]) => `${k}="${xmlEscape(v)}"`)
    .join(" ");
  const intro = o.introUrl ? `<Play>${xmlEscape(o.introUrl)}</Play>` : "";
  const record = o.recordingCallback ? recordingTwiml(o.recordingCallback) : "";
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${record}${intro}<Connect><ConversationRelay ${a}/></Connect></Response>`;
}

/**
 * <Start><Recording>: records the whole call in the background, both directions on separate
 * channels, untrimmed. https://www.twilio.com/docs/voice/twiml/recording
 */
export function recordingTwiml(callback: string): string {
  return `<Start><Recording name="film" channels="dual" track="both" trim="do-not-trim" recordingStatusCallback="${xmlEscape(callback)}" recordingStatusCallbackMethod="POST" recordingStatusCallbackEvent="completed"/></Start>`;
}

/** Is this caller one of the author's own film numbers? Compares digits only; never stored. */
export function isFilmNumber(list: string | undefined, from: string | undefined): boolean {
  const digits = (v: string) => v.replace(/\D/g, "");
  const me = digits(from ?? "");
  if (!list || me.length < 8) return false;
  return list.split(",").some((n) => digits(n) === me);
}

/** Short spoken message and hang up: used when a cap is hit, so no relay session (or LLM) is started. */
export function sayTwiml(text: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Say voice="Polly.Brian-Neural">${xmlEscape(text)}</Say><Hangup/></Response>`;
}
