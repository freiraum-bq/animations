# /// script
# requires-python = ">=3.11"
# dependencies = [
#     "marimo>=0.26.1",
#     "anywidget>=0.9",
#     "traitlets>=5.9",
#     "numpy>=1.26",
#     "pillow>=10",
#     "scipy>=1.11",
# ]
# ///

import marimo

__generated_with = "0.26.1"
app = marimo.App(width="medium")

with app.setup:
    import base64
    import io
    import json
    import re
    import sys
    import tempfile
    import time
    import zipfile
    from pathlib import Path

    import anywidget
    import marimo as mo
    import numpy as np
    import traitlets
    from PIL import Image, ImageOps
    from scipy.optimize import linear_sum_assignment

    # widget.js sits next to this notebook (mo.notebook_dir() is None when imported).
    HERE = Path(__file__).resolve().parent
    # In the browser (WebAssembly: molab /wasm, html-wasm exports) presets travel as .zip files;
    # molab copies the repo's files into the browser, other hosts may not (see widget_source).
    IN_BROWSER = sys.platform == "emscripten"
    # Published copy of widget.js for hosts without the repo's files (jsDelivr: JS MIME type +
    # CORS, unlike raw GitHub). molab copies the repo into the browser, so it uses the file.
    WIDGET_URL = "https://cdn.jsdelivr.net/gh/freiraum-bq/animations@main/morph-py/widget.js"
    # Shown on start (skipped if the folder is missing); compute replaces it.
    DEFAULT_PRESET = HERE / "presets" / "honest1"
    # molab copies the repo into the browser as text, which breaks binary files (PNG bytes that
    # are not UTF-8 become U+FFFD); such files are fetched from here instead.
    REPO_RAW = "https://raw.githubusercontent.com/freiraum-bq/animations/main/"
    GRID_SIZES = [32, 48, 64, 96, 128]
    EXACT_MAX_N = 64  # the exact solver builds an (N²)×(N²) matrix: 134 MB at N = 64
    COLOUR_WEIGHT = 255.0  # morph's per-target weight when a custom target is used
    REF_SIDE = 128.0  # distances are measured on a 128-cell grid, so proximity means the same at every N
    MAX_UPLOAD_SIDE = 1024  # uploads are shrunk to fit this (morph: 512), so zoom 5 still has detail at N = 128
    PREVIEW_SIDE = 160  # px, live crop previews


@app.cell(hide_code=True)
def _():
    mo.md(r"""
    # morph-py

    Two images are cut into an $N\times N$ grid of cells. Python (numpy) decides which **source**
    cell goes to which **target** position; colours are never changed, only positions. A canvas
    widget then lets every cell fly to its new place. Python port of the idea behind
    [Spu7Nix/obamify](https://github.com/Spu7Nix/obamify) (MIT) and a Rust `morph` app based on it.

    Cost of putting source cell $a$ on target position $b$ (as in morph):
    $\;255\,\lVert c_a - c_b\rVert^2 + \bigl(p\,\lVert x_a - x_b\rVert^2\bigr)^2$, with RGB colours $c$,
    grid positions $x$ (measured on a 128-cell grid) and proximity weight $p$.

    On start it shows the preset **honest1**, and its two images are used until you upload your
    own (without that preset: two built-in images, colour field → smiley). An uploaded image gets **zoom** and
    **x / y offset** sliders that pick the square cut-out (live preview, as in morph). Settings in
    the first block only take effect when you press **compute**; the animation controls act live.
    Under the canvas: **♫ music** (quakes + arrows, bands set below), **save gif** and **save mp4**
    (with the music); below the result: save / load **presets**. Uploaded images and music stay
    in your browser (or on the machine running the notebook).
    """)
    return


@app.function
def synthetic_source(n):
    """Colourful test image: three sine colour fields, a yellow disc and a navy square."""
    v, u = np.mgrid[0:n, 0:n] / max(n - 1, 1)
    img = np.stack(
        [
            0.5 + 0.5 * np.sin(2 * np.pi * (u + 0.15)),
            0.5 + 0.5 * np.sin(2 * np.pi * (v + 0.45)),
            0.5 + 0.5 * np.sin(1.5 * np.pi * (u + v) + 1.0),
        ],
        axis=-1,
    )
    img[(u - 0.3) ** 2 + (v - 0.3) ** 2 < 0.18**2] = (0.98, 0.85, 0.15)
    img[(u > 0.58) & (u < 0.86) & (v > 0.56) & (v < 0.84)] = (0.08, 0.1, 0.3)
    return (img * 255).round().astype(np.uint8)


@app.function
def synthetic_target(n):
    """High-contrast test image: a yellow smiley on dark blue."""
    v, u = np.mgrid[0:n, 0:n] / max(n - 1, 1)
    img = np.empty((n, n, 3))
    img[:] = (0.08, 0.12, 0.32)
    r = np.hypot(u - 0.5, v - 0.5)
    img[r < 0.4] = (0.98, 0.82, 0.16)
    for ex in (0.36, 0.64):
        img[np.hypot(u - ex, v - 0.4) < 0.065] = (0.05, 0.05, 0.05)
    img[(r > 0.2) & (r < 0.27) & (v > 0.56)] = (0.05, 0.05, 0.05)
    return (img * 255).round().astype(np.uint8)


@app.function
def decode_image(data, max_side=MAX_UPLOAD_SIDE):
    """Image bytes -> RGB PIL image, EXIF rotation applied, shrunk to fit max_side × max_side."""
    im = ImageOps.exif_transpose(Image.open(io.BytesIO(data))).convert("RGB")
    im.thumbnail((max_side, max_side), Image.Resampling.LANCZOS)  # only ever shrinks
    return im


@app.function
def crop_square(im, n, zoom=1.0, x=0.0, y=0.0):
    """Square cut-out of a PIL image, resized to n×n RGB (uint8). Port of morph's CropScale.

    zoom 1 = the largest square that fits, zoom z = side min(w, h) / z.
    x, y in [-1, 1] slide the square inside the image: -1 left/top, 0 centre, 1 right/bottom.
    """
    w, h = im.size
    side = int(min(w, h, max(1.0, min(w, h) / max(float(zoom), 1.0))))
    x0 = int((np.clip(x, -1.0, 1.0) + 1.0) / 2.0 * (w - side))
    y0 = int((np.clip(y, -1.0, 1.0) + 1.0) / 2.0 * (h - side))
    im = im.crop((x0, y0, x0 + side, y0 + side))
    if side != n:
        im = im.resize((n, n), Image.Resampling.LANCZOS)
    return np.asarray(im, dtype=np.uint8)


@app.function
def load_square(data, n, zoom=1.0, x=0.0, y=0.0):
    """Decode image bytes and cut out an n×n square (centre crop with the defaults)."""
    return crop_square(decode_image(data), n, zoom, x, y)


@app.function
def flat_inputs(source, target):
    """Source colours S, target colours T (both (N², 3) float) and cell positions XY ((N², 2))."""
    n = source.shape[0]
    k = np.arange(n * n)
    xy = np.stack([k % n, k // n], axis=1) * (REF_SIDE / n)
    return (
        source.reshape(-1, 3).astype(np.float64),
        target.reshape(-1, 3).astype(np.float64),
        xy.astype(np.float64),
    )


@app.function
def cell_cost(S, T, XY, src, pos, proximity):
    """Cost of putting source cells `src` on positions `pos` (arrays of equal length)."""
    dc = S[src] - T[pos]
    dp = XY[src] - XY[pos]
    d2 = (dp * dp).sum(-1)
    return COLOUR_WEIGHT * (dc * dc).sum(-1) + (proximity * d2) ** 2


@app.function
def total_cost(source, target, perm, proximity):
    """Total cost of an assignment; perm[k] = source cell shown at position k."""
    S, T, XY = flat_inputs(source, target)
    return float(cell_cost(S, T, XY, np.asarray(perm), np.arange(len(perm)), proximity).sum())


@app.function
def swap_search(source, target, proximity=13.0, rounds=400, seed=0, proposals=1.0):
    """Randomised pairwise-swap search, vectorised.

    Each round draws `proposals × N²` random pairs (a, b) with b inside a square window around a,
    keeps a disjoint subset, and swaps every kept pair whose swap lowers the cost. Disjoint swaps
    don't interact, so the total cost never goes up. The window shrinks geometrically from N to 2
    over the first 80 % of the rounds (morph: ×0.99 per generation, floor 2).
    Returns (perm, cost_history) with perm[k] = source cell at position k.
    """
    n = source.shape[0]
    count = n * n
    S, T, XY = flat_inputs(source, target)
    rng = np.random.default_rng(seed)
    perm = np.arange(count)
    cur = cell_cost(S, T, XY, perm, perm, proximity)  # cost per position
    history = [float(cur.sum())]
    m = max(1, int(proposals * count))
    ids = np.arange(m)
    hold = max(1, int(0.8 * rounds))
    for r in range(rounds):
        w = int(max(2.0, n * (2.0 / n) ** min(1.0, r / hold)))
        a = rng.integers(0, count, m)
        bx = np.clip(a % n + rng.integers(-w, w + 1, m), 0, n - 1)
        by = np.clip(a // n + rng.integers(-w, w + 1, m), 0, n - 1)
        b = by * n + bx
        # keep pair i only if it is the first pair touching both of its cells -> disjoint pairs
        first = np.full(count, m)
        np.minimum.at(first, a, ids)
        np.minimum.at(first, b, ids)
        keep = (a != b) & (first[a] == ids) & (first[b] == ids)
        a, b = a[keep], b[keep]
        pa, pb = perm[a], perm[b]
        new_a = cell_cost(S, T, XY, pb, a, proximity)
        new_b = cell_cost(S, T, XY, pa, b, proximity)
        better = new_a + new_b < cur[a] + cur[b]
        a, b = a[better], b[better]
        perm[a], perm[b] = pb[better], pa[better]
        cur[a], cur[b] = new_a[better], new_b[better]
        history.append(float(cur.sum()))
    return perm, history


@app.function
def exact_assignment(source, target, proximity=13.0):
    """Optimal assignment (scipy linear_sum_assignment on the dense (N²)×(N²) cost matrix)."""
    S, T, XY = flat_inputs(source, target)
    colour = (T * T).sum(1)[:, None] + (S * S).sum(1)[None, :] - 2.0 * T @ S.T
    np.maximum(colour, 0.0, out=colour)
    d2 = (XY[:, 0, None] - XY[None, :, 0]) ** 2
    d2 += (XY[:, 1, None] - XY[None, :, 1]) ** 2
    cost = COLOUR_WEIGHT * colour + (proximity * d2) ** 2  # rows: positions, cols: source cells
    del colour, d2
    rows, cols = linear_sum_assignment(cost)
    perm = np.empty(len(rows), dtype=np.int64)
    perm[rows] = cols
    return perm


@app.function
def run_morph(source, target, algorithm="swap search", proximity=13.0, rounds=400, seed=0):
    """Compute both assignments and their numbers; the result dict feeds the preview and the widget.

    perm: A → B (source cells arranged as the target, B′); perm_ba: B → A with the same
    settings (target cells arranged as the source, A′), for the widget's full cycle.
    """
    n = source.shape[0]

    def solve(s, t):
        if algorithm == "exact":
            return exact_assignment(s, t, proximity), None
        return swap_search(s, t, proximity, rounds, seed)

    t0 = time.perf_counter()
    perm, history = solve(source, target)
    t1 = time.perf_counter()
    perm_ba, history_ba = solve(target, source)
    t2 = time.perf_counter()
    return dict(
        n=n,
        algorithm=algorithm,
        proximity=proximity,
        perm=perm,
        history=history,
        seconds=t1 - t0,
        cost=total_cost(source, target, perm, proximity),
        identity_cost=total_cost(source, target, np.arange(n * n), proximity),
        perm_ba=perm_ba,
        history_ba=history_ba,
        seconds_ba=t2 - t1,
        cost_ba=total_cost(target, source, perm_ba, proximity),
        source=source,
        target=target,
        stamp=time.time_ns() % 2**31,
    )


@app.function
def png_bytes(img, size=192):
    """uint8 n×n×3 array -> PNG bytes, upscaled without smoothing."""
    out = io.BytesIO()
    Image.fromarray(img).resize((size, size), Image.Resampling.NEAREST).save(out, format="PNG")
    return out.getvalue()


@app.function
def data_url(img, size):
    """Inline PNG for live previews: no virtual file that can expire while a slider is dragged."""
    return "data:image/png;base64," + base64.b64encode(png_bytes(img, size)).decode()


@app.function
def crop_panel(file, zoom, x, y, im, builtin, label="built-in image"):
    """Upload button, live preview of the cut-out and (for an uploaded image) its crop sliders.

    Returns (preview array, panel). Like morph's image_crop_gui. builtin(n) gives the n×n image
    used without an upload, label names it.
    """
    if im is None:
        preview = builtin(PREVIEW_SIDE)
        controls = [mo.md(f"<small>{label}; upload one to zoom / move the cut-out</small>")]
    else:
        preview = crop_square(im, PREVIEW_SIDE, zoom.value, x.value, y.value)
        controls = [zoom, x, y]
    panel = mo.vstack([file, mo.image(data_url(preview, PREVIEW_SIDE), width=PREVIEW_SIDE), *controls], gap=0.5)
    return preview, panel


@app.function
def widget_payload(result):
    """Both images' colours (N²·3 bytes each) and both assignments (uint16 LE) as base64."""

    def b64(a, dtype):
        return base64.b64encode(np.asarray(a).astype(dtype).tobytes()).decode()

    return dict(
        n=int(result["n"]),
        colors=b64(result["source"].reshape(-1, 3), np.uint8),
        assignment=b64(result["perm"], "<u2"),
        colors_b=b64(result["target"].reshape(-1, 3), np.uint8),
        assignment_ba=b64(result["perm_ba"], "<u2"),
        job=int(result["stamp"]),
    )


@app.function
def hz_steps(decades=((10, 100), (100, 1000), (1000, 10000)), per_decade=90):
    """Slider stops for the music bands: 90 equal stops per decade (10–100 in 1 Hz, 100–1000 in
    10 Hz, 1000–10000 in 100 Hz). Each decade gets the same slider length, linear inside it."""
    stops = []
    for lo, hi in decades:
        step = (hi - lo) / per_decade
        stops += [round(lo + k * step) for k in range(per_decade)]
    return stops + [decades[-1][1]]


@app.function
def widget_source():
    """widget.js for anywidget's _esm: the local file (hot reload) or, in the browser, a URL:
    next to the page if it is served there (an html-wasm export), else the published copy."""
    local = HERE / "widget.js"
    if local.is_file():
        return local
    loc = mo.notebook_location()
    if loc is not None and str(loc).startswith("http"):
        url = str(loc).rstrip("/") + "/widget.js"
        try:
            import js  # Pyodide: a synchronous request is fine, the kernel runs in a web worker

            req = js.XMLHttpRequest.new()
            req.open("HEAD", url, False)
            req.send(None)
            if req.status == 200 and "javascript" in str(req.getResponseHeader("content-type") or ""):
                return url
        except Exception:  # noqa: BLE001 - any failure: use the published copy
            pass
    return WIDGET_URL


@app.function
def preset_folders():
    """Preset roots: morph-py's own folder (save + load) and the Rust morph's presets (load)."""
    return {"morph-py": HERE / "presets", "morph": HERE.parent / "morph" / "presets"}


@app.function
def list_presets(folders=None):
    """{"root/name": folder} for every folder with source.png, target.png and assignments.json."""
    found = {}
    for label, root in (folders or preset_folders()).items():
        if root.is_dir():
            for d in sorted(root.iterdir()):
                if all((d / f).is_file() for f in ("source.png", "target.png", "assignments.json")):
                    found[f"{label}/{d.name}"] = d
    return found


@app.function
def save_preset(result, name, root):
    """Save a result in morph's preset format plus settings.json; a taken name gets _2, _3, …

    source.png / target.png: the N×N cut-outs, output.png: source cells rearranged,
    assignments.json: perm (position k shows source cell perm[k]); for the cycle also
    assignments_ba.json / output_ba.png: target cells arranged as the source.
    """
    safe = re.sub(r"[^A-Za-z0-9._-]+", "-", name.strip()).strip("-.") or time.strftime("morph-%Y%m%d-%H%M%S")
    folder, k = root / safe, 2
    while folder.exists():
        folder, k = root / f"{safe}_{k}", k + 1
    folder.mkdir(parents=True)
    n = result["n"]
    perm = np.asarray(result["perm"])
    Image.fromarray(result["source"]).save(folder / "source.png")
    Image.fromarray(result["target"]).save(folder / "target.png")
    Image.fromarray(result["source"].reshape(-1, 3)[perm].reshape(n, n, 3)).save(folder / "output.png")
    (folder / "assignments.json").write_text(json.dumps([int(v) for v in perm]))
    perm_ba = np.asarray(result["perm_ba"])
    Image.fromarray(result["target"].reshape(-1, 3)[perm_ba].reshape(n, n, 3)).save(folder / "output_ba.png")
    (folder / "assignments_ba.json").write_text(json.dumps([int(v) for v in perm_ba]))
    settings = {
        key: result.get(key)
        for key in ("n", "algorithm", "proximity", "seconds", "cost", "identity_cost", "seconds_ba", "cost_ba")
    }
    settings.update(result.get("settings") or {})
    (folder / "settings.json").write_text(json.dumps(settings, indent=2, default=float))
    return folder


@app.function
def open_image(path):
    """RGB array of an image file. In the browser, a file that arrived broken (molab copies the
    repo as text) is fetched from the repo on GitHub instead."""
    try:
        return np.asarray(Image.open(path).convert("RGB"))
    except OSError:
        if not IN_BROWSER:
            raise
    try:
        rel = Path(path).resolve().relative_to(HERE.parent).as_posix()
    except ValueError:
        raise OSError(f"{path} is not a valid image") from None
    import js  # Pyodide: a synchronous request is fine, the kernel runs in a web worker

    req = js.XMLHttpRequest.new()
    req.open("GET", REPO_RAW + rel, False)
    req.overrideMimeType("text/plain; charset=x-user-defined")  # raw bytes, one per char
    req.send(None)
    if req.status != 200:
        raise OSError(f"{path} is broken and {REPO_RAW + rel} gave HTTP {req.status}")
    data = bytes(ord(c) & 0xFF for c in req.responseText)
    return np.asarray(Image.open(io.BytesIO(data)).convert("RGB"))


@app.function
def preset_images(folder):
    """(source, target) of a preset folder as PIL images, or None if missing / unreadable."""
    try:
        return tuple(Image.fromarray(open_image(folder / f)) for f in ("source.png", "target.png"))
    except (OSError, ValueError):
        return None


@app.function
def load_preset(folder):
    """Preset folder -> the same result dict as run_morph (proximity / cost None if unknown)."""
    src = open_image(folder / "source.png")
    tgt = open_image(folder / "target.png")
    perm = np.asarray(json.loads((folder / "assignments.json").read_text()), dtype=np.int64)
    n = src.shape[0]
    if src.shape != (n, n, 3) or tgt.shape != src.shape:
        raise ValueError(f"source {src.shape[:2]} and target {tgt.shape[:2]} must be the same square")
    def is_perm(a):
        return a.shape == (n * n,) and np.array_equal(np.sort(a), np.arange(n * n))

    if n * n > 65536 or not is_perm(perm):
        raise ValueError(f"assignments.json must be a permutation of the {n}×{n} cells (N ≤ 256)")
    # B → A: stored since the cycle exists; older presets and morph's get the inverse of A → B
    # (same total cost: the cost is symmetric, but the cells retrace their paths)
    ba_file = folder / "assignments_ba.json"
    perm_ba = np.asarray(json.loads(ba_file.read_text()), dtype=np.int64) if ba_file.is_file() else np.argsort(perm)
    if not is_perm(perm_ba):
        raise ValueError(f"assignments_ba.json must be a permutation of the {n}×{n} cells")
    settings_file = folder / "settings.json"
    settings = json.loads(settings_file.read_text()) if settings_file.is_file() else {}
    p = settings.get("proximity")
    return dict(
        n=n,
        algorithm=f"preset {folder.name}" + ("" if ba_file.is_file() else " (B → A = inverse of A → B)"),
        proximity=p,
        perm=perm,
        history=None,
        seconds=0.0,
        cost=total_cost(src, tgt, perm, p) if p is not None else None,
        identity_cost=total_cost(src, tgt, np.arange(n * n), p) if p is not None else None,
        perm_ba=perm_ba,
        history_ba=None,
        seconds_ba=0.0,
        cost_ba=total_cost(tgt, src, perm_ba, p) if p is not None else None,
        source=src,
        target=tgt,
        stamp=time.time_ns() % 2**31,
        settings=settings,
    )


@app.function
def preset_zip(result, name):
    """(file name, bytes) of a .zip holding one preset folder (same files as save_preset)."""
    with tempfile.TemporaryDirectory() as tmp:
        folder = save_preset(result, name, Path(tmp))
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
            for f in sorted(folder.iterdir()):
                z.write(f, f"{folder.name}/{f.name}")
    return f"{folder.name}.zip", buf.getvalue()


@app.function
def load_preset_zip(data, name="preset"):
    """Result dict from a preset .zip (files at the top or in one folder; other files ignored)."""
    wanted = {"source.png", "target.png", "output.png", "output_ba.png", "assignments.json", "assignments_ba.json", "settings.json"}
    with tempfile.TemporaryDirectory() as tmp, zipfile.ZipFile(io.BytesIO(data)) as z:
        folder = Path(tmp) / re.sub(r"[^A-Za-z0-9._-]+", "-", Path(name).stem).strip("-.") or "preset"
        folder.mkdir()
        for info in z.infolist():
            base = Path(info.filename).name  # flatten: no paths from the archive are used
            if base in wanted and not info.is_dir():
                (folder / base).write_bytes(z.read(info))
        missing = {"source.png", "target.png", "assignments.json"} - {f.name for f in folder.iterdir()}
        if missing:
            raise ValueError(f"not a preset zip, missing {', '.join(sorted(missing))}")
        return load_preset(folder)


@app.cell
def _():
    # One place for the start values: controls and widget read these.
    DEFAULTS = dict(
        n=64,
        algorithm="swap search",
        proximity=13.0,
        rounds=400,
        seed=0,
        zoom=1.0,
        offset=0.0,
        playing=True,
        reverse=False,
        speed=1.0,
        motion="physics",
        pull=1.0,
        cell_size=1.0,
        traces=False,
        loop="off",
        fade=2.0,
        quake_on=True,
        quake_band=[30, 150],
        quake_db=-60,
        quake_strength=1.0,
        quake_radius=0.15,
        arrow_on=True,
        arrow_band=[1000, 4000],
        arrow_db=-60,
        arrow_strength=1.0,
        arrow_width=0.06,
        gif_size=400,
        mp4_size=1024,
    )
    # The start preset's assignment settings, so 'compute' on its images reproduces it.
    try:
        _st = json.loads((DEFAULT_PRESET / "settings.json").read_text())
        if int(_st["n"]) in GRID_SIZES and _st.get("algorithm") in ("swap search", "exact"):
            DEFAULTS.update(
                n=int(_st["n"]), algorithm=_st["algorithm"], proximity=float(_st["proximity"]),
                rounds=int(_st.get("rounds", DEFAULTS["rounds"])), seed=int(_st.get("seed", DEFAULTS["seed"])),
            )
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return (DEFAULTS,)


@app.cell
def _(DEFAULTS):
    # Assignment settings: only read when 'compute' is pressed.
    source_file = mo.ui.file(filetypes=[".png", ".jpg", ".jpeg", ".webp"], label="source image")
    target_file = mo.ui.file(filetypes=[".png", ".jpg", ".jpeg", ".webp"], label="target image")
    # Cut-out of each uploaded image (morph's zoom / x-off. / y-off. sliders): zoom 1 = largest
    # square that fits, x / y slide it from left/top (-1) through centre (0) to right/bottom (1).
    src_zoom = mo.ui.slider(start=1.0, stop=5.0, step=0.05, value=DEFAULTS["zoom"], show_value=True, label="zoom")
    src_x = mo.ui.slider(start=-1.0, stop=1.0, step=0.02, value=DEFAULTS["offset"], show_value=True, label="x offset")
    src_y = mo.ui.slider(start=-1.0, stop=1.0, step=0.02, value=DEFAULTS["offset"], show_value=True, label="y offset")
    tgt_zoom = mo.ui.slider(start=1.0, stop=5.0, step=0.05, value=DEFAULTS["zoom"], show_value=True, label="zoom")
    tgt_x = mo.ui.slider(start=-1.0, stop=1.0, step=0.02, value=DEFAULTS["offset"], show_value=True, label="x offset")
    tgt_y = mo.ui.slider(start=-1.0, stop=1.0, step=0.02, value=DEFAULTS["offset"], show_value=True, label="y offset")
    n_select = mo.ui.dropdown(options=[str(s) for s in GRID_SIZES], value=str(DEFAULTS["n"]), label="grid N")
    algo_select = mo.ui.dropdown(options=["swap search", "exact"], value=DEFAULTS["algorithm"], label="algorithm")
    proximity_slider = mo.ui.slider(start=0.0, stop=50.0, step=0.5, value=DEFAULTS["proximity"], show_value=True, label="proximity")
    rounds_slider = mo.ui.slider(start=50, stop=2000, step=50, value=DEFAULTS["rounds"], show_value=True, label="swap rounds")
    seed_input = mo.ui.number(start=0, stop=2**31 - 1, step=1, value=DEFAULTS["seed"], label="seed")
    compute_button = mo.ui.run_button(label="compute")

    # Animation settings: pushed live into the widget.
    play_switch = mo.ui.switch(value=DEFAULTS["playing"], label="play")
    restart_button = mo.ui.button(value=0, on_click=lambda count: count + 1, label="restart")
    reverse_switch = mo.ui.switch(value=DEFAULTS["reverse"], label="reverse (target → source)")
    speed_slider = mo.ui.slider(start=0.25, stop=8.0, step=0.25, value=DEFAULTS["speed"], show_value=True, label="steps / frame")
    motion_select = mo.ui.dropdown(options=["physics", "eased"], value=DEFAULTS["motion"], label="motion")
    pull_slider = mo.ui.slider(start=0.25, stop=4.0, step=0.05, value=DEFAULTS["pull"], show_value=True, label="pull")
    size_slider = mo.ui.slider(start=0.5, stop=2.0, step=0.05, value=DEFAULTS["cell_size"], show_value=True, label="cell size")
    traces_switch = mo.ui.switch(value=DEFAULTS["traces"], label="traces")
    # off / ping-pong (A → B′ → A) / full cycle (A → B′ ⇢ B → A′ ⇢ A, ⇢ = crossfade to the original)
    loop_select = mo.ui.dropdown(
        options={"off": "off", "A → B′ → A": "pingpong", "cycle A → B′ ⇢ B → A′ ⇢ A": "cycle"},
        value="off",
        label="loop",
    )
    fade_slider = mo.ui.slider(start=0.5, stop=6.0, step=0.25, value=DEFAULTS["fade"], show_value=True, label="cycle fade (s)")
    quake_strength_slider = mo.ui.slider(start=0.0, stop=3.0, step=0.1, value=DEFAULTS["quake_strength"], show_value=True, label="quake strength")
    quake_radius_slider = mo.ui.slider(start=0.05, stop=0.5, step=0.01, value=DEFAULTS["quake_radius"], show_value=True, label="quake radius (× image)")
    # Music bands: 10 Hz … 10 kHz, one third of the slider per decade (see hz_steps).
    quake_band_slider = mo.ui.range_slider(steps=hz_steps(), value=DEFAULTS["quake_band"], show_value=True, label="quake band (Hz)")
    arrow_band_slider = mo.ui.range_slider(steps=hz_steps(), value=DEFAULTS["arrow_band"], show_value=True, label="arrow band (Hz)")
    arrow_strength_slider = mo.ui.slider(start=0.0, stop=3.0, step=0.1, value=DEFAULTS["arrow_strength"], show_value=True, label="arrow strength")
    arrow_width_slider = mo.ui.slider(start=0.02, stop=0.25, step=0.01, value=DEFAULTS["arrow_width"], show_value=True, label="arrow width (× image)")
    # A kick only counts when the band's loudest bin reaches this level (analyser range −90…−20 dB).
    quake_db_slider = mo.ui.slider(start=-90, stop=-20, step=1, value=DEFAULTS["quake_db"], show_value=True, label="quake threshold (dB)")
    arrow_db_slider = mo.ui.slider(start=-90, stop=-20, step=1, value=DEFAULTS["arrow_db"], show_value=True, label="arrow threshold (dB)")
    quake_switch = mo.ui.switch(value=DEFAULTS["quake_on"], label="quakes")
    arrow_switch = mo.ui.switch(value=DEFAULTS["arrow_on"], label="arrows")
    gif_size_select = mo.ui.dropdown(options=["256", "400", "512"], value=str(DEFAULTS["gif_size"]), label="gif px")
    mp4_size_select = mo.ui.dropdown(options=["512", "1024"], value=str(DEFAULTS["mp4_size"]), label="mp4 px")

    # Presets: save the current result / load a saved one (morph-py/presets, ../morph/presets).
    preset_name = mo.ui.text(placeholder="name (empty: date + time)", label="preset")
    save_button = mo.ui.run_button(label="save preset")
    preset_upload = mo.ui.file(filetypes=[".zip"], label="load preset .zip")
    return (
        algo_select,
        arrow_band_slider,
        arrow_db_slider,
        arrow_switch,
        arrow_strength_slider,
        arrow_width_slider,
        compute_button,
        gif_size_select,
        mp4_size_select,
        loop_select,
        fade_slider,
        motion_select,
        n_select,
        play_switch,
        preset_name,
        preset_upload,
        proximity_slider,
        pull_slider,
        quake_band_slider,
        quake_db_slider,
        quake_radius_slider,
        quake_strength_slider,
        quake_switch,
        restart_button,
        reverse_switch,
        rounds_slider,
        save_button,
        seed_input,
        size_slider,
        source_file,
        speed_slider,
        src_x,
        src_y,
        src_zoom,
        target_file,
        tgt_x,
        tgt_y,
        tgt_zoom,
        traces_switch,
    )


@app.cell
def _():
    # Images used without an upload (previews and compute): the start preset's, else built-in.
    _imgs = preset_images(DEFAULT_PRESET) if DEFAULT_PRESET.is_dir() else None
    if _imgs:
        def default_source(n):
            return crop_square(_imgs[0], n)

        def default_target(n):
            return crop_square(_imgs[1], n)

        default_label = f"image of the preset {DEFAULT_PRESET.name}"
    else:
        default_source, default_target = synthetic_source, synthetic_target
        default_label = "built-in image"
    return default_label, default_source, default_target


@app.cell
def _(source_file, target_file):
    # Decode each upload once (EXIF-rotated, max 1024 px); crop sliders then only re-cut it.
    _src = source_file.contents()
    _tgt = target_file.contents()
    source_img = decode_image(_src) if _src else None
    target_img = decode_image(_tgt) if _tgt else None
    return source_img, target_img


@app.cell
def _(
    algo_select,
    compute_button,
    default_label,
    default_source,
    default_target,
    n_select,
    proximity_slider,
    rounds_slider,
    seed_input,
    source_file,
    source_img,
    src_x,
    src_y,
    src_zoom,
    target_file,
    target_img,
    tgt_x,
    tgt_y,
    tgt_zoom,
):
    # Live previews of both cut-outs and their 50 % overlap (as in morph's setup dialog).
    _src_prev, _src_panel = crop_panel(source_file, src_zoom, src_x, src_y, source_img, default_source, default_label)
    _tgt_prev, _tgt_panel = crop_panel(target_file, tgt_zoom, tgt_x, tgt_y, target_img, default_target, default_label)
    _overlap = ((_src_prev.astype(np.uint16) + _tgt_prev) // 2).astype(np.uint8)
    mo.vstack(
        [
            mo.hstack(
                [
                    _src_panel,
                    mo.vstack([mo.md("<small>overlap</small>"), mo.image(data_url(_overlap, 96), width=96)], align="center"),
                    _tgt_panel,
                ],
                justify="start",
                align="start",
                gap=2,
            ),
            mo.hstack([n_select, algo_select, proximity_slider], justify="start", gap=2),
            mo.hstack([rounds_slider, seed_input, compute_button], justify="start", gap=2),
        ],
        gap=1,
    )
    return


@app.cell
def _():
    get_result, set_result = mo.state(None)
    return get_result, set_result


@app.cell
def _(
    algo_select,
    compute_button,
    default_source,
    default_target,
    get_result,
    n_select,
    proximity_slider,
    rounds_slider,
    seed_input,
    set_result,
    source_file,
    source_img,
    src_x,
    src_y,
    src_zoom,
    target_file,
    target_img,
    tgt_x,
    tgt_y,
    tgt_zoom,
):
    # Runs on the first load and on 'compute'. Other control changes only re-run this cell
    # to show the hint; the last result (and the running animation) stays. The first load
    # shows the default preset if there is one.
    _n = int(n_select.value)
    _first = get_result() is None and not compute_button.value
    _start = None  # the start preset, or why it could not be loaded
    if _first and DEFAULT_PRESET.is_dir():
        try:
            set_result(load_preset(DEFAULT_PRESET))
            _start = True
        except (OSError, ValueError) as _e:
            _start = f"<small>start preset **{DEFAULT_PRESET.name}** not loaded ({_e}); showing the built-in images</small>"
    if _start is True:
        _note = mo.md(
            f"<small>showing the preset **{DEFAULT_PRESET.name}**; upload images and press **compute** for your own</small>"
        )
    elif not (compute_button.value or get_result() is None):
        _note = mo.md("<small>changed settings apply after **compute**</small>")
    elif algo_select.value == "exact" and _n > EXACT_MAX_N:
        _note = mo.callout(
            mo.md(
                f"**exact** needs a dense {_n * _n} × {_n * _n} cost matrix; it is enabled only for "
                f"N ≤ {EXACT_MAX_N}. Pick a smaller N or *swap search*."
            ),
            kind="warn",
        )
    else:
        _r = run_morph(
            default_source(_n)
            if source_img is None
            else crop_square(source_img, _n, src_zoom.value, src_x.value, src_y.value),
            default_target(_n)
            if target_img is None
            else crop_square(target_img, _n, tgt_zoom.value, tgt_x.value, tgt_y.value),
            algorithm=algo_select.value,
            proximity=float(proximity_slider.value),
            rounds=int(rounds_slider.value),
            seed=int(seed_input.value),
        )
        # what produced this result, for presets (None = no upload: default_label's image)
        _r["settings"] = dict(
            rounds=int(rounds_slider.value),
            seed=int(seed_input.value),
            source=None if source_img is None else dict(
                file=source_file.name(), zoom=src_zoom.value, x=src_x.value, y=src_y.value
            ),
            target=None if target_img is None else dict(
                file=target_file.name(), zoom=tgt_zoom.value, x=tgt_x.value, y=tgt_y.value
            ),
        )
        set_result(_r)
        _note = mo.md(_start or "")
    _note
    return


@app.cell
def _(get_result):
    result = get_result()
    return (result,)


@app.cell
def _(result):
    _n = result["n"]
    _out = result["source"].reshape(-1, 3)[result["perm"]].reshape(_n, _n, 3)
    _out_ba = result["target"].reshape(-1, 3)[result["perm_ba"]].reshape(_n, _n, 3)
    _hist = result["history"]
    _rounds = f" · {len(_hist) - 1} rounds" if _hist else ""
    if result["proximity"] is None:  # a preset without settings.json (e.g. one of morph's)
        _line = f"**{result['algorithm']}** · N = {_n} ({_n * _n} cells) · proximity unknown, no cost shown"
    else:
        _line = (
            f"**{result['algorithm']}** · N = {_n} ({_n * _n} cells) · proximity {result['proximity']:g}"
            f"{_rounds} · {result['seconds']:.2f} s + {result['seconds_ba']:.2f} s (B → A)  \n"
            f"total cost A → B **{result['cost']:.4g}**, B → A **{result['cost_ba']:.4g}** "
            f"(identity {result['identity_cost']:.4g}; {result['cost'] / result['identity_cost']:.1%} "
            f"and {result['cost_ba'] / result['identity_cost']:.1%} of it)"
        )
    mo.vstack(
        [
            mo.hstack(
                [
                    mo.image(io.BytesIO(png_bytes(result["source"])), caption="source"),
                    mo.image(io.BytesIO(png_bytes(result["target"])), caption="target"),
                    mo.image(io.BytesIO(png_bytes(_out)), caption="B′ (source cells as target)"),
                    mo.image(io.BytesIO(png_bytes(_out_ba)), caption="A′ (target cells as source)"),
                ],
                justify="start",
                gap=1,
            ),
            mo.md(_line),
        ]
    )
    return


@app.cell
def _():
    get_preset_version, set_preset_version = mo.state(0)
    return get_preset_version, set_preset_version


@app.cell
def _(get_preset_version):
    get_preset_version()  # re-list after a save
    preset_paths = list_presets()
    preset_select = mo.ui.dropdown(options=list(preset_paths), label="saved")
    load_button = mo.ui.run_button(label="load")
    return load_button, preset_paths, preset_select


@app.cell
def _(load_button, preset_name, preset_select, preset_upload, result, save_button):
    # Folders on disk when run locally; in the browser only .zip download / upload.
    _zip_name, _zip = preset_zip(result, preset_name.value)
    _download = mo.download(data=_zip, filename=_zip_name, mimetype="application/zip", label="download preset .zip")
    _row = [preset_name, _download, preset_upload]
    if not IN_BROWSER:
        _row = [preset_name, save_button, _download, mo.md("·"), preset_select, load_button, preset_upload]
    mo.hstack(_row, justify="start", gap=1, wrap=True)
    return


@app.cell
def _(preset_name, result, save_button, set_preset_version):
    # Save the result that is on screen (computed or loaded) as morph-py/presets/<name>/.
    _msg = mo.md("")
    if save_button.value:
        _folder = save_preset(result, preset_name.value, preset_folders()["morph-py"])
        set_preset_version(lambda v: v + 1)
        _msg = mo.md(f"<small>saved `{_folder.relative_to(HERE.parent)}`</small>")
    _msg
    return


@app.cell
def _(preset_upload, set_result):
    # An uploaded preset .zip replaces the result, like 'load'.
    _msg = mo.md("")
    if preset_upload.value:
        try:
            set_result(load_preset_zip(preset_upload.contents(), preset_upload.name()))
            _msg = mo.md(f"<small>loaded **{preset_upload.name()}**</small>")
        except (OSError, ValueError, zipfile.BadZipFile) as _e:
            _msg = mo.callout(mo.md(f"can't load **{preset_upload.name()}**: {_e}"), kind="danger")
    _msg
    return


@app.cell
def _(load_button, preset_paths, preset_select, set_result):
    # A loaded preset replaces the result; the widget starts a fresh run with it.
    _msg = mo.md("")
    if load_button.value and preset_select.value:
        try:
            set_result(load_preset(preset_paths[preset_select.value]))
            _msg = mo.md(f"<small>loaded **{preset_select.value}**</small>")
        except (OSError, ValueError) as _e:
            _msg = mo.callout(mo.md(f"can't load **{preset_select.value}**: {_e}"), kind="danger")
    _msg
    return


@app.cell
def _(
    arrow_band_slider,
    arrow_db_slider,
    arrow_strength_slider,
    arrow_switch,
    arrow_width_slider,
    gif_size_select,
    mp4_size_select,
    loop_select,
    fade_slider,
    motion_select,
    play_switch,
    pull_slider,
    quake_band_slider,
    quake_db_slider,
    quake_radius_slider,
    quake_strength_slider,
    quake_switch,
    restart_button,
    reverse_switch,
    size_slider,
    speed_slider,
    traces_switch,
):
    mo.vstack(
        [
            mo.hstack([play_switch, restart_button, reverse_switch, traces_switch, motion_select], justify="start", gap=2),
            mo.hstack([loop_select, fade_slider], justify="start", gap=2),
            mo.hstack([speed_slider, pull_slider, size_slider, gif_size_select, mp4_size_select], justify="start", gap=2),
            mo.md(
                "<small>**♫ music** (button under the canvas): kicks in each band that reach its dB "
                "threshold trigger quakes / arrows; the spectrum under the canvas shows bands and thresholds</small>"
            ),
            mo.hstack([quake_switch, quake_band_slider, quake_db_slider, quake_strength_slider, quake_radius_slider], justify="start", gap=2, wrap=True),
            mo.hstack([arrow_switch, arrow_band_slider, arrow_db_slider, arrow_strength_slider, arrow_width_slider], justify="start", gap=2, wrap=True),
        ]
    )
    return


@app.cell
def _(DEFAULTS):
    class MorphWidget(anywidget.AnyWidget):
        # Re-run this cell after editing widget.js (or use ANYWIDGET_HMR=1 + watchfiles).
        _esm = widget_source()
        _css = """
        .morph-root { display: flex; flex-direction: column; gap: 6px; width: 512px; max-width: 100%; }
        .morph-canvas {
          width: 512px; height: 512px; max-width: 100%; display: block; border-radius: 6px;
          image-rendering: pixelated; background: #0b0d14; border: 1px solid rgba(128, 128, 140, 0.35);
        }
        .morph-info { font: 12px ui-monospace, SFMono-Regular, Menlo, monospace; opacity: 0.75; }
        .morph-bar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
        .morph-btn {
          font: 12px ui-monospace, SFMono-Regular, Menlo, monospace; padding: 3px 10px; border-radius: 4px;
          border: 1px solid rgba(128, 128, 140, 0.5); background: transparent; color: inherit; cursor: pointer;
        }
        .morph-btn:disabled { opacity: 0.5; cursor: progress; }
        .morph-audio { height: 30px; max-width: 280px; }
        .morph-spec { display: flex; flex-direction: column; gap: 3px; }
        .morph-spec-canvas {
          width: 512px; height: 100px; max-width: 100%; display: block; border-radius: 4px; cursor: crosshair;
          border: 1px solid rgba(128, 128, 140, 0.35);
        }
        .morph-spec-legend { font-size: 11px; white-space: pre-line; }
        """
        payload = traitlets.Dict({}).tag(sync=True)
        playing = traitlets.Bool(DEFAULTS["playing"]).tag(sync=True)
        reverse = traitlets.Bool(DEFAULTS["reverse"]).tag(sync=True)
        speed = traitlets.Float(DEFAULTS["speed"]).tag(sync=True)
        motion = traitlets.Unicode(DEFAULTS["motion"]).tag(sync=True)
        pull = traitlets.Float(DEFAULTS["pull"]).tag(sync=True)
        cell_size = traitlets.Float(DEFAULTS["cell_size"]).tag(sync=True)
        traces = traitlets.Bool(DEFAULTS["traces"]).tag(sync=True)
        restart_token = traitlets.Int(0).tag(sync=True)
        loop = traitlets.Unicode(DEFAULTS["loop"]).tag(sync=True)
        fade = traitlets.Float(DEFAULTS["fade"]).tag(sync=True)
        quake_strength = traitlets.Float(DEFAULTS["quake_strength"]).tag(sync=True)
        quake_radius = traitlets.Float(DEFAULTS["quake_radius"]).tag(sync=True)
        quake_band = traitlets.List(traitlets.Float(), DEFAULTS["quake_band"]).tag(sync=True)
        arrow_band = traitlets.List(traitlets.Float(), DEFAULTS["arrow_band"]).tag(sync=True)
        arrow_strength = traitlets.Float(DEFAULTS["arrow_strength"]).tag(sync=True)
        arrow_width = traitlets.Float(DEFAULTS["arrow_width"]).tag(sync=True)
        quake_on = traitlets.Bool(DEFAULTS["quake_on"]).tag(sync=True)
        arrow_on = traitlets.Bool(DEFAULTS["arrow_on"]).tag(sync=True)
        quake_db = traitlets.Float(DEFAULTS["quake_db"]).tag(sync=True)
        arrow_db = traitlets.Float(DEFAULTS["arrow_db"]).tag(sync=True)
        gif_size = traitlets.Int(DEFAULTS["gif_size"]).tag(sync=True)
        mp4_size = traitlets.Int(DEFAULTS["mp4_size"]).tag(sync=True)

    # Created once; results and controls are pushed into it, so the canvas is never rebuilt.
    morph = mo.ui.anywidget(MorphWidget())
    return (morph,)


@app.cell
def _(morph):
    morph
    return


@app.cell
def _(morph, result):
    # New assignment -> the widget starts a fresh run.
    morph.widget.payload = widget_payload(result)
    return


@app.cell
def _(
    arrow_band_slider,
    arrow_db_slider,
    arrow_strength_slider,
    arrow_switch,
    arrow_width_slider,
    gif_size_select,
    mp4_size_select,
    loop_select,
    fade_slider,
    morph,
    motion_select,
    play_switch,
    pull_slider,
    quake_band_slider,
    quake_db_slider,
    quake_radius_slider,
    quake_strength_slider,
    quake_switch,
    restart_button,
    reverse_switch,
    size_slider,
    speed_slider,
    traces_switch,
):
    # Live animation controls. Only changed traits are sent.
    _w = morph.widget
    _w.playing = play_switch.value
    _w.reverse = reverse_switch.value
    _w.speed = speed_slider.value
    _w.motion = motion_select.value
    _w.pull = pull_slider.value
    _w.cell_size = size_slider.value
    _w.traces = traces_switch.value
    _w.restart_token = restart_button.value
    _w.loop = loop_select.value
    _w.fade = fade_slider.value
    _w.quake_strength = quake_strength_slider.value
    _w.quake_radius = quake_radius_slider.value
    _w.quake_band = [float(v) for v in quake_band_slider.value]
    _w.arrow_band = [float(v) for v in arrow_band_slider.value]
    _w.arrow_strength = arrow_strength_slider.value
    _w.arrow_width = arrow_width_slider.value
    _w.quake_on = quake_switch.value
    _w.arrow_on = arrow_switch.value
    _w.quake_db = float(quake_db_slider.value)
    _w.arrow_db = float(arrow_db_slider.value)
    _w.gif_size = int(gif_size_select.value)
    _w.mp4_size = int(mp4_size_select.value)
    return


@app.cell(hide_code=True)
def _():
    mo.md(r"""
    ## How it works

    **Assignment.** *swap search* starts from the identity (every cell stays put) and runs a fixed
    number of rounds. Each round proposes $N^2$ random pairs $(a, b)$ with $b$ inside a square
    window around $a$, keeps a subset in which no cell appears twice, and swaps every kept pair
    whose swap lowers the summed cost. Because the kept swaps don't share cells, they can all be
    applied at once and the total cost never rises. The window starts at the whole image and
    shrinks to ±2 cells over the first 80 % of the rounds, so early rounds move cells far and late
    rounds polish locally. Same seed, same settings → same result. *exact* solves the assignment
    problem optimally with `scipy.optimize.linear_sum_assignment` on the full cost matrix
    (N ≤ 64).

    **Animation** (in the widget, JavaScript). *physics* ports morph's cell simulation: a pull
    toward the goal that grows with the cube of the elapsed time, a short-range push between
    overlapping cells, velocity matching with those neighbours, walls, damping and a speed limit.
    *eased* moves every cell along a straight line with an ease-in-out curve. **reverse** sends the
    cells back from wherever they are; **restart** puts them on their start positions.

    **loop**: *A → B′ → A* rests 1 s at the goal and flies back, forever (B′ = A's cells arranged
    as B; with reverse on it starts at B′). *cycle* shows both originals: A's cells fly to B′,
    rest, then every cell fades to the colour of the original B at its spot (**cycle fade**, in
    seconds at 1 step / frame), B rests, then B's own cells fly to A′ (B's cells arranged as A),
    which fades to the original A, and round again. That is why **compute** solves two
    assignments (A → B and B → A, same settings). At each turn B's cells take over exactly where
    A's cells are, so there is no jump. In the cycle, reverse starts on B.

    **save gif** (under the canvas) records a fresh run with the current animation settings in the
    browser: start image, the way there and, with **loop**, the way back (or the whole cycle with
    both fades), so the endless GIF has no jump. 20 fps, 1.5× the live pace (as morph), each leg
    ends when every cell is within 0.2 cells of its goal (max 240 frames per leg). Music does not
    go into the GIF.

    **save mp4** renders a video with the music: the whole track from start to end (without
    music: one leg / loop / cycle), with quakes and arrows, 60 fps, 512 or 1024 px (**mp4 px**).
    It is computed offline, frame by frame: frame *f* is time *f* / 60 s, the music analysis
    for it reads the decoded track at exactly that time, and both video and sound get their
    timestamps from the frame / sample index, so they cannot drift apart even when the export
    runs slower than real time. The live view keeps running meanwhile (the button becomes
    *cancel mp4*). H.264 video; sound as AAC where the browser can (Chrome / Edge on a Mac or
    Windows), otherwise MP3; both play in QuickTime. Needs Chrome or Edge (WebCodecs) and loads
    the MP4 libraries from esm.sh.

    **♫ music** plays an audio file inside the widget (it never goes to Python). Two frequency
    bands are followed separately (each auto-ranged per track; a kick = the band jumps up):

    - kicks in the **quake band** (default 30–150 Hz, the lows) start a **quake** at a random
      spot: cells within the radius get a random jump, then a fading shiver, weighted by
      distance to the centre;
    - kicks in the **arrow band** (default 1–4 kHz, snares / claps) send an invisible **arrow**
      from a random edge across the image. It swims on a sine path like a snake and pushes the
      cells it passes sideways, away from its path, so the image parts and closes behind it.

    The band sliders run from 10 Hz to 10 kHz with one third of the slider per decade (10–100 Hz
    in 1 Hz steps, 100–1000 in 10, 1000–10000 in 100). The analysis resolves about 23 Hz (one FFT
    bin), so very narrow low bands use one bin. A kick only counts when the loudest bin in the
    band reaches the band's **threshold** (dB, in the analyser's −90…−20 dB range; −90 = no
    threshold); the switches turn each effect on and off.

    The **spectrum** under the canvas (once music is loaded) has the same Hz scale as the band
    sliders. It shows the level per frequency (peak hold 0.25 s), the two bands with their
    threshold lines (a band flashes when it fires), the loudest frequency, and, under the mouse,
    the Hz and level there. Velocity is that level on a 0–127 scale (−90 dB = 0, −20 dB = 127). In *physics*
    the pushes go into the cells' velocities, so pull, push and alignment carry them on; in
    *eased* they are a spring displacement on top of the line. Pausing the animation pauses the
    music.

    **Presets** use morph's folder format (`source.png`, `target.png`, `output.png`,
    `assignments.json`) plus `settings.json` with the parameters. **download preset .zip** saves
    the result on screen as one file, **load preset .zip** opens one (loading skips the
    computation). Run locally, **save preset** also writes the folder to `morph-py/presets/`, and
    *saved* lists those and a sibling `morph/presets/` if there is one.
    """)
    return


if __name__ == "__main__":
    app.run()
