// Render the HTML scenes in film.html to video clips with your installed Chrome.
//   cd film && npm i playwright-core@1 --no-save
//   node render.mjs captions        -> only the caption PNGs
//   node render.mjs stills          -> stills/<scene>.png (check the look)
//   node render.mjs clips [fps]     -> out/<scene>.mp4, one silent 1080p clip per scene,
//                                      plus out/cap-<id>.png caption bars for the live clips
// Then follow script.json / docs/film-plan.html to cut them with the live-call footage.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";

const dir = path.dirname(new URL(import.meta.url).pathname);
const mode = process.argv[2] || "stills";
const fps = Number(process.argv[3] || 30);

const browser = await chromium.launch({ channel: "chrome", headless: true });
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
page.on("pageerror", (e) => console.error("pageerror", e.message));
await page.goto(`file://${path.join(dir, "film.html")}`);
await page.evaluate(() => document.fonts.ready);
const tl = await page.evaluate(() => window.TIMELINE);

if (mode === "stills") {
  mkdirSync(path.join(dir, "stills"), { recursive: true });
  for (const id of tl.order) {
    await page.evaluate(([t, id]) => window.seek(t, id), [tl.T[id].len * 0.85, id]);
    await page.screenshot({ path: path.join(dir, "stills", `${id}.png`) });
    console.log("still", id);
  }
} else {
  mkdirSync(path.join(dir, "out"), { recursive: true });
  // Transparent caption bars, overlaid on live footage by compose.sh (no ffmpeg drawtext needed).
  const { edl } = JSON.parse(readFileSync(path.join(dir, "script.json"), "utf8"));
  for (const seg of edl.filter((s) => s.caption)) {
    await page.evaluate((html) => {
      window.CAPTIONS = [{ from: 0, to: 1, html }];
      window.seek(0.5, "caption");
    }, seg.caption);
    await page.screenshot({ path: path.join(dir, "out", `cap-${seg.id}.png`), omitBackground: true });
    console.log("caption", seg.id);
  }
  if (mode === "captions") {
    await browser.close();
    process.exit(0);
  }
  await page.reload();
  await page.evaluate(() => document.fonts.ready);
  for (const id of tl.order) {
    const out = path.join(dir, "out", `${id}.mp4`);
    const ff = spawn(
      "ffmpeg",
      [
        "-y",
        "-loglevel",
        "error",
        "-f",
        "image2pipe",
        "-framerate",
        String(fps),
        "-c:v",
        "png",
        "-i",
        "-",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-crf",
        "18",
        "-preset",
        "medium",
        "-movflags",
        "+faststart",
        out,
      ],
      { stdio: ["pipe", "inherit", "inherit"] },
    );
    const frames = Math.ceil(tl.T[id].len * fps);
    for (let i = 0; i < frames; i++) {
      await page.evaluate(([t, id]) => window.seek(t, id), [i / fps, id]);
      const buf = await page.screenshot({ type: "png" });
      if (!ff.stdin.write(buf)) await new Promise((r) => ff.stdin.once("drain", r));
    }
    ff.stdin.end();
    await new Promise((r) => ff.on("close", r));
    console.log("clip", id, execFileSync("du", ["-h", out]).toString().trim());
  }
}
await browser.close();
