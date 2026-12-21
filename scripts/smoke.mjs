#!/usr/bin/env node
// Production smoke and spend check. Places no call, starts no model, needs no secret.
//   node scripts/smoke.mjs                      # the live Worker
//   node scripts/smoke.mjs --base http://localhost:8788
// Exit 1 when the line is down or a cap is (nearly) used up, so the scheduled GitHub Actions
// run (.github/workflows/uptime.yml) fails and GitHub emails the repo owner.
import http from "node:http";
import https from "node:https";

const arg = (k) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const base = (arg("--base") ?? process.env.SMOKE_BASE ?? "https://merrow-rock.lokesh-4ec.workers.dev").replace(
  /\/$/,
  "",
);
const PHONE = "+1 831 777 2747";

const failures = [];
const warnings = [];
async function check(name, fn) {
  try {
    const info = await fn();
    console.log(`ok    ${name}${info ? ` (${info})` : ""}`);
  } catch (err) {
    failures.push(name);
    console.log(`FAIL  ${name}: ${err.message ?? err}`);
  }
}
function expect(cond, msg) {
  if (!cond) throw new Error(msg);
}
const get = (p, init) => fetch(`${base}${p}`, { redirect: "manual", signal: AbortSignal.timeout(15000), ...init });

/** Status code of a WebSocket upgrade with a made-up token (fetch can't send Upgrade). */
function forgedUpgrade() {
  const u = new URL(`${base}/ws?t=forged.token`);
  const lib = u.protocol === "https:" ? https : http;
  return new Promise((resolve) => {
    const req = lib.get(u, {
      timeout: 15000,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
      },
    });
    req.on("response", (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      resolve(101);
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", () => resolve(0));
  });
}

const call = { CallSid: `CA${"0".repeat(32)}`, From: "+15555550100", To: "+18317772747" };

await check("health: Worker up, D1 answers, signatures on", async () => {
  const r = await get("/health");
  expect(r.status === 200, `status ${r.status}`);
  const h = await r.json();
  expect(h.ok === true && h.db === true, JSON.stringify(h));
  expect(h.signed === true, "TWILIO_AUTH_TOKEN is not set: callers lose their memory");
  expect(h.mode === "live", `mode ${h.mode}`);
  const t = h.today;
  const pct = (a, b) => Math.round((100 * a) / b);
  if (t.calls >= t.callCap) failures.push(`daily call cap reached (${t.calls}/${t.callCap}): new callers hear "busy"`);
  else if (pct(t.calls, t.callCap) >= 70) warnings.push(`calls at ${pct(t.calls, t.callCap)}% of the daily cap`);
  if (t.neurons >= 0.9 * t.neuronBudget)
    failures.push(`Workers AI at ${pct(t.neurons, t.neuronBudget)}% of the daily neuron budget`);
  else if (pct(t.neurons, t.neuronBudget) >= 70) warnings.push(`neurons at ${pct(t.neurons, t.neuronBudget)}%`);
  return `${t.day}: calls ${t.calls}/${t.callCap}, sim ${t.simCalls}/${t.simCap}, unsigned ${t.unsignedCalls}, neurons ${t.neurons}/${t.neuronBudget}`;
});

await check("landing page shows the number", async () => {
  const r = await get("/");
  expect(r.status === 200, `status ${r.status}`);
  expect((await r.text()).includes(PHONE), `no ${PHONE} on the page`);
});

await check("storm, bell and far-bell sounds are served", async () => {
  for (const f of ["storm", "bell", "farbell"]) {
    const r = await get(`/audio/${f}.mp3`);
    expect(r.status === 200, `${f} ${r.status}`);
    expect(/audio\/mpeg/.test(r.headers.get("content-type") ?? ""), `${f} type ${r.headers.get("content-type")}`);
    expect((await r.arrayBuffer()).byteLength > 5000, `${f} too small`);
  }
});

await check("/twiml refuses GET (405)", async () => {
  const r = await get("/twiml");
  expect(r.status === 405, `status ${r.status}`);
});

await check("/twiml refuses an unsigned POST (403)", async () => {
  const r = await get("/twiml", { method: "POST", body: new URLSearchParams(call) });
  expect(r.status === 403, `status ${r.status}`);
});

await check("/twiml refuses a forged signature (403)", async () => {
  const r = await get("/twiml", {
    method: "POST",
    body: new URLSearchParams(call),
    headers: { "X-Twilio-Signature": "bm90LWEtcmVhbC1zaWduYXR1cmU=" },
  });
  expect(r.status === 403, `status ${r.status}`);
});

await check("/twilio/recording refuses GET (405) and an unsigned POST (403)", async () => {
  const g = await get("/twilio/recording");
  expect(g.status === 405, `GET status ${g.status}`);
  const p = await get("/twilio/recording", {
    method: "POST",
    body: new URLSearchParams({ RecordingStatus: "completed" }),
  });
  expect(p.status === 403, `POST status ${p.status}`);
});

await check("/ws refuses a forged token (401)", async () => {
  const code = await forgedUpgrade();
  expect(code === 401, `status ${code}`);
});

for (const w of warnings) console.log(`WARN  ${w}`);
if (failures.length) {
  console.log(`\n${failures.length} problem(s) on ${base}:\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
console.log(`\nAll checks passed on ${base}.`);
