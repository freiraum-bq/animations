"""Assignment tests for morph_py.py. Imports the notebook's own functions (no re-implementation).

Run from the animations folder:
    uv run --with marimo --with anywidget --with numpy --with pillow --with scipy \
        python morph-py/tests/test_assignment.py
"""

import base64
import io
import json
import sys
import tempfile
import time
from pathlib import Path

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from morph_py import (  # noqa: E402
    crop_square,
    decode_image,
    exact_assignment,
    hz_steps,
    widget_source,
    list_presets,
    load_preset,
    load_preset_zip,
    load_square,
    open_image,
    preset_zip,
    run_morph,
    save_preset,
    swap_search,
    synthetic_source,
    synthetic_target,
    total_cost,
    widget_payload,
)

P = 13.0  # default proximity
failures = []


def check(name, ok, detail=""):
    print(f"{'ok  ' if ok else 'FAIL'} {name}{': ' + detail if detail else ''}")
    if not ok:
        failures.append(name)


def is_perm(perm, count):
    return len(perm) == count and np.array_equal(np.sort(perm), np.arange(count))


# 1. permutation, monotone cost, better than identity and a random permutation
for n in (16, 32, 48):
    src, tgt = synthetic_source(n), synthetic_target(n)
    perm, hist = swap_search(src, tgt, P, rounds=300, seed=1)
    rand = np.random.default_rng(0).permutation(n * n)
    c_id, c_rand, c_swap = (total_cost(src, tgt, q, P) for q in (np.arange(n * n), rand, perm))
    diffs = np.diff(hist)
    check(f"N={n} permutation", is_perm(perm, n * n))
    check(
        f"N={n} cost never rises",
        bool(np.all(diffs <= 1e-9 * hist[0])),
        f"largest step {diffs.max():.3g}, {int((diffs < 0).sum())}/{len(diffs)} rounds improved",
    )
    check(f"N={n} history ends at total_cost", abs(hist[-1] - c_swap) <= 1e-9 * c_swap)
    check(
        f"N={n} swap < identity < random",
        c_swap < c_id < c_rand,
        f"swap {c_swap:.4g}, identity {c_id:.4g}, random {c_rand:.4g}",
    )

# 2. exact vs swap search on small grids
for n in (16, 24):
    src, tgt = synthetic_source(n), synthetic_target(n)
    ex = exact_assignment(src, tgt, P)
    sw, _ = swap_search(src, tgt, P, rounds=400, seed=0)
    c_ex, c_sw = total_cost(src, tgt, ex, P), total_cost(src, tgt, sw, P)
    check(
        f"N={n} exact <= swap search",
        is_perm(ex, n * n) and c_ex <= c_sw,
        f"exact {c_ex:.5g}, swap {c_sw:.5g}, gap {(c_sw - c_ex) / c_ex:.2%}",
    )
    check(f"N={n} gap within 10 %", (c_sw - c_ex) / c_ex < 0.10)

# 3. huge proximity -> (nearly) identity; proximity 0 moves almost everything
n = 32
src, tgt = synthetic_source(n), synthetic_target(n)
for p, label in ((1e4, "proximity 1e4"), (0.0, "proximity 0")):
    perm, _ = swap_search(src, tgt, p, rounds=200, seed=0)
    stay = float(np.mean(perm == np.arange(n * n)))
    k = np.arange(n * n)
    moved = np.hypot(perm % n - k % n, perm // n - k // n)
    print(f"     {label}: {stay:.1%} cells stay, mean move {moved.mean():.2f} cells, max {moved.max():.1f}")
    if p > 0:
        check(f"{label} ~ identity", stay > 0.97 and moved.max() <= 1.5, f"{stay:.1%} stay")
    else:
        check(f"{label} moves most cells", stay < 0.5)
ex = exact_assignment(src[:16, :16].copy(), tgt[:16, :16].copy(), 1e4)
check("exact with proximity 1e4 is the identity", bool(np.array_equal(ex, np.arange(256))))

# 4. seeded reproducibility
a, ha = swap_search(src, tgt, P, rounds=150, seed=7)
b, hb = swap_search(src, tgt, P, rounds=150, seed=7)
c, _ = swap_search(src, tgt, P, rounds=150, seed=8)
check("same seed -> same assignment and history", np.array_equal(a, b) and ha == hb)
check("other seed -> other assignment", not np.array_equal(a, c))

# 5. image loading: centre crop + resize, and the widget payload
im = Image.new("RGB", (300, 200), (255, 0, 0))
im.paste((0, 0, 255), (0, 0, 50, 200))  # left 50 px blue: cropped away by the centre crop
buf = io.BytesIO()
im.save(buf, format="PNG")
sq = load_square(buf.getvalue(), 32)
check("load_square crops to the centre square", sq.shape == (32, 32, 3) and bool((sq == [255, 0, 0]).all()))

# 5b. crop: zoom and x / y offset (morph's CropScale semantics)
im = Image.new("RGB", (400, 200), (0, 0, 0))
im.paste((255, 0, 0), (0, 0, 100, 100))  # top-left 100² red
im.paste((0, 255, 0), (300, 100, 400, 200))  # bottom-right 100² green
im.paste((0, 0, 255), (150, 50, 250, 150))  # centre 100² blue
for (zoom, x, y), colour, label in (
    ((2.0, -1.0, -1.0), (255, 0, 0), "zoom 2, x -1, y -1 -> top-left"),
    ((2.0, 1.0, 1.0), (0, 255, 0), "zoom 2, x 1, y 1 -> bottom-right"),
    ((2.0, 0.0, 0.0), (0, 0, 255), "zoom 2, centre"),
):
    c = crop_square(im, 16, zoom, x, y)
    check(f"crop {label}", c.shape == (16, 16, 3) and bool((c == colour).all()))
c = crop_square(im, 200, 1.0, -1.0, 0.7)  # zoom 1: 200² square, y has no room to move
check("crop zoom 1, x -1: left 200² square", bool((c[:100, :100] == (255, 0, 0)).all() and (c[100:, :100] == 0).all()))
check("crop zoom < 1 is clamped to 1", np.array_equal(crop_square(im, 32, 0.3), crop_square(im, 32, 1.0)))
check("load_square passes zoom / offsets", np.array_equal(load_square(buf.getvalue(), 16, 2.0, -1.0, 1.0), crop_square(Image.open(buf).convert("RGB"), 16, 2.0, -1.0, 1.0)))
big = io.BytesIO()
Image.new("RGB", (3000, 1500), (9, 9, 9)).save(big, format="PNG")
check("decode_image shrinks to fit 1024", decode_image(big.getvalue()).size == (1024, 512))
exif = Image.Exif()
exif[0x0112] = 6  # orientation: rotate 90° on display
rot = io.BytesIO()
Image.new("RGB", (60, 20), (1, 2, 3)).save(rot, format="JPEG", exif=exif)
check("decode_image applies EXIF rotation", decode_image(rot.getvalue()).size == (20, 60))
res = run_morph(synthetic_source(16), synthetic_target(16), "swap search", P, 100, 0)
ab = swap_search(synthetic_source(16), synthetic_target(16), P, 100, 0)[0]
ba = swap_search(synthetic_target(16), synthetic_source(16), P, 100, 0)[0]
check(
    "run_morph computes both directions with the same settings (A → B and B → A)",
    np.array_equal(res["perm"], ab) and np.array_equal(res["perm_ba"], ba)
    and abs(res["cost_ba"] - total_cost(synthetic_target(16), synthetic_source(16), ba, P)) < 1e-6 * res["cost_ba"]
    and res["cost_ba"] < res["identity_cost"],
    f"cost A → B {res['cost']:.4g}, B → A {res['cost_ba']:.4g}, identity {res['identity_cost']:.4g}",
)
pl = widget_payload(res)
back = np.frombuffer(base64.b64decode(pl["assignment"]), dtype="<u2")
check("widget payload round trip", np.array_equal(back, res["perm"]) and len(base64.b64decode(pl["colors"])) == 16 * 16 * 3)

# 5d. music band slider stops: 10 Hz - 10 kHz, equal slider length per decade, linear inside
hs = hz_steps()
per = [sum(lo <= v < hi for v in hs[:-1]) for lo, hi in ((10, 100), (100, 1000), (1000, 10000))]
steps_in = [sorted({b - a for a, b in zip(hs, hs[1:]) if lo <= a < hi}) for lo, hi in ((10, 100), (100, 1000), (1000, 10000))]
check(
    "hz_steps: 10..10000, 90 stops per decade in 1 / 10 / 100 Hz",
    hs[0] == 10 and hs[-1] == 10000 and per == [90, 90, 90] and steps_in == [[1], [10], [100]]
    and all(v in hs for v in (30, 150, 1000, 4000)),
    f"{len(hs)} stops, per decade {per}, steps {steps_in}",
)

# 5c. presets: save -> load round trip, name collision, morph's own presets, bad input
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    res["settings"] = dict(rounds=100, seed=0, source=None, target=dict(file="t.png", zoom=2.0, x=0.5, y=-1.0))
    f1 = save_preset(res, "my run!", root)
    f2 = save_preset(res, "my run!", root)
    f3 = save_preset(res, "", root)
    check("save_preset: sanitised name, _2 on collision, date when empty", (f1.name, f2.name) == ("my-run", "my-run_2") and f3.name.startswith("morph-"))
    check(
        "save_preset writes morph's files + settings.json + the B → A pair",
        sorted(p.name for p in f1.iterdir())
        == ["assignments.json", "assignments_ba.json", "output.png", "output_ba.png", "settings.json", "source.png", "target.png"],
    )
    back = load_preset(f1)
    check(
        "load_preset round trip",
        np.array_equal(back["perm"], res["perm"]) and np.array_equal(back["source"], res["source"])
        and np.array_equal(back["target"], res["target"]) and abs(back["cost"] - res["cost"]) <= 1e-9 * res["cost"]
        and back["settings"]["target"]["zoom"] == 2.0 and back["stamp"] != res["stamp"]
        and np.array_equal(back["perm_ba"], res["perm_ba"]) and abs(back["cost_ba"] - res["cost_ba"]) <= 1e-9 * res["cost_ba"]
        and "inverse" not in back["algorithm"],
    )
    # a preset from before the cycle (no assignments_ba.json): B → A = inverse of A → B, same cost
    (f3 / "assignments_ba.json").unlink()
    old = load_preset(f3)
    check(
        "preset without assignments_ba.json: inverse of A → B, same total cost, said so",
        np.array_equal(old["perm"][old["perm_ba"]], np.arange(256)) and abs(old["cost_ba"] - res["cost"]) <= 1e-9 * res["cost"]
        and "inverse" in old["algorithm"],
        old["algorithm"],
    )
    found = list_presets({"x": root, "missing": root / "nope"})
    check("list_presets finds the saved ones", sorted(found) == ["x/morph-" + f3.name[6:], "x/my-run", "x/my-run_2"], str(sorted(found)))
    (f2 / "assignments.json").write_text(json.dumps([0] * 256))
    try:
        load_preset(f2)
        check("load_preset rejects a non-permutation", False)
    except ValueError as e:
        check("load_preset rejects a non-permutation", True, str(e))

# 5d. presets as .zip (the browser version): round trip, folder or flat, junk paths, not a preset
import zipfile  # noqa: E402

name, data = preset_zip(res, "zip me")
zback = load_preset_zip(data, name)
with zipfile.ZipFile(io.BytesIO(data)) as z:
    members = sorted(z.namelist())
check(
    "preset_zip: one folder with the preset files; load_preset_zip round trip",
    name == "zip-me.zip" and members[0] == "zip-me/assignments.json" and len(members) == 7
    and np.array_equal(zback["perm"], res["perm"]) and np.array_equal(zback["perm_ba"], res["perm_ba"])
    and np.array_equal(zback["source"], res["source"]) and np.array_equal(zback["target"], res["target"]),
    str(members),
)
flat = io.BytesIO()
with zipfile.ZipFile(io.BytesIO(data)) as zin, zipfile.ZipFile(flat, "w") as zout:
    for m in zin.namelist():
        zout.writestr("../../" + Path(m).name if m.endswith("source.png") else Path(m).name, zin.read(m))
    zout.writestr("__MACOSX/._junk", b"x")
check("load_preset_zip: flat zip, '../' paths flattened, junk ignored", np.array_equal(load_preset_zip(flat.getvalue())["perm"], res["perm"]))
bad = io.BytesIO()
with zipfile.ZipFile(bad, "w") as z:
    z.writestr("hello.txt", "no preset")
try:
    load_preset_zip(bad.getvalue(), "bad.zip")
    check("load_preset_zip rejects a zip without a preset", False)
except ValueError as e:
    check("load_preset_zip rejects a zip without a preset", "missing" in str(e), str(e))
with tempfile.TemporaryDirectory() as tmp:
    good = Path(tmp) / "ok.png"
    Image.fromarray(res["source"]).save(good)
    broken = Path(tmp) / "broken.png"  # what molab makes of a PNG: invalid UTF-8 -> U+FFFD
    broken.write_bytes(good.read_bytes().decode("utf-8", "replace").encode("utf-8"))
    try:
        open_image(broken)
        raised = False
    except OSError:
        raised = True
    check("open_image: reads a PNG; a text-mangled one raises outside the browser (no fetch)", np.array_equal(open_image(good), res["source"]) and raised)
check("widget_source: the local widget.js when run from the repo", widget_source() == Path(__file__).resolve().parents[1] / "widget.js")

morph_presets = Path(__file__).resolve().parents[2] / "morph" / "presets"
if (morph_presets / "cat").is_dir():
    cat = load_preset(morph_presets / "cat")
    out = cat["source"].reshape(-1, 3)[cat["perm"]].reshape(cat["n"], cat["n"], 3)
    ref = np.asarray(Image.open(morph_presets / "cat" / "output.png").convert("RGB"))
    check(
        "morph's cat preset loads; its output.png = source cells by assignments (same convention)",
        cat["n"] == 128 and cat["proximity"] is None and cat["cost"] is None and np.array_equal(out, ref),
        f"N={cat['n']}, {np.mean(out == ref):.1%} of output pixels equal",
    )
    pl = widget_payload(cat)
    check(
        "a loaded preset makes a valid widget payload (incl. B colours + B → A)",
        len(base64.b64decode(pl["assignment"])) == 2 * 128 * 128 and len(base64.b64decode(pl["assignment_ba"])) == 2 * 128 * 128
        and len(base64.b64decode(pl["colors_b"])) == 3 * 128 * 128,
    )
else:
    print("     (morph/presets/cat not found, skipped)")

# 6. timings (default settings: proximity 13, 400 rounds)
print("timings:")
for n, algo in ((64, "swap search"), (128, "swap search"), (64, "exact")):
    t0 = time.perf_counter()
    r = run_morph(synthetic_source(n), synthetic_target(n), algo, P, 400, 0)
    print(
        f"     N={n} {algo}: {r['seconds']:.2f} s + B → A {r['seconds_ba']:.2f} s (run_morph incl. costs {time.perf_counter() - t0:.2f} s), "
        f"cost {r['cost']:.5g} = {r['cost'] / r['identity_cost']:.1%} of identity"
    )

print("FAILED: " + ", ".join(failures) if failures else "all assignment checks passed")
sys.exit(1 if failures else 0)
