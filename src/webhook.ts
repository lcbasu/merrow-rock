// The voice webhook. Two doors in:
//   POST /twiml      Twilio's "A call comes in" webhook.
//   POST /sim/twiml  the terminal simulator (sim/), with its own random id and cap bucket.
//
// A caller's memory (name, facts, keepsakes) is personal data, so it is only ever read for a
// request that carries a valid X-Twilio-Signature. Until TWILIO_AUTH_TOKEN is set, nobody can
// prove a request came from Twilio, so every phone call gets the first-call greeting and
// no memory is read or written.

import { type Env, num } from "./env";
import { eventsSince, islandNews, safeNews } from "./island";
import { admit, type Bucket, loadCaller } from "./memory";
import { type CallerMemory, greeting, isReturning, LINES, NEW_CALLER } from "./story";
import { othersOnLine } from "./switchboard";
import { callerKey, isFilmNumber, relayTwiml, sayTwiml, signWsToken, simKey, validTwilioRequest } from "./twilio";

const HINTS = "Wick, Merrow Rock, Old Bess, puffin, Odette, lighthouse, keeper";
const SIM_ID = /^[A-Za-z0-9_-]{16,64}$/;

export async function voiceWebhook(request: Request, env: Env, url: URL, door: "twilio" | "sim"): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  if (!env.WS_SECRET || !env.HASH_SALT) {
    console.error(JSON.stringify({ ev: "config_error", missing: !env.WS_SECRET ? "WS_SECRET" : "HASH_SALT" }));
    return xml(sayTwiml(LINES.closed), 500);
  }
  const params: Record<string, string> = {};
  try {
    const form = await request.formData();
    for (const [k, v] of form.entries()) if (typeof v === "string") params[k] = v;
  } catch {
    return new Response("expected a form body", { status: 400 });
  }

  let bucket: Bucket;
  let key: string | null = null;
  // Only a verified caller key may read or write memory.
  let trusted = false;
  if (door === "sim") {
    const id = params.SimId ?? "";
    if (!SIM_ID.test(id)) return new Response("SimId must be 16-64 letters, digits, - or _", { status: 400 });
    bucket = "sim";
    key = await simKey(env.HASH_SALT, id);
    trusted = true; // the sim namespace holds only what that sim id itself said
  } else if (env.TWILIO_AUTH_TOKEN) {
    const ok = await validTwilioRequest(
      env.TWILIO_AUTH_TOKEN,
      request.url,
      params,
      request.headers.get("X-Twilio-Signature"),
    );
    if (!ok) {
      console.warn(JSON.stringify({ ev: "bad_signature" }));
      return new Response("invalid signature", { status: 403 });
    }
    bucket = "phone";
    key = await phoneKey(env.HASH_SALT, params.From);
    trusted = true;
  } else {
    // No way to tell Twilio from anyone else: count the call, never personalise it.
    bucket = "unverified";
    key = await phoneKey(env.HASH_SALT, params.From);
  }

  const now = Date.now();
  // The CallSid names the call's Durable Object, so an unsigned request never gets to pick it
  // (it could otherwise aim at someone else's live call).
  const callSid =
    bucket === "phone" && /^CA[0-9a-f]{32}$/i.test(params.CallSid ?? "")
      ? (params.CallSid as string)
      : `${bucket === "sim" ? "SIM" : "UNV"}${crypto.randomUUID().replace(/-/g, "")}`;
  const perCaller = num(env.MAX_CALLS_PER_CALLER, 6);
  const caps = {
    perCaller,
    bucket:
      bucket === "phone"
        ? num(env.MAX_CALLS_GLOBAL, 25)
        : bucket === "sim"
          ? num(env.MAX_CALLS_SIM, 8)
          : num(env.MAX_CALLS_UNVERIFIED, 25),
    neuronBudget: num(env.NEURON_BUDGET, 9000),
    simNeuronBudget: num(env.SIM_NEURON_BUDGET, 1500),
  };
  const admission = await admit(env.DB, bucket, key, caps, now);
  console.log(JSON.stringify({ ev: "admit", bucket, admission, known: !!key }));
  if (admission === "closed") return xml(sayTwiml(LINES.closed));
  if (admission === "caller-cap") return xml(sayTwiml(LINES.callerCap));

  const memoryKey = trusted ? key : null;
  const memory: CallerMemory = memoryKey ? await loadCaller(env.DB, memoryKey) : { ...NEW_CALLER };
  // The shared island: a returning caller hears what other (anonymous) callers did since.
  let news = "";
  if (memoryKey && isReturning(memory)) {
    const since = Math.max(memory.lastCallAt ?? now - 86_400_000, now - 7 * 86_400_000);
    news = await eventsSince(env.DB, since)
      .then((c) => safeNews(islandNews(c)))
      .catch((err) => {
        console.error(JSON.stringify({ ev: "island_read", ok: false, error: String(err) }));
        return "";
      });
  }
  // The live island: who else is on the line right now (a count, never who).
  const others = await othersOnLine(env);
  const token = await signWsToken(env.WS_SECRET, {
    c: callSid,
    k: memoryKey,
    e: Math.floor(now / 1000) + 120,
    b: bucket,
    ...(news ? { n: news } : {}),
    ...(others ? { o: others } : {}),
  });
  // Film recording: only a signed call from one of the author's own numbers.
  const film = bucket === "phone" && isFilmNumber(env.FILM_NUMBERS, params.From);
  if (film) console.log(JSON.stringify({ ev: "film_record", call: callSid }));
  const scheme = url.protocol === "http:" ? "ws" : "wss";
  return xml(
    relayTwiml({
      wsUrl: `${scheme}://${url.host}/ws?t=${token}`,
      greeting: greeting(memory, news, others),
      ttsProvider: env.TTS_PROVIDER,
      voice: env.VOICE,
      language: env.LANGUAGE,
      hints: HINTS,
      introUrl: env.INTRO_SOUND === "off" ? undefined : `${url.origin}/audio/storm.mp3`,
      recordingCallback: film ? `${url.origin}/twilio/recording` : undefined,
    }),
  );
}

/** Withheld or non-numeric callers get no key: a fresh story with no memory. */
async function phoneKey(salt: string, from: string | undefined): Promise<string | null> {
  return from && /^\+?\d{6,15}$/.test(from) ? callerKey(salt, from) : null;
}

export function xml(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "content-type": "text/xml; charset=utf-8" } });
}
