// Loop, quakes, audio follower and GIF palette: pure functions, no DOM.
// (GIF bytes are decoded independently with Pillow in tests/test_gif.py.)
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  advanceLoop, legDone, byteToDb, byteToVelocity, bandPeak, createGate, gateStep, GATE_WINDOW, hzToPos, posToHz, levelAt, fmtHz, applyArrows, MAX_PULL_STIFFNESS, pullFactor, applyQuakes, ARROW_AMP, ARROW_BODY, ARROW_GAP, ARROW_SPEED, arrowPoint, MAX_ARROWS, spawnArrow, WORLD, bandBins, bandLevel, buildPalette, createFollower, createMorph, EASE_STEPS,
  follow, goalDistance, LOOP_HOLD_STEPS, LOOP_MAX_STEPS, mulberry32, spawnQuake, step, stepPhysics,
} from "../widget.js";
import { randomColors, randomPerm } from "./helpers.mjs";

const identity = (n) => new Uint16Array(n * n).map((_, i) => i);

test("band bins: adjacent bands share no bin and leave no gap (44.1 and 48 kHz)", () => {
  for (const sr of [44100, 48000]) {
    const edges = [30, 150, 3000, 12000];
    const bands = edges.slice(1).map((f1, j) => bandBins(edges[j], f1, sr, 2048));
    for (let j = 1; j < bands.length; j++) assert.equal(bands[j][0], bands[j - 1][1] + 1, `sr ${sr} band ${j}`);
    const [lo, hi] = bandBins(30, 150, sr, 2048);
    assert.ok(lo >= 1 && hi >= lo, `low band ${lo}..${hi} at ${sr}`);
  }
  const data = new Uint8Array(1024);
  data.fill(255, 2, 7);
  assert.equal(bandLevel(data, [2, 6]), 1);
  assert.equal(bandLevel(data, [7, 10]), 0);
});

function beats(on, off, seconds = 10, bpm = 120, fps = 60) {
  const f = createFollower();
  let kicks = 0;
  const period = Math.round((60 / bpm) * fps);
  for (let i = 0; i < seconds * fps; i++) if (follow(f, i % period < 4 ? on : off, 1 / fps).kick) kicks++;
  return { kicks, expected: Math.ceil((seconds * fps) / period) };
}

test("follower: one kick per beat, loud and quiet; silence, noise under the gate and a steady tone don't fire", () => {
  const loud = beats(0.9, 0.2);
  const quiet = beats(0.3, 0.13);
  assert.equal(loud.kicks, loud.expected, "loud");
  assert.equal(quiet.kicks, quiet.expected, "quiet (auto-range)");
  const rng = mulberry32(1);
  for (const [name, gen, max] of [["silence", () => 0, 0], ["noise < gate", () => 0.05 * rng(), 0], ["steady", () => 0.8, 1]]) {
    const f = createFollower();
    let k = 0;
    for (let i = 0; i < 600; i++) if (follow(f, gen(), 1 / 60).kick) k++;
    assert.ok(k <= max, `${name}: ${k} kicks`);
  }
  // paused: envelope decays, no kick
  const f = createFollower();
  follow(f, 0.9, 1 / 60);
  const lvl = follow(f, 0.9, 1 / 60).level;
  let r;
  for (let i = 0; i < 30; i++) r = follow(f, null, 1 / 60);
  assert.equal(r.kick, false);
  assert.ok(r.level < lvl * 0.05, `decayed ${r.level}`);
});

test("quake (physics): only cells inside the radius are kicked, then they settle again", () => {
  const n = 32;
  const s = createMorph(n, randomColors(n, 1), identity(n)); // already on target
  for (let i = 0; i < 200; i++) stepPhysics(s);
  spawnQuake(s, 512, 512, 0, 1);
  spawnQuake(s, 512, 512, 200, 0);
  assert.equal(s.quakes?.length ?? 0, 0, "radius 0 / strength 0: no quake");
  s.vx.fill(0);
  s.vy.fill(0);
  spawnQuake(s, 512, 512, 200, 1);
  applyQuakes(s, "physics", mulberry32(5));
  let inside = 0;
  for (let i = 0; i < s.count; i++) {
    const d = Math.hypot(s.x[i] - 512, s.y[i] - 512);
    const kicked = s.vx[i] !== 0 || s.vy[i] !== 0;
    if (d >= 200) assert.equal(kicked, false, `cell ${i} outside the radius moved`);
    else if (kicked) inside++;
  }
  assert.ok(inside > 100, `${inside} cells kicked`);
  const rand = mulberry32(6);
  let peak = 0;
  for (let i = 0; i < 30; i++) {
    applyQuakes(s, "physics", rand);
    stepPhysics(s);
    peak = Math.max(peak, goalDistance(s).max);
  }
  assert.equal(s.quakes.length, 0, "quake over after QUAKE_STEPS");
  for (let i = 0; i < 600; i++) stepPhysics(s);
  const after = goalDistance(s).max;
  console.log(`quake N=${n} r=200px: ${inside} cells kicked, peak off-target ${peak.toFixed(2)} cells, after 600 steps ${after.toExponential(2)}`);
  assert.ok(peak > 0.3, `visible jump: ${peak}`);
  assert.ok(after < 0.05, `settles again: ${after}`);
});

test("quake (eased): spring displacement on top of the line, decays to zero", () => {
  const n = 16;
  const s = createMorph(n, randomColors(n, 2), randomPerm(n, 2));
  for (let i = 0; i < EASE_STEPS; i++) step(s, "eased");
  assert.equal(goalDistance(s).max, 0);
  spawnQuake(s, 300, 300, 250, 1.5);
  const rand = mulberry32(3);
  let peak = 0;
  for (let i = 0; i < 30; i++) {
    applyQuakes(s, "eased", rand);
    step(s, "eased");
    peak = Math.max(peak, goalDistance(s).max);
  }
  for (let i = 0; i < 100; i++) step(s, "eased");
  const after = goalDistance(s).max;
  console.log(`eased quake: peak ${peak.toFixed(2)} cells, after 100 steps ${after.toExponential(2)}`);
  assert.ok(peak > 0.2);
  assert.ok(after < 0.01);
  // switching to physics keeps the current positions (shake layer dropped)
  spawnQuake(s, 300, 300, 250, 1.5);
  applyQuakes(s, "eased", rand);
  step(s, "eased");
  const x0 = s.x[0];
  step(s, "physics");
  assert.equal(s.qx, null);
  assert.ok(Math.abs(s.x[0] - x0) < 7, "no jump when the layer is dropped");
});

test("advanceLoop: physics legs flip after arriving + hold, and after LOOP_MAX_STEPS at the latest", () => {
  const n = 16;
  const s = createMorph(n, randomColors(n, 3), randomPerm(n, 4));
  let flips = 0;
  let steps = 0;
  while (flips < 2 && steps < 4 * LOOP_MAX_STEPS) {
    stepPhysics(s);
    steps++;
    if (advanceLoop(s, "physics")) flips++;
  }
  console.log(`physics loop N=${n}: 2 flips after ${steps} steps`);
  assert.equal(flips, 2);
  assert.equal(s.reversed, false, "back on the A side");
  const held = createMorph(n, randomColors(n, 3), randomPerm(n, 4));
  held.age = LOOP_MAX_STEPS;
  assert.equal(advanceLoop(held, "physics"), true, "cap");
  // eased: arrival at EASE_STEPS, flip LOOP_HOLD_STEPS later
  const e = createMorph(n, randomColors(n, 3), randomPerm(n, 4));
  let at = -1;
  for (let i = 1; i <= EASE_STEPS + LOOP_HOLD_STEPS; i++) {
    step(e, "eased");
    if (advanceLoop(e, "eased")) at = i;
  }
  assert.equal(at, EASE_STEPS + LOOP_HOLD_STEPS);
});

test("palette: exact for ≤ 255 colours, close for many; index 0 stays the background", () => {
  const few = new Uint8Array(200 * 3);
  for (let i = 0; i < 200; i++) few.set([i, (i * 7) % 256, 255 - i], 3 * i);
  const a = buildPalette(few);
  for (let i = 0; i < 200; i++) {
    assert.ok(a.index[i] >= 1);
    assert.deepEqual([...a.palette.subarray(3 * a.index[i], 3 * a.index[i] + 3)], [...few.subarray(3 * i, 3 * i + 3)]);
  }
  const many = randomColors(64, 9); // 4096 random colours
  const b = buildPalette(many);
  let err = 0;
  for (let i = 0; i < 4096; i++) for (let c = 0; c < 3; c++) err += Math.abs(b.palette[3 * b.index[i] + c] - many[3 * i + c]);
  err /= 4096 * 3;
  console.log(`palette: 4096 random colours -> 255, mean abs error ${err.toFixed(1)} / 255 per channel`);
  assert.ok(Math.min(...b.index) >= 1);
  assert.ok(err < 12);
  assert.deepEqual([...b.palette.subarray(0, 3)], [11, 13, 20]);
});

test("band bins: narrow bands get their nearest bin, never DC or past the top", () => {
  const hz = 48000 / 2048;
  assert.deepEqual(bandBins(10, 11, 48000), [1, 1], "10-11 Hz -> bin 1, not empty, not DC");
  assert.deepEqual(bandBins(40, 50, 48000), [2, 2], "inside one bin -> that bin");
  assert.deepEqual(bandBins(9000, 10000, 48000), [Math.ceil(9000 / hz), Math.ceil(10000 / hz) - 1]);
  assert.deepEqual(bandBins(10000, 30000, 48000), [427, 1023], "clamped to the last bin");
  for (const [f0, f1] of [[10, 11], [30, 150], [99, 100], [1000, 1010], [9990, 10000]]) {
    const [lo, hi] = bandBins(f0, f1, 44100);
    assert.ok(lo >= 1 && hi >= lo && hi <= 1023, `${f0}-${f1}: ${lo}-${hi}`);
  }
});

const settled = (n, seed) => {
  const s = createMorph(n, randomColors(n, seed), identity(n));
  for (let i = 0; i < 300; i++) stepPhysics(s);
  return s;
};

test("arrow path: unit normal perpendicular to the path; starts outside, wiggles ±ARROW_AMP", () => {
  const s = createMorph(8, randomColors(8, 1), identity(8));
  assert.equal(spawnArrow(s, { side: 0, along: 0.5, tilt: 0.2, phase: 1, r: 60, strength: 1 }), true);
  const a = s.arrows[0];
  const p0 = arrowPoint(a, 0);
  assert.ok(p0.x < 0, "head starts left of the image");
  let maxOff = 0;
  for (let d = 0; d < 1500; d += 7) {
    const p = arrowPoint(a, d);
    const q = arrowPoint(a, d + 0.01);
    const tx = q.x - p.x, ty = q.y - p.y;
    assert.ok(Math.abs(Math.hypot(p.nx, p.ny) - 1) < 1e-9);
    assert.ok(Math.abs((tx * p.nx + ty * p.ny) / Math.hypot(tx, ty)) < 1e-3, `normal ⟂ tangent at ${d}`);
    // offset from the straight line
    maxOff = Math.max(maxOff, Math.abs((p.x - a.x0) * -a.uy + (p.y - a.y0) * a.ux));
  }
  assert.ok(Math.abs(maxOff - ARROW_AMP * WORLD) < 0.5, `swing ${maxOff}`);
  assert.equal(spawnArrow(s, { side: 1, along: 0.5, r: 60, strength: 0 }), false, "strength 0");
  assert.equal(spawnArrow(s, { side: 1, along: 0.5, r: 0, strength: 1 }), false, "width 0");
  for (let i = 0; i < 20; i++) spawnArrow(s, { side: i % 4, along: 0.5, r: 60, strength: 1 });
  assert.equal(s.arrows.length, MAX_ARROWS, "capped");
});

test("arrow (physics): pushes only cells near its body, away from the path; crosses, leaves, image heals", () => {
  const n = 64;
  const s = settled(n, 4);
  for (const side of [0, 1, 2, 3]) {
    s.arrows = [];
    spawnArrow(s, { side, along: 0.4, tilt: 0.15, phase: 0.5, r: 70, strength: 1 });
    const a = s.arrows[0];
    s.vx.fill(0);
    s.vy.fill(0);
    // walk it to the middle without touching anything, then one push step
    a.dist = 600;
    const before = { vx: Float32Array.from(s.vx), vy: Float32Array.from(s.vy) };
    applyArrows(s, "physics");
    let kicked = 0;
    let away = 0;
    for (let i = 0; i < s.count; i++) {
      const dvx = s.vx[i] - before.vx[i], dvy = s.vy[i] - before.vy[i];
      // nearest body point (the one that pushed hardest)
      let best = null;
      for (let b = 0; b < ARROW_BODY; b++) {
        const p = arrowPoint(a, 600 - b * ARROW_GAP * WORLD);
        const d = Math.hypot(s.x[i] - p.x, s.y[i] - p.y);
        if (!best || d < best.d) best = { d, p };
      }
      if (best.d >= 70) {
        assert.ok(dvx === 0 && dvy === 0, `cell ${i} ${best.d.toFixed(0)} px away was pushed`);
        continue;
      }
      if (dvx === 0 && dvy === 0) continue;
      kicked++;
      // away from the nearest body point (where two body points overlap, their pushes add up,
      // so a few cells between them can tilt the other way)
      if ((s.x[i] - best.p.x) * dvx + (s.y[i] - best.p.y) * dvy >= 0) away++;
    }
    console.log(`side ${side}: ${kicked} cells pushed, ${((100 * away) / kicked).toFixed(1)} % away from the nearest body point`);
    assert.ok(kicked > 40, `side ${side}: ${kicked} cells pushed`);
    assert.ok(away / kicked > 0.9, `side ${side}: only ${away}/${kicked} pushed away`);
  }
  // a full crossing: leaves within the expected distance, image heals
  s.arrows = [];
  s.vx.fill(0);
  s.vy.fill(0);
  spawnArrow(s, { side: 2, along: 0.5, tilt: 0, phase: 0, r: 70, strength: 1 });
  let steps = 0;
  let peak = 0;
  while (s.arrows.length && steps < 1000) {
    applyArrows(s, "physics");
    stepPhysics(s);
    peak = Math.max(peak, goalDistance(s).max);
    steps++;
  }
  const expect = (WORLD + 2 * (70 + ARROW_AMP * WORLD) + (ARROW_BODY - 1) * ARROW_GAP * WORLD) / ARROW_SPEED;
  for (let i = 0; i < 600; i++) stepPhysics(s);
  const after = goalDistance(s).max;
  console.log(`arrow N=${n} r=70px: crossed in ${steps} steps (≈${expect.toFixed(0)} expected), peak off-target ${peak.toFixed(2)} cells, 600 steps later ${after.toExponential(2)}`);
  assert.ok(Math.abs(steps - expect) <= 3, `crossing ${steps}`);
  assert.ok(peak > 0.3, `visible: ${peak}`);
  assert.ok(after < 0.05, `heals: ${after}`);
});

test("arrow (eased): goes into the spring layer and decays", () => {
  const n = 32;
  const s = createMorph(n, randomColors(n, 6), randomPerm(n, 6));
  for (let i = 0; i < EASE_STEPS; i++) step(s, "eased");
  spawnArrow(s, { side: 0, along: 0.5, r: 80, strength: 1.5 });
  let peak = 0;
  let k = 0;
  while (s.arrows.length && k++ < 1000) {
    applyArrows(s, "eased");
    step(s, "eased");
    peak = Math.max(peak, goalDistance(s).max);
  }
  for (let i = 0; i < 100; i++) step(s, "eased");
  const after = goalDistance(s).max;
  console.log(`eased arrow: peak ${peak.toFixed(2)} cells, after 100 steps ${after.toExponential(2)}`);
  assert.ok(s.qx, "spring layer used");
  assert.ok(peak > 0.2);
  assert.ok(after < 0.01);
});

test("pull stiffness cap: never active in an undisturbed run at pull ≤ 2 (= morph's pull), keeps a long-rested image stable", () => {
  // undisturbed at pull ≤ 2: the cap never engages, so the run is exactly morph's formula.
  // (At pull 3-4 it does engage in the last approach: other paths, same image, see README.)
  for (const [n, pull] of [[32, 1], [64, 1], [32, 2], [64, 2], [32, 0.5]]) {
    const s = createMorph(n, randomColors(n, 7), randomPerm(n, 8));
    let maxK = 0;
    let k = 0;
    while (!legDone(s, "physics", pull) && k++ < 6000) {
      const f = pullFactor(s, pull);
      for (let i = 0; i < s.count; i++) maxK = Math.max(maxK, (Math.hypot(s.tx[i] - s.x[i], s.ty[i] - s.y[i]) * f) / WORLD);
      stepPhysics(s, pull);
    }
    // keep resting until the pull factor is at its cap (1000)
    for (let i = 0; i < 5000; i++) {
      const f = pullFactor(s, pull);
      for (let j = 0; j < s.count; j++) maxK = Math.max(maxK, (Math.hypot(s.tx[j] - s.x[j], s.ty[j] - s.y[j]) * f) / WORLD);
      stepPhysics(s, pull);
    }
    console.log(`N=${n} pull ${pull}: arrived after ${k} steps; largest pull stiffness used ${maxK.toFixed(3)} (cap ${MAX_PULL_STIFFNESS})`);
    assert.ok(maxK < MAX_PULL_STIFFNESS, `cap engaged: ${maxK}`);
  }
  for (const pull of [3, 4]) {
    const s = createMorph(32, randomColors(32, 7), randomPerm(32, 8));
    let k = 0;
    while (!legDone(s, "physics", pull) && k++ < 3000) stepPhysics(s, pull);
    assert.ok(k < 600, `pull ${pull} with the cap still arrives: ${k} steps`);
  }
  // regression: a quake / an arrow on an image resting for 5000 steps used to leave it jittering
  for (const kind of ["quake", "arrow"]) {
    const s = settled(64, 9);
    for (let i = 0; i < 4700; i++) stepPhysics(s);
    assert.equal(pullFactor(s), 1000);
    if (kind === "quake") spawnQuake(s, 400, 450, 150, 1);
    else spawnArrow(s, { side: 0, along: 0.45, tilt: 0.15, r: 61, strength: 1 });
    const rand = mulberry32(3);
    let peak = 0;
    for (let i = 0; i < 130; i++) {
      applyQuakes(s, "physics", rand);
      applyArrows(s, "physics");
      stepPhysics(s);
      peak = Math.max(peak, goalDistance(s).max);
    }
    for (let i = 0; i < 300; i++) stepPhysics(s);
    const after = goalDistance(s);
    console.log(`${kind} at pull factor 1000: peak ${peak.toFixed(2)} cells, 300 steps later max ${after.max.toFixed(4)} mean ${after.mean.toFixed(5)}`);
    assert.ok(peak > 0.3, "still visible");
    assert.ok(after.max < 0.02 && after.mean < 0.001, "settles (was mean ~0.5 cells, forever)");
  }
});

test("dB + velocity scale, band peak, threshold gate", () => {
  assert.equal(byteToDb(0), -90);
  assert.equal(byteToDb(255), -20);
  assert.ok(Math.abs(byteToDb(240) - -24.12) < 0.01);
  assert.deepEqual([byteToVelocity(0), byteToVelocity(255), byteToVelocity(128)], [0, 127, 64]);
  const d = new Uint8Array(64);
  d[5] = 200;
  d[9] = 90;
  assert.equal(bandPeak(d, [4, 10]), 200);
  assert.equal(bandPeak(d, [6, 10]), 90);
  const dt = 1 / 60;
  const run = (frames, th) => {
    const g = createGate();
    return frames.map(([kick, peak]) => gateStep(g, kick, peak, th, dt));
  };
  const at200 = byteToDb(200);
  assert.deepEqual(run([[true, 200]], at200), ["fire"], "exactly at the threshold counts");
  assert.deepEqual(run([[false, 255], [false, 255]], -90), [null, null], "no kick, no trigger");
  assert.deepEqual(run([[true, 0]], -90), ["fire"], "−90 dB = no threshold");
  // onset frame still quiet, loud 2 frames later (within 60 ms): fires once, late
  assert.deepEqual(run([[true, 120], [false, 160], [false, 210], [false, 230]], at200), [null, null, "fire", null]);
  // never loud enough: one "below" when the window runs out, then nothing
  const quiet = run(Array.from({ length: 10 }, (_, i) => [i === 0, 150]), at200);
  assert.equal(quiet.filter((x) => x === "below").length, 1);
  assert.equal(quiet.indexOf("below"), Math.ceil(GATE_WINDOW / dt), "after GATE_WINDOW");
  assert.ok(!quiet.includes("fire"));
});

test("spectrum Hz axis = the band sliders' scale (decade thirds, linear inside), invertible", () => {
  assert.deepEqual([hzToPos(10), hzToPos(100), hzToPos(1000), hzToPos(10000)], [0, 1 / 3, 2 / 3, 1]);
  assert.ok(Math.abs(hzToPos(55) - 0.5 / 3) < 1e-12, "55 Hz = middle of the first decade");
  assert.equal(hzToPos(1), 0);
  assert.equal(hzToPos(20000), 1);
  // the notebook's slider stops (hz_steps): stop i sits at i / 270
  const stops = [];
  for (const [lo, hi] of [[10, 100], [100, 1000], [1000, 10000]]) for (let k = 0; k < 90; k++) stops.push(lo + (k * (hi - lo)) / 90);
  stops.push(10000);
  stops.forEach((f, i) => assert.ok(Math.abs(hzToPos(f) - i / 270) < 1e-12, `stop ${i} (${f} Hz)`));
  for (let p = 0; p <= 1; p += 0.01) assert.ok(Math.abs(hzToPos(posToHz(p)) - p) < 1e-12);
  // a pixel column narrower than a bin shows that bin; a wide one its loudest bin
  const disp = new Uint8Array(1024);
  disp[2] = 100;
  disp[300] = 50;
  disp[301] = 70;
  assert.equal(levelAt(disp, 48000 / 2048, 47), 100);
  assert.equal(levelAt(disp, 48000 / 2048, 300 * 23.4375, 302 * 23.4375), 70);
  assert.equal(levelAt(disp, 48000 / 2048, 1), 0, "never below bin 1");
  assert.deepEqual([fmtHz(47), fmtHz(1000), fmtHz(10000)], ["47 Hz", "1.00 kHz", "10 kHz"]);
});
