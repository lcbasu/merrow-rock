#!/usr/bin/env node
// The edit, from cuts.json and the recordings' word times: which seconds of which call go where.
// Cuts are anchored on words, not timestamps ("from": "rang back"), so a new take of the same
// script re-cuts itself. Writes build/timeline.js (for film.html) and build/audio-plan.json.
//   node tools/cut.mjs            # after tools/transcribe.py
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const cuts = JSON.parse(readFileSync(path.join(root, "cuts.json"), "utf8"));
const wordsDir = path.join(root, "build", "words");
const envDir = path.join(root, "build", "env");
const norm = (s) => (s.toLowerCase().match(/[\p{L}\p{M}\p{N}']+/gu) ?? []).join(" ");
const toks = (s) => norm(s).split(" ").filter(Boolean);

// ---- recordings: words per channel, speaker by channel ----
const recs = readdirSync(wordsDir)
  .filter((f) => f.endsWith(".json"))
  .sort()
  .map((f) => {
    const stem = f.replace(/\.json$/, "");
    const j = JSON.parse(readFileSync(path.join(wordsDir, f), "utf8"));
    const env = JSON.parse(readFileSync(path.join(envDir, f), "utf8"));
    // The agent talks more, and says its own words ("Wick", "keeper"...): that channel is the agent.
    const hint = new Set((cuts.agentWords ?? []).map((w) => norm(w)));
    const score = j.channels.map((ws) => ws.length + 20 * ws.filter((w) => hint.has(norm(w.w))).length);
    const agentCh = cuts.agentChannel ?? (score[0] >= score[1] ? 0 : 1);
    const words = j.channels
      .flatMap((ws, ch) => ws.map((w) => ({ ...w, n: norm(w.w), spk: ch === agentCh ? "agent" : "caller" })))
      .filter((w) => w.n)
      .sort((a, b) => a.s - b.s);
    const text = words.map((w) => w.n).join(" ");
    return { stem, wav: `footage/calls/${stem}.wav`, duration: j.duration, words, agentCh, env, text };
  });
if (!recs.length) throw new Error("no transcripts: run tools/transcribe.py");

function pickRec(sel) {
  if (sel.nth !== undefined) return recs[sel.nth];
  const hits = recs.filter((r) => r.text.includes(norm(sel.contains)));
  if (!hits.length) throw new Error(`no recording contains "${sel.contains}"`);
  return hits[sel.which === "last" ? hits.length - 1 : 0];
}
const calls = Object.fromEntries(Object.entries(cuts.calls).map(([k, sel]) => [k, pickRec(sel)]));

// After a handover (a family bridge), other voices arrive on the agent's track: name them.
// "relabel": { "after": "<phrase>", "spk": "family" } -> agent-track words after the LAST match.
for (const [k, sel] of Object.entries(cuts.calls)) {
  if (!sel.relabel) continue;
  const rec = calls[k];
  let at = null;
  for (let from = 0; ; ) {
    try {
      const m = find(rec, sel.relabel.after, from, "agent");
      at = m.e;
      from = m.e + 0.01;
    } catch {
      break;
    }
  }
  if (at !== null) for (const w of rec.words) if (w.spk === "agent" && w.s > at) w.spk = sel.relabel.spk;
}

/** Earliest run of words after `after` matching `phrase` (in order, 70% of its words, small gaps allowed). */
function find(rec, phrase, after = 0, spk) {
  const p = toks(phrase);
  const ws = rec.words.filter((w) => w.s >= after - 0.01 && (!spk || w.spk === spk));
  const need = Math.max(1, Math.ceil(p.length * 0.7));
  for (let i = 0; i < ws.length; i++) {
    let k = 0;
    let j = i;
    let first = null;
    let last = null;
    let skips = 0;
    while (j < ws.length && k < p.length && skips <= 2) {
      if (ws[j].n === p[k] || (p[k].length > 4 && ws[j].n.startsWith(p[k].slice(0, -1)))) {
        if (first === null) first = ws[j];
        last = ws[j];
        k++;
        j++;
        skips = 0;
      } else if (first === null) {
        break;
      } else {
        // a word whisper heard differently: skip it in the phrase or in the words
        if (k + 1 < p.length && ws[j].n === p[k + 1]) k++;
        else j++;
        skips++;
      }
    }
    if (first && k >= need) return { s: first.s, e: last.e };
  }
  throw new Error(`"${phrase}" not found in ${rec.stem} after ${after.toFixed(1)} s`);
}

/** End of `spk`'s first turn that starts after `t` (words less than 1.5 s apart). */
function turnEnd(rec, t, spk = "agent") {
  const ws = rec.words.filter((w) => w.s > t);
  const i = ws.findIndex((w) => w.spk === spk);
  if (i < 0) return t;
  let e = ws[i].e;
  for (let j = i + 1; j < ws.length; j++) {
    if (ws[j].spk !== spk) {
      if (ws[j].s - e > 0.3) break; // someone else spoke: the turn is over
      continue;
    }
    if (ws[j].s - e > 1.5) break;
    e = ws[j].e;
  }
  return e;
}

function anchor(rec, a, after, edge) {
  if (typeof a === "number") return a;
  if (a === "@start") return 0;
  if (a === "@end") return rec.duration;
  const { phrase, spk, offset = 0 } = typeof a === "string" ? { phrase: a } : a;
  const m = find(rec, phrase, after, spk);
  return (edge === "start" ? m.s : m.e) + offset;
}

// ---- beats ----
// Pass 1: each call beat's source range. Pass 2: a beat never runs into the next beat of the same
// call (a barge-in beat starts inside the reply it interrupts). Pass 3: lay them end to end.
const ranges = cuts.beats.map((b) => {
  if (b.kind === "scene") return null;
  const rec = calls[b.call];
  const after = b.after !== undefined ? anchor(rec, b.after, 0, "start") : 0;
  const srcStart = Math.max(0, anchor(rec, b.from, after, "start") - (b.lead ?? 0.25));
  let end = b.len ? srcStart + b.len : anchor(rec, b.to, srcStart + 0.2, "end");
  // "until": "agent" runs on to the end of the agent's next turn (the whole reply, whatever its length).
  if (b.until) end = turnEnd(rec, end, b.until);
  return { rec, srcStart, srcEnd: Math.min(rec.duration, end + (b.tail ?? 0.45)) };
});
cuts.beats.forEach((b, i) => {
  const r = ranges[i];
  if (!r) return;
  const j = cuts.beats.findIndex((x, k) => k > i && x.kind === "call" && x.call === b.call);
  // (only for the next beat in source order: a flash-forward cold open may repeat later audio)
  if (j > 0 && ranges[j].srcStart > r.srcStart && ranges[j].srcStart < r.srcEnd) r.srcEnd = ranges[j].srcStart;
});
let t = 0;
const beats = [];
const plan = [];
cuts.beats.forEach((b, i) => {
  if (b.kind === "scene") {
    beats.push({ kind: "scene", id: b.id, start: +t.toFixed(3), len: b.len });
    t += b.len;
    return;
  }
  const { rec, srcStart, srcEnd } = ranges[i];
  const len = +(srcEnd - srcStart).toFixed(3);
  const start = +t.toFixed(3);
  const words = rec.words
    .filter((w) => w.s >= srcStart - 0.05 && w.s < srcEnd - 0.1)
    .map((w) => ({
      w: w.w,
      t: +(start + w.s - srcStart).toFixed(3),
      e: +(start + Math.min(w.e, srcEnd) - srcStart).toFixed(3),
      spk: w.spk,
    }));
  const events = (b.events ?? []).map((ev) => ({
    type: ev.type,
    t: +(start + anchor(rec, ev.at, srcStart, "start") - srcStart + (ev.offset ?? 0)).toFixed(3),
  }));
  beats.push({
    kind: "call",
    call: b.call,
    label: b.label,
    caption: b.caption,
    chip: b.chip,
    note: b.note,
    srcStart: +srcStart.toFixed(3),
    start,
    len,
    words,
    events,
  });
  plan.push({ wav: rec.wav, srcStart, srcEnd, start, len, agentCh: rec.agentCh, gain: b.gain ?? 1 });
  console.log(
    `${b.call} ${srcStart.toFixed(1)}-${srcEnd.toFixed(1)} s -> film ${start.toFixed(1)} s (${len.toFixed(1)} s)  ${b.caption ?? ""}`,
  );
  t += len;
});
const total = +t.toFixed(3);
const env = Object.fromEntries(
  Object.entries(calls).map(([k, r]) => [
    k,
    { hz: r.env.hz, agent: r.env.channels[r.agentCh], caller: r.env.channels[1 - r.agentCh] },
  ]),
);
mkdirSync(path.join(root, "build"), { recursive: true });
writeFileSync(
  path.join(root, "build", "timeline.js"),
  `window.FILM=${JSON.stringify({ total, beats })};\nwindow.ENV=${JSON.stringify(env)};\n`,
);
writeFileSync(
  path.join(root, "build", "audio-plan.json"),
  JSON.stringify({ total, segments: plan, scenes: beats.filter((b) => b.kind === "scene") }, null, 1),
);
// YouTube captions: one cue per speaker turn, speaker named.
const names = cuts.names ?? { agent: "Agent", caller: "Caller" };
const srt = [];
const ts = (x) => {
  const ms = Math.round(x * 1000);
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
};
for (const b of beats.filter((x) => x.kind === "call")) {
  let cur = null;
  const flush = () => cur && srt.push(cur);
  for (const w of b.words) {
    if (cur && cur.spk === w.spk && w.t - cur.e < 1.2 && cur.text.length < 80) {
      cur.text += ` ${w.w}`;
      cur.e = w.e;
    } else {
      flush();
      cur = { spk: w.spk, s: w.t, e: w.e, text: w.w };
    }
  }
  flush();
}
mkdirSync(path.join(root, "out"), { recursive: true });
writeFileSync(
  path.join(root, "out", `${cuts.out ?? "film"}.srt`),
  srt
    .map((c, i) => `${i + 1}\n${ts(c.s)} --> ${ts(Math.max(c.e, c.s + 0.8))}\n${names[c.spk]}: ${c.text}\n`)
    .join("\n"),
);
console.log(`film: ${total.toFixed(1)} s ${total < 180 ? "(under 3:00)" : "OVER 3:00"}`);
if (total >= 180) process.exit(1);
