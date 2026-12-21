// Film recordings. A call from one of the author's own numbers (FILM_NUMBERS) is recorded by
// Twilio (<Start><Recording>, dual channel). When it is ready, Twilio POSTs here; the Worker
// fetches the WAV with the account's credentials and keeps it in KV for 30 days, so the demo film
// uses the real call audio, straight from Twilio, with no screen or speakerphone recording.
// Nobody else is ever recorded: the TwiML only asks for a recording for those numbers.

import type { Env } from "./env";
import { validTwilioRequest } from "./twilio";

const KEEP_SECONDS = 30 * 86_400;
const SID = /^RE[0-9a-f]{32}$/i;
const ACCOUNT = /^AC[0-9a-f]{32}$/i;
const CALL = /^CA[0-9a-f]{32}$/i;

export async function recordingCallback(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  if (!env.TWILIO_AUTH_TOKEN) return new Response("not configured", { status: 403 });
  const params: Record<string, string> = {};
  try {
    for (const [k, v] of (await request.formData()).entries()) if (typeof v === "string") params[k] = v;
  } catch {
    return new Response("expected a form body", { status: 400 });
  }
  const ok = await validTwilioRequest(
    env.TWILIO_AUTH_TOKEN,
    request.url,
    params,
    request.headers.get("X-Twilio-Signature"),
  );
  if (!ok) return new Response("invalid signature", { status: 403 });

  const { RecordingSid: rec = "", AccountSid: account = "", CallSid: call = "", RecordingStatus: status } = params;
  if (status !== "completed" || !SID.test(rec) || !ACCOUNT.test(account) || !CALL.test(call)) {
    return new Response(null, { status: 204 });
  }
  if (!env.FILM) {
    console.warn(JSON.stringify({ ev: "film_saved", ok: false, reason: "no FILM namespace", rec }));
    return new Response(null, { status: 204 });
  }
  const kv = env.FILM;
  const token = env.TWILIO_AUTH_TOKEN;
  // Answer Twilio at once; the download happens after the response.
  ctx.waitUntil(
    (async () => {
      try {
        // Built from validated parts only, never from a URL in the request.
        const media = `https://api.twilio.com/2010-04-01/Accounts/${account}/Recordings/${rec}.wav`;
        const res = await fetch(media, { headers: { authorization: `Basic ${btoa(`${account}:${token}`)}` } });
        if (!res.ok) throw new Error(`media ${res.status}`);
        const wav = await res.arrayBuffer();
        const key = `${new Date().toISOString().replace(/[:.]/g, "-")}_${call}_${rec}.wav`;
        await kv.put(key, wav, {
          expirationTtl: KEEP_SECONDS,
          metadata: {
            call,
            rec,
            seconds: Number(params.RecordingDuration) || 0,
            channels: Number(params.RecordingChannels) || 0,
            start: params.RecordingStartTime ?? "",
          },
        });
        console.log(JSON.stringify({ ev: "film_saved", ok: true, call, rec, bytes: wav.byteLength }));
      } catch (err) {
        console.error(JSON.stringify({ ev: "film_saved", ok: false, call, rec, error: String(err) }));
      }
    })(),
  );
  return new Response(null, { status: 204 });
}
