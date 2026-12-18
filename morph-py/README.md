# morph-py

A source image is cut into an N×N grid of cells and every cell is moved to a position in a
target image; colours are kept, only positions change. Python (numpy / scipy) computes which
source cell goes where, a canvas inside an anywidget animates the cells flying there. A small,
self-contained Python port of the idea behind [Spu7Nix/obamify](https://github.com/Spu7Nix/obamify)
(MIT), via a Rust adaptation of it called `morph` (not published here; references to
`morph/src/...` below point into that app).

## Try it in the browser

**[Open morph-py on molab](https://molab.marimo.io/github/freiraum-bq/animations/blob/main/morph-py/morph_py.py/wasm?mode=read&show-code=false)**

The link opens the app view (code hidden; viewers can still show the code or fork it); drop
`?mode=read&show-code=false` for the editable notebook. The notebook runs in your browser
(Python via Pyodide / WebAssembly): nothing is installed, no login, and uploaded pictures and
music never leave your computer. It starts with the preset **honest1**. The first load takes
~20–40 s (Python starts in the page). Use Chrome or Edge: the MP4 export needs WebCodecs, and it
and the music libraries come from esm.sh, so stay online. In the browser, presets are
**download / load preset .zip** files instead of folders. Measured in headless Chromium:
swap search N = 64 in 0.8 + 0.3 s, exact N = 64 in 17 + 13 s, a 20 s MP4 at 512 px in 26 s.

molab reads `main` and copies the repo's files into the browser, so the notebook finds
`widget.js` and `presets/honest1/` next to itself, as locally. Elsewhere (a plain
`marimo export html-wasm`) it falls back to `widget.js` on jsDelivr and starts without the
preset; the export's worker is then started through a same-origin blob.

## Run locally

```bash
git clone git@github.com:freiraum-bq/animations.git && cd animations
uvx marimo edit --sandbox morph-py/morph_py.py     # or: marimo run --sandbox … for the app view
```

`--sandbox` installs the PEP 723 dependencies (`marimo`, `anywidget`, `traitlets`, `numpy`,
`pillow`, `scipy`) into a throwaway env. `widget.js` is loaded from next to the notebook; after
editing it, re-run the widget cell (hot reload on save needs `ANYWIDGET_HMR=1` and `watchfiles`,
not tested).

On start the notebook shows the preset `presets/honest1/`: its images are the source and target
until you upload your own, and grid N, algorithm, proximity, rounds and seed start at its
`settings.json`, so **compute** reproduces it (same cost). Without that folder it uses two
built-in images made in code: a colour field with a yellow disc and a navy square (source) and a
yellow smiley on dark blue (target), with N = 64 and proximity 13.

## Controls

**Assignment** (only applied when you press **compute**; the first result is computed on load):

| control | effect |
|---|---|
| source image / target image | png / jpg / webp; EXIF rotation applied, shrunk to fit 1024 px, a square cut out, resized to N×N (Lanczos) |
| zoom / x offset / y offset | per uploaded image, as morph's crop sliders: zoom 1–5 (1 = largest square that fits, z = side min(w, h)/z), x / y −1…1 slide the square from left/top through centre (0) to right/bottom; an offset does nothing along an axis where the square already fills the image. The 160 px preview above the sliders and the 50 % overlap of both cut-outs update live; the assignment uses them after **compute**. Not shown for the built-in images |
| grid N | 32, 48, 64 (default), 96, 128 |
| algorithm | *swap search* (default) or *exact* (N ≤ 64 only, otherwise a warning and nothing changes) |
| proximity | 0–50, default 13: how much travel distance costs compared with a colour mismatch |
| swap rounds | 50–2000, default 400 |
| seed | swap search is reproducible from the seed |

Below the controls: source, target and the result as a static image, plus algorithm, time taken
and the total cost (also as a share of the identity's cost).

**Animation** (live, no recompute): play, restart (back to the start of the current direction),
reverse (target → source; flips mid-flight from wherever the cells are), steps / frame (0.25–8),
motion (*physics* or *eased*), pull (scales the pull toward the goal in physics mode; in eased
mode it shortens the flight: 180 / pull steps), cell size (0.5–2 × the grid cell), traces (on:
the canvas is not cleared, every cell paints its colour along the path it travels and a pixel keeps
the colour of the last cell that crossed it; restart, a new compute or switching traces on starts
from a clean canvas; at cell size 1 the finished image covers all traces, below 1 they stay
visible in the gaps). The canvas is
512 CSS px (1024 internal pixels) at every N. The line under it shows step count, direction and
how far the cells still are from their goals.

| control | effect |
|---|---|
| loop | *off*; *A → B′ → A*: when every cell is within 0.2 cells of its goal (eased: at the end of the flight), rest 60 steps and fly back, forever; flips after 2400 steps at the latest; reverse picks the side it starts from (and restart goes there). *cycle A → B′ ⇢ B → A′ ⇢ A*: see below. **save gif** records the same loop |
| cycle fade (s) | 0.5–6, default 2: length of the crossfade estimate ⇢ original, in seconds at 1 step / frame (steps / frame speeds it up like everything else) |
| quakes / arrows | switches: each effect on or off; off also ends the ones in flight |
| quake band (Hz) | range slider, 10 Hz – 10 kHz, default 30–150 (the lows). Kicks in this band start quakes |
| quake threshold (dB) | −90…−20, default −60. A kick only counts when the band's loudest bin reaches it |
| quake strength | 0–3, default 1; 0 = no quakes |
| quake radius | 0.05–0.5 × the image side, default 0.15 |
| arrow band (Hz) | range slider, 10 Hz – 10 kHz, default 1000–4000 (snares / claps). Kicks in this band send arrows |
| arrow threshold (dB) | as for quakes, default −60 |
| arrow strength | 0–3, default 1; 0 = no arrows |
| arrow width | half width of the pushed channel, 0.02–0.25 × the image side, default 0.06 |
| gif px | 256 / 400 (default, as morph) / 512 |
| preset name + download preset .zip | the result on screen as `<name>.zip` (one folder with the preset files; name sanitised, date + time if empty) |
| load preset .zip | opens such a zip (also a flat one); replaces the result without computing |
| save preset (local only) | writes the result on screen to `morph-py/presets/<name>/` (`_2`, `_3` … if taken; git-ignored except `honest1`, the start preset) |
| saved + load (local only) | every folder in `morph-py/presets/` and a sibling `morph/presets/` if present; loading replaces the result without computing |

The band sliders give each decade the same length and are linear inside it: 10–100 Hz in 1 Hz
steps, 100–1000 Hz in 10 Hz, 1000–10000 Hz in 100 Hz (90 stops each, `hz_steps()`). Both
bands can overlap; changing a band restarts its auto-range. The analysis resolves one FFT bin
(23.4 Hz at 48 kHz, 21.5 at 44.1), so a band narrower than that uses its nearest bin; the legend
under the spectrum shows the bins actually used.

The dB values are the analyser's: `getByteFrequencyData` maps −90…−20 dB onto 0…255, per FFT
bin (Blackman window), relative to digital full scale. A threshold of −90 lets everything through,
−20 only bins at the top of the range.

**The cycle** (B′ = A's cells arranged as B, A′ = B's cells arranged as A): A's cells fly to B′
(leg ends as for the loop), B′ rests 0.5 s, every cell's colour fades (smoothstep) to the
colour of the original B at its position, B rests 1 s, then B's own cells fly to A′, A′ rests,
fades to the original A, A rests, and round again. **compute** therefore solves both
assignments with the same settings. At each turn the other morph's cell *j* starts on grid
position *j*, which is exactly where the cell that was heading for *j* rests, so B's cells
take over the positions, velocities, the eased spring layer and any quakes / arrows in flight:
no jump. Reverse starts the cycle on B (B → A′ ⇢ A → B′ ⇢ B); switching reverse or restart in
the cycle starts over on that side. Switching from *off* / ping-pong to the cycle carries on
seamlessly when A's cells are on their way to B′.

**Under the canvas** (in the widget):

- **save gif** records a fresh run of the current result with the current animation settings
  (motion, pull, cell size, traces, steps / frame, reverse, loop) and downloads
  `morph-N64-AB.gif` (`-ABA` looped, `-BA` / `-BAB` reversed, `-cycle-AB` / `-cycle-BA`). The
  live view keeps running.
  20 fps, 1.5× the live pace (morph: `GIF_SPEED 1.5`); the start image shows 0.6 s, then one
  leg until every cell is within 0.2 cells of its goal (max 240 frames per leg). One-way: the end
  image holds 1.2 s. Loop: the turn holds 0.6 s and the last frame flows into frame 0, so the
  endless repeat has no jump. Cycle: start image 0.6 s, leg, estimate 0.5 s, fade, original
  0.6 s, the other leg, estimate 0.5 s, fade; the last fade frame before the original flows into
  frame 0. Its palette is a median cut over both images and their 50 % blends; fade frames
  map each cell's blended colour to the nearest entry. The GIF has no music, so no quakes or
  arrows: use **save mp4** for those.
- **save mp4** renders a video with the music, quakes and arrows: the whole loaded track from
  start to end (without music: one leg, one ping-pong or one cycle, silent), 60 fps, 512 or
  1024 px (**mp4 px**), a fresh run with the current settings, downloaded as
  `morph-N64-[pingpong-|cycle-]AB.mp4`. While it runs the button is *cancel mp4* and the status
  shows frames, track time and speed (× real time); when done it lists the settings it used.
  The live view runs `steps / frame` steps per 1/60 s whatever the screen's refresh rate (on a
  120 Hz screen it used to run twice as fast as the 60 fps video), so the video looks like the
  live view. It is rendered offline, not recorded:
  frame *f* is time *f* / 60 s; for it the music analysis reads the decoded track (48 kHz) at
  exactly that sample, the quakes / arrows it triggers are added, the sim takes that frame's
  steps and the picture is encoded with timestamp *f* / 60 s. The sound is the decoded track,
  timestamps from the sample index. Neither depends on how fast the export runs, so picture
  and sound can't drift. Export and GIF run in a background thread (a worker started from
  `widget.js` itself), so the live view and the music keep running; if the browser can't start
  it they run on the page. Codecs: H.264 video; sound as AAC where the browser encodes it
  (Chrome / Edge on macOS and Windows), otherwise MP3 (a WebAssembly encoder, works in every
  browser); both play in QuickTime. Opus only if neither works (QuickTime plays that file
  silently; the status says so). The status line names the sound codec, or says "no sound (no
  music loaded)". Needs WebCodecs (Chrome, Edge; Safari ≥ 16.4) and loads `mediabunny@1.66.8`
  and `@mediabunny/mp3-encoder` from esm.sh, so it needs the
  internet. The whole file is built in memory: ~10 MB per minute at 512 px, more at 1024.
- **♫ music** opens an audio file (whatever the browser's `<audio>` plays: mp3 / wav / m4a in
  Chrome; aiff only in Safari). It plays inside the widget and never goes to Python. Pausing
  the animation (play off) pauses the music.
- **spectrum** (shown once music is loaded): level per frequency from 10 Hz to 10 kHz, on the same
  Hz scale as the band sliders, with a peak hold that falls off over ~0.25 s so it is readable at
  60 fps. The quake band (yellow) and arrow band (blue) are shaded, brighten when they fire, are
  grey when switched off, and carry their threshold as a dashed line. Under it: the frequency and
  level under the mouse (otherwise the loudest frequency), as Hz, dB and **velocity**: the same
  level on a 0–127 scale like MIDI (−90 dB = 0, −20 dB = 127). One legend line per band: range,
  bins used, threshold, how many kicks fired and how many stayed below the threshold.

Measured here (N = 64 built-in images, swap search, 400 px, node): physics + loop 312 frames,
8.9 MB, 2.1 s to record; physics one-way 157 frames, 4.4 MB; eased + loop 81 frames, 2.0 MB.
Cycle, eased, fade 2 s, in the browser: 134 frames, 2.0 MB.

MP4, headless Chromium in a Linux VM (software H.264, no AAC there, so Opus): a 40 s track at
512 px, loop off: 2400 frames, 6.8 MB, 41 s to render in the worker (98 s on the page); live
view 29 fps during the export (57.5 before; on the page it had dropped from 28.5 to 7.5). 14 s
cycle at 1024 px: 840 frames, 10.7 MB, 40 s. A Mac with a hardware encoder should be faster.
Physics GIFs are long because the cubic pull starts slowly; use 256 px or *eased* for small files.

## How it works

Cost of putting source cell *a* on position *b*, as in `morph/src/app/calculate/mod.rs:26-40`:
`255 · |c_a − c_b|² + (p · |x_a − x_b|²)²` (RGB colours *c*, grid positions *x*, proximity *p*).
Output position *k* shows source cell `perm[k]` (morph's `assignments.json` convention).

- **swap search**: start from the identity. Each round draws N² random pairs (a, b) with b in a
  square window around a, keeps the pairs that share no cell, and swaps every kept pair whose
  swap lowers the cost. Disjoint swaps don't interact, so they are applied together and the
  total cost never rises. The window shrinks geometrically from N to ±2 cells over the first
  80 % of the rounds, then stays at ±2.
- **exact**: `scipy.optimize.linear_sum_assignment` on the dense N²×N² cost matrix.
- **B → A** (for the cycle) is the same problem with the images swapped. The cost is symmetric
  (colour difference and distance don't care which image is the source), so the B → A cost
  matrix is the A → B matrix transposed: the exact optimum of B → A has the same total cost as
  A → B, and the inverse of the A → B assignment is one optimal B → A answer. The second
  solve still matters: it gives B's cells their own pairing (the exact solver picks another of
  the equally good ones; swap search lands within ~1 %: 5.166e10 vs 5.22e10 at N = 64), so
  the way back is not the way there replayed. It doubles the compute time (N = 64 exact: 26.5
  + 17.8 s here). Presets without `assignments_ba.json` (older ones, morph's) use the inverse.
- **physics** (in `widget.js`, after `morph/src/app/morph_sim.rs`): pull toward the goal
  `d·|d|·min((t·0.13·pull)³, 1000) / 1024` with t = steps / 60, push between cells closer than
  0.95 cell, velocity matching with those neighbours (0.8), walls, `v ← (v + a)·0.97`, position
  step clamped to ±6 px per axis. Neighbour search on a uniform grid. The pull's stiffness
  `d·factor/1024` is capped at 0.25 per step (see differences below).
- **eased**: straight line, ease-in-out cubic.
- **music bands**: an `AnalyserNode` (FFT 2048, no smoothing, −90…−20 dB); per band the mean of
  its bins `[ceil(f0/hz), ceil(f1/hz) − 1]` each frame (at least one bin, never bin 0). Each
  band's level is auto-ranged against its own peak (slow decay, 6 s) and floor (capped at
  peak − 0.25, gate below 0.12), so quiet and loud tracks both work. A kick is a Schmitt trigger
  on it (fire > 0.7, re-arm < 0.4, ≥ 140 ms apart). A kick then fires the effect only if the
  band's loudest bin reaches the threshold within 60 ms of the onset (on the onset frame the
  43 ms analyser window may hold only the start of the hit; checking that frame alone rejected
  a −40 dB snare as "below −60 dB" in the browser run). Otherwise it counts as below threshold.
- **quakes**: each kick in the quake band starts
  a quake at a uniformly random spot with strength × (0.6 + 0.4 · level). For 24 steps every cell
  within the radius gets, weighted (1 − d/r)²: on the first step a random jump of
  0.35 cells/step × strength, then a random shiver of up to ±0.12 cells/step that fades to 0.
  *physics*: added to the velocities, so the pull, push and alignment carry it on (mid-flight it
  bends the paths; at rest the strong late pull snaps cells back within ~30 steps). *eased*:
  added to a damped spring (k 0.2, damping 0.8) on top of the line. Quake positions use
  `Math.random`, so the seeded simulation stays reproducible when no music plays.
- **arrows**: each kick in the arrow band starts an arrow at a random edge (random spot in the
  middle 80 %, tilted up to ±17°), strength × (0.6 + 0.4 · level). It swims across on a sine
  path (wavelength 0.35, swing ±0.05 × image) at 14 px per step (~75 steps across). Before every
  step its head and 3 body points (0.06 × image apart, weights 1, ¾, ½, ¼) push every cell
  within the width r sideways, away from the path (to both sides, along the path's normal),
  0.08 cells/step × strength × (1 − d/r)². Same targets as quakes: velocities in *physics*,
  the spring in *eased*. In physics the late pull stiffens with the cube of time, so the push
  grows with the pull factor above 2.2 (≈ step 600 at pull 1), at most 5×; the wake then peaks at
  ~1.3–1.4 cells whether the image rested 600 or 5000 steps. At most 8 arrows at once.
- **offline analysis** for the MP4: `createAnalyser` / `analyserFrame` implement the Web Audio
  spec's `getByteFrequencyData` (last 2048 samples, Blackman window, FFT / N, dB, −90…−20 →
  0…255; smoothing 0) on the down-mixed track. Compared with Chromium's own `AnalyserNode` in an
  `OfflineAudioContext` at 5 times: identical bytes. The live view and the export share
  `musicFrame` (bands, threshold gate, spawns) and `advanceFrame` (steps, loop, cycle), so the
  video makes the same decisions as the live view would for that music; quake / arrow
  positions come from a PRNG seeded per result, so the same settings give the same video.
- **GIF** encoder in `widget.js`, no library: palette = background + 255 median-cut colours of
  the cells (exact when there are ≤ 255 colours), each cell mapped to one index once; frames are
  rasterised straight into indices at 1024 px and downsampled (nearest); GIF89a with LZW
  (omggif's scheme), endless loop.
- **presets**: morph's folder format: `source.png`, `target.png` (the N×N cut-outs),
  `output.png`, `assignments.json` (perm), plus `assignments_ba.json` / `output_ba.png` (B → A,
  A′) and `settings.json` (N, algorithm, proximity, rounds, seed, both costs, crop of each
  uploaded image). morph's own presets have no `settings.json`; they load
  with proximity "unknown" and no cost. Their `output.png` equals source cells by
  `assignments.json` (checked on `cat`), so the conventions match. N up to 256 (uint16 indices).

## Differences from the Rust morph

- Swap search is a batched numpy version: many disjoint swaps per round instead of 128·N²
  sequential proposals per generation; fixed number of rounds instead of morph's stop rule
  (window < 4 and < 10 swaps); numpy's seeded RNG instead of `frand` seed 12345. Results differ
  from the Rust output.
- Distances are measured on a 128-cell grid at every N, so a proximity value means the same
  travel at every grid size (identical to morph at N = 128; morph instead divides proximity by
  sidelen/128).
- No weights image: every target cell has colour weight 255 (what morph uses for custom targets).
- Exact uses scipy's solver on a dense matrix, so it is limited to N ≤ 64 (134 MB matrix,
  ~15–27 s per direction here, twice since the cycle); morph's inlined Kuhn–Munkres has no limit but is very slow at 128.
- Physics: morph applies the push and then pulls same-stroke neighbours back by 0.8 of it; for
  images every cell is in stroke 0, so this is folded into a net push of 0.2×. Cells exactly on
  top of each other get a small push from the seeded PRNG (morph seeds it by position). The
  simulation runs in a 1024 px world (morph's web build); morph also runs at 2048 natively.
- Drawing: each cell is a square (`cell size` × grid cell). morph colours every pixel by its
  nearest cell (jump flooding on the GPU), so there are no gaps.
- Crop: same zoom / offset maths as morph's `CropScale::apply` (`morph/src/app/calculate/util.rs:90-116`),
  but uploads are shrunk to fit 1024 px instead of 512 (`ensure_reasonable_size`), so zoom 5 at
  N = 128 still has ~200 px of detail; EXIF rotation is applied (morph doesn't).
- GIF: morph records 100–140 frames at 8 fps from the GPU with NeuQuant colours; morph-py
  records until the cells arrive at 20 fps with a median-cut palette of the cell colours.
- Presets: same files, plus `settings.json`; morph stores a preset as one JSON with the source
  image inside, morph-py keeps the folder layout of `morph/presets/`.
- Pull stiffness cap: morph's pull `d·|d|·factor/1024` integrated explicitly becomes unstable
  once `factor` is large (it reaches 1000 after ~4600 steps at pull 1): any push of a few px
  then leaves the image jittering for good (measured before the cap: a quake 3000 steps into a
  leg left a mean 0.47 cells off-target that never decayed). morph-py caps the stiffness
  `d·factor/1024` at 0.25. Undisturbed runs at pull ≤ 2 never reach the cap, so they are exactly
  morph's formula (checked for N 32 / 64, pull 0.5 / 1 / 2). At pull 3–4 the cap engages in the
  final approach: paths differ, arrival moved from 342 to 405 steps (N 32, pull 4) and from 368
  to 357 (N 64), same final image.
- Not in morph: loop, cycle with crossfades, music quakes and arrows. Not in morph-py: drawing mode. MP4: morph
  records the screen at its frame rate; morph-py renders offline with the music muxed in.

## Tests

From `animations/`:

```bash
node --test morph-py/tests/
uv run --with marimo --with anywidget --with numpy --with pillow --with scipy \
    python morph-py/tests/test_assignment.py
uv run --with pillow --with numpy python morph-py/tests/test_gif.py
uvx marimo check --strict morph-py/morph_py.py
```

- `tests/sim.test.mjs`: payload decoding, start/goal layout, physics converges to the targets
  (random permutation, N = 32 and 64), reverse converges back to the sources, pull, eased motion,
  the converged raster shows the right colours.
- `tests/render.test.mjs`: `render()` with a fake DOM, canvas, model and rAF: steps per frame,
  reverse, pause, restart, motion switch, new / empty payload, cleanup, re-render; loop flips and
  restart side; save gif produces a GIF89a download; fake Web Audio with kicks in the lows
  (2/s) and hits at 1.4–2.8 kHz (1/s): default bands give one quake per kick and one arrow per
  hit, strength 0 none, swapping the bands live swaps the counts, silent bands fire nothing,
  the legend shows the bins; thresholds: −25 dB passes the lows (−24 dB) and stops the highs
  (−27 dB, counted as below), −20 stops all, −90 none; switches off = no spawns (also mid-run);
  the spectrum appears with the music, the hover readout gives Hz / dB / velocity at the
  mouse (47 Hz: the kick; 8 kHz: silence = velocity 0) and the loudest frequency otherwise;
  pausing the sim pauses the music, cleanup closes the audio; cycle: the HUD walks through
  A → B′, B′, B′ ⇢ B, B (original), B → A′, A′, A′ ⇢ A, A (original), A → B′; reverse starts on
  B, off and on again keep the side, the GIF is `morph-N12-cycle-BA.gif`; a payload without B
  falls back to ping-pong.
- `tests/video.test.mjs`: offline analyser: a 1 kHz tone lands in its bin, an on-bin tone at
  the spec's −53.6 dB (±0.3), silence 0, the window ends at the given sample; down-mix; a 120 BPM
  kick track through `musicFrame` gives one quake per beat, 1 frame (17 ms) after it, never
  before; silent length: one leg + 1.2 s, ping-pong until back, cycle until back on the start
  image (also reversed), no B: ping-pong.
- `tests/render.test.mjs` also: save mp4 without WebCodecs gives a clear message.
- In headless Chromium (not part of `node --test`): `analyserFrame` vs the real `AnalyserNode`
  (identical); the real app exported a 40 s track, decoded with PyAV: 2400 frames at exactly
  16.667 ms, both tracks start at 0, 78 / 78 kicks in the sound, video motion onsets 5 ms after
  the sound's kicks (−6…+11 ms, one frame), drift between the first and last third +0.7 ms
  over 35 s (page export: 0.0 ms).
- `tests/cycle.test.mjs`: payload with / without B (a bad B → A falls back to the inverse);
  eased cycle: after the legs exactly B′ and A′, after the fades exactly B and A (every cell
  centre), the hand-overs show the same picture before and after, 720 steps as computed;
  the fade is monotone and smoothstep-shaped, blend at 0 / ½ / 1; physics cycle returns to
  exactly A (N = 32, 1404 steps), the hand-over carries positions, velocities, quakes and
  arrows; no stored B → A: inverse pairs, reverse starts on B.
- `tests/features.test.mjs`: band bins without overlap or gap (44.1 / 48 kHz); follower: one kick
  per beat loud and quiet, none for silence / sub-gate noise, ≤ 1 for a steady tone, decay when
  paused; narrow / out-of-range bands get a valid bin; a quake kicks only cells inside its radius
  and they settle again (physics and eased); arrow path normal ⊥ tangent, swing = ARROW_AMP,
  strength / width 0 and the 8-arrow cap; an arrow pushes only cells near its body, ≥ 97 % of
  them away from the nearest body point, crosses in the expected number of steps, the image
  heals (physics and eased); the stiffness cap is never reached undisturbed at pull ≤ 2, pull 3
  and 4 still arrive, and a quake / an arrow at pull factor 1000 settles again;
  dB / velocity scale, band peak, threshold gate (at / below the threshold, a hit that gets loud
  2 frames after the onset still fires, one "below" when the 60 ms window runs out); spectrum Hz
  axis = the slider stops (stop i at i / 270), invertible, pixel → bin levels;
  loop flips in physics and eased, cap; palette exact for ≤ 255 colours, mean error 10.5 / 255
  for 4096 random colours.
- `tests/test_gif.py` writes GIFs with the widget's encoder (`tests/make_gifs.mjs`) and decodes
  them with Pillow: LZW exact on random / flat / gradient frames (incl. table resets), delays,
  endless loop; recorded runs: start frame = source arrangement, end = result (one-way) or start
  again (loop), held turn frame, also reversed and in physics; cycle (eased, and reversed in
  physics): frame 0, both held estimates, the held original and the last frame match A, B′, B,
  A′, A at the cell centres (mean error 9.4–9.7 / 255 from the palette, ≥ 82 against any
  other of the four pictures).
- `tests/test_assignment.py` imports the notebook's own functions: permutation, monotone cost,
  better than identity and a random permutation, exact ≤ swap search (gap printed), proximity
  extremes, seeded reproducibility, `run_morph` solves A → B and B → A with the same settings,
  image loading, crop (zoom, x / y offset, clamping, 1024 px
  shrink, EXIF rotation), band slider stops (`hz_steps`), presets (save / load round trip incl. B → A, an old preset gets the inverse with the same cost, name collision, rejects a
  non-permutation, morph's `cat` preset loads and matches its `output.png`), timings.
