// Worker entry: /twiml answers Twilio's voice webhook (/sim/twiml the simulator), /ws carries the Conversation Relay
// WebSocket into the call's Durable Object.

import type { Env } from "./env";
import { verifyWsToken } from "./twilio";
import { voiceWebhook } from "./webhook";

export { CallSession } from "./call";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    switch (url.pathname) {
      case "/twiml":
        return voiceWebhook(request, env, url, "twilio");
      case "/sim/twiml":
        return voiceWebhook(request, env, url, "sim");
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
  headers.set("x-bucket", claims.b ?? "phone");
  headers.set("x-news", encodeURIComponent(claims.n ?? ""));
  headers.set("x-origin", url.origin.replace(/^ws/, "http"));
  return stub.fetch(new Request(request.url, { headers }));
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
