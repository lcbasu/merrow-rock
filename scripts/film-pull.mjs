#!/usr/bin/env node
// Downloads the film recordings (calls from FILM_NUMBERS only) from the FILM KV namespace into
// film/footage/calls/, one dual-channel WAV per call, plus a manifest with each call's metadata.
//   node scripts/film-pull.mjs            # needs your Cloudflare login (npx wrangler login)
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const out = path.join(root, "film", "footage", "calls");
mkdirSync(out, { recursive: true });
const wr = path.join(root, "node_modules", ".bin", "wrangler");
const run = (args) => execFileSync(wr, args, { cwd: root, encoding: "utf8", maxBuffer: 64 << 20 });

const keys = JSON.parse(run(["kv", "key", "list", "--binding", "FILM", "--remote"]));
const manifest = [];
for (const k of keys.sort((a, b) => a.name.localeCompare(b.name))) {
  const file = path.join(out, k.name);
  if (!existsSync(file)) {
    const wav = execFileSync(wr, ["kv", "key", "get", k.name, "--binding", "FILM", "--remote"], {
      cwd: root,
      maxBuffer: 64 << 20,
      stdio: ["ignore", "pipe", "ignore"],
    });
    writeFileSync(file, wav);
  }
  manifest.push({ file: path.relative(root, file), ...(k.metadata ?? {}) });
  console.log(`${k.name}  ${k.metadata?.seconds ?? "?"} s`);
}
writeFileSync(path.join(out, "manifest.json"), JSON.stringify(manifest, null, 2));
console.log(`${manifest.length} recording(s) in ${path.relative(root, out)}`);
