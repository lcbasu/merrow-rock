#!/usr/bin/env node
// Synthesises the two sound cues from scratch (no samples, no paid services), then encodes
// them to small mono MP3s with ffmpeg. Run once; the MP3s are committed and served as
// static assets.
//   node scripts/make-audio.mjs        # needs ffmpeg on PATH
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const RATE = 22050;
const out = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../public/audio");
const tmp = mkdtempSync(path.join(tmpdir(), "merrow-audio-"));

// Deterministic noise so the files are reproducible.
let seed = 0x2f6b1d;
const rand = () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 2 ** 32 - 0.5;
};

function wav(samples) {
  const buf = Buffer.alloc(44 + samples.length * 2);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + samples.length * 2, 4);
  buf.write("WAVEfmt ", 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(RATE, 24);
  buf.writeUInt32LE(RATE * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(samples.length * 2, 40);
  let peak = 0;
  for (const s of samples) peak = Math.max(peak, Math.abs(s));
  const g = peak > 0 ? 0.89 / peak : 1;
  samples.forEach((s, i) => buf.writeInt16LE(Math.round(s * g * 32767), 44 + i * 2));
  return buf;
}

/** Ship's bell: inharmonic partials, struck twice ("ding-ding"), long ring-out. */
function bell() {
  const len = Math.round(RATE * 2.2);
  const s = new Float64Array(len);
  const f0 = 520;
  const partials = [
    [0.5, 0.35, 1.6],
    [1, 1, 1.2],
    [1.19, 0.55, 0.9],
    [1.51, 0.45, 0.7],
    [2.0, 0.4, 0.55],
    [2.51, 0.25, 0.4],
    [2.67, 0.2, 0.35],
    [3.01, 0.15, 0.3],
  ];
  for (const strike of [0, 0.42]) {
    const start = Math.round(strike * RATE);
    for (let i = start; i < len; i++) {
      const t = (i - start) / RATE;
      let v = 0;
      for (const [r, a, d] of partials) v += a * Math.sin(2 * Math.PI * f0 * r * t) * Math.exp(-t / d);
      const click = t < 0.004 ? rand() * (1 - t / 0.004) * 0.6 : 0;
      s[i] += (v + click) * (strike === 0 ? 1 : 0.85);
    }
  }
  return s;
}

/** Storm: gusting wind (filtered noise with a slow swell), rain hiss, and a far roll of thunder. */
function storm() {
  const len = Math.round(RATE * 2.4);
  const s = new Float64Array(len);
  let lp = 0;
  let lp2 = 0;
  let rumble = 0;
  let rumble2 = 0;
  let hpPrev = 0;
  let hpOut = 0;
  for (let i = 0; i < len; i++) {
    const t = i / RATE;
    const n = rand();
    // Wind: two-pole low-pass with a cutoff that breathes, so it whistles and swells.
    const swell = 0.55 + 0.45 * Math.sin(2 * Math.PI * 0.45 * t - 1.2) ** 2;
    const k = 0.02 + 0.05 * swell;
    lp += k * (n - lp);
    lp2 += k * (lp - lp2);
    const wind = lp2 * 9 * swell;
    // Rain: high-passed noise, quiet and steady.
    hpOut = 0.93 * (hpOut + n - hpPrev);
    hpPrev = n;
    const rain = hpOut * 0.12;
    // Thunder: very low noise burst rolling in from 0.6 s.
    rumble += 0.004 * (rand() - rumble);
    rumble2 += 0.004 * (rumble - rumble2);
    const tt = t - 0.6;
    const env = tt > 0 ? (1 - Math.exp(-tt / 0.15)) * Math.exp(-tt / 0.9) : 0;
    const thunder = rumble2 * 160 * env;
    s[i] = wind + rain + thunder;
  }
  return s;
}

/**
 * Far bell: another caller's bell heard from across the water (the live island). One strike,
 * lower and softer than the near bell; distance comes from the low-pass and echoes below.
 */
function farbell() {
  const len = Math.round(RATE * 3);
  const s = new Float64Array(len);
  const f0 = 440;
  const partials = [
    [0.5, 0.4, 1.8],
    [1, 1, 1.4],
    [1.19, 0.45, 1.0],
    [1.51, 0.3, 0.8],
    [2.0, 0.2, 0.6],
  ];
  for (let i = 0; i < len; i++) {
    const t = i / RATE;
    let v = 0;
    for (const [r, a, d] of partials) v += a * Math.sin(2 * Math.PI * f0 * r * t) * Math.exp(-t / d);
    s[i] = v * Math.min(1, t / 0.01);
  }
  return s;
}

// Gains keep the cues a little under Wick's voice (TTS sits around -20 dB mean).
// `node scripts/make-audio.mjs farbell` rebuilds only the named cues.
const only = process.argv.slice(2);
for (const [name, fn, fade, gainDb, extra] of [
  ["bell", bell, 0.3, -5, ""],
  ["storm", storm, 0.5, -7, ""],
  ["farbell", farbell, 0.8, -11, "lowpass=f=1600,aecho=0.8:0.6:280|640:0.35|0.2,"],
]) {
  if (only.length && !only.includes(name)) {
    fn(); // keep the noise sequence identical for the cues after it
    continue;
  }
  const src = path.join(tmp, `${name}.wav`);
  const samples = fn();
  writeFileSync(src, wav(Array.from(samples)));
  const dur = samples.length / RATE;
  execFileSync("ffmpeg", [
    "-y",
    "-loglevel",
    "error",
    "-i",
    src,
    "-af",
    `${extra}volume=${gainDb}dB,afade=t=in:d=0.08,afade=t=out:st=${(dur - fade).toFixed(2)}:d=${fade}`,
    "-ac",
    "1",
    "-ar",
    "22050",
    "-b:a",
    "48k",
    path.join(out, `${name}.mp3`),
  ]);
  console.log(`${name}.mp3  ${dur.toFixed(1)} s`);
}
