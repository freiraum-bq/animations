// Writes GIFs with the widget's own encoder for tests/test_gif.py (not a test file itself).
// usage: node morph-py/tests/make_gifs.mjs OUTDIR
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { GifWriter, buildPalette, mulberry32, recordGif } from "../widget.js";
import { randomColors, randomPerm } from "./helpers.mjs";

const out = process.argv[2];
mkdirSync(out, { recursive: true });

// 1. LZW stress: random indices (table resets) + flat + gradient frames, exact round trip
const W = 300, H = 200;
const rng = mulberry32(1);
const palette = new Uint8Array(768).map(() => Math.floor(rng() * 256));
const frames = [
  new Uint8Array(W * H).map(() => Math.floor(rng() * 256)),
  new Uint8Array(W * H),
  new Uint8Array(W * H).map((_, i) => (i % W) % 256),
  new Uint8Array(W * H).map(() => Math.floor(rng() * 3)),
];
const g = new GifWriter(W, H, palette);
frames.forEach((f, i) => g.addFrame(f, 5 + i));
writeFileSync(join(out, "lzw.gif"), g.finish());
writeFileSync(join(out, "lzw.bin"), Buffer.concat(frames.map((f) => Buffer.from(f))));
writeFileSync(join(out, "lzw_palette.bin"), Buffer.from(palette));

// 2. recorded runs
const n = 32;
const colors = randomColors(n, 3);
const perm = randomPerm(n, 4);
const colorsB = randomColors(n, 6);
const permBA = randomPerm(n, 7);
const p = { n, colors, assignment: perm, job: 5, colorsB, assignmentBA: permBA };
const { index, palette: pal } = buildPalette(colors);
const meta = { n, perm: [...perm], index: [...index], palette: [...pal], colors: [...colors], colorsB: [...colorsB], permBA: [...permBA], runs: {} };
const runs = {
  oneway: { size: 256, motion: "eased" },
  loop: { size: 256, motion: "eased", loop: true },
  loop_rev: { size: 200, motion: "eased", loop: true, reversed: true },
  physics: { size: 256, motion: "physics", loop: true },
  cycle: { size: 256, motion: "eased", loop: "cycle", fadeSeconds: 1 },
  cycle_rev: { size: 192, motion: "physics", loop: "cycle", reversed: true, fadeSeconds: 2 },
};
for (const [name, opts] of Object.entries(runs)) {
  const t0 = performance.now();
  const { bytes, frames } = await recordGif(p, opts);
  writeFileSync(join(out, `${name}.gif`), bytes);
  meta.runs[name] = { ...opts, frames, bytes: bytes.length, ms: Math.round(performance.now() - t0) };
}
writeFileSync(join(out, "meta.json"), JSON.stringify(meta));
console.log(JSON.stringify(meta.runs));
