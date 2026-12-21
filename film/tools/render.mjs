#!/usr/bin/env node
// Renders film.html frame by frame in parallel 5 s chunks (a run can resume: delete a chunk to
// redo just that chunk), joins them and adds build/audio.wav.
//   node tools/render.mjs [workers] [height]     # 1080 (default) or 2160
//   node tools/render.mjs stills [t,t,...]       # build/stills/<t>.png (default every 10 s), for a look
//   node tools/render.mjs gallery                # out/gallery/<name>.png, 3:2, for the Devpost gallery
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const cuts = JSON.parse(readFileSync(path.join(root, "cuts.json"), "utf8"));
const FPS = 30;
const CHUNK = 5;
const stills = process.argv[2] === "stills" || process.argv[2] === "gallery";
const workers = stills ? 1 : Number(process.argv[2] || Math.max(1, os.cpus().length - 1));
const height = Number(process.argv[3] || 1080);
const scale = height / 1080;
const chunkDir = path.join(root, "build", `chunks-${height}`);
mkdirSync(chunkDir, { recursive: true });

async function page() {
  const browser = await chromium.launch({
    channel: process.env.CHROME_CHANNEL ?? "chrome",
    headless: true,
    args: ["--disable-gpu", "--font-render-hinting=none", "--force-color-profile=srgb"],
  });
  const p = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: scale });
  p.on("pageerror", (e) => console.error("pageerror", e.message));
  await p.goto(`file://${path.join(root, "film.html")}`);
  await p.evaluate(() => document.fonts.ready);
  return { browser, p };
}

const probe = await page();
const total = await probe.p.evaluate(() => window.TIMELINE.total);
if (process.argv[2] === "gallery") {
  const dir = path.join(root, "out", "gallery");
  mkdirSync(dir, { recursive: true });
  for (const g of cuts.gallery ?? []) {
    // a call beat (by index among calls) at `at` seconds in, or a scene near its end
    const t = await probe.p.evaluate((g) => {
      const B = window.FILM.beats;
      if (g.scene) {
        const s = B.find((b) => b.id === g.scene);
        return s.start + s.len * 0.85;
      }
      const c = B.filter((b) => b.kind === "call")[g.beat ?? 0];
      return Math.min(c.start + (g.at ?? 6), c.start + c.len - 0.2);
    }, g);
    await probe.p.evaluate((t) => window.seek(t), t);
    const png = path.join(dir, `${g.name}.full.png`);
    await probe.p.screenshot({ path: png });
    execFileSync("ffmpeg", [
      "-y",
      "-v",
      "error",
      "-i",
      png,
      "-vf",
      "crop=1620:1080:150:0,scale=1500:1000",
      path.join(dir, `${g.name}.png`),
    ]);
    console.log("gallery", g.name, t.toFixed(1));
  }
  await probe.browser.close();
  process.exit(0);
}
if (stills) {
  mkdirSync(path.join(root, "build", "stills"), { recursive: true });
  const at = (process.argv[3] ?? "").split(",").filter(Boolean).map(Number);
  const times = at.length ? at : Array.from({ length: Math.ceil(total / 10) }, (_, i) => i * 10 + 5);
  for (const t of times) {
    await probe.p.evaluate((t) => window.seek(t), t);
    await probe.p.screenshot({ path: path.join(root, "build", "stills", `${String(t).padStart(5, "0")}.png`) });
    console.log("still", t);
  }
  await probe.browser.close();
  process.exit(0);
}
await probe.browser.close();

const chunks = Math.ceil(total / CHUNK);
const todo = [];
for (let k = 0; k < chunks; k++)
  if (!existsSync(path.join(chunkDir, `${String(k).padStart(4, "0")}.mp4`))) todo.push(k);
console.log(`${total.toFixed(1)} s, ${chunks} chunks, ${todo.length} to render, ${workers} workers, ${height}p`);

async function worker() {
  const { browser, p } = await page();
  while (todo.length) {
    const k = todo.shift();
    const out = path.join(chunkDir, `${String(k).padStart(4, "0")}.mp4`);
    const tmp = `${out}.part.mp4`;
    const ff = spawn(
      "ffmpeg",
      [
        "-y",
        "-v",
        "error",
        "-f",
        "image2pipe",
        "-framerate",
        String(FPS),
        "-c:v",
        "mjpeg",
        "-i",
        "-",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-crf",
        "16",
        "-preset",
        "medium",
        "-r",
        String(FPS),
        tmp,
      ],
      { stdio: ["pipe", "inherit", "inherit"] },
    );
    const f0 = k * CHUNK * FPS;
    const f1 = Math.min(Math.ceil(total * FPS), (k + 1) * CHUNK * FPS);
    for (let f = f0; f < f1; f++) {
      await p.evaluate((t) => window.seek(t), f / FPS);
      const buf = await p.screenshot({ type: "jpeg", quality: 95 });
      if (!ff.stdin.write(buf)) await new Promise((r) => ff.stdin.once("drain", r));
    }
    ff.stdin.end();
    await new Promise((r) => ff.on("close", r));
    renameSync(tmp, out);
    console.log("chunk", k);
  }
  await browser.close();
}
await Promise.all(Array.from({ length: Math.min(workers, todo.length || 1) }, worker));

const list = path.join(chunkDir, "list.txt");
writeFileSync(list, Array.from({ length: chunks }, (_, k) => `file '${String(k).padStart(4, "0")}.mp4'`).join("\n"));
const name = cuts.out ?? "film";
const video = path.join(root, "build", `video-${height}.mp4`);
execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", video]);
mkdirSync(path.join(root, "out"), { recursive: true });
const final = path.join(root, "out", `${name}-${height}p.mp4`);
execFileSync("ffmpeg", [
  "-y",
  "-v",
  "error",
  "-i",
  video,
  "-i",
  path.join(root, "build", "audio.wav"),
  "-map",
  "0:v",
  "-map",
  "1:a",
  "-c:v",
  "copy",
  "-c:a",
  "aac",
  "-b:a",
  "256k",
  "-shortest",
  "-movflags",
  "+faststart",
  final,
]);
const dur = execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", final])
  .toString()
  .trim();
console.log(`${final}: ${Number(dur).toFixed(1)} s`);
