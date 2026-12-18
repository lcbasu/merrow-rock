// Worker entry: /twiml answers Twilio's voice webhook, /ws carries the Conversation Relay
// WebSocket into the call's Durable Object.

import { type Env, num } from "./env";
import { admit, loadCaller } from "./memory";
import { greeting, LINES } from "./story";
import { callerKey, relayTwiml, sayTwiml, signWsToken, validTwilioRequest, verifyWsToken } from "./twilio";

export { CallSession } from "./call";

const HINTS = "Wick, Merrow Rock, Old Bess, puffin, Odette, lighthouse, keeper";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    switch (url.pathname) {
      case "/twiml":
        if (request.method !== "POST" && request.method !== "GET") return new Response(null, { status: 405 });
        return twiml(request, env, url);
      case "/ws":
        return ws(request, env, url);
      case "/health":
        return Response.json({ ok: true, model: env.MODEL, mode: env.LLM_MODE ?? "live" });
      case "/":
        return home(env);
      default:
        return new Response("Not found", { status: 404 });
    }
  },
} satisfies ExportedHandler<Env>;

async function twiml(request: Request, env: Env, url: URL): Promise<Response> {
  if (!env.WS_SECRET || !env.HASH_SALT) {
    console.error(JSON.stringify({ ev: "config_error", missing: !env.WS_SECRET ? "WS_SECRET" : "HASH_SALT" }));
    return xml(sayTwiml(LINES.closed), 500);
  }
  let params: Record<string, string> = {};
  if (request.method === "POST") {
    const form = await request.formData();
    for (const [k, v] of form.entries()) if (typeof v === "string") params[k] = v;
  }
  if (env.TWILIO_AUTH_TOKEN) {
    const ok = await validTwilioRequest(
      env.TWILIO_AUTH_TOKEN,
      request.url,
      params,
      request.headers.get("X-Twilio-Signature"),
    );
    if (!ok) return new Response("invalid signature", { status: 403 });
  }
  if (request.method === "GET") params = Object.fromEntries(url.searchParams);

  const now = Date.now();
  const callSid = params.CallSid || `SIM${crypto.randomUUID().replace(/-/g, "")}`;
  const from = params.From ?? "";
  // Withheld or non-numeric callers get a fresh story with no memory.
  const key = /^\+?\d{6,15}$/.test(from) ? await callerKey(env.HASH_SALT, from) : null;

  const admission = await admit(
    env.DB,
    key,
    {
      perCaller: num(env.MAX_CALLS_PER_CALLER, 6),
      global: num(env.MAX_CALLS_GLOBAL, 25),
      neuronBudget: num(env.NEURON_BUDGET, 9000),
    },
    now,
  );
  if (admission === "closed") return xml(sayTwiml(LINES.closed));
  if (admission === "caller-cap") return xml(sayTwiml(LINES.callerCap));

  const memory = await loadCaller(env.DB, key);
  const token = await signWsToken(env.WS_SECRET, { c: callSid, k: key, e: Math.floor(now / 1000) + 120 });
  const scheme = url.protocol === "http:" ? "ws" : "wss";
  return xml(
    relayTwiml({
      wsUrl: `${scheme}://${url.host}/ws?t=${token}`,
      greeting: greeting(memory),
      ttsProvider: env.TTS_PROVIDER,
      voice: env.VOICE,
      language: env.LANGUAGE,
      hints: HINTS,
    }),
  );
}

async function ws(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return new Response("expected websocket", { status: 426 });
  }
  if (!env.WS_SECRET) return new Response("not configured", { status: 500 });
  const claims = await verifyWsToken(env.WS_SECRET, url.searchParams.get("t") ?? "", Math.floor(Date.now() / 1000));
  if (!claims) return new Response("unauthorized", { status: 401 });
  const stub = env.CALLS.get(env.CALLS.idFromName(claims.c));
  const headers = new Headers(request.headers);
  headers.set("x-call-sid", claims.c);
  headers.set("x-caller-key", claims.k ?? "");
  return stub.fetch(new Request(request.url, { headers }));
}

function xml(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "content-type": "text/xml; charset=utf-8" } });
}

function home(env: Env): Response {
  const phone = env.PHONE_NUMBER
    ? `<p class="n"><a href="tel:${env.PHONE_NUMBER.replace(/\s/g, "")}">${env.PHONE_NUMBER}</a></p>`
    : "<p>The phone line opens soon.</p>";
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ring Merrow Rock</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0d1b2a;color:#f4ecd8;font:18px/1.5 Georgia,serif;text-align:center;padding:24px}h1{font-size:2.2rem;margin:.2em 0}.n{font-size:2rem}.n a{color:#ffd27a}small{opacity:.7}</style></head><body><main><p>A storm-bound lighthouse. One old brass telephone.</p><h1>Ring Keeper Wick on Merrow Rock</h1>${phone}<p>Wick remembers you, and the story moves on every time you call.</p><small>Open source: <a style="color:#ffd27a" href="https://github.com/lcbasu/merrow-rock">github.com/lcbasu/merrow-rock</a></small></main></body></html>`,
    { headers: { "content-type": "text/html; charset=utf-8" } },
  );
}
