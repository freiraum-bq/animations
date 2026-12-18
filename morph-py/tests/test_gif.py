"""Decode the widget's GIFs with Pillow (an independent decoder) and check them.

Run from the animations folder:
    uv run --with pillow --with numpy python morph-py/tests/test_gif.py
"""

import json
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
from PIL import Image, ImageSequence

HERE = Path(__file__).resolve().parent
failures = []


def check(name, ok, detail=""):
    print(f"{'ok  ' if ok else 'FAIL'} {name}{': ' + detail if detail else ''}")
    if not ok:
        failures.append(name)


def frames_of(path):
    im = Image.open(path)
    out = []
    for f in ImageSequence.Iterator(im):
        out.append((np.array(f.convert("RGB")), f.info.get("duration")))
    return im, out


with tempfile.TemporaryDirectory() as tmp:
    tmp = Path(tmp)
    run = subprocess.run(["node", str(HERE / "make_gifs.mjs"), str(tmp)], capture_output=True, text=True)
    check("node wrote the GIFs", run.returncode == 0, run.stderr[-500:])
    print("     runs:", run.stdout.strip())

    # 1. LZW round trip, exact (indices -> palette colours)
    pal = np.frombuffer((tmp / "lzw_palette.bin").read_bytes(), np.uint8).reshape(256, 3)
    want = np.frombuffer((tmp / "lzw.bin").read_bytes(), np.uint8).reshape(-1, 200, 300)
    im, got = frames_of(tmp / "lzw.gif")
    check("lzw: 4 frames, 300×200", len(got) == 4 and im.size == (300, 200))
    for i, (rgb, dur) in enumerate(got):
        check(f"lzw frame {i} decodes exactly", np.array_equal(rgb, pal[want[i]]))
        check(f"lzw frame {i} delay", dur == (5 + i) * 10, f"{dur} ms")
    check("loops forever", im.info.get("loop") == 0, str(im.info.get("loop")))

    # 2. recorded runs: start image, end image, loop closes
    meta = json.loads((tmp / "meta.json").read_text())
    n = meta["n"]
    perm = np.array(meta["perm"])
    colour = np.array(meta["palette"]).reshape(256, 3)[np.array(meta["index"])]  # per source cell

    def centres(rgb):
        """Colour at each grid cell's centre, as (N², 3) in position order."""
        s = rgb.shape[0]
        c = ((np.arange(n) + 0.5) * s / n).astype(int)
        return rgb[c[:, None], c[None, :]].reshape(-1, 3)

    a_img = colour  # position k shows source cell k
    b_img = colour[perm]  # position k shows source cell perm[k]
    # cycle: the original images and both estimates, true colours (the palette quantises them)
    A = np.array(meta["colors"]).reshape(-1, 3)
    B = np.array(meta["colorsB"]).reshape(-1, 3)
    images = {"A": A, "B": B, "B′": A[perm], "A′": B[np.array(meta["permBA"])]}

    def err(rgb, img):
        return float(np.abs(centres(rgb).astype(int) - img).mean())

    for name, r in meta["runs"].items():
        if r.get("loop") != "cycle":
            continue
        im, got = frames_of(tmp / f"{name}.gif")
        mb = (tmp / f"{name}.gif").stat().st_size / 1e6
        first, second = ("B", "A") if r.get("reversed") else ("A", "B")
        held5 = [i for i, (_, d) in enumerate(got) if d == 500]
        held6 = [i for i, (_, d) in enumerate(got) if d == 600]
        check(f"{name}: frame count matches", len(got) == r["frames"], f"{len(got)} frames, {im.size[0]} px, {mb:.2f} MB, {r['ms']} ms in node")
        check(f"{name}: two estimates held 0.5 s, start + one original held 0.6 s", len(held5) == 2 and len(held6) == 2 and held6[0] == 0, f"{held5} {held6}")
        seq = [(0, first), (held5[0], second + "′"), (held6[1], second), (held5[1], first + "′"), (len(got) - 1, first)]
        errs = {f"{label}@{i}": err(got[i][0], images[label]) for i, label in seq}
        # nearest other picture, to show the match is meaningful
        other = {f"{label}@{i}": min(err(got[i][0], images[o]) for o in images if o != label) for i, label in seq}
        # < 12: median-cut error for random colours (cf. features.test.mjs palette test); real
        # images have far fewer distinct colours
        ok = all(errs[k] < 12 and other[k] > 30 for k in errs)
        check(
            f"{name}: {first} → {second}′ ⇢ {second} → {first}′ ⇢ {first} (last frame flows into frame 0)",
            ok,
            ", ".join(f"{k} err {errs[k]:.1f} (next best {other[k]:.0f})" for k in errs),
        )
        check(f"{name}: last frame not held", got[-1][1] == 50, str(got[-1][1]))

    for name, r in meta["runs"].items():
        if r.get("loop") == "cycle":
            continue
        im, got = frames_of(tmp / f"{name}.gif")
        first, last = got[0][0], got[-1][0]
        start, end = (b_img, a_img) if r.get("reversed") else (a_img, b_img)
        if r.get("loop"):
            end = start
        f0 = (centres(first) == start).all(1).mean()
        f1 = (centres(last) == end).all(1).mean()
        mb = (tmp / f"{name}.gif").stat().st_size / 1e6
        detail = f"{len(got)} frames, {im.size[0]} px, {mb:.2f} MB, {r['ms']} ms in node"
        check(f"{name}: frame count matches", len(got) == r["frames"], detail)
        check(f"{name}: first frame = start image", f0 == 1.0, f"{f0:.1%} of cell centres")
        check(f"{name}: last frame = {'start (loop)' if r.get('loop') else 'end'} image", f1 >= 0.99, f"{f1:.1%}")
        check(f"{name}: start hold 600 ms", got[0][1] == 600, str(got[0][1]))
        if r.get("loop"):
            mid = int(np.argmax([d for _, d in got[1:]])) + 1
            fm = (centres(got[mid][0]) == (a_img if r.get("reversed") else b_img)).all(1).mean()
            check(f"{name}: held turn frame = other image", got[mid][1] == 600 and fm >= 0.99, f"frame {mid}, {fm:.1%}")
            check(f"{name}: last frame not held (flows into frame 0)", got[-1][1] == 50, str(got[-1][1]))
        else:
            check(f"{name}: end hold 1200 ms", got[-1][1] == 1200, str(got[-1][1]))

print("FAILED: " + ", ".join(failures) if failures else "all gif checks passed")
sys.exit(1 if failures else 0)
