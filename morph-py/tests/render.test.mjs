// render() smoke test with a tiny fake DOM (no browser): the loop runs, the live traits
// act, a new payload restarts, cleanup leaves nothing behind, a re-render keeps the run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { WORLD } from "../widget.js";
import { encodePayload, randomColors, randomPerm } from "./helpers.mjs";

// ---- fake DOM / canvas / rAF ----------------------------------------------
let puts = 0;
const drawn = []; // fillText calls on any canvas
function fakeCtx() {
  const base = {
    createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
    putImageData() { puts++; },
    fillText(text) { drawn.push(String(text)); },
  };
  // every other 2D call / property (spectrum drawing) is accepted and ignored
  return new Proxy(base, { get: (o, k) => (k in o ? o[k] : () => {}), set: (o, k, v) => ((o[k] = v), true) });
}
function fakeEl(tag) {
  const listeners = new Map();
  const el = {
    tag, children: [], parent: null, className: "", textContent: "", width: 0, height: 0, style: {},
    paused: true,
    appendChild(c) { c.parent = el; el.children.push(c); return c; },
    remove() { if (el.parent) el.parent.children = el.parent.children.filter((c) => c !== el); el.parent = null; },
    addEventListener(t, fn) { if (!listeners.has(t)) listeners.set(t, new Set()); listeners.get(t).add(fn); },
    removeEventListener(t, fn) { listeners.get(t)?.delete(fn); },
    dispatch(t, props = {}) { for (const fn of listeners.get(t) ?? []) fn({ type: t, ...props }); },
    getBoundingClientRect: () => ({ left: 100, top: 0, width: 512, height: 100 }),
    click() { el.dispatch("click"); clicks.push(el); },
    play() { el.paused = false; el.dispatch("play"); return Promise.resolve(); },
    pause() { el.paused = true; el.dispatch("pause"); },
    listenerCount() { let n = 0; for (const s of listeners.values()) n += s.size; return n; },
    getContext: () => fakeCtx(),
  };
  return el;
}
const clicks = [];
globalThis.document = { createElement: (t) => fakeEl(t) };
let rafId = 0;
const rafQueue = new Map();
globalThis.requestAnimationFrame = (cb) => { rafQueue.set(++rafId, cb); return rafId; };
globalThis.cancelAnimationFrame = (id) => { rafQueue.delete(id); };
let clock = 0; // ms, continuous across pump() calls, like rAF timestamps
let frameMs = 1000 / 60;
function pump(frames) {
  for (let f = 0; f < frames; f++) {
    const cbs = [...rafQueue.values()];
    rafQueue.clear();
    for (const cb of cbs) cb(clock);
    clock += frameMs;
  }
}
function fakeModel(values) {
  const handlers = new Map();
  return {
    get: (k) => values[k],
    set(k, v) { values[k] = v; for (const fn of handlers.get(`change:${k}`) ?? []) fn(); },
    on(ev, fn) { if (!handlers.has(ev)) handlers.set(ev, new Set()); handlers.get(ev).add(fn); },
    off(ev, fn) { handlers.get(ev)?.delete(fn); },
    handlerCount() { let n = 0; for (const s of handlers.values()) n += s.size; return n; },
  };
}

const N = 24;
const PAYLOAD = encodePayload(N, randomColors(N, 1), randomPerm(N, 2), 7);
const DEFAULTS = {
  payload: PAYLOAD, playing: true, reverse: false, speed: 1, motion: "physics", pull: 1,
  cell_size: 1, restart_token: 0, traces: false, loop: false, quake_strength: 1, quake_radius: 0.15, quake_band: [30, 150],
  arrow_band: [1000, 4000], arrow_strength: 1, arrow_width: 0.06, quake_on: true, arrow_on: true,
  quake_db: -60, arrow_db: -60,
  gif_size: 128, mp4_size: 512,
};

test("render runs, reacts to the model and cleans up", async () => {
  const { default: widget } = await import("../widget.js");
  const model = fakeModel({ ...DEFAULTS });
  const el = fakeEl("div");
  const cleanup = widget.render({ model, el });
  assert.equal(typeof cleanup, "function");
  assert.equal(rafQueue.size, 1);
  const [canvas, info] = el.children[0].children;
  assert.equal(canvas.width, WORLD);
  pump(30);
  assert.match(info.textContent, /^physics · N 24 · step 30 · source → target/);

  // speed 2 -> two steps per frame; 0.5 -> one every other frame
  model.set("speed", 2);
  pump(10);
  assert.match(info.textContent, /step 50 /);
  model.set("speed", 0.5);
  pump(10);
  assert.match(info.textContent, /step 55 /);
  model.set("speed", 1);

  // run to the end: max off-target falls below 0.05 cells
  pump(1400);
  const max = Number(info.textContent.match(/off-target max ([\d.]+)/)[1]);
  assert.ok(max < 0.05, info.textContent);

  // reverse flies back from where the cells are; counter keeps going
  model.set("reverse", true);
  pump(1);
  assert.match(info.textContent, /step 1456 · target → source/);

  // pause: no steps, no redraws
  model.set("playing", false);
  const before = puts;
  pump(5);
  assert.equal(puts, before, "paused and nothing changed: no repaint");
  assert.match(info.textContent, /step 1456 /);
  model.set("cell_size", 1.5);
  pump(1);
  assert.equal(puts, before + 1, "cell size repaints while paused");

  // restart: back to the start of the current direction (targets, since reversed)
  model.set("restart_token", 1);
  pump(1);
  assert.match(info.textContent, /step 0 · target → source · off-target max [1-9]/);

  // eased mode while playing
  model.set("playing", true);
  model.set("motion", "eased");
  pump(180);
  assert.match(info.textContent, /^eased · N 24 · step 180 .* off-target max 0\.00 \/ mean 0\.000/);

  // a new payload (new job) starts a fresh run, an empty one shows the hint
  model.set("payload", encodePayload(16, randomColors(16, 3), randomPerm(16, 4), 8));
  pump(3);
  assert.match(info.textContent, /N 16 · step 3 /);
  model.set("payload", {});
  pump(1);
  assert.match(info.textContent, /press compute/);

  cleanup();
  assert.equal(rafQueue.size, 0, "animation frame cancelled");
  assert.equal(model.handlerCount(), 0, "model listeners removed");
  assert.equal(canvas.listenerCount(), 0, "no canvas listeners left");
  assert.equal(el.children.length, 0, "DOM removed");
});

test("re-render after cleanup does not stack loops and keeps the run", async () => {
  const { default: widget } = await import("../widget.js");
  const model = fakeModel({ ...DEFAULTS });
  const el = fakeEl("div");
  let cleanup = widget.render({ model, el });
  pump(5);
  cleanup();
  cleanup = widget.render({ model, el });
  assert.equal(rafQueue.size, 1, "one loop");
  pump(5);
  assert.match(el.children[0].children[1].textContent, /step 10 /, "state survived the re-render");
  // same payload pushed again (same job) does not restart
  model.set("payload", { ...PAYLOAD });
  pump(1);
  assert.match(el.children[0].children[1].textContent, /step 11 /);
  cleanup();
  assert.equal(rafQueue.size, 0);
  assert.equal(model.handlerCount(), 0);
});

test("traces toggle repaints, keeps the run going and survives restart", async () => {
  const { default: widget } = await import("../widget.js");
  const model = fakeModel({ ...DEFAULTS, payload: encodePayload(N, randomColors(N, 5), randomPerm(N, 6), 9) });
  const el = fakeEl("div");
  const cleanup = widget.render({ model, el });
  const info = el.children[0].children[1];
  pump(10);
  model.set("traces", true);
  pump(10);
  assert.match(info.textContent, /step 20 /, "toggling traces does not restart the run");
  model.set("playing", false);
  const before = puts;
  pump(3);
  assert.equal(puts, before, "paused with traces: no repaint");
  model.set("traces", false);
  pump(1);
  assert.equal(puts, before + 1, "switching traces off repaints while paused");
  model.set("traces", true);
  model.set("restart_token", 1);
  pump(1);
  assert.match(info.textContent, /step 0 /);
  cleanup();
  assert.equal(rafQueue.size, 0);
  assert.equal(model.handlerCount(), 0);
});

// ---- loop, GIF button, music -------------------------------------------------

const toolbar = (el) => {
  const [gifBtn, mp4Btn, gifStatus, musicBtn, fileInput, player] = el.children[0].children[2].children;
  const spec = el.children[0].children[3];
  const [specCanvas, readout, legend] = spec.children;
  return { gifBtn, mp4Btn, gifStatus, musicBtn, fileInput, player, spec, specCanvas, readout, legend };
};

test("loop: eased legs flip after arriving + the hold, restart goes back to the switch's side", async () => {
  const { default: widget, EASE_STEPS, LOOP_HOLD_STEPS } = await import("../widget.js");
  const model = fakeModel({ ...DEFAULTS, motion: "eased", loop: true });
  const el = fakeEl("div");
  const cleanup = widget.render({ model, el });
  const info = el.children[0].children[1];
  pump(EASE_STEPS + LOOP_HOLD_STEPS - 1);
  assert.match(info.textContent, /source → target .* · loop$/);
  pump(1);
  assert.match(info.textContent, /target → source/, "flipped after arrival + hold");
  pump(EASE_STEPS + LOOP_HOLD_STEPS);
  assert.match(info.textContent, /source → target/, "and back again");
  pump(EASE_STEPS + LOOP_HOLD_STEPS); // target -> source again
  assert.match(info.textContent, /target → source/);
  model.set("restart_token", 1);
  pump(1);
  assert.match(info.textContent, /step 1 · source → target/, "restart uses the reverse switch, not the loop's side");
  model.set("loop", false);
  pump(EASE_STEPS + LOOP_HOLD_STEPS + 50);
  assert.match(info.textContent, /source → target/, "loop off: stays");
  cleanup();
});

test("save gif: records a GIF and hands it to a download link", async () => {
  const { default: widget } = await import("../widget.js");
  const blobs = [];
  globalThis.URL.createObjectURL = (b) => { blobs.push(b); return `blob:fake/${blobs.length}`; };
  globalThis.URL.revokeObjectURL = () => {};
  const model = fakeModel({ ...DEFAULTS, payload: encodePayload(16, randomColors(16, 1), randomPerm(16, 3), 11), loop: true, motion: "eased" });
  const el = fakeEl("div");
  const cleanup = widget.render({ model, el });
  const { gifBtn, gifStatus } = toolbar(el);
  clicks.length = 0;
  gifBtn.click();
  assert.equal(gifBtn.disabled, true, "disabled while recording");
  for (let i = 0; i < 400 && gifBtn.disabled; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(gifBtn.disabled, false);
  assert.match(gifStatus.textContent, /^saved morph-N16-ABA\.gif: \d+ frames/);
  const link = clicks.find((c) => c.tag === "a");
  assert.ok(link, "a download link was clicked");
  assert.equal(link.download, "morph-N16-ABA.gif");
  const bytes = new Uint8Array(await blobs.at(-1).arrayBuffer());
  assert.equal(String.fromCharCode(...bytes.subarray(0, 6)), "GIF89a");
  assert.equal(bytes.at(-1), 0x3b, "GIF trailer");
  cleanup();
});

test("music: two bands -> quakes + arrows; strength 0 = off; band sliders retune live; cleanup stops audio", async () => {
  const { default: widget } = await import("../widget.js");
  globalThis.URL.createObjectURL = () => "blob:fake/audio";
  globalThis.URL.revokeObjectURL = () => {};
  // fake Web Audio at 48 kHz (23.4 Hz per bin), 60 fps:
  // lows (bins 1-7, 23-164 Hz): kick every 30 frames (120 BPM); highs (bins 60-120, 1.4-2.8 kHz):
  // a hit every 60 frames, 15 frames after the kick
  let calls = 0;
  const contexts = [];
  class FakeAudioContext {
    constructor() { this.sampleRate = 48000; this.destination = {}; this.closed = false; contexts.push(this); }
    resume() { return Promise.resolve(); }
    close() { this.closed = true; }
    createMediaElementSource() { return { connect() {} }; }
    createAnalyser() {
      return {
        frequencyBinCount: 1024,
        getByteFrequencyData(a) {
          const f = calls++;
          a.fill(0);
          a.fill(f % 30 < 4 ? 240 : 40, 1, 8);
          a.fill((f + 45) % 60 < 4 ? 230 : 30, 60, 121);
        },
      };
    }
  }
  globalThis.AudioContext = FakeAudioContext;

  const counts = (text) => ({ quakes: Number(text.match(/quakes (\d+)/)[1]), arrows: Number(text.match(/arrows (\d+)/)[1]) });
  const runWith = (traits, during = () => {}, after = () => null) => {
    const model = fakeModel({ ...DEFAULTS, ...traits });
    const el = fakeEl("div");
    const cleanup = widget.render({ model, el });
    const tb = toolbar(el);
    tb.musicBtn.click();
    tb.fileInput.files = [new File([new Uint8Array(4)], "beat.wav")];
    tb.fileInput.dispatch("change");
    assert.equal(tb.player.paused, false, "playback started");
    assert.equal(tb.player.style.display, "", "player shown");
    during(model);
    calls = 0;
    pump(300); // 5 s: 10 kicks in the lows, 5 hits in the highs
    const text = el.children[0].children[1].textContent;
    const titles = tb.legend.textContent.split("\n");
    const extra = after(model, tb, el);
    model.set("playing", false);
    assert.equal(tb.player.paused, true, "pausing the sim pauses the music");
    tb.player.play();
    cleanup();
    assert.equal(tb.player.paused, true, "cleanup pauses the music");
    assert.equal(contexts.at(-1).closed, true, "and closes the AudioContext");
    assert.equal(model.handlerCount(), 0);
    return { ...counts(text), text, titles, extra };
  };
  const near = (v, want, what) => assert.ok(Math.abs(v - want) <= 1, `${what}: ${v}, want ${want}±1`);

  const def = runWith({});
  near(def.quakes, 10, "default quake band 30-150 Hz follows the lows");
  near(def.arrows, 5, "default arrow band 1-4 kHz follows the highs");
  assert.match(def.titles[0], /^quakes 30 Hz–150 Hz \(bins 2–6 = 35–152 Hz\) ≥ −60 dB: \d+ fired, 0 below threshold$/);
  assert.match(def.titles[1], /^arrows 1.00 kHz–4.00 kHz \(bins 43–170 = /);

  const off = runWith({ quake_strength: 0, arrow_strength: 0 });
  assert.deepEqual([off.quakes, off.arrows], [0, 0], "strength 0 switches both off");

  // swap the bands live (as the range sliders do): quakes now follow the highs, arrows the lows
  const swapped = runWith({}, (model) => {
    model.set("quake_band", [1000, 4000]);
    model.set("arrow_band", [30, 150]);
  });
  near(swapped.quakes, 5, "quakes after retuning to 1-4 kHz");
  near(swapped.arrows, 10, "arrows after retuning to 30-150 Hz");
  assert.match(swapped.titles[0], /^quakes 1.00 kHz–4.00 kHz/);

  // a band with no music in it: nothing fires
  const empty = runWith({ quake_band: [5000, 10000], arrow_band: [400, 900] });
  assert.deepEqual([empty.quakes, empty.arrows], [0, 0], `silent bands: ${empty.text}`);

  // dB threshold: lows peak at byte 240 = −24.1 dB, highs at 230 = −26.9 dB
  const gated = runWith({ quake_db: -25, arrow_db: -25 });
  near(gated.quakes, 10, "lows at −24 dB pass a −25 dB threshold");
  assert.equal(gated.arrows, 0, "highs at −27 dB don't");
  const below = Number(gated.titles[1].match(/(\d+) below threshold/)[1]);
  near(below, 5, "the rejected hits are counted");
  const high = runWith({ quake_db: -20, arrow_db: -90 });
  assert.equal(high.quakes, 0, "−20 dB: nothing reaches it");
  near(high.arrows, 5, "−90 dB = no threshold");

  // switches: off = no spawns, legend says so; switching off mid-run stops new ones
  const offq = runWith({ quake_on: false });
  assert.equal(offq.quakes, 0);
  near(offq.arrows, 5, "arrows unaffected");
  assert.equal(offq.titles[0], "quakes off");
  const midway = runWith({}, () => {}, (model, tb, el) => {
    const c0 = counts(el.children[0].children[1].textContent);
    model.set("arrow_on", false);
    model.set("quake_on", false);
    pump(120);
    return { c0, c1: counts(el.children[0].children[1].textContent) };
  });
  assert.deepEqual(midway.extra.c1, midway.extra.c0, "no spawns after switching off");

  // spectrum: shown after loading music; hover readout gives Hz + level + velocity at the mouse
  const hov = runWith({}, () => {}, (model, tb) => {
    const shown = tb.spec.style.display;
    const loudest = tb.readout.textContent;
    // canvas at left 100, 512 wide: 47 Hz sits at (47 − 10) / 90 of the first third
    tb.specCanvas.dispatch("mousemove", { clientX: 100 + (512 * ((47 - 10) / 90)) / 3 });
    pump(1);
    const at = tb.readout.textContent;
    tb.specCanvas.dispatch("mousemove", { clientX: 100 + (512 * (2 + (8000 - 1000) / 9000)) / 3 });
    pump(1);
    const silent = tb.readout.textContent;
    tb.specCanvas.dispatch("mouseleave");
    pump(1);
    return { shown, loudest, at, silent, back: tb.readout.textContent };
  });
  const h = hov.extra;
  assert.equal(h.shown, "", "spectrum visible once music is loaded");
  assert.match(h.loudest, /^loudest: \d+ Hz · −\d+ dB · velocity \d+$/, h.loudest);
  assert.match(h.at, /^at mouse: 47 Hz · −\d+ dB · velocity \d+$/, h.at);
  const vel = Number(h.at.match(/velocity (\d+)/)[1]);
  assert.ok(vel > 20 && vel <= 127, `velocity ${vel}`);
  assert.match(h.silent, /^at mouse: 8.00 kHz · ≤ −90 dB · velocity 0$/, h.silent);
  assert.match(h.back, /^loudest:/);
  assert.ok(drawn.some((x) => /quakes ≥ −60 dB/.test(x)) && drawn.includes("1k") && !drawn.includes("2k"), "spectrum labels drawn, minor ones without label");
  delete globalThis.AudioContext;
});

test("cycle in the widget: HUD walks through the phases, reverse starts on B, old payloads fall back to ping-pong, GIF name", async () => {
  const { default: widget, EASE_STEPS, CYCLE_HOLD_ESTIMATE, CYCLE_HOLD_ORIGINAL } = await import("../widget.js");
  const n = 12;
  const raw = encodePayload(n, randomColors(n, 1), randomPerm(n, 2), 9);
  const ba = randomPerm(n, 3);
  const u16 = Buffer.alloc(2 * n * n);
  ba.forEach((v, k) => u16.writeUInt16LE(v, 2 * k));
  const full = { ...raw, colors_b: Buffer.from(randomColors(n, 4)).toString("base64"), assignment_ba: u16.toString("base64") };
  const fade = 1; // s -> 60 steps
  const model = fakeModel({ ...DEFAULTS, payload: full, motion: "eased", loop: "cycle", fade });
  const el = fakeEl("div");
  const cleanup = widget.render({ model, el });
  const hud = () => el.children[0].children[1].textContent;
  const seen = [];
  for (let f = 0; f < 2 * (EASE_STEPS + CYCLE_HOLD_ESTIMATE + 60 + CYCLE_HOLD_ORIGINAL) + 5; f++) {
    pump(1);
    const m = hud().match(/cycle: ([^·]+?)(?: \d+ %)? ·/);
    const label = m ? m[1].trim() : hud();
    if (seen.at(-1) !== label) seen.push(label);
  }
  assert.deepEqual(seen, ["A → B′", "B′", "B′ ⇢ B", "B (original)", "B → A′", "A′", "A′ ⇢ A", "A (original)", "A → B′"]);
  // reverse: start over on B
  model.set("reverse", true);
  pump(1);
  assert.match(hud(), /step 1 · cycle: B → A′ ·/);
  // switching the loop off: back to A's cells, reverse direction = target → source
  model.set("loop", "off");
  pump(1);
  assert.match(hud(), /step 1 · target → source ·/);
  // ... and on again: B side (reverse still on)
  model.set("loop", "cycle");
  pump(1);
  assert.match(hud(), /cycle: B → A′/);
  // GIF: the cycle's file name
  globalThis.URL.createObjectURL = () => "blob:fake/1";
  globalThis.URL.revokeObjectURL = () => {};
  model.set("gif_size", 64);
  model.set("fade", 0.5);
  const { gifBtn, gifStatus } = toolbar(el);
  clicks.length = 0;
  gifBtn.click();
  for (let i = 0; i < 600 && gifBtn.disabled; i++) await new Promise((r) => setTimeout(r, 5));
  assert.match(gifStatus.textContent, /^saved morph-N12-cycle-BA\.gif: \d+ frames/);
  cleanup();

  // an old payload without B: "cycle" behaves like ping-pong
  const m2 = fakeModel({ ...DEFAULTS, motion: "eased", loop: "cycle" });
  const el2 = fakeEl("div");
  const c2 = widget.render({ model: m2, el: el2 });
  pump(2);
  assert.match(el2.children[0].children[1].textContent, /source → target .* · loop$/);
  c2();
});

test("save mp4 without WebCodecs: a clear message, buttons usable again", async () => {
  const { default: widget } = await import("../widget.js");
  const model = fakeModel({ ...DEFAULTS });
  const el = fakeEl("div");
  const cleanup = widget.render({ model, el });
  const { mp4Btn, gifBtn, gifStatus } = toolbar(el);
  mp4Btn.click();
  for (let i = 0; i < 100 && mp4Btn.textContent !== "save mp4"; i++) await new Promise((r) => setTimeout(r, 5));
  assert.match(gifStatus.textContent, /^mp4 failed: this browser has no WebCodecs video encoder/);
  assert.equal(gifBtn.disabled, false);
  cleanup();
});

test("live speed is time-based: a 120 Hz screen runs the same steps per second as 60 Hz (= the 60 fps video)", async () => {
  const { default: widget } = await import("../widget.js");
  const stepsAfter = (hz, seconds) => {
    frameMs = 1000 / hz;
    const model = fakeModel({ ...DEFAULTS, motion: "eased", speed: 1.5 });
    const el = fakeEl("div");
    const cleanup = widget.render({ model, el });
    pump(Math.round(hz * seconds));
    const steps = Number(el.children[0].children[1].textContent.match(/step (\d+)/)[1]);
    cleanup();
    frameMs = 1000 / 60;
    return steps;
  };
  const s60 = stepsAfter(60, 2);
  const s120 = stepsAfter(120, 2);
  const s144 = stepsAfter(144, 2);
  console.log(`steps after 2 s at speed 1.5: 60 Hz ${s60}, 120 Hz ${s120}, 144 Hz ${s144} (video: 180)`);
  for (const v of [s60, s120, s144]) assert.ok(Math.abs(v - 180) <= 2, `${v}`);
});
