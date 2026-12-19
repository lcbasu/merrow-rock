#!/usr/bin/env node
// Call Keeper Wick without a phone. Type what you would say; Wick's reply streams back.
//
//   node sim/simulator.mjs                               # interactive, http://localhost:8787
//   node sim/simulator.mjs --base https://merrow-rock.lokesh-4ec.workers.dev
//   node sim/simulator.mjs --new                         # forget this terminal, start fresh
//   node sim/simulator.mjs --script "Hello|My name is Asha|Call the puffin Pebble|Bye"
//
// Commands while interactive: /int N (barge in after N words of the next reply),
// /dtmf D (press a key), /wait (stay silent until Wick speaks), /quit (hang up).
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { dial } from "./relay.mjs";

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .join(" ")
    .split(/\s*--/)
    .filter(Boolean)
    .map((a) => {
      const i = a.indexOf(" ");
      return i < 0 ? [a, true] : [a.slice(0, i), a.slice(i + 1).trim()];
    }),
);
const base = args.base ?? "http://localhost:8787";
// The simulator calls POST /sim/twiml with a random id saved next to this file, so Wick
// remembers this terminal between runs. It never claims a phone number. Self-hosters can
// sign a real /twiml request instead with SIM_TWILIO_AUTH_TOKEN (read from the environment).
const idFile = new URL("./.sim-id", import.meta.url);
if (args.new || !existsSync(idFile)) writeFileSync(idFile, randomBytes(16).toString("hex"));
const simId = readFileSync(idFile, "utf8").trim();
const authToken = process.env.SIM_TWILIO_AUTH_TOKEN;
const call = authToken
  ? await dial(base, { from: args.from ?? "+15550100001", authToken })
  : await dial(base, { simId });
if (call.rejected) {
  console.log(`Twilio would say and hang up: ${call.say}`);
  process.exit(0);
}
console.log(`\nWick (welcome greeting): ${call.greeting}\n`);
const ttfts = [];

async function turn(line) {
  process.stdout.write("Wick: ");
  call.say(line);
  const r = await call.reply(20000, (t) => process.stdout.write(t));
  process.stdout.write(`\n   [first token ${r.ttftMs?.toFixed(0) ?? "-"} ms]\n\n`);
  if (r.ttftMs) ttfts.push(r.ttftMs);
  return r;
}

if (args.script) {
  for (const line of String(args.script).split("|")) {
    console.log(`You: ${line}`);
    const r = await turn(line);
    if (r.ended || call.ended) break;
  }
  if (!call.ended) await call.waitEnd(20000).catch(() => {});
} else {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  while (!call.ended && !call.closed) {
    const line = (await rl.question("You: ")).trim();
    if (line === "/quit") break;
    if (line.startsWith("/dtmf")) {
      call.press(line.split(" ")[1] ?? "1");
      process.stdout.write("Wick: ");
      const r = await call.reply(20000, (t) => process.stdout.write(t));
      process.stdout.write(`\n   [first token ${r.ttftMs?.toFixed(0) ?? "-"} ms]\n\n`);
      continue;
    }
    if (line === "/wait") {
      const r = await call.reply(60000);
      console.log(`Wick (after silence): ${r.text}\n`);
      continue;
    }
    if (line.startsWith("/int")) {
      const n = Number(line.split(" ")[1] ?? 3);
      const next = (await rl.question("You (to trigger the reply): ")).trim();
      call.say(next);
      const heard = await call.bargeIn(n);
      call.drain();
      console.log(`Wick (cut off): ${heard}...\n`);
      continue;
    }
    if (line) await turn(line);
  }
  rl.close();
}
call.hangup();
if (call.ended) console.log(`[call ended by Wick: ${call.ended.handoffData}]`);
if (ttfts.length) {
  const s = [...ttfts].sort((a, b) => a - b);
  console.log(
    `[first-token latency over ${s.length} turns: median ${s[Math.floor(s.length / 2)].toFixed(0)} ms, max ${s[s.length - 1].toFixed(0)} ms]`,
  );
}
process.exit(0);
