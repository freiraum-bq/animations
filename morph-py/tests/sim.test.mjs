// Pure simulation tests for widget.js (no DOM): payload decoding, start/goal layout,
// physics and eased motion converge to the targets, reverse converges back to the sources.
// Run: node --test morph-py/tests/
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  EASE_STEPS, WORLD, beginLeg, createMorph, decodePayload, goalDistance, isPermutation,
  BG32, mulberry32, paintTraces, rasterize, resetTraces, restart, setReversed, stepEased, stepPhysics,
} from "../widget.js";
import { encodePayload, randomColors, randomPerm } from "./helpers.mjs";

function run(s, steps, fn = stepPhysics, pull = 1) {
  for (let k = 0; k < steps; k++) fn(s, pull);
  return goalDistance(s);
}

test("mulberry32 is seeded and in [0, 1)", () => {
  const a = mulberry32(5);
  const b = mulberry32(5);
  for (let i = 0; i < 1000; i++) {
    const v = a();
    assert.equal(v, b());
    assert.ok(v >= 0 && v < 1);
  }
});

test("payload round trip (base64 RGB + uint16 LE) and rejection of bad input", () => {
  const n = 8;
  const colors = randomColors(n, 1);
  const perm = randomPerm(n, 2);
  const p = decodePayload(encodePayload(n, colors, perm, 42));
  assert.equal(p.n, n);
  assert.equal(p.job, 42);
  assert.deepEqual([...p.colors], [...colors]);
  assert.deepEqual([...p.assignment], [...perm]);
  const dup = perm.slice();
  dup[0] = dup[1];
  assert.equal(isPermutation(dup), false);
  assert.equal(decodePayload(encodePayload(n, colors, dup)), null, "not a permutation");
  assert.equal(decodePayload({}), null, "empty payload");
  assert.equal(decodePayload({ ...encodePayload(n, colors, perm), n: 9 }), null, "wrong length");
});

test("start = source centres, goal of source cell assignment[k] = centre of position k", () => {
  const n = 16;
  const perm = randomPerm(n, 3);
  const s = createMorph(n, randomColors(n, 3), perm);
  const c = WORLD / n;
  for (let k = 0; k < n * n; k++) {
    const i = perm[k];
    assert.equal(s.x[i], ((i % n) + 0.5) * c);
    assert.equal(s.y[i], (Math.floor(i / n) + 0.5) * c);
    assert.equal(s.tx[i], ((k % n) + 0.5) * c);
    assert.equal(s.ty[i], (Math.floor(k / n) + 0.5) * c);
  }
});

test("physics converges to the targets (random permutation, worst case)", () => {
  for (const [n, steps] of [[32, 1200], [64, 1400]]) {
    const s = createMorph(n, randomColors(n, 4), randomPerm(n, 7));
    const d0 = goalDistance(s);
    const d = run(s, steps);
    console.log(`physics N=${n}: start max ${d0.max.toFixed(1)} cells -> after ${steps} steps max ${d.max.toExponential(2)}, mean ${d.mean.toExponential(2)} cells`);
    assert.ok(d.max < 0.05, `N=${n}: max off-target ${d.max} cells after ${steps} steps`);
    for (let i = 0; i < s.count; i++) assert.ok(Number.isFinite(s.x[i]) && Number.isFinite(s.y[i]));
  }
});

test("reverse converges back to the sources, also when flipped mid-flight", () => {
  const n = 32;
  const s = createMorph(n, randomColors(n, 5), randomPerm(n, 8));
  run(s, 250); // mid-flight
  assert.equal(setReversed(s, true), true);
  assert.equal(setReversed(s, true), false, "no-op when unchanged");
  const d = run(s, 1400);
  let maxToSource = 0;
  for (let i = 0; i < s.count; i++) maxToSource = Math.max(maxToSource, Math.hypot(s.x[i] - s.sx[i], s.y[i] - s.sy[i]) / s.cell);
  console.log(`reverse N=${n}: max distance to source after 1400 steps ${maxToSource.toExponential(2)} cells`);
  assert.ok(d.max < 0.05 && maxToSource < 0.05);

  // created reversed: starts on the targets, flies to the sources
  const r = createMorph(n, randomColors(n, 5), randomPerm(n, 8), { reversed: true });
  assert.equal(r.x[0], r.tx[0]);
  assert.ok(run(r, 1400).max < 0.05);
});

test("higher pull arrives sooner", () => {
  const n = 32;
  const slow = createMorph(n, randomColors(n, 6), randomPerm(n, 9));
  const fast = createMorph(n, randomColors(n, 6), randomPerm(n, 9));
  const a = run(slow, 300, stepPhysics, 1);
  const b = run(fast, 300, stepPhysics, 2);
  assert.ok(b.mean < a.mean, `pull 2 mean ${b.mean} < pull 1 mean ${a.mean}`);
});

test("physics is deterministic for the same payload", () => {
  const n = 24;
  const a = createMorph(n, randomColors(n, 1), randomPerm(n, 1), { seed: 3 });
  const b = createMorph(n, randomColors(n, 1), randomPerm(n, 1), { seed: 3 });
  run(a, 300);
  run(b, 300);
  assert.deepEqual([...a.x], [...b.x]);
  assert.deepEqual([...a.y], [...b.y]);
});

test("eased: halfway at half time, exactly on target at the end, restart goes back", () => {
  const n = 16;
  const s = createMorph(n, randomColors(n, 2), randomPerm(n, 2));
  run(s, EASE_STEPS / 2, stepEased);
  const i = 5;
  assert.ok(Math.abs(s.x[i] - (s.sx[i] + s.tx[i]) / 2) < 1e-3, "ease-in-out is symmetric");
  const d = run(s, EASE_STEPS / 2, stepEased);
  assert.equal(d.max, 0);
  // pull 2 halves the duration of a new leg
  setReversed(s, true);
  assert.equal(run(s, EASE_STEPS / 2, stepEased, 2).max, 0);
  restart(s);
  assert.equal(s.steps, 0);
  assert.equal(s.x[i], s.tx[i], "restart while reversed -> back on the targets");
  beginLeg(s);
  assert.equal(s.age, 0);
});

test("converged raster shows source cell assignment[k] at position k", () => {
  const n = 16;
  const colors = randomColors(n, 11);
  const perm = randomPerm(n, 12);
  const s = createMorph(n, colors, perm);
  run(s, EASE_STEPS, stepEased);
  const buf = new Uint32Array(WORLD * WORLD);
  rasterize(s, buf, 1);
  const bytes = new Uint8Array(buf.buffer);
  const c = WORLD / n;
  for (let k = 0; k < n * n; k++) {
    const px = Math.floor(((k % n) + 0.5) * c) + Math.floor(Math.floor(k / n) * c + c / 2) * WORLD;
    const src = perm[k];
    assert.deepEqual([...bytes.subarray(4 * px, 4 * px + 3)], [...colors.subarray(3 * src, 3 * src + 3)], `position ${k}`);
  }
});

test("traces: a pixel keeps the colour of the last cell that crossed it", () => {
  // N = 2: cells 0 and 1 swap places along the top row (y = 256), cells 2 and 3 stay.
  // Cell size 0.5 leaves a gap between the final squares, so the traces stay visible there.
  const n = 2;
  const colors = new Uint8Array([200, 0, 0, 0, 200, 0, 0, 0, 200, 90, 90, 90]);
  const s = createMorph(n, colors, new Uint16Array([1, 0, 2, 3]));
  const px = (x, y) => [...new Uint8Array(buf.buffer, 4 * (y * WORLD + x), 3)];
  const buf = new Uint32Array(WORLD * WORLD).fill(BG32);
  resetTraces(s);
  for (let k = 0; k < EASE_STEPS; k++) {
    stepEased(s, 1);
    paintTraces(s, buf, 0.5);
  }
  // cell 0 (red) moves 256 -> 768, cell 1 (green) 768 -> 256
  assert.deepEqual(px(400, 256), [0, 200, 0], "x=400: red passed first, green last");
  assert.deepEqual(px(624, 256), [200, 0, 0], "x=624: green passed first, red last");
  assert.deepEqual(px(512, 768), [...new Uint8Array(new Uint32Array([BG32]).buffer, 0, 3)], "bottom row: no movers, gap stays background");
  // without traces the same gap in the top row is background
  const plain = new Uint32Array(WORLD * WORLD);
  rasterize(s, plain, 0.5);
  assert.equal(plain[256 * WORLD + 400], BG32);
});
