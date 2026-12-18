// morph-py: source cells fly to their assigned target positions, as an anywidget ES module.
//
// Python sends `payload = {n, colors, assignment, job}`: colors = base64 of N²·3 RGB bytes
// (source cell order), assignment = base64 of N² uint16 LE with assignment[k] = source cell
// shown at output position k (morph's preset convention). Everything else is a live control.
//
// The simulation part (top) is pure and DOM-free so node can test it:
//   mulberry32, decodeBase64, decodePayload, isPermutation, createMorph, restart,
//   setReversed, beginLeg, stepPhysics, stepEased, step, goalDistance, rasterize,
//   resetTraces, paintTraces, legDone, spawnQuake, applyQuakes, bandBins, bandLevel,
//   pullFactor, spawnArrow, arrowPoint, applyArrows, byteToDb, byteToVelocity, bandPeak, createGate, gateStep,
//   hzToPos, posToHz, drawSpectrum, createCycle, cycleStep, cycleColors, switchLeg, blendColors,
//   paletteIndexer, createMusicState, musicFrame, advanceFrame, createAnalyser, analyserFrame,
//   mixdown, startState, exportMp4. createFollower, follow, buildPalette, lzwEncode,
//   GifWriter, recordGif.
// The drawing part (bottom) is the anywidget `render`.

export const WORLD = 1024; // sim units = canvas pixels (morph's web build simulates on 1024)
export const DST_FORCE = 0.13; // morph_sim.rs: initial dst_force
export const PERSONAL_SPACE = 0.95; // × cell size
export const MAX_VELOCITY = 6.0; // per axis, per step
export const ALIGNMENT_FACTOR = 0.8;
export const STROKE_ATTRACTION = 0.8; // morph pulls same-stroke neighbours back by 0.8 × the push
export const DAMPING = 0.97;
// Pull = d·|d|·factor/1024 is a spring with stiffness d·factor/1024 per step. Integrated
// explicitly, a rested image (factor → 1000 after ~4600 steps) then turns a few px of music push
// into jitter that never settles. Capped at 0.25 it settles at every age; flights are limited by
// MAX_VELOCITY anyway, so undisturbed runs arrive on the same step (tests/features.test.mjs).
export const MAX_PULL_STIFFNESS = 0.25;
export const EASE_STEPS = 180; // eased mode: steps for the whole flight at pull = 1
const BG = [11, 13, 20];

// ---------------------------------------------------------------- PRNG

// mulberry32: small seeded PRNG, returns floats in [0, 1).
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------- payload

export function decodeBase64(str) {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function decodeAssignment(b64, count) {
  const raw = decodeBase64(b64);
  if (raw.length !== count * 2) return null;
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const a = new Uint16Array(count);
  for (let k = 0; k < count; k++) a[k] = view.getUint16(2 * k, true);
  return isPermutation(a) ? a : null;
}

// -> {n, job, colors: Uint8Array(N²·3), assignment: Uint16Array(N²), colorsB, assignmentBA}
// or null if empty/invalid. colors = image A (source), colorsB = image B (target), both in
// position order; assignment[k] = A cell at position k (A → B), assignmentBA[k] = B cell at
// position k (B → A). colorsB / assignmentBA are optional (null: no cycle mode).
export function decodePayload(p) {
  if (!p || !p.n || !p.colors || !p.assignment) return null;
  const n = p.n | 0;
  const count = n * n;
  const colors = decodeBase64(p.colors);
  if (colors.length !== count * 3) return null;
  const assignment = decodeAssignment(p.assignment, count);
  if (!assignment) return null;
  let colorsB = p.colors_b ? decodeBase64(p.colors_b) : null;
  if (colorsB && colorsB.length !== count * 3) colorsB = null;
  const assignmentBA = colorsB && p.assignment_ba ? decodeAssignment(p.assignment_ba, count) : null;
  return { n, job: p.job ?? 0, colors, assignment, colorsB, assignmentBA: assignmentBA || null };
}

export function isPermutation(a) {
  const seen = new Uint8Array(a.length);
  for (let k = 0; k < a.length; k++) {
    const s = a[k];
    if (s >= a.length || seen[s]) return false;
    seen[s] = 1;
  }
  return true;
}

// ---------------------------------------------------------------- state

// One particle per source cell i: starts at its source centre (sx, sy), heads for the centre of
// the position k with assignment[k] = i (tx, ty). Reversed: the other way round.
export function createMorph(n, colors, assignment, { reversed = false, seed = 1 } = {}) {
  const count = n * n;
  const cell = WORLD / n;
  const f32 = () => new Float32Array(count);
  const s = {
    n, count, cell, reversed: !!reversed, age: 0, steps: 0, rng: mulberry32(seed),
    sx: f32(), sy: f32(), tx: f32(), ty: f32(),
    x: f32(), y: f32(), vx: f32(), vy: f32(), ax: f32(), ay: f32(),
    fx: f32(), fy: f32(), // where the current leg started (eased mode)
    goalIdx: new Int32Array(count), // grid position each cell heads for
    colors32: new Uint32Array(count),
    // uniform grid (one bucket per image cell) for the neighbour search
    cellOf: new Int32Array(count), start: new Int32Array(count + 1),
    fill: new Int32Array(count), items: new Int32Array(count),
  };
  for (let k = 0; k < count; k++) {
    const i = assignment[k];
    s.sx[i] = ((i % n) + 0.5) * cell;
    s.sy[i] = (Math.floor(i / n) + 0.5) * cell;
    s.tx[i] = ((k % n) + 0.5) * cell;
    s.ty[i] = (Math.floor(k / n) + 0.5) * cell;
    s.goalIdx[i] = k;
  }
  for (let i = 0; i < count; i++) {
    // ABGR in memory = RGBA bytes on little-endian machines (all current browsers)
    s.colors32[i] = (255 << 24) | (colors[3 * i + 2] << 16) | (colors[3 * i + 1] << 8) | colors[3 * i];
  }
  restart(s);
  return s;
}

const goalX = (s) => (s.reversed ? s.sx : s.tx);
const goalY = (s) => (s.reversed ? s.sy : s.ty);

// Back to the start of the current direction, at rest (quakes and shake cleared).
export function restart(s) {
  s.x.set(s.reversed ? s.tx : s.sx);
  s.y.set(s.reversed ? s.ty : s.sy);
  s.vx.fill(0);
  s.vy.fill(0);
  s.steps = 0;
  s.quakes = [];
  s.arrows = [];
  if (s.qx) for (const a of [s.qx, s.qy, s.qvx, s.qvy]) a.fill(0);
  beginLeg(s);
}

// A new leg from wherever the cells are now (keeps velocities, like morph's Sim::switch).
export function beginLeg(s) {
  s.age = 0;
  s.holdAt = null; // live loop: step age at which this leg reached its goal
  s.fx.set(s.x);
  s.fy.set(s.y);
  if (s.qx) {
    // eased legs start from the undisplaced positions
    for (let i = 0; i < s.count; i++) {
      s.fx[i] -= s.qx[i];
      s.fy[i] -= s.qy[i];
    }
  }
}

export function setReversed(s, reversed) {
  if (!!reversed === s.reversed) return false;
  s.reversed = !!reversed;
  beginLeg(s);
  return true;
}

// morph's pull strength: grows with the cube of the leg's age, capped at 1000.
export function pullFactor(s, pull = 1) {
  const t = (s.age / 60) * DST_FORCE * pull;
  return pull > 0 ? Math.min(t * t * t, 1000) : 0;
}

// One step of morph's cell physics (morph_sim.rs), in canvas pixels:
// wall push, cubic-ramp pull to the goal, short-range push between overlapping cells (net 0.2×,
// since morph adds back 0.8× as same-stroke attraction), velocity matching with those
// neighbours, then v += a; v *= 0.97; x += clamp(v, ±6). `pull` scales morph's dst_force.
export function stepPhysics(s, pull = 1) {
  const { n, count, cell, x, y, vx, vy, ax, ay, cellOf, start, fill, items } = s;
  const gx = goalX(s);
  const gy = goalY(s);
  const ps = cell * PERSONAL_SPACE;
  const wallPs = ps * 0.5;
  const push = 1 - STROKE_ATTRACTION;

  // bucket the cells (counting sort)
  start.fill(0);
  for (let i = 0; i < count; i++) {
    const c = Math.min(n - 1, Math.max(0, Math.floor(x[i] / cell)));
    const r = Math.min(n - 1, Math.max(0, Math.floor(y[i] / cell)));
    cellOf[i] = r * n + c;
    start[r * n + c + 1]++;
  }
  for (let c = 0; c < count; c++) start[c + 1] += start[c];
  fill.set(start.subarray(0, count));
  for (let i = 0; i < count; i++) items[fill[cellOf[i]]++] = i;

  const factor = pullFactor(s, pull);
  for (let i = 0; i < count; i++) {
    const xi = x[i];
    const yi = y[i];
    let fx = 0;
    let fy = 0;
    if (xi < wallPs) fx += (wallPs - xi) / wallPs;
    else if (xi > WORLD - wallPs) fx -= (xi - (WORLD - wallPs)) / wallPs;
    if (yi < wallPs) fy += (wallPs - yi) / wallPs;
    else if (yi > WORLD - wallPs) fy -= (yi - (WORLD - wallPs)) / wallPs;

    const dx = gx[i] - xi;
    const dy = gy[i] - yi;
    const d = Math.sqrt(dx * dx + dy * dy);
    const k = Math.min((d * factor) / WORLD, MAX_PULL_STIFFNESS);
    fx += dx * k;
    fy += dy * k;

    const col = cellOf[i] % n;
    const row = (cellOf[i] - col) / n;
    let avx = 0;
    let avy = 0;
    let wsum = 0;
    for (let rr = Math.max(0, row - 1); rr <= Math.min(n - 1, row + 1); rr++) {
      for (let cc = Math.max(0, col - 1); cc <= Math.min(n - 1, col + 1); cc++) {
        const b = rr * n + cc;
        for (let q = start[b]; q < start[b + 1]; q++) {
          const j = items[q];
          if (j === i) continue;
          const ox = x[j] - xi;
          const oy = y[j] - yi;
          const dist = Math.sqrt(ox * ox + oy * oy);
          if (dist < 1e-6) {
            // exactly on top of each other: small random nudge (morph seeds this by position)
            fx += (s.rng() - 0.5) * 0.1;
            fy += (s.rng() - 0.5) * 0.1;
          } else if (dist < ps) {
            const w = (ps - dist) / (ps * dist);
            fx -= ox * w * push;
            fy -= oy * w * push;
            avx += vx[j] * w;
            avy += vy[j] * w;
            wsum += w;
          }
        }
      }
    }
    if (wsum > 0) {
      fx += (avx / wsum - vx[i]) * ALIGNMENT_FACTOR;
      fy += (avy / wsum - vy[i]) * ALIGNMENT_FACTOR;
    }
    ax[i] = fx;
    ay[i] = fy;
  }
  for (let i = 0; i < count; i++) {
    vx[i] = (vx[i] + ax[i]) * DAMPING;
    vy[i] = (vy[i] + ay[i]) * DAMPING;
    x[i] += Math.max(-MAX_VELOCITY, Math.min(MAX_VELOCITY, vx[i]));
    y[i] += Math.max(-MAX_VELOCITY, Math.min(MAX_VELOCITY, vy[i]));
  }
  s.age++;
  s.steps++;
}

export function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

// Straight line from the leg's start to the goal, ease-in-out over EASE_STEPS / pull steps.
// Quakes in eased mode go into a damped-spring displacement on top of that line.
export function stepEased(s, pull = 1) {
  const gx = goalX(s);
  const gy = goalY(s);
  s.age++;
  s.steps++;
  const e = easeInOutCubic(Math.min(1, (s.age * Math.max(pull, 1e-3)) / EASE_STEPS));
  for (let i = 0; i < s.count; i++) {
    s.x[i] = s.fx[i] + (gx[i] - s.fx[i]) * e;
    s.y[i] = s.fy[i] + (gy[i] - s.fy[i]) * e;
  }
  if (s.qx) {
    const { qx, qy, qvx, qvy } = s;
    for (let i = 0; i < s.count; i++) {
      qvx[i] = (qvx[i] - SHAKE_SPRING * qx[i]) * SHAKE_DAMP;
      qvy[i] = (qvy[i] - SHAKE_SPRING * qy[i]) * SHAKE_DAMP;
      qx[i] += qvx[i];
      qy[i] += qvy[i];
      s.x[i] += qx[i];
      s.y[i] += qy[i];
    }
  }
  s.vx.fill(0);
  s.vy.fill(0);
}

export function step(s, motion, pull) {
  if (motion === "eased") stepEased(s, pull);
  else {
    // the eased shake layer is already part of x / y; physics carries on from there
    if (s.qx) s.qx = s.qy = s.qvx = s.qvy = null;
    stepPhysics(s, pull);
  }
}

// Largest and mean distance to the goal, in cells.
export function goalDistance(s) {
  const gx = goalX(s);
  const gy = goalY(s);
  let max = 0;
  let sum = 0;
  for (let i = 0; i < s.count; i++) {
    const d = Math.hypot(gx[i] - s.x[i], gy[i] - s.y[i]);
    sum += d;
    if (d > max) max = d;
  }
  return { max: max / s.cell, mean: sum / s.count / s.cell };
}

function stampSquare(buf, cx, cy, half, c) {
  const x0 = Math.max(0, Math.round(cx - half));
  const x1 = Math.min(WORLD, Math.round(cx + half));
  const y0 = Math.max(0, Math.round(cy - half));
  const y1 = Math.min(WORLD, Math.round(cy + half));
  for (let yy = y0; yy < y1; yy++) {
    const row = yy * WORLD;
    for (let xx = row + x0; xx < row + x1; xx++) buf[xx] = c; // plain loop: faster than fill() for short runs
  }
}

export const BG32 = ((255 << 24) | (BG[2] << 16) | (BG[1] << 8) | BG[0]) >>> 0; // unsigned, like Uint32Array reads

// Paint every cell as a square of `size` × cell size into a WORLD×WORLD buffer.
// clear = false paints on top of what is already there (traces mode). `colors` / `bg` default to
// RGBA (Uint32 buffer); the GIF recorder passes palette indices and a Uint8 buffer instead.
export function rasterize(s, buf, size = 1, clear = true, colors = s.colors32, bg = BG32) {
  if (clear) buf.fill(bg);
  const half = (s.cell * size) / 2;
  for (let i = 0; i < s.count; i++) stampSquare(buf, s.x[i], s.y[i], half, colors[i]);
}

// Traces: remember where every cell was last painted (call after a restart / new run / toggle on).
export function resetTraces(s) {
  s.lx = Float32Array.from(s.x);
  s.ly = Float32Array.from(s.y);
}

// Traces: paint each cell along the segment it travelled since the last call, without clearing,
// so a pixel keeps the colour of the last cell that crossed it. Then paint all current cells on top.
export function paintTraces(s, buf, size = 1, colors = s.colors32) {
  if (!s.lx || s.lx.length !== s.count) resetTraces(s);
  const half = (s.cell * size) / 2;
  const stride = Math.max(1, 2 * half - 1); // consecutive stamps still overlap, so the trail has no gaps
  for (let i = 0; i < s.count; i++) {
    const ax = s.lx[i], ay = s.ly[i];
    const dx = s.x[i] - ax, dy = s.y[i] - ay;
    const k = Math.ceil(Math.hypot(dx, dy) / stride);
    const c = colors[i];
    for (let j = 0; j < k; j++) stampSquare(buf, ax + (dx * j) / k, ay + (dy * j) / k, half, c);
    s.lx[i] = s.x[i];
    s.ly[i] = s.y[i];
  }
  rasterize(s, buf, size, false, colors);
}

// ---------------------------------------------------------------- loop

export const SETTLED_CELLS = 0.2; // a leg is done when every cell is this close to its goal
export const LOOP_HOLD_STEPS = 60; // live loop: rest this long at the goal, then fly back
export const LOOP_MAX_STEPS = 2400; // ... or flip anyway (e.g. heavy shaking keeps cells off)

export function legDone(s, motion, pull = 1) {
  if (motion === "eased") return s.age * Math.max(pull, 1e-3) >= EASE_STEPS;
  return goalDistance(s).max < SETTLED_CELLS;
}

// Live loop: call after the steps of a frame. Flips the direction once the leg has rested at
// its goal for LOOP_HOLD_STEPS (or after LOOP_MAX_STEPS). Returns true when it flipped.
export function advanceLoop(s, motion, pull = 1) {
  if (s.holdAt === null && legDone(s, motion, pull)) s.holdAt = s.age;
  if ((s.holdAt !== null && s.age - s.holdAt >= LOOP_HOLD_STEPS) || s.age >= LOOP_MAX_STEPS) {
    setReversed(s, !s.reversed);
    return true;
  }
  return false;
}

// ---------------------------------------------------------------- cycle: A → B′ ⇢ B → A′ ⇢ A
//
// Two morphs: A's cells arranged as B (B′) and B's cells arranged as A (A′). After a leg
// arrives, the estimate rests briefly, then every cell's colour fades to the original image's
// colour at its position (B′ ⇢ B), the original rests, and B's cells take over exactly where
// A's cells are (same grid positions, positions / velocities / music pushes carried over), so
// the hand-over is invisible. Then B → A′ ⇢ A, and round again.

export const CYCLE_HOLD_ESTIMATE = 30; // steps the estimate rests before the fade
export const CYCLE_HOLD_ORIGINAL = 60; // steps the original rests before the next leg

const pack = (c, j) => ((255 << 24) | (c[3 * j + 2] << 16) | (c[3 * j + 1] << 8) | c[3 * j]) >>> 0;

// p from decodePayload with colorsB. assignmentBA null -> the inverse of A → B (B's cell k
// goes where A's cell went from there; same total cost, paths retraced).
export function createCycle(p, { startB = false, seed = 1 } = {}) {
  const count = p.n * p.n;
  let ba = p.assignmentBA;
  if (!ba) {
    ba = new Uint16Array(count);
    for (let k = 0; k < count; k++) ba[p.assignment[k]] = k;
  }
  const ab = createMorph(p.n, p.colors, p.assignment, { seed });
  const bs = createMorph(p.n, p.colorsB, ba, { seed: seed + 1 });
  // colour of the original image at each cell's goal: what the estimate fades to
  ab.fade32 = new Uint32Array(count);
  bs.fade32 = new Uint32Array(count);
  for (let i = 0; i < count; i++) {
    ab.fade32[i] = pack(p.colorsB, ab.goalIdx[i]);
    bs.fade32[i] = pack(p.colors, bs.goalIdx[i]);
  }
  return { ab, ba: bs, cur: startB ? "ba" : "ab", phase: "leg", t: 0, mix: 0, inverse: !p.assignmentBA, mixed: new Uint32Array(count) };
}

export const cycleSim = (c) => c[c.cur];

// Hand over to the other morph: its cell j starts on grid position j, which is where the
// current morph's cell with goalIdx j rests, so it takes that cell's place and motion.
export function switchLeg(c) {
  const from = c[c.cur];
  const name = c.cur === "ab" ? "ba" : "ab";
  const to = c[name];
  to.reversed = false;
  restart(to);
  for (let i = 0; i < from.count; i++) {
    const j = from.goalIdx[i];
    to.x[j] = from.x[i];
    to.y[j] = from.y[i];
    to.vx[j] = from.vx[i];
    to.vy[j] = from.vy[i];
  }
  if (from.qx) {
    for (const k of ["qx", "qy", "qvx", "qvy"]) to[k] = new Float32Array(to.count);
    for (let i = 0; i < from.count; i++) {
      const j = from.goalIdx[i];
      to.qx[j] = from.qx[i];
      to.qy[j] = from.qy[i];
      to.qvx[j] = from.qvx[i];
      to.qvy[j] = from.qvy[i];
    }
  } else to.qx = to.qy = to.qvx = to.qvy = null;
  to.quakes = from.quakes || [];
  to.arrows = from.arrows || [];
  from.quakes = [];
  from.arrows = [];
  beginLeg(to);
  to.lx = to.ly = undefined; // traces: start the new cells' trails here
  c.cur = name;
  c.phase = "leg";
  c.t = 0;
  c.mix = 0;
}

// Back to the start of the cycle on side A (or B), at rest.
export function restartCycle(c, startB = false) {
  for (const s of [c.ab, c.ba]) {
    s.reversed = false;
    restart(s);
  }
  c.cur = startB ? "ba" : "ab";
  c.phase = "leg";
  c.t = 0;
  c.mix = 0;
}

const smoothstep = (t) => t * t * (3 - 2 * t);

// One sim step of the cycle; fadeSteps = length of the crossfade in steps. Returns the phase.
export function cycleStep(c, motion, pull = 1, fadeSteps = 120) {
  const s = c[c.cur];
  step(s, motion, pull);
  c.t++;
  if (c.phase === "leg") {
    if (legDone(s, motion, pull) || s.age >= LOOP_MAX_STEPS) {
      c.phase = "estimate";
      c.t = 0;
    }
  } else if (c.phase === "estimate" && c.t >= CYCLE_HOLD_ESTIMATE) {
    c.phase = "fade";
    c.t = 0;
  } else if (c.phase === "fade") {
    c.mix = smoothstep(Math.min(1, c.t / Math.max(1, fadeSteps)));
    if (c.t >= fadeSteps) {
      c.mix = 1;
      c.phase = "original";
      c.t = 0;
    }
  } else if (c.phase === "original" && c.t >= CYCLE_HOLD_ORIGINAL) {
    switchLeg(c);
  }
  return c.phase;
}

// Per-channel linear blend of two RGBA (or ABGR-packed) colour arrays into out.
export function blendColors(a, b, t, out) {
  const u = Math.round(t * 256);
  const v = 256 - u;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    const r = ((x & 255) * v + (y & 255) * u) >> 8;
    const g = (((x >>> 8) & 255) * v + ((y >>> 8) & 255) * u) >> 8;
    const bl = (((x >>> 16) & 255) * v + ((y >>> 16) & 255) * u) >> 8;
    out[i] = ((255 << 24) | (bl << 16) | (g << 8) | r) >>> 0;
  }
  return out;
}

// Colours to draw the current morph with: its own, the original's (after the fade) or a blend.
export function cycleColors(c) {
  const s = c[c.cur];
  if (c.mix <= 0) return s.colors32;
  if (c.mix >= 1) return s.fade32;
  return blendColors(s.colors32, s.fade32, c.mix, c.mixed);
}

// What the HUD says about the cycle, e.g. "B′ ⇢ B 40 %".
export function cycleLabel(c) {
  const [from, to] = c.cur === "ab" ? ["A", "B"] : ["B", "A"];
  if (c.phase === "leg") return `cycle: ${from} → ${to}′`;
  if (c.phase === "estimate") return `cycle: ${to}′`;
  if (c.phase === "fade") return `cycle: ${to}′ ⇢ ${to} ${Math.round(c.mix * 100)} %`;
  return `cycle: ${to} (original)`;
}

// ---------------------------------------------------------------- quakes (music: lows)

export const QUAKE_STEPS = 24; // one quake lasts this many sim steps
export const QUAKE_JUMP = 0.35; // initial kick at the centre, cells per step at strength 1
export const QUAKE_SHIVER = 0.12; // random jitter per step at the centre, cells, fades out
export const SHAKE_SPRING = 0.2; // eased mode: displacement springs back ...
export const SHAKE_DAMP = 0.8; // ... and is damped

// A quake at (x, y) (sim px) with radius r (px). strength 0 does nothing.
export function spawnQuake(s, x, y, r, strength) {
  if (!(strength > 0) || !(r > 0)) return;
  (s.quakes ||= []).push({ x, y, r, strength, age: 0 });
}

// Before each sim step: every cell within a quake's radius gets a random jump on its first step
// and a fading random shiver after that, weighted (1 − d/r)². physics: added to the velocity
// (the pull, push and alignment then carry it on); eased: added to the spring displacement.
// Uses its own rand (default Math.random), so the sim's seeded stream is untouched.
// Where music pushes go: the cells' velocities (physics) or the spring layer's (eased).
function pushTargets(s, motion) {
  if (motion !== "eased") return [s.vx, s.vy];
  if (!s.qx) for (const k of ["qx", "qy", "qvx", "qvy"]) s[k] = new Float32Array(s.count);
  return [s.qvx, s.qvy];
}

export function applyQuakes(s, motion, rand = Math.random) {
  if (!s.quakes || s.quakes.length === 0) return false;
  const [vx, vy] = pushTargets(s, motion);
  for (const q of s.quakes) {
    const jump = q.age === 0 ? QUAKE_JUMP * s.cell * q.strength : 0;
    const shiver = 2 * QUAKE_SHIVER * s.cell * q.strength * (1 - q.age / QUAKE_STEPS);
    const r2 = q.r * q.r;
    for (let i = 0; i < s.count; i++) {
      const dx = s.x[i] - q.x;
      const dy = s.y[i] - q.y;
      const d2 = dx * dx + dy * dy;
      if (d2 >= r2) continue;
      const f = 1 - Math.sqrt(d2) / q.r;
      const w = f * f;
      if (jump) {
        const a = rand() * 2 * Math.PI;
        vx[i] += Math.cos(a) * jump * w;
        vy[i] += Math.sin(a) * jump * w;
      }
      vx[i] += (rand() - 0.5) * shiver * w;
      vy[i] += (rand() - 0.5) * shiver * w;
    }
    q.age++;
  }
  s.quakes = s.quakes.filter((q) => q.age < QUAKE_STEPS);
  return true;
}

// ---------------------------------------------------------------- arrows (music: a second band)
//
// An invisible "snake" enters at one edge and swims across to the other side on a sine path.
// Its head and a few body points push the cells they pass sideways, away from the path (to
// both sides, like water parting), weighted (1 − d/r)², fading along the body.

export const ARROW_SPEED = 14; // px per sim step (world 1024): crosses the image in ~75 steps
export const ARROW_WAVE = 0.35; // wavelength of the swim, × image
export const ARROW_AMP = 0.05; // sideways swing, × image
export const ARROW_PUSH = 0.08; // push per step on the path, cells per step at strength 1
export const ARROW_BODY = 4; // push points: head + 3 body points ...
export const ARROW_GAP = 0.06; // ... this far apart along the path, × image
export const MAX_ARROWS = 8; // more at once are dropped
// physics: the pull stiffens with the leg's age (cube), which would make arrows almost invisible
// on an image that has rested a while. Above ARROW_REF_FACTOR (≈ age 600 at pull 1, about where
// a physics leg arrives) the push grows with the pull factor, at most ARROW_MAX_BOOST× (beyond
// that the pull's stiffness is capped, see MAX_PULL_STIFFNESS), so the wake stays about as wide.
export const ARROW_REF_FACTOR = 2.2;
export const ARROW_MAX_BOOST = 5;
const ARROW_DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]]; // side 0: from the left, 1: right, 2: top, 3: bottom

// side 0..3, along ∈ [0, 1] (where on that edge), tilt (rad) off the straight crossing,
// phase of the sine, r = half width of the pushed channel (px). strength 0 does nothing.
export function spawnArrow(s, { side, along, tilt = 0, phase = 0, r, strength }) {
  if (!(strength > 0) || !(r > 0)) return false;
  s.arrows ||= [];
  if (s.arrows.length >= MAX_ARROWS) return false;
  const [dx, dy] = ARROW_DIRS[side];
  const c = Math.cos(tilt);
  const sn = Math.sin(tilt);
  const ux = dx * c - dy * sn;
  const uy = dx * sn + dy * c;
  const ex = side === 0 ? 0 : side === 1 ? WORLD : along * WORLD;
  const ey = side === 2 ? 0 : side === 3 ? WORLD : along * WORLD;
  const back = r + ARROW_AMP * WORLD; // start just outside, so the head swims in from the edge
  s.arrows.push({ x0: ex - ux * back, y0: ey - uy * back, ux, uy, r, strength, phase, dist: 0, entered: false });
  return true;
}

// Point and unit normal of the path at distance d along it.
export function arrowPoint(a, d) {
  const k = (2 * Math.PI) / (ARROW_WAVE * WORLD);
  const amp = ARROW_AMP * WORLD;
  const nx = -a.uy;
  const ny = a.ux;
  const w = amp * Math.sin(k * d + a.phase);
  const dw = amp * k * Math.cos(k * d + a.phase); // sideways slope
  const tx = a.ux + nx * dw;
  const ty = a.uy + ny * dw;
  const tl = Math.hypot(tx, ty);
  return { x: a.x0 + a.ux * d + nx * w, y: a.y0 + a.uy * d + ny * w, nx: -ty / tl, ny: tx / tl };
}

const inside = (x, y, m) => x > -m && x < WORLD + m && y > -m && y < WORLD + m;

// Before each sim step: push, then move every arrow ARROW_SPEED along; drop the ones that left.
export function applyArrows(s, motion, pull = 1) {
  if (!s.arrows || s.arrows.length === 0) return false;
  const [vx, vy] = pushTargets(s, motion);
  const stiff = motion === "eased" ? 1 : Math.min(ARROW_MAX_BOOST, Math.max(1, pullFactor(s, pull) / ARROW_REF_FACTOR));
  const gap = ARROW_GAP * WORLD;
  for (const a of s.arrows) {
    const r2 = a.r * a.r;
    let anyInside = false;
    for (let b = 0; b < ARROW_BODY; b++) {
      const d = a.dist - b * gap;
      if (d < 0) continue;
      const p = arrowPoint(a, d);
      if (!inside(p.x, p.y, a.r)) continue;
      anyInside = true;
      const push = ARROW_PUSH * s.cell * a.strength * stiff * (1 - b / ARROW_BODY);
      for (let i = 0; i < s.count; i++) {
        const ox = s.x[i] - p.x;
        const oy = s.y[i] - p.y;
        const d2 = ox * ox + oy * oy;
        if (d2 >= r2) continue;
        const f = 1 - Math.sqrt(d2) / a.r;
        const side = ox * p.nx + oy * p.ny >= 0 ? 1 : -1; // away from the path, to both sides
        vx[i] += p.nx * side * push * f * f;
        vy[i] += p.ny * side * push * f * f;
      }
    }
    if (anyInside) a.entered = true;
    a.done = (a.entered && !anyInside) || a.dist > 4 * WORLD;
    a.dist += ARROW_SPEED;
  }
  s.arrows = s.arrows.filter((a) => !a.done);
  return true;
}

// ---------------------------------------------------------------- audio analysis

export const QUAKE_BAND = [30, 150]; // Hz, defaults (the notebook's sliders set them)
export const ARROW_BAND = [1000, 4000];
export const FFT_SIZE = 2048;

// Half-open bin range [ceil(f0/hz), ceil(f1/hz) − 1]: no bin counted in two adjacent bands.
// A band narrower than one bin (23 Hz at 48 kHz) still gets its nearest bin; never bin 0 (DC).
export function bandBins(f0, f1, sampleRate, fftSize = FFT_SIZE) {
  const hz = sampleRate / fftSize;
  const top = fftSize / 2 - 1;
  const lo = Math.min(top, Math.max(1, Math.ceil(f0 / hz)));
  const hi = Math.min(top, Math.ceil(f1 / hz) - 1);
  if (hi >= lo) return [lo, hi];
  const k = Math.min(top, Math.max(1, Math.round((f0 + f1) / 2 / hz)));
  return [k, k];
}

// Mean of getByteFrequencyData over the bins, in [0, 1].
export function bandLevel(data, [lo, hi]) {
  let sum = 0;
  for (let k = lo; k <= hi; k++) sum += data[k];
  return sum / ((hi - lo + 1) * 255);
}

export function createFollower() {
  return { peak: 0, floor: 1, env: 0, armed: true, sinceKick: Infinity };
}

// One frame of the low band: auto-range against its own peak (slow decay) and floor (slow rise,
// capped at peak − 0.25), gate below 0.12, envelope (12 ms attack, 150 ms release) and a
// Schmitt-trigger kick (fire > 0.7, re-arm < 0.4, ≥ 140 ms apart). raw = null: paused.
export function follow(f, raw, dt) {
  f.sinceKick += dt;
  if (raw === null) {
    f.env *= Math.exp(-dt / 0.15);
    return { level: f.env, kick: false };
  }
  const slow = 1 - Math.exp(-dt / 6);
  f.peak = Math.max(raw, f.peak * (1 - slow));
  f.floor = raw < f.floor ? raw : f.floor + (raw - f.floor) * slow;
  f.floor = Math.min(f.floor, f.peak - 0.25);
  const norm = f.peak < 0.12 ? 0 : Math.min(1, Math.max(0, (raw - f.floor) / Math.max(f.peak - f.floor, 1e-6)));
  f.env = norm > f.env ? f.env + (norm - f.env) * (1 - Math.exp(-dt / 0.012)) : f.env * Math.exp(-dt / 0.15);
  let kick = false;
  if (f.armed && norm > 0.7 && f.sinceKick >= 0.14) {
    kick = true;
    f.armed = false;
    f.sinceKick = 0;
  } else if (norm < 0.4) f.armed = true;
  return { level: f.env, kick };
}

// ---------------------------------------------------------------- dB threshold + spectrum

// getByteFrequencyData maps the analyser's minDecibels..maxDecibels onto 0..255.
export const MIN_DB = -90;
export const MAX_DB = -20;
export const byteToDb = (b) => MIN_DB + (b / 255) * (MAX_DB - MIN_DB);
// "velocity" as in MIDI: the same byte level as 0..127
export const byteToVelocity = (b) => Math.round((b / 255) * 127);

// Loudest bin of a band (byte 0..255): what the threshold is compared with, and what the
// spectrum shows, so "the bar crosses the line" = "loud enough".
export function bandPeak(data, [lo, hi]) {
  let m = 0;
  for (let k = lo; k <= hi; k++) if (data[k] > m) m = data[k];
  return m;
}

// A detected kick only counts when the band's loudest bin reaches the threshold within
// GATE_WINDOW after the onset: on the onset frame the 43 ms analyser window may hold only the
// first few ms of the hit, so its level is still rising. Per frame: "fire", "below" (the window
// ran out under the threshold) or null.
export const GATE_WINDOW = 0.06; // s
export function createGate() {
  return { wait: 0 };
}
export function gateStep(g, kick, peakByte, thresholdDb, dt) {
  if (kick) g.wait = GATE_WINDOW + dt;
  if (g.wait <= 0) return null;
  if (byteToDb(peakByte) >= thresholdDb) {
    g.wait = 0;
    return "fire";
  }
  g.wait -= dt;
  return g.wait <= 0 ? "below" : null;
}

// Frequency axis = the notebook's band sliders: 10–100 Hz, 100–1000 Hz, 1–10 kHz each a third,
// linear inside a decade.
export const HZ_MIN = 10;
export const HZ_MAX = 10000;
export function hzToPos(f) {
  const v = Math.min(HZ_MAX, Math.max(HZ_MIN, f));
  const d = v < 100 ? 0 : v < 1000 ? 1 : 2;
  const lo = 10 ** (d + 1);
  return (d + (v - lo) / (9 * lo)) / 3;
}
export function posToHz(p) {
  const v = Math.min(1, Math.max(0, p)) * 3;
  const d = Math.min(2, Math.floor(v));
  const lo = 10 ** (d + 1);
  return lo + (v - d) * 9 * lo;
}

export const fmtHz = (f) => (f >= 1000 ? `${(f / 1000).toFixed(f >= 9995 ? 0 : 2)} kHz` : `${Math.round(f)} Hz`);
export const fmtDb = (db) => `${db < 0 ? "−" : ""}${Math.abs(db).toFixed(0)} dB`;

export const SPEC_W = 1024; // internal pixels (2× the CSS size)
export const SPEC_H = 200;
const SPEC_AXIS = 26; // bottom strip for the Hz labels
const BAND_COLORS = { quake: "224, 179, 65", arrow: "79, 179, 217" };

// Level (byte) the spectrum shows at frequency f: the loudest bin under that pixel column.
export function levelAt(disp, hzPerBin, f0, f1 = f0) {
  const top = disp.length - 1;
  const a = Math.min(top, Math.max(1, Math.round(f0 / hzPerBin)));
  const b = Math.min(top, Math.max(a, Math.round(f1 / hzPerBin)));
  let m = 0;
  for (let k = a; k <= b; k++) if (disp[k] > m) m = disp[k];
  return m;
}

// Draw the spectrum: grid, the two bands (shaded, brighter on a kick, grey when off) with their
// dB threshold lines, the levels, and the hover cursor.
// st = { disp: bytes per bin | null, hzPerBin, bands: [{ name, f0, f1, db, on, flash }], hover: 0..1 | null }
export function drawSpectrum(ctx, st) {
  const W = SPEC_W;
  const H = SPEC_H - SPEC_AXIS;
  const yOf = (db) => H * (1 - (db - MIN_DB) / (MAX_DB - MIN_DB));
  ctx.fillStyle = "#0b0d14";
  ctx.fillRect(0, 0, W, SPEC_H);
  ctx.font = "20px ui-monospace, SFMono-Regular, Menlo, monospace";
  // grid: dB lines, decade lines + minor ticks
  ctx.lineWidth = 1;
  ctx.strokeStyle = "rgba(128, 128, 140, 0.22)";
  ctx.fillStyle = "rgba(170, 170, 185, 0.7)";
  ctx.textAlign = "right";
  for (const db of [-80, -60, -40]) {
    ctx.beginPath();
    ctx.moveTo(0, yOf(db));
    ctx.lineTo(W, yOf(db));
    ctx.stroke();
    ctx.fillText(fmtDb(db), W - 4, yOf(db) - 3);
  }
  ctx.textAlign = "center";
  for (const f of [20, 50, 100, 200, 500, 1000, 2000, 5000]) {
    const x = hzToPos(f) * W;
    ctx.strokeStyle = f === 100 || f === 1000 ? "rgba(128, 128, 140, 0.45)" : "rgba(128, 128, 140, 0.18)";
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, H);
    ctx.stroke();
    if (![20, 200, 2000].includes(f)) ctx.fillText(f >= 1000 ? `${f / 1000}k` : `${f}`, x, SPEC_H - 6); // minor: tick only
  }
  ctx.textAlign = "left";
  ctx.fillText("10", 2, SPEC_H - 6);
  ctx.textAlign = "right";
  ctx.fillText("10k Hz", W - 2, SPEC_H - 6);
  // bands
  for (const b of st.bands) {
    const x0 = hzToPos(b.f0) * W;
    const x1 = Math.max(x0 + 2, hzToPos(b.f1) * W);
    const rgb = b.on ? BAND_COLORS[b.name] : "128, 128, 140";
    ctx.fillStyle = `rgba(${rgb}, ${b.on ? 0.1 + 0.3 * (b.flash || 0) : 0.08})`;
    ctx.fillRect(x0, 0, x1 - x0, H);
    ctx.strokeStyle = `rgba(${rgb}, ${b.on ? 0.95 : 0.5})`;
    ctx.lineWidth = 3;
    ctx.setLineDash?.([10, 6]);
    ctx.beginPath();
    ctx.moveTo(x0, yOf(b.db));
    ctx.lineTo(x1, yOf(b.db));
    ctx.stroke();
    ctx.setLineDash?.([]);
    ctx.fillStyle = `rgba(${rgb}, ${b.on ? 1 : 0.6})`;
    ctx.textAlign = "left";
    ctx.fillText(`${b.name}s${b.on ? "" : " off"} ≥ ${fmtDb(b.db)}`, Math.min(x0 + 4, W - 190), Math.max(18, yOf(b.db) - 6));
  }
  // levels
  if (st.disp) {
    ctx.fillStyle = "rgba(225, 228, 240, 0.75)";
    for (let x = 0; x < W; x += 2) {
      const v = levelAt(st.disp, st.hzPerBin, posToHz(x / W), posToHz((x + 2) / W));
      if (v <= 0) continue;
      const y = yOf(byteToDb(v));
      ctx.fillRect(x, y, 2, H - y);
    }
  }
  // hover cursor
  if (st.hover !== null && st.hover !== undefined) {
    const x = st.hover * W;
    ctx.strokeStyle = "rgba(255, 255, 255, 0.85)";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, H);
    ctx.stroke();
  }
}

// ---------------------------------------------------------------- GIF

// Palette for a run: index 0 = background, 1..255 = median cut over the cell colours.
// Frames only ever show cell colours and the background, so each cell maps to one index.
export function buildPalette(colors, maxColors = 255) {
  const count = colors.length / 3;
  const order = new Int32Array(count).map((_, i) => i);
  const boxes = [{ start: 0, end: count }];
  const measure = (b) => {
    let best = -1;
    b.channel = 0;
    for (let c = 0; c < 3; c++) {
      let lo = 255, hi = 0;
      for (let j = b.start; j < b.end; j++) {
        const v = colors[3 * order[j] + c];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      if (hi - lo > best) {
        best = hi - lo;
        b.channel = c;
      }
    }
    b.range = best;
  };
  measure(boxes[0]);
  while (boxes.length < maxColors) {
    let pick = null;
    for (const b of boxes) if (b.range > 0 && (!pick || b.range > pick.range)) pick = b;
    if (!pick) break; // every box holds one colour
    const c = pick.channel;
    const part = order.subarray(pick.start, pick.end);
    part.sort((a, b) => colors[3 * a + c] - colors[3 * b + c]);
    // split at the median, moved to a value boundary so one colour never lands in two boxes
    let mid = pick.start + (part.length >> 1);
    const v = colors[3 * order[mid] + c];
    while (mid > pick.start && colors[3 * order[mid - 1] + c] === v) mid--;
    if (mid === pick.start) while (mid < pick.end && colors[3 * order[mid] + c] === v) mid++;
    const right = { start: mid, end: pick.end };
    pick.end = mid;
    measure(pick);
    measure(right);
    boxes.push(right);
  }
  const palette = new Uint8Array(256 * 3);
  palette.set(BG, 0);
  const index = new Uint8Array(count);
  boxes.forEach((b, j) => {
    const sum = [0, 0, 0];
    for (let q = b.start; q < b.end; q++) {
      const i = order[q];
      for (let c = 0; c < 3; c++) sum[c] += colors[3 * i + c];
      index[i] = j + 1;
    }
    for (let c = 0; c < 3; c++) palette[3 * (j + 1) + c] = Math.round(sum[c] / (b.end - b.start));
  });
  return { palette, index };
}

// Nearest palette entry (1..255, never the background) for packed colours, cached.
export function paletteIndexer(palette) {
  const cache = new Map();
  return (c32) => {
    const key = c32 & 0xffffff;
    let best = cache.get(key);
    if (best !== undefined) return best;
    const r = key & 255;
    const g = (key >>> 8) & 255;
    const b = (key >>> 16) & 255;
    let bestD = Infinity;
    for (let j = 1; j < 256; j++) {
      const dr = palette[3 * j] - r;
      const dg = palette[3 * j + 1] - g;
      const db = palette[3 * j + 2] - b;
      const d = dr * dr + dg * dg + db * db;
      if (d < bestD) {
        bestD = d;
        best = j;
      }
    }
    cache.set(key, best);
    return best;
  };
}

// GIF LZW for 8-bit indices (same scheme as omggif): variable code width up to 12 bits,
// a clear code when the table is full. Returns the raw code stream (not yet in sub-blocks).
const LZW_CODES = new Int16Array(4096 * 256);
const LZW_STAMP = new Uint32Array(4096 * 256);
let lzwGen = 0;
export function lzwEncode(indices) {
  const clear = 256;
  const eoi = 257;
  let out = new Uint8Array(Math.max(1024, indices.length >> 1));
  let len = 0;
  let cur = 0;
  let shift = 0;
  let size = 9;
  let next = eoi + 1;
  const emit = (code) => {
    cur |= code << shift;
    shift += size;
    while (shift >= 8) {
      if (len === out.length) {
        const grown = new Uint8Array(out.length * 2);
        grown.set(out);
        out = grown;
      }
      out[len++] = cur & 0xff;
      cur >>>= 8;
      shift -= 8;
    }
  };
  let stamp = ++lzwGen;
  emit(clear);
  let code = indices[0];
  for (let i = 1; i < indices.length; i++) {
    const k = indices[i];
    const key = (code << 8) | k;
    if (LZW_STAMP[key] === stamp) {
      code = LZW_CODES[key];
      continue;
    }
    emit(code);
    if (next === 4096) {
      emit(clear);
      next = eoi + 1;
      size = 9;
      stamp = ++lzwGen;
    } else {
      if (next >= 1 << size) size++;
      LZW_CODES[key] = next++;
      LZW_STAMP[key] = stamp;
    }
    code = k;
  }
  emit(code);
  emit(eoi);
  if (shift > 0) {
    // last partial byte, zero-padded
    if (len === out.length) {
      const grown = new Uint8Array(out.length + 1);
      grown.set(out);
      out = grown;
    }
    out[len++] = cur & 0xff;
  }
  return out.subarray(0, len);
}

// Minimal GIF89a writer: global 256-colour palette, endless loop, one full frame per addFrame.
export class GifWriter {
  constructor(width, height, palette) {
    this.width = width;
    this.height = height;
    this.parts = [];
    this.bytes = 0;
    const head = [..."GIF89a"].map((c) => c.charCodeAt(0));
    head.push(width & 255, width >> 8, height & 255, height >> 8, 0xf7, 0, 0);
    this.push(Uint8Array.from(head));
    this.push(palette);
    // NETSCAPE2.0 application extension: loop forever
    this.push(Uint8Array.from([0x21, 0xff, 11, ...[..."NETSCAPE2.0"].map((c) => c.charCodeAt(0)), 3, 1, 0, 0, 0]));
  }
  push(a) {
    this.parts.push(a);
    this.bytes += a.length;
  }
  addFrame(indices, delayCs) {
    const { width: w, height: h } = this;
    const d = Math.max(0, Math.round(delayCs));
    this.push(Uint8Array.from([0x21, 0xf9, 4, 0, d & 255, d >> 8, 0, 0])); // graphic control
    this.push(Uint8Array.from([0x2c, 0, 0, 0, 0, w & 255, w >> 8, h & 255, h >> 8, 0, 8])); // image + min code size
    const data = lzwEncode(indices);
    const blocks = new Uint8Array(data.length + Math.ceil(data.length / 255) + 1);
    let o = 0;
    for (let p = 0; p < data.length; p += 255) {
      const n = Math.min(255, data.length - p);
      blocks[o++] = n;
      blocks.set(data.subarray(p, p + n), o);
      o += n;
    }
    blocks[o++] = 0;
    this.push(blocks.subarray(0, o));
  }
  finish() {
    this.push(Uint8Array.from([0x3b]));
    const out = new Uint8Array(this.bytes);
    let o = 0;
    for (const p of this.parts) {
      out.set(p, o);
      o += p.length;
    }
    return out;
  }
}

export const GIF_FPS = 20;
export const GIF_PACE = 1.5; // the GIF runs 1.5× faster than the live view (morph: GIF_SPEED 1.5)
export const GIF_MAX_FRAMES_PER_LEG = 240;
export const GIF_START_HOLD_CS = 60; // first frame (start image) shows for 0.6 s
export const GIF_END_HOLD_CS = 120; // last frame of a one-way GIF shows for 1.2 s

// Nearest-neighbour downsample of the WORLD×WORLD index buffer to size×size.
function downsample(world, frame, size) {
  for (let y = 0; y < size; y++) {
    const row = Math.floor(((y + 0.5) * WORLD) / size) * WORLD;
    for (let x = 0; x < size; x++) frame[y * size + x] = world[row + Math.floor(((x + 0.5) * WORLD) / size)];
  }
}

// Record a fresh run of the payload (the live run is not touched) as GIF bytes.
// One leg start → goal; loop adds the way back (A → B → A, or B → A → B when reversed), so the
// endless GIF repeat has no jump. Each leg ends when legDone() or after GIF_MAX_FRAMES_PER_LEG.
export async function recordGif(p, opts = {}, onProgress = () => {}) {
  if (opts.loop === "cycle" && p.colorsB) return recordCycleGif(p, opts, onProgress);
  const { size = 400, reversed = false, motion = "physics", pull = 1, cellSize = 1, traces = false, speed = 1 } = opts;
  const loop = opts.loop === true || opts.loop === "pingpong";
  const s = createMorph(p.n, p.colors, p.assignment, { reversed, seed: p.job || 1 });
  const { palette, index } = buildPalette(p.colors);
  const world = new Uint8Array(WORLD * WORLD);
  const frame = new Uint8Array(size * size);
  const gif = new GifWriter(size, size, palette);
  const draw = () => {
    if (traces) paintTraces(s, world, cellSize, index);
    else rasterize(s, world, cellSize, true, index, 0);
    downsample(world, frame, size);
  };
  if (traces) resetTraces(s);
  draw();
  gif.addFrame(frame, GIF_START_HOLD_CS);
  let frames = 1;
  let acc = 0;
  const perFrame = (60 / GIF_FPS) * GIF_PACE * Math.max(speed, 0.05);
  const legs = loop ? 2 : 1;
  for (let leg = 0; leg < legs; leg++) {
    if (leg === 1) setReversed(s, !s.reversed);
    for (let f = 0; f < GIF_MAX_FRAMES_PER_LEG; f++) {
      acc += perFrame;
      const k = Math.floor(acc);
      acc -= k;
      for (let i = 0; i < k; i++) step(s, motion, pull);
      draw();
      const last = legDone(s, motion, pull) || f === GIF_MAX_FRAMES_PER_LEG - 1;
      // the turn point of a loop and the end of a one-way GIF rest; the loop's end flows into frame 0
      const hold = last && (leg === 0 ? (loop ? GIF_START_HOLD_CS : GIF_END_HOLD_CS) : 0);
      gif.addFrame(frame, hold || 100 / GIF_FPS);
      frames++;
      if (frames % 4 === 0) {
        onProgress({ frames, leg, bytes: gif.bytes });
        await new Promise((r) => setTimeout(r, 0)); // keep the page responsive
      }
      if (last) break;
    }
  }
  const bytes = gif.finish();
  onProgress({ frames, leg: legs - 1, bytes: bytes.length, done: true });
  return { bytes, frames };
}

// The full cycle as an endless GIF: A, A → B′, B′ ⇢ B, B → A′, A′ ⇢ A, flowing into frame 0
// (B first when reversed). Palette: median cut over both images and their 50 % blends; fade
// frames map each cell's blended colour to the nearest entry.
export const GIF_ESTIMATE_HOLD_CS = 50; // the estimate rests 0.5 s before it fades
export async function recordCycleGif(p, opts = {}, onProgress = () => {}) {
  const { size = 400, reversed = false, motion = "physics", pull = 1, cellSize = 1, traces = false, speed = 1, fadeSeconds = 2 } = opts;
  const c = createCycle(p, { startB: reversed, seed: p.job || 1 });
  const count = p.n * p.n;
  const sample = new Uint8Array(count * 9);
  sample.set(p.colors, 0);
  sample.set(p.colorsB, count * 3);
  for (let i = 0; i < count * 3; i++) sample[count * 6 + i] = (p.colors[i] + p.colorsB[i]) >> 1;
  const { palette } = buildPalette(sample);
  const nearest = paletteIndexer(palette);
  const toIdx = (c32, out) => {
    for (let i = 0; i < c32.length; i++) out[i] = nearest(c32[i]);
    return out;
  };
  const idx = new Uint8Array(count);
  const world = new Uint8Array(WORLD * WORLD);
  const frame = new Uint8Array(size * size);
  const gif = new GifWriter(size, size, palette);
  const draw = () => {
    const sim = c[c.cur];
    toIdx(cycleColors(c), idx);
    if (traces) paintTraces(sim, world, cellSize, idx);
    else rasterize(sim, world, cellSize, true, idx, 0);
    downsample(world, frame, size);
  };
  let frames = 0;
  const add = async (delay) => {
    gif.addFrame(frame, delay);
    frames++;
    if (frames % 4 === 0) {
      onProgress({ frames, bytes: gif.bytes });
      await new Promise((r) => setTimeout(r, 0));
    }
  };
  if (traces) world.fill(0);
  draw();
  await add(GIF_START_HOLD_CS);
  let acc = 0;
  const perFrame = (60 / GIF_FPS) * GIF_PACE * Math.max(speed, 0.05);
  const advance = () => {
    acc += perFrame;
    const k = Math.floor(acc);
    acc -= k;
    for (let i = 0; i < k; i++) step(c[c.cur], motion, pull);
  };
  const fadeFrames = Math.max(2, Math.round((fadeSeconds * GIF_FPS) / GIF_PACE));
  for (let half = 0; half < 2; half++) {
    if (half === 1) switchLeg(c);
    // leg
    for (let f = 0; f < GIF_MAX_FRAMES_PER_LEG; f++) {
      advance();
      draw();
      const last = legDone(c[c.cur], motion, pull) || f === GIF_MAX_FRAMES_PER_LEG - 1;
      await add(last ? GIF_ESTIMATE_HOLD_CS : 100 / GIF_FPS);
      if (last) break;
    }
    // fade estimate ⇢ original; the second fade's last frame (= frame 0) is left out
    const n = half === 0 ? fadeFrames : fadeFrames - 1;
    for (let f = 1; f <= n; f++) {
      advance();
      c.mix = smoothstep(f / fadeFrames);
      draw();
      await add(half === 0 && f === fadeFrames ? GIF_START_HOLD_CS : 100 / GIF_FPS);
    }
    c.mix = 1;
  }
  const bytes = gif.finish();
  onProgress({ frames, bytes: bytes.length, done: true });
  return { bytes, frames };
}

// ---------------------------------------------------------------- video export (MP4 + music)
//
// Rendered offline, frame by frame at exactly VIDEO_FPS: frame f is time f / VIDEO_FPS, the
// music analysis for it uses the decoded track's samples up to that time, and the picture is
// the sim after that frame's steps. Video and audio timestamps both come from the frame /
// sample index, so they cannot drift apart however slowly the export runs.

export const VIDEO_FPS = 60; // = the live view's 60 frames per second, 1 frame = `speed` steps
export const VIDEO_SAMPLE_RATE = 48000;
export const VIDEO_KEY_EVERY = 2 * VIDEO_FPS;
export const VIDEO_MAX_SILENT_FRAMES = 10 * 60 * VIDEO_FPS;
// Muxing + encoder choice: mediabunny; its MP3 encoder (WebAssembly) makes sure every browser
// can write a sound track QuickTime plays (AAC needs a platform encoder: Chrome / Edge on macOS
// and Windows have one, Linux and Firefox don't, and Opus-in-MP4 is silent in QuickTime).
const MEDIABUNNY = "https://esm.sh/mediabunny@1.66.8";
const MP3_ENCODER = "https://esm.sh/@mediabunny/mp3-encoder@1.66.8?deps=mediabunny@1.66.8";
export const AUDIO_CODECS = ["aac", "mp3", "opus"]; // first one this browser can encode wins
export const VIDEO_CODECS = ["avc", "vp9", "av1"];
let mp3Registered = false;

// The AnalyserNode's getByteFrequencyData, per the Web Audio spec: last fftSize samples,
// Blackman window, FFT / N, magnitude, (smoothing 0), dB, mapped minDb..maxDb -> 0..255.
export function createAnalyser(fftSize = FFT_SIZE, minDb = MIN_DB, maxDb = MAX_DB) {
  const n = fftSize;
  const win = new Float64Array(n);
  for (let i = 0; i < n; i++) win[i] = 0.42 - 0.5 * Math.cos((2 * Math.PI * i) / n) + 0.08 * Math.cos((4 * Math.PI * i) / n);
  const rev = new Uint32Array(n);
  const bits = Math.log2(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
    rev[i] = r;
  }
  const cos = new Float64Array(n / 2);
  const sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / n);
    sin[i] = -Math.sin((2 * Math.PI * i) / n);
  }
  return { n, win, rev, cos, sin, minDb, maxDb, re: new Float64Array(n), im: new Float64Array(n), bytes: new Uint8Array(n / 2) };
}

// Bytes for the window of `mono` ending just before sample `end` (zeros before the start).
export function analyserFrame(a, mono, end) {
  const { n, win, rev, cos, sin, re, im } = a;
  for (let i = 0; i < n; i++) {
    const j = end - n + i;
    re[rev[i]] = (j >= 0 && j < mono.length ? mono[j] : 0) * win[i];
    im[rev[i]] = 0;
  }
  for (let size = 2; size <= n; size *= 2) {
    const half = size / 2;
    const stepT = n / size;
    for (let start = 0; start < n; start += size) {
      for (let k = 0; k < half; k++) {
        const wr = cos[k * stepT];
        const wi = sin[k * stepT];
        const i0 = start + k;
        const i1 = i0 + half;
        const tr = re[i1] * wr - im[i1] * wi;
        const ti = re[i1] * wi + im[i1] * wr;
        re[i1] = re[i0] - tr;
        im[i1] = im[i0] - ti;
        re[i0] += tr;
        im[i0] += ti;
      }
    }
  }
  const scale = 255 / (a.maxDb - a.minDb);
  for (let k = 0; k < n / 2; k++) {
    const mag = Math.hypot(re[k], im[k]) / n;
    const db = mag > 0 ? 20 * Math.log10(mag) : -Infinity;
    a.bytes[k] = Math.max(0, Math.min(255, Math.floor(scale * (db - a.minDb))));
  }
  return a.bytes;
}

// AudioBuffer-like {numberOfChannels, getChannelData} -> mono, like the analyser's down-mix.
export function mixdown(buffer) {
  const ch = buffer.numberOfChannels;
  const out = Float32Array.from(buffer.getChannelData(0));
  for (let c = 1; c < ch; c++) {
    const d = buffer.getChannelData(c);
    for (let i = 0; i < out.length; i++) out[i] += d[i];
  }
  if (ch > 1) for (let i = 0; i < out.length; i++) out[i] /= ch;
  return out;
}

// A fresh run in the given loop mode, on the side `reversed` picks (as restart does).
export function startState(p, { mode = "off", reversed = false } = {}) {
  if (mode === "cycle" && p.colorsB) {
    const cycle = createCycle(p, { startB: reversed, seed: p.job || 1 });
    return { sim: cycleSim(cycle), cycle, acc: 0, mode };
  }
  const sim = createMorph(p.n, p.colors, p.assignment, { reversed, seed: p.job || 1 });
  return { sim, cycle: null, acc: 0, mode: mode === "cycle" ? "pingpong" : mode };
}

// Without music the video is one period: one way + 1.2 s rest; A → B′ → A until it is back;
// the cycle until it is back on the image it started from.
export function silentDone(st, ev, o) {
  if (st.mode === "pingpong") return ev.flips >= 2;
  if (st.mode === "cycle") return ev.switches >= 2;
  if (ev.doneAt === null && legDone(st.sim, o.motion, o.pull)) ev.doneAt = ev.frame;
  return ev.doneAt !== null && ev.frame - ev.doneAt >= Math.round(1.2 * VIDEO_FPS);
}

function frameYield() {
  // a macrotask without setTimeout's 4 ms clamp, so the page (and the live view) can breathe
  return new Promise((r) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => r();
    ch.port2.postMessage(0);
  });
}

// p: decoded payload; o: { size, motion, pull, speed, mode, fadeSeconds, reversed, cellSize,
// traces, music: { quake: {on, db, band: [f0, f1], strength, radius}, arrow: {..., width} } };
// audioBuffer: decoded track at VIDEO_SAMPLE_RATE (or null: silent, one period).
// Returns { bytes, frames, seconds, video, audio, quakes, arrows }.
export async function exportMp4(p, o, audioBuffer, onProgress = () => {}, cancelled = () => false, libs = null) {
  if (typeof VideoEncoder === "undefined") throw new Error("this browser has no WebCodecs video encoder (use Chrome, Edge or Safari ≥ 16.4)");
  const MB = (libs && libs.mediabunny) || (await import(MEDIABUNNY));
  const size = o.size || 1024;
  const bitrate = size >= 1024 ? 10e6 : 4e6;
  const videoCodec = await MB.getFirstEncodableVideoCodec(VIDEO_CODECS, { width: size, height: size, bitrate });
  if (!videoCodec) throw new Error(`no video codec for ${size}×${size} in this browser`);
  const sr = audioBuffer ? audioBuffer.sampleRate : VIDEO_SAMPLE_RATE;
  const channels = audioBuffer ? Math.min(2, audioBuffer.numberOfChannels) : 0;
  let audioCodec = null;
  if (audioBuffer) {
    if (!mp3Registered) {
      const { registerMp3Encoder } = (libs && libs.mp3) || (await import(MP3_ENCODER));
      registerMp3Encoder();
      mp3Registered = true;
    }
    audioCodec = await MB.getFirstEncodableAudioCodec(AUDIO_CODECS, { numberOfChannels: channels, sampleRate: sr, bitrate: 192000 });
    if (!audioCodec) throw new Error("this browser can't encode the sound (no AAC, MP3 or Opus encoder)");
  }
  const target = new MB.BufferTarget();
  const output = new MB.Output({ format: new MB.Mp4OutputFormat({ fastStart: "in-memory" }), target });
  const vsrc = new MB.VideoSampleSource({ codec: videoCodec, bitrate, keyFrameInterval: VIDEO_KEY_EVERY / VIDEO_FPS, latencyMode: "quality" });
  output.addVideoTrack(vsrc, { frameRate: VIDEO_FPS });
  let asrc = null;
  if (audioCodec) {
    asrc = new MB.AudioSampleSource({ codec: audioCodec, bitrate: 192000 });
    output.addAudioTrack(asrc);
  }
  await output.start();
  let finished = false;
  try {
    // sound: the whole decoded track, timestamps from the sample index (seconds)
    if (asrc) {
      const chunk = 4800;
      const planes = Array.from({ length: channels }, (_, c) => audioBuffer.getChannelData(c));
      for (let i = 0; i < audioBuffer.length; i += chunk) {
        if (cancelled()) throw new Error("cancelled");
        const len = Math.min(chunk, audioBuffer.length - i);
        const data = new Float32Array(len * channels);
        for (let c = 0; c < channels; c++) data.set(planes[c].subarray(i, i + len), c * len);
        const sample = new MB.AudioSample({ data, format: "f32-planar", numberOfChannels: channels, sampleRate: sr, timestamp: i / sr });
        await asrc.add(sample);
        sample.close();
      }
      asrc.close();
    }
    // video
    const st = startState(p, { mode: o.mode, reversed: o.reversed });
    const anim = { speed: o.speed ?? 1, motion: o.motion || "physics", pull: o.pull ?? 1, mode: st.mode, fadeSteps: Math.round((o.fadeSeconds ?? 2) * 60) };
    const m = createMusicState();
    const cfg = {
      quake: { ...o.music?.quake, bins: audioBuffer && o.music?.quake ? bandBins(...o.music.quake.band, sr) : null },
      arrow: { ...o.music?.arrow, bins: audioBuffer && o.music?.arrow ? bandBins(...o.music.arrow.band, sr) : null },
    };
    const mono = audioBuffer ? mixdown(audioBuffer) : null;
    const analyser = audioBuffer ? createAnalyser() : null;
    const rand = mulberry32((p.job || 1) ^ 0x9e3779b9); // same file every time for the same settings
    const total = audioBuffer ? Math.ceil((audioBuffer.length / sr) * VIDEO_FPS) : VIDEO_MAX_SILENT_FRAMES;
    const world = new Uint32Array(WORLD * WORLD);
    const small = size === WORLD ? null : new Uint32Array(size * size);
    const ev = { frame: 0, flips: 0, switches: 0, doneAt: null };
    const t0 = performance.now();
    let f = 0;
    for (; f < total; f++) {
      if (cancelled()) throw new Error("cancelled");
      ev.frame = f;
      if (mono) {
        const end = Math.round((f / VIDEO_FPS) * sr);
        musicFrame(m, analyserFrame(analyser, mono, end), 1 / VIDEO_FPS, cfg, st.sim, rand, true);
      }
      if (f > 0) {
        const before = st.cycle ? st.cycle.cur : null;
        const { flipped } = advanceFrame(st, anim, rand);
        if (flipped) ev.flips++;
        if (st.cycle && st.cycle.cur !== before) ev.switches++;
      }
      if (!mono && f > 0 && silentDone(st, ev, anim)) break;
      const colors = st.cycle ? cycleColors(st.cycle) : st.sim.colors32;
      if (o.traces) {
        if (f === 0) world.fill(BG32);
        paintTraces(st.sim, world, o.cellSize ?? 1, colors);
      } else rasterize(st.sim, world, o.cellSize ?? 1, true, colors);
      let pixels = world;
      if (small) {
        // box filter down to size × size
        const r = WORLD / size;
        for (let y = 0; y < size; y++) {
          for (let x = 0; x < size; x++) {
            let R = 0, G = 0, B = 0, cnt = 0;
            for (let yy = Math.floor(y * r); yy < Math.floor((y + 1) * r); yy++) {
              for (let xx = Math.floor(x * r); xx < Math.floor((x + 1) * r); xx++) {
                const v = world[yy * WORLD + xx];
                R += v & 255;
                G += (v >>> 8) & 255;
                B += (v >>> 16) & 255;
                cnt++;
              }
            }
            small[y * size + x] = ((255 << 24) | (Math.round(B / cnt) << 16) | (Math.round(G / cnt) << 8) | Math.round(R / cnt)) >>> 0;
          }
        }
        pixels = small;
      }
      // VideoFrame copies the pixels, so the buffers can be reused for the next frame
      const vf = new VideoFrame(new Uint8Array(pixels.buffer), {
        format: "RGBX", codedWidth: size, codedHeight: size,
        timestamp: Math.round((f * 1e6) / VIDEO_FPS), duration: Math.round(1e6 / VIDEO_FPS),
      });
      const sample = new MB.VideoSample(vf); // takes over vf
      await vsrc.add(sample, { keyFrame: f % VIDEO_KEY_EVERY === 0 }); // waits while the encoder is busy
      sample.close();
      if (f % 2 === 0) await frameYield();
      if (f % 30 === 0) onProgress({ frame: f, total: mono ? total : null, elapsed: (performance.now() - t0) / 1000 });
    }
    vsrc.close();
    await output.finalize();
    finished = true;
    const bytes = new Uint8Array(target.buffer);
    onProgress({ frame: f, total: f, elapsed: (performance.now() - t0) / 1000, done: true });
    return { bytes, frames: f, seconds: f / VIDEO_FPS, video: videoCodec, audio: audioCodec, quakes: m.quake.count, arrows: m.arrow.count };
  } finally {
    if (!finished) await output.cancel().catch(() => {});
  }
}

// ---------------------------------------------------------------- exports in a background thread
//
// The same file runs as a module worker (new Worker(import.meta.url)): there it only answers
// export requests, so recording a GIF / rendering an MP4 does not take frames from the live
// view. Where a worker can't start (no import.meta.url, blocked), the export runs on the page.

const IN_WORKER = typeof WorkerGlobalScope !== "undefined" && typeof self !== "undefined" && self instanceof WorkerGlobalScope;
if (IN_WORKER) {
  let cancel = false;
  self.onmessage = async (e) => {
    const msg = e.data;
    if (msg.type === "cancel") {
      cancel = true;
      return;
    }
    cancel = false;
    const progress = (pr) => self.postMessage({ type: "progress", pr });
    try {
      let r;
      if (msg.type === "mp4") {
        const a = msg.audio;
        const buffer = a
          ? { numberOfChannels: a.channels.length, sampleRate: a.sampleRate, length: a.channels[0].length, getChannelData: (c) => a.channels[c] }
          : null;
        r = await exportMp4(msg.p, msg.o, buffer, progress, () => cancel);
      } else r = await recordGif(msg.p, msg.o, progress);
      self.postMessage({ type: "done", r }, [r.bytes.buffer]);
    } catch (err) {
      self.postMessage({ type: "error", message: String((err && err.message) || err) });
    }
  };
}

// A worker must come from the page's origin. Hosted elsewhere (molab loads widget.js from GitHub
// Pages), start a same-origin blob worker that imports this file (allowed via CORS).
let blobWorkerUrl = null;
function workerUrl() {
  const here = new URL(import.meta.url);
  if (!/^https?:$/.test(here.protocol) || here.origin === globalThis.location.origin) return import.meta.url;
  if (!blobWorkerUrl) {
    const code = `import ${JSON.stringify(import.meta.url)};`;
    blobWorkerUrl = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
  }
  return blobWorkerUrl;
}

// Run {type: "mp4" | "gif", ...} in a worker. Resolves with the result; rejects with
// Error("no-worker") if the worker can't start (the caller then runs it here).
function runInWorker(msg, transfer, onProgress, job) {
  return new Promise((resolve, reject) => {
    let w;
    try {
      if (typeof Worker === "undefined" || !import.meta.url) throw new Error("no-worker");
      w = new Worker(workerUrl(), { type: "module" });
    } catch {
      reject(new Error("no-worker"));
      return;
    }
    let started = false;
    job.cancelWorker = () => w.postMessage({ type: "cancel" });
    const end = () => {
      job.cancelWorker = null;
      w.terminate();
    };
    w.onmessage = (e) => {
      started = true;
      const m = e.data;
      if (m.type === "progress") onProgress(m.pr);
      else if (m.type === "done") {
        end();
        resolve(m.r);
      } else if (m.type === "error") {
        end();
        reject(new Error(m.message));
      }
    };
    w.onerror = (e) => {
      end();
      if (!started) reject(new Error("no-worker"));
      else reject(new Error(e.message || "worker failed"));
      e.preventDefault?.();
    };
    w.postMessage(msg, transfer);
  });
}

// ---------------------------------------------------------------- one frame (live and video export)

export const MAX_STEPS_PER_FRAME = 16;

export function createMusicState() {
  const band = () => ({ follower: createFollower(), gate: createGate(), level: 0, count: 0, below: 0, flash: 0 });
  return { quake: band(), arrow: band() };
}

// Music for one frame: per band envelope + kick, gated by the dB threshold; with spawn, kicks
// start quakes / arrows in sim (positions from rand). freq = analyser bytes or null (paused).
// cfg[band] = { on, db, bins, strength, radius | width }. m[band] may carry more (UI) fields.
export function musicFrame(m, freq, dt, cfg, sim, rand = Math.random, spawn = true) {
  const kicks = {};
  for (const name of ["quake", "arrow"]) {
    const b = m[name];
    const c = cfg[name];
    const fl = follow(b.follower, freq && c.bins ? bandLevel(freq, c.bins) : null, dt);
    b.level = fl.level;
    const peak = freq && c.bins ? bandPeak(freq, c.bins) : 0;
    const g = gateStep(b.gate, fl.kick, peak, c.db ?? MIN_DB, dt);
    if (g === "below" && c.on) b.below++;
    kicks[name] = g === "fire" && c.on;
    b.flash = kicks[name] ? 1 : b.flash * Math.exp(-dt / 0.15);
  }
  if (spawn && sim) {
    if (kicks.quake) {
      // a quake at a random spot; a louder band -> stronger
      const strength = (cfg.quake.strength ?? 1) * (0.6 + 0.4 * m.quake.level);
      if (strength > 0) {
        spawnQuake(sim, rand() * WORLD, rand() * WORLD, (cfg.quake.radius ?? 0.15) * WORLD, strength);
        m.quake.count++;
      }
    }
    if (kicks.arrow) {
      // an arrow from a random edge, slightly tilted, random sine phase
      const ok = spawnArrow(sim, {
        side: Math.floor(rand() * 4),
        along: 0.1 + 0.8 * rand(),
        tilt: (rand() - 0.5) * 0.6,
        phase: rand() * 2 * Math.PI,
        r: (cfg.arrow.width ?? 0.06) * WORLD,
        strength: (cfg.arrow.strength ?? 1) * (0.6 + 0.4 * m.arrow.level),
      });
      if (ok) m.arrow.count++;
    }
  }
  return kicks;
}

// Advance one frame: `speed` sim steps (fractions accumulate), music pushes before every step,
// the loop / cycle logic after. st = { sim, cycle, acc }; o = { speed, motion, pull, mode, fadeSteps }.
// Returns { steps, flipped }.
export function advanceFrame(st, o, rand = Math.random) {
  st.acc += Math.max(0, o.speed);
  const whole = Math.floor(st.acc + 1e-9); // 1e-9: 60 × (1/60 s) must give exactly 1 step
  const k = Math.min(MAX_STEPS_PER_FRAME, whole);
  st.acc = Math.max(0, st.acc - whole);
  for (let i = 0; i < k; i++) {
    applyQuakes(st.sim, o.motion, rand);
    applyArrows(st.sim, o.motion, o.pull);
    if (o.mode === "cycle") {
      cycleStep(st.cycle, o.motion, o.pull, o.fadeSteps);
      st.sim = cycleSim(st.cycle); // the other morph after a hand-over
    } else step(st.sim, o.motion, o.pull);
  }
  const flipped = k > 0 && o.mode === "pingpong" ? advanceLoop(st.sim, o.motion, o.pull) : false;
  return { steps: k, flipped };
}

// ---------------------------------------------------------------- render

// Per-model run state, so a re-mounted view continues instead of restarting or stacking loops.
const runs = new WeakMap();

function button(label, title) {
  const b = document.createElement("button");
  b.className = "morph-btn";
  b.textContent = label;
  b.title = title;
  return b;
}

function render({ model, el }) {
  let run = runs.get(model);
  if (!run) {
    run = { sim: null, cycle: null, job: null, acc: 0, payload: null };
    runs.set(model, run);
  }

  const root = document.createElement("div");
  root.className = "morph-root";
  const canvas = document.createElement("canvas");
  canvas.className = "morph-canvas";
  canvas.width = WORLD;
  canvas.height = WORLD;
  const info = document.createElement("div");
  info.className = "morph-info";
  // toolbar: GIF export, music file; below it the spectrum (once music is loaded)
  const bar = document.createElement("div");
  bar.className = "morph-bar";
  const gifBtn = button("save gif", "record the transition as a GIF (fresh run with the current settings)");
  const gifStatus = document.createElement("span");
  gifStatus.className = "morph-info";
  const musicBtn = button("♫ music", "load an audio file (mp3 / wav / …): kicks in its bands trigger quakes and arrows");
  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.accept = "audio/*";
  fileInput.style.display = "none";
  const player = document.createElement("audio");
  player.controls = true;
  player.className = "morph-audio";
  player.style.display = "none";
  // per band: traits ([from, to] Hz, on, dB threshold), auto-range follower, counters
  const bands = {
    quake: { name: "quake", trait: "quake_band", on: "quake_on", db: "quake_db", fallback: QUAKE_BAND },
    arrow: { name: "arrow", trait: "arrow_band", on: "arrow_on", db: "arrow_db", fallback: ARROW_BAND },
  };
  for (const b of Object.values(bands)) Object.assign(b, { follower: createFollower(), gate: createGate(), bins: null, level: 0, count: 0, below: 0, flash: 0, used: "" });
  const mp4Btn = button("save mp4", "render a video with the music from start to end (offline, so it stays in sync): quakes and arrows included");
  for (const c of [gifBtn, mp4Btn, gifStatus, musicBtn, fileInput, player]) bar.appendChild(c);
  // spectrum: canvas + readout (hovered / loudest frequency) + one legend line per band
  const spec = document.createElement("div");
  spec.className = "morph-spec";
  spec.style.display = "none";
  const specCanvas = document.createElement("canvas");
  specCanvas.className = "morph-spec-canvas";
  specCanvas.width = SPEC_W;
  specCanvas.height = SPEC_H;
  const readout = document.createElement("div");
  readout.className = "morph-info morph-spec-readout";
  const legend = document.createElement("div");
  legend.className = "morph-info morph-spec-legend";
  for (const c of [specCanvas, readout, legend]) spec.appendChild(c);
  root.appendChild(canvas);
  root.appendChild(info);
  root.appendChild(bar);
  root.appendChild(spec);
  el.appendChild(root);

  const ctx = canvas.getContext("2d");
  const image = ctx.createImageData(WORLD, WORLD);
  const buf = new Uint32Array(image.data.buffer);
  let dirty = true;
  let raf = 0;

  function loadPayload() {
    const p = decodePayload(model.get("payload"));
    run.payload = p;
    if (!p) {
      run.sim = null;
      run.cycle = null;
      run.job = null;
    } else if (!run.sim || run.job !== p.job) {
      run.cycle = p.colorsB ? createCycle(p, { seed: p.job }) : null;
      run.sim = run.cycle ? run.cycle.ab : createMorph(p.n, p.colors, p.assignment, { seed: p.job });
      run.job = p.job;
      run.acc = 0;
      setupMode(true);
    }
    dirty = true;
  }

  // loop: "off" | "pingpong" | "cycle" (true = pingpong); cycle needs both images in the payload
  const loopMode = () => {
    const v = model.get("loop");
    const m = v === true ? "pingpong" : v === "pingpong" || v === "cycle" ? v : "off";
    return m === "cycle" && !run.cycle ? "pingpong" : m;
  };
  // Put the run into the current loop mode. fresh: start over on the side the reverse switch
  // picks. Otherwise keep going where that is seamless (A's cells heading for B′ can carry on
  // into a cycle and back), else start over.
  function setupMode(fresh = false) {
    const c = run.cycle;
    const reverse = !!model.get("reverse");
    if (loopMode() === "cycle") {
      const seamless = !fresh && run.sim === c.ab && !c.ab.reversed && !reverse;
      if (seamless) Object.assign(c, { cur: "ab", phase: "leg", t: 0, mix: 0 });
      else restartCycle(c, reverse);
      run.sim = cycleSim(c);
    } else {
      const s = c ? c.ab : run.sim;
      if (c) c.mix = 0;
      if (fresh || run.sim !== s) {
        s.reversed = reverse;
        restart(s);
      }
      run.sim = s;
    }
    clearTraces();
  }

  // Traces start from a clean canvas whenever the run starts over or the toggle is switched on.
  let tracesFresh = true;
  function clearTraces() {
    tracesFresh = true;
    dirty = true;
  }

  // ---- audio (never leaves the browser): <audio> -> analyser + speakers
  const audio = { ctx: null, src: null, analyser: null, freq: null, url: null, name: "", error: "" };
  const bandHz = (b) => {
    const v = model.get(b.trait);
    return Array.isArray(v) && v.length === 2 ? [Math.min(v[0], v[1]), Math.max(v[0], v[1])] : b.fallback;
  };
  // (Re)compute a band's FFT bins and start its auto-range afresh (new file or new Hz range).
  const setBand = (name) => {
    const b = bands[name];
    const [f0, f1] = bandHz(b);
    b.bins = audio.ctx ? bandBins(f0, f1, audio.ctx.sampleRate) : null;
    b.follower = createFollower();
    b.gate = createGate();
    const hz = audio.ctx ? audio.ctx.sampleRate / FFT_SIZE : null;
    b.used = b.bins && hz ? `bins ${b.bins[0]}–${b.bins[1]} = ${Math.round((b.bins[0] - 0.5) * hz)}–${Math.round((b.bins[1] + 0.5) * hz)} Hz` : "";
  };
  setBand("quake");
  setBand("arrow");
  const onMusicClick = () => {
    // create / resume the AudioContext inside the click: browsers only allow it from a gesture
    const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!audio.ctx && AC) audio.ctx = new AC();
    audio.ctx?.resume?.();
    fileInput.click();
  };
  const onFile = () => {
    const f = fileInput.files && fileInput.files[0];
    if (!f) return;
    if (audio.url) URL.revokeObjectURL(audio.url);
    audio.url = URL.createObjectURL(f);
    audio.name = f.name;
    audio.file = f;
    audio.error = "";
    for (const b of Object.values(bands)) b.count = b.below = 0;
    player.src = audio.url;
    player.style.display = "";
    spec.style.display = "";
    if (audio.ctx && !audio.src) {
      audio.src = audio.ctx.createMediaElementSource(player); // once per element
      audio.analyser = audio.ctx.createAnalyser();
      audio.analyser.fftSize = FFT_SIZE;
      audio.analyser.smoothingTimeConstant = 0;
      audio.analyser.minDecibels = -90;
      audio.analyser.maxDecibels = -20;
      audio.src.connect(audio.analyser);
      audio.src.connect(audio.ctx.destination);
      audio.freq = new Uint8Array(audio.analyser.frequencyBinCount);
      audio.disp = new Float32Array(audio.analyser.frequencyBinCount); // what the spectrum shows
    }
    setBand("quake");
    setBand("arrow");
    const pr = player.play();
    if (pr && pr.catch) pr.catch(() => {}); // no gesture left: the user presses play
    dirty = true;
  };
  const onPlayerPlay = () => {
    audio.ctx?.resume?.();
  };
  const onPlayerError = () => {
    audio.error = `can't play ${audio.name} in this browser`;
    dirty = true;
  };
  // hover over the spectrum: Hz + level under the mouse
  let hover = null;
  const onSpecMove = (e) => {
    const r = specCanvas.getBoundingClientRect?.();
    hover = r && r.width > 0 ? Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) : null;
  };
  const onSpecLeave = () => {
    hover = null;
  };
  specCanvas.addEventListener("mousemove", onSpecMove);
  specCanvas.addEventListener("mouseleave", onSpecLeave);
  const specCtx = specCanvas.getContext("2d");

  musicBtn.addEventListener("click", onMusicClick);
  fileInput.addEventListener("change", onFile);
  player.addEventListener("play", onPlayerPlay);
  player.addEventListener("error", onPlayerError);

  // ---- GIF export
  let recording = false;
  const onGif = async () => {
    if (recording || exporting || !run.payload) return;
    recording = true;
    gifBtn.disabled = true;
    const opts = {
      size: model.get("gif_size") || 400,
      reversed: !!model.get("reverse"),
      loop: loopMode(),
      fadeSeconds: model.get("fade") ?? 2,
      motion: model.get("motion"),
      pull: model.get("pull"),
      cellSize: model.get("cell_size"),
      traces: !!model.get("traces"),
      speed: model.get("speed"),
    };
    try {
      const progress = (pr) => {
        gifStatus.textContent = `recording… ${pr.frames} frames, ${(pr.bytes / 1e6).toFixed(1)} MB`;
      };
      let res;
      try {
        res = await runInWorker({ type: "gif", p: run.payload, o: opts }, [], progress, {});
      } catch (e) {
        if (e.message !== "no-worker") throw e;
        res = await recordGif(run.payload, opts, progress); // no worker here: on the page
      }
      const { bytes, frames } = res;
      const side = opts.reversed ? "BA" : "AB";
      const name =
        opts.loop === "cycle"
          ? `morph-N${run.payload.n}-cycle-${side}.gif`
          : `morph-N${run.payload.n}-${side}${opts.loop === "pingpong" ? (opts.reversed ? "B" : "A") : ""}.gif`;
      const url = URL.createObjectURL(new Blob([bytes], { type: "image/gif" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      gifStatus.textContent = `saved ${name}: ${frames} frames, ${(bytes.length / 1e6).toFixed(1)} MB`;
    } catch (e) {
      gifStatus.textContent = `gif failed: ${e && e.message ? e.message : e}`;
    } finally {
      recording = false;
      gifBtn.disabled = false;
    }
  };
  gifBtn.addEventListener("click", onGif);

  // ---- MP4 export: decode the track at 48 kHz, render every frame offline, mux with the music
  let exporting = null;
  const fmtTime = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;
  async function decodeTrack(file) {
    if (audio.decoded && audio.decoded.file === file) return audio.decoded.buffer;
    const off = new OfflineAudioContext(2, 1, VIDEO_SAMPLE_RATE); // decodeAudioData resamples to 48 kHz
    const buffer = await off.decodeAudioData(await file.arrayBuffer());
    audio.decoded = { file, buffer };
    return buffer;
  }
  const onMp4 = async () => {
    if (exporting) {
      exporting.cancel = true;
      exporting.cancelWorker?.();
      return;
    }
    if (!run.payload || recording) return;
    const job = (exporting = { cancel: false });
    mp4Btn.textContent = "cancel mp4";
    gifBtn.disabled = true;
    const mode = loopMode();
    const reversed = !!model.get("reverse");
    try {
      let buffer = null;
      if (audio.file) {
        gifStatus.textContent = "mp4: decoding the music…";
        buffer = await decodeTrack(audio.file);
      }
      const band = (b) => bandHz(bands[b]);
      const mc = musicCfg();
      const o = {
        size: model.get("mp4_size") || 1024,
        ...animCfg(),
        mode,
        fadeSeconds: model.get("fade") ?? 2,
        reversed,
        cellSize: model.get("cell_size"),
        traces: !!model.get("traces"),
        music: { quake: { ...mc.quake, band: band("quake") }, arrow: { ...mc.arrow, band: band("arrow") } },
      };
      const t0 = performance.now();
      const progress = (pr) => {
        const secs = pr.frame / VIDEO_FPS;
        const rate = pr.elapsed > 0 ? secs / pr.elapsed : 0;
        gifStatus.textContent = pr.total
          ? `mp4: ${pr.frame} / ${pr.total} frames (${Math.round((100 * pr.frame) / pr.total)} %) · ${fmtTime(secs)} of ${fmtTime(pr.total / VIDEO_FPS)} · ${rate.toFixed(1)}× real time`
          : `mp4: frame ${pr.frame} (no music: one ${mode === "off" ? "leg" : "loop"})`;
      };
      let r;
      let where = "background thread";
      try {
        // the worker gets copies of the channels (the decoded buffer stays cached here)
        const audioMsg = buffer
          ? { sampleRate: buffer.sampleRate, channels: Array.from({ length: Math.min(2, buffer.numberOfChannels) }, (_, c) => buffer.getChannelData(c).slice()) }
          : null;
        r = await runInWorker({ type: "mp4", p: run.payload, o, audio: audioMsg }, audioMsg ? audioMsg.channels.map((c) => c.buffer) : [], progress, job);
      } catch (e) {
        if (e.message !== "no-worker") throw e;
        where = "on the page";
        r = await exportMp4(run.payload, o, buffer, progress, () => job.cancel);
      }
      const side = reversed ? "BA" : "AB";
      const name = `morph-N${run.payload.n}-${mode === "off" ? "" : `${mode}-`}${side}.mp4`;
      const url = URL.createObjectURL(new Blob([r.bytes], { type: "video/mp4" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      const names = { avc: "H.264", vp9: "VP9", av1: "AV1", aac: "AAC", mp3: "MP3", opus: "Opus" };
      const codecs = `${names[r.video] || r.video} + ${r.audio ? `${names[r.audio] || r.audio} sound` : "no sound (no music loaded)"}`;
      const warn = r.video === "avc" && r.audio !== "opus" ? "" : " (QuickTime can't play this codec; VLC / Chrome can)";
      const q = o.music.quake;
      const ar = o.music.arrow;
      const used = buffer
        ? ` Settings used: ${o.motion}, pull ${o.pull}, ${o.speed} steps / frame, loop ${mode}; ` +
          (q.on ? `quakes ${fmtHz(q.band[0])}–${fmtHz(q.band[1])} ≥ ${fmtDb(q.db)}, strength ${q.strength}, radius ${q.radius}` : "quakes off") +
          "; " +
          (ar.on ? `arrows ${fmtHz(ar.band[0])}–${fmtHz(ar.band[1])} ≥ ${fmtDb(ar.db)}, strength ${ar.strength}, width ${ar.width}` : "arrows off") +
          "."
        : "";
      gifStatus.textContent =
        `saved ${name}: ${fmtTime(r.seconds)}, ${r.frames} frames, ${codecs}, ${(r.bytes.length / 1e6).toFixed(1)} MB, ` +
        `${r.quakes} quakes, ${r.arrows} arrows, took ${fmtTime((performance.now() - t0) / 1000)} (${where})${warn}.${used}`;
    } catch (e) {
      gifStatus.textContent = e && e.message === "cancelled" ? "mp4 cancelled" : `mp4 failed: ${e && e.message ? e.message : e}`;
    } finally {
      exporting = null;
      mp4Btn.textContent = "save mp4";
      gifBtn.disabled = false;
    }
  };
  mp4Btn.addEventListener("click", onMp4);

  const handlers = {
    "change:payload": loadPayload,
    "change:reverse": () => {
      // in the cycle, reverse picks the image it starts from: start over there
      if (run.sim && loopMode() === "cycle") setupMode(true);
      else if (run.sim) setReversed(run.sim, model.get("reverse"));
      dirty = true;
    },
    "change:restart_token": () => {
      if (run.sim) setupMode(true); // (a loop may have flipped the direction: back to the switch's)
      clearTraces();
    },
    "change:loop": () => { if (run.sim) setupMode(false); dirty = true; },
    "change:traces": () => clearTraces(),
    "change:motion": () => { if (run.sim) beginLeg(run.sim); dirty = true; },
    "change:cell_size": () => { dirty = true; },
    "change:playing": () => { if (!model.get("playing") && !player.paused) player.pause(); },
    "change:quake_band": () => setBand("quake"),
    "change:arrow_band": () => setBand("arrow"),
    // switching an effect off also ends the ones in flight
    "change:quake_on": () => { if (run.sim && !model.get("quake_on")) run.sim.quakes = []; },
    "change:arrow_on": () => { if (run.sim && !model.get("arrow_on")) run.sim.arrows = []; },
  };
  for (const [ev, fn] of Object.entries(handlers)) model.on(ev, fn);
  loadPayload();

  // spectrum: peak hold per bin (fast up, ~0.25 s down) so it stays readable at 60 fps
  function drawSpec(live, dt) {
    const decay = Math.exp(-dt / 0.25);
    for (let k = 0; k < audio.disp.length; k++) {
      const v = live ? audio.freq[k] : 0;
      audio.disp[k] = v > audio.disp[k] * decay ? v : audio.disp[k] * decay;
    }
    const hzPerBin = audio.ctx.sampleRate / FFT_SIZE;
    const list = Object.values(bands).map((b) => {
      const [f0, f1] = bandHz(b);
      return { name: b.name, f0, f1, db: model.get(b.db) ?? MIN_DB, on: model.get(b.on) !== false, flash: b.flash };
    });
    if (specCtx) drawSpectrum(specCtx, { disp: audio.disp, hzPerBin, bands: list, hover });
    let f;
    let v;
    let what;
    if (hover !== null) {
      f = posToHz(hover);
      v = levelAt(audio.disp, hzPerBin, f);
      what = "at mouse";
    } else {
      // loudest bin from 10 Hz to 10 kHz
      const top = Math.min(audio.disp.length - 1, Math.floor(HZ_MAX / hzPerBin));
      let best = 1;
      for (let k = 1; k <= top; k++) if (audio.disp[k] > audio.disp[best]) best = k;
      f = best * hzPerBin;
      v = audio.disp[best];
      what = "loudest";
    }
    readout.textContent = `${what}: ${fmtHz(f)} · ${v > 0 ? fmtDb(byteToDb(v)) : `≤ ${fmtDb(MIN_DB)}`} · velocity ${byteToVelocity(v)}`;
    legend.textContent = list
      .map((b, i) => {
        const st = Object.values(bands)[i];
        if (!b.on) return `${b.name}s off`;
        return `${b.name}s ${fmtHz(b.f0)}–${fmtHz(b.f1)} (${st.used}) ≥ ${fmtDb(b.db)}: ${st.count} fired, ${st.below} below threshold`;
      })
      .join("\n");
  }

  // the model's settings as plain objects (shared with the video export)
  const musicCfg = () => ({
    quake: { on: model.get("quake_on") !== false, db: model.get("quake_db") ?? MIN_DB, bins: bands.quake.bins, strength: model.get("quake_strength") ?? 1, radius: model.get("quake_radius") ?? 0.15 },
    arrow: { on: model.get("arrow_on") !== false, db: model.get("arrow_db") ?? MIN_DB, bins: bands.arrow.bins, strength: model.get("arrow_strength") ?? 1, width: model.get("arrow_width") ?? 0.06 },
  });
  const animCfg = () => ({
    speed: model.get("speed"),
    motion: model.get("motion"),
    pull: model.get("pull"),
    mode: loopMode(),
    fadeSteps: Math.round((model.get("fade") ?? 2) * 60),
  });

  let lastT = null;
  function frame(t) {
    raf = requestAnimationFrame(frame);
    const dt = lastT === null || t === undefined ? 1 / 60 : Math.min(0.1, Math.max(0, (t - lastT) / 1000));
    lastT = t ?? null;
    let s = run.sim;
    // music: each band -> envelope + kicks; a kick counts only if the band's loudest bin reaches
    // the dB threshold and the effect is on (runs while the sim is paused, so the spectrum moves);
    // spawns only while the animation plays
    const live = !!(audio.analyser && !player.paused);
    if (live) audio.analyser.getByteFrequencyData(audio.freq);
    musicFrame(bands, live ? audio.freq : null, dt, musicCfg(), s, Math.random, !!model.get("playing"));
    if (audio.disp) drawSpec(live, dt);
    if (!s) {
      if (dirty) {
        buf.fill((255 << 24) | (BG[2] << 16) | (BG[1] << 8) | BG[0]);
        ctx.putImageData(image, 0, 0);
        info.textContent = "no assignment yet: press compute";
        dirty = false;
      }
      return;
    }
    const motion = model.get("motion");
    if (model.get("playing")) {
      // time-based: `speed` steps per 1/60 s whatever the screen's refresh rate (a 120 Hz
      // display used to run twice as fast as 60 Hz, and as the 60 fps video)
      const cfg = animCfg();
      cfg.speed *= dt * 60;
      const { steps } = advanceFrame(run, cfg);
      s = run.sim;
      if (steps > 0) dirty = true;
    }
    if (!dirty) return;
    const cycling = loopMode() === "cycle";
    const colorsNow = cycling ? cycleColors(run.cycle) : s.colors32;
    if (model.get("traces")) {
      if (tracesFresh) {
        buf.fill(BG32);
        resetTraces(s);
        tracesFresh = false;
      }
      paintTraces(s, buf, model.get("cell_size"), colorsNow);
    } else {
      rasterize(s, buf, model.get("cell_size"), true, colorsNow);
      tracesFresh = true;
    }
    ctx.putImageData(image, 0, 0);
    const d = goalDistance(s);
    const where = cycling
      ? cycleLabel(run.cycle) + (run.cycle.inverse ? " (B → A = inverse of A → B)" : "")
      : s.reversed ? "target → source" : "source → target";
    let text = `${motion} · N ${s.n} · step ${s.steps} · ${where} · off-target max ${d.max.toFixed(2)} / mean ${d.mean.toFixed(3)} cells`;
    if (loopMode() === "pingpong") text += " · loop";
    if (audio.error) text += ` · ${audio.error}`;
    else if (audio.name) text += ` · ♫ quakes ${bands.quake.count} · arrows ${bands.arrow.count}`;
    info.textContent = text;
    dirty = false;
  }
  raf = requestAnimationFrame(frame);

  return () => {
    cancelAnimationFrame(raf);
    for (const [ev, fn] of Object.entries(handlers)) model.off(ev, fn);
    musicBtn.removeEventListener("click", onMusicClick);
    specCanvas.removeEventListener("mousemove", onSpecMove);
    specCanvas.removeEventListener("mouseleave", onSpecLeave);
    fileInput.removeEventListener("change", onFile);
    player.removeEventListener("play", onPlayerPlay);
    player.removeEventListener("error", onPlayerError);
    gifBtn.removeEventListener("click", onGif);
    mp4Btn.removeEventListener("click", onMp4);
    if (exporting) {
      exporting.cancel = true;
      exporting.cancelWorker?.();
    }
    if (!player.paused) player.pause(); // an orphaned <audio> would keep playing with no UI
    if (audio.url) URL.revokeObjectURL(audio.url);
    audio.ctx?.close?.();
    root.remove();
  };
}

export default { render };
