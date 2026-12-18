// Video export parts that run without a browser: offline analyser, down-mix, frame logic,
// silent length. (The full export with WebCodecs + muxer is checked in Chromium, decoded with PyAV.)
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  advanceFrame, analyserFrame, bandBins, byteToDb, createAnalyser, createMusicState, EASE_STEPS, LOOP_HOLD_STEPS,
  mixdown, musicFrame, mulberry32, silentDone, startState, VIDEO_FPS, CYCLE_HOLD_ESTIMATE, CYCLE_HOLD_ORIGINAL,
} from "../widget.js";
import { randomColors, randomPerm } from "./helpers.mjs";

const SR = 48000;
const sine = (f, amp, secs) => Float32Array.from({ length: Math.round(secs * SR) }, (_, i) => amp * Math.sin((2 * Math.PI * f * i) / SR));

test("offline analyser: a tone lands in its bin at the spec's level; silence is 0; window ends at `end`", () => {
  const a = createAnalyser();
  const hz = SR / 2048;
  // 1 kHz at amplitude 0.01: Blackman-windowed peak |X|/N ≈ 0.42·A/2 -> 20·log10(0.0021) = −53.6 dB
  const x = sine(1000, 0.01, 1);
  const b = analyserFrame(a, x, SR / 2);
  let peak = 0;
  for (let k = 1; k < 1024; k++) if (b[k] > b[peak]) peak = k;
  assert.ok(Math.abs(peak * hz - 1000) <= hz, `peak at ${(peak * hz).toFixed(0)} Hz`);
  // the tone sits between bins (1000 / 23.44 = 42.67), so the peak bin reads a bit below −53.6
  const db = byteToDb(b[peak]);
  console.log(`1 kHz, A = 0.01: peak bin ${peak} (${(peak * hz).toFixed(0)} Hz) at ${db.toFixed(1)} dB (on-bin theory −53.6)`);
  assert.ok(db > -58 && db < -52, `${db}`);
  assert.ok(b[200] === 0, "far from the tone: below −90 dB");
  // on-bin tone: exact theory
  const onBin = sine(43 * hz, 0.01, 1);
  const db2 = byteToDb(analyserFrame(a, onBin, SR / 2)[43]);
  assert.ok(Math.abs(db2 - -53.6) < 0.3, `on-bin ${db2.toFixed(2)} dB`);
  assert.equal(Math.max(...analyserFrame(a, new Float32Array(SR), SR / 2)), 0);
  // the window is the 2048 samples before `end`: a tone that starts at sample 10000
  const late = new Float32Array(SR);
  late.set(sine(100, 0.5, 0.5), 10000);
  assert.equal(Math.max(...analyserFrame(a, late, 10000)), 0, "nothing before the start");
  assert.ok(analyserFrame(a, late, 10000 + 2048)[4] > 200, "all there one window later");
});

test("mixdown = mean of the channels (the analyser's down-mix)", () => {
  const L = Float32Array.of(1, 0, -1);
  const R = Float32Array.of(0, 1, -1);
  assert.deepEqual([...mixdown({ numberOfChannels: 2, getChannelData: (c) => (c ? R : L) })], [0.5, 0.5, -1]);
  assert.deepEqual([...mixdown({ numberOfChannels: 1, getChannelData: () => L })], [1, 0, -1]);
});

test("offline music: a 120 BPM kick track gives one quake per beat, at the beat's frame", () => {
  // kicks: 50 Hz bursts, 0.12 s, every 0.5 s, from t = 0.25 s
  const secs = 6;
  const x = new Float32Array(secs * SR);
  const beats = [];
  for (let t = 0.25; t < secs; t += 0.5) {
    beats.push(t);
    const i0 = Math.round(t * SR);
    for (let i = 0; i < 0.12 * SR; i++) x[i0 + i] += 0.8 * Math.sin((2 * Math.PI * 50 * i) / SR) * Math.exp(-i / (0.05 * SR));
  }
  const p = { n: 16, colors: randomColors(16, 1), assignment: randomPerm(16, 2), job: 3 };
  const st = startState(p);
  const a = createAnalyser();
  const m = createMusicState();
  const cfg = {
    quake: { on: true, db: -60, bins: bandBins(30, 150, SR), strength: 1, radius: 0.15 },
    arrow: { on: true, db: -60, bins: bandBins(1000, 4000, SR), strength: 1, width: 0.06 },
  };
  const rand = mulberry32(1);
  const fired = [];
  for (let f = 0; f < secs * VIDEO_FPS; f++) {
    const k = musicFrame(m, analyserFrame(a, x, Math.round((f / VIDEO_FPS) * SR)), 1 / VIDEO_FPS, cfg, st.sim, rand, true);
    if (k.quake) fired.push(f / VIDEO_FPS);
    advanceFrame(st, { speed: 1, motion: "physics", pull: 1, mode: "off", fadeSteps: 120 }, rand);
  }
  const lags = fired.map((t, i) => t - beats[i]);
  console.log(`offline kicks: ${fired.length} quakes for ${beats.length} beats, lag ${Math.min(...lags) * 1000}–${(Math.max(...lags) * 1000).toFixed(0)} ms after the beat`);
  assert.equal(fired.length, beats.length);
  assert.equal(m.quake.count, beats.length);
  assert.equal(m.arrow.count, 0);
  assert.ok(lags.every((l) => l >= 0 && l <= 0.05), "within 3 frames of the beat, never before");
});

test("silent length: one leg + 1.2 s, ping-pong until back, cycle until back on the start image", () => {
  const n = 12;
  const p = { n, colors: randomColors(n, 1), assignment: randomPerm(n, 2), colorsB: randomColors(n, 3), assignmentBA: randomPerm(n, 4), job: 5 };
  const run = (mode, reversed = false) => {
    const st = startState(p, { mode, reversed });
    const o = { speed: 1, motion: "eased", pull: 1, mode: st.mode, fadeSteps: 60 };
    const ev = { frame: 0, flips: 0, switches: 0, doneAt: null };
    for (let f = 1; f < 5000; f++) {
      ev.frame = f;
      const before = st.cycle ? st.cycle.cur : null;
      const { flipped } = advanceFrame(st, o);
      if (flipped) ev.flips++;
      if (st.cycle && st.cycle.cur !== before) ev.switches++;
      if (silentDone(st, ev, o)) return { frames: f, st };
    }
    return null;
  };
  assert.equal(run("off").frames, EASE_STEPS + 72);
  assert.equal(run("pingpong").frames, 2 * (EASE_STEPS + LOOP_HOLD_STEPS));
  const c = run("cycle");
  assert.equal(c.frames, 2 * (EASE_STEPS + CYCLE_HOLD_ESTIMATE + 60 + CYCLE_HOLD_ORIGINAL));
  assert.equal(c.st.cycle.cur, "ab", "back on A's cells");
  assert.equal(run("cycle", true).st.cycle.cur, "ba", "reversed: back on B's");
  // no B in the payload: cycle falls back to ping-pong
  assert.equal(startState({ ...p, colorsB: null }, { mode: "cycle" }).mode, "pingpong");
});
