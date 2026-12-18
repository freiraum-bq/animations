// Full cycle A → B′ ⇢ B → A′ ⇢ A: pure functions, no DOM.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  blendColors, createCycle, cycleColors, cycleLabel, cycleSim, cycleStep, CYCLE_HOLD_ESTIMATE, CYCLE_HOLD_ORIGINAL,
  decodePayload, EASE_STEPS, rasterize, restartCycle, spawnArrow, spawnQuake, stepPhysics, switchLeg, WORLD,
} from "../widget.js";
import { encodePayload, randomColors, randomPerm } from "./helpers.mjs";

function payload(n, seed = 1, withBA = true) {
  return {
    n, job: seed,
    colors: randomColors(n, seed), colorsB: randomColors(n, seed + 10),
    assignment: randomPerm(n, seed + 20), assignmentBA: withBA ? randomPerm(n, seed + 30) : null,
  };
}
const pack = (c, j) => ((255 << 24) | (c[3 * j + 2] << 16) | (c[3 * j + 1] << 8) | c[3 * j]) >>> 0;

// Colour at each grid position's centre of the current picture (position order).
function picture(c) {
  const buf = new Uint32Array(WORLD * WORLD);
  const s = cycleSim(c);
  rasterize(s, buf, 1, true, cycleColors(c));
  const out = new Uint32Array(s.count);
  for (let k = 0; k < s.count; k++) {
    const x = Math.floor(((k % s.n) + 0.5) * s.cell);
    const y = Math.floor((Math.floor(k / s.n) + 0.5) * s.cell);
    out[k] = buf[y * WORLD + x];
  }
  return out;
}
const image = (colors, perm = null) => {
  const count = colors.length / 3;
  return Uint32Array.from({ length: count }, (_, k) => pack(colors, perm ? perm[k] : k));
};
const same = (a, b) => a.every((v, i) => v === b[i]);

test("payload: optional B colours and B → A assignment; a bad B → A is dropped, not fatal", () => {
  const n = 8;
  const raw = encodePayload(n, randomColors(n, 1), randomPerm(n, 2), 3);
  const b64 = (a) => Buffer.from(a).toString("base64");
  const ba = randomPerm(n, 4);
  const u16 = Buffer.alloc(2 * n * n);
  ba.forEach((v, k) => u16.writeUInt16LE(v, 2 * k));
  const full = decodePayload({ ...raw, colors_b: b64(randomColors(n, 5)), assignment_ba: u16.toString("base64") });
  assert.deepEqual([...full.assignmentBA], [...ba]);
  assert.equal(full.colorsB.length, n * n * 3);
  const old = decodePayload(raw);
  assert.equal(old.colorsB, null, "old payloads: no cycle");
  const bad = decodePayload({ ...raw, colors_b: b64(randomColors(n, 5)), assignment_ba: Buffer.alloc(2 * n * n).toString("base64") });
  assert.ok(bad && bad.colorsB && bad.assignmentBA === null, "a non-permutation B → A falls back to the inverse");
});

test("eased cycle: A → B′, fade to exactly B, B → A′, fade to exactly A; phases in order", () => {
  const n = 16;
  const p = payload(n);
  const c = createCycle(p);
  const A = image(p.colors);
  const B = image(p.colorsB);
  const Bp = image(p.colors, p.assignment); // B′: A's cells arranged as B
  const Ap = image(p.colorsB, p.assignmentBA); // A′
  assert.ok(same(picture(c), A), "starts on A");
  const seen = [];
  const pics = {};
  let steps = 0;
  const fade = 90;
  while (steps < 2 * (EASE_STEPS + CYCLE_HOLD_ESTIMATE + fade + CYCLE_HOLD_ORIGINAL) + 10) {
    const before = `${c.cur}:${c.phase}`;
    const preSwitch = c.phase === "original" ? picture(c) : null;
    cycleStep(c, "eased", 1, fade);
    steps++;
    const now = `${c.cur}:${c.phase}`;
    if (now !== before) {
      seen.push(now);
      pics[now] = picture(c);
      if (preSwitch) assert.ok(same(preSwitch, pics[now]), `hand-over ${before} → ${now} shows the same picture`);
    }
    if (seen.length === 8) break;
  }
  assert.deepEqual(seen, [
    "ab:estimate", "ab:fade", "ab:original", "ba:leg", "ba:estimate", "ba:fade", "ba:original", "ab:leg",
  ]);
  assert.ok(same(pics["ab:estimate"], Bp), "after the first leg: B′");
  assert.ok(same(pics["ab:original"], B), "after the fade: the original B");
  assert.ok(same(pics["ba:estimate"], Ap), "after the second leg: A′");
  assert.ok(same(pics["ba:original"], A), "after the second fade: the original A");
  assert.ok(same(pics["ab:leg"], A), "and round again from A");
  const cycleSteps = 2 * (EASE_STEPS + CYCLE_HOLD_ESTIMATE + fade + CYCLE_HOLD_ORIGINAL);
  console.log(`eased cycle N=${n}: ${steps} steps (${cycleSteps} expected), phases ${seen.join(" → ")}`);
  assert.ok(Math.abs(steps - cycleSteps) <= 2);
});

test("fade: colours move monotonically from the estimate to the original (smoothstep)", () => {
  const p = payload(8, 2);
  const c = createCycle(p);
  for (let i = 0; i < EASE_STEPS + CYCLE_HOLD_ESTIMATE; i++) cycleStep(c, "eased", 1, 60);
  assert.equal(c.phase, "fade");
  const mixes = [];
  while (c.phase === "fade") {
    cycleStep(c, "eased", 1, 60);
    mixes.push(c.mix);
  }
  assert.equal(mixes.at(-1), 1);
  for (let i = 1; i < mixes.length; i++) assert.ok(mixes[i] >= mixes[i - 1]);
  assert.ok(mixes[0] < 0.01 && Math.abs(mixes[29] - 0.5) < 0.03, "slow start, halfway at half time");
  const a = Uint32Array.of(0xff000000, 0xff0000ff, 0xff204060);
  const b = Uint32Array.of(0xffffffff, 0xffff0000, 0xff204060);
  const out = new Uint32Array(3);
  assert.deepEqual([...blendColors(a, b, 0, out)], [...a]);
  assert.deepEqual([...blendColors(a, b, 1, out)], [...b]);
  assert.deepEqual([...blendColors(a, b, 0.5, out)], [0xff7f7f7f, 0xff7f007f, 0xff204060]);
});

test("physics cycle: both legs arrive, returns to exactly A; music pushes carry over the hand-over", () => {
  const n = 32;
  const p = payload(n, 3);
  const c = createCycle(p);
  let steps = 0;
  let laps = 0;
  let prev = c.cur;
  while (laps < 2 && steps < 10000) {
    cycleStep(c, "physics", 1, 60);
    steps++;
    if (c.cur !== prev) laps++;
    prev = c.cur;
  }
  console.log(`physics cycle N=${n}: back on A's cells after ${steps} steps`);
  assert.equal(laps, 2);
  assert.ok(steps < 4000);
  // the picture right after coming round: A (cells at rest on their grid positions)
  assert.ok(same(picture(c), image(p.colors)));

  // hand-over keeps positions, velocities, quakes and arrows
  restartCycle(c, false);
  while (c.phase !== "original") cycleStep(c, "physics", 1, 30);
  const from = cycleSim(c);
  from.vx[5] = 1.5;
  from.x[5] += 3;
  spawnQuake(from, 500, 500, 100, 1);
  spawnArrow(from, { side: 0, along: 0.5, r: 50, strength: 1 });
  const j = from.goalIdx[5];
  const x5 = from.x[5];
  switchLeg(c);
  const to = cycleSim(c);
  assert.equal(c.cur, "ba");
  assert.equal(to.x[j], x5);
  assert.equal(to.vx[j], 1.5);
  assert.equal(to.quakes.length, 1);
  assert.equal(to.arrows.length, 1);
  assert.equal(from.quakes.length + from.arrows.length, 0);
  stepPhysics(to);
  assert.ok(Number.isFinite(to.x[j]));
});

test("no stored B → A: the inverse of A → B (cells retrace their pairs); reverse starts on B", () => {
  const n = 8;
  const p = payload(n, 4, false);
  const c = createCycle(p, { startB: true });
  assert.equal(c.inverse, true);
  assert.equal(c.cur, "ba");
  assert.ok(same(picture(c), image(p.colorsB)), "starts on the original B");
  // B's cell k (sitting at position k) goes to where the A cell that ended at k started from
  for (let k = 0; k < n * n; k++) assert.equal(c.ba.goalIdx[k], p.assignment[k]);
  assert.match(cycleLabel(c), /^cycle: B → A′$/);
});
