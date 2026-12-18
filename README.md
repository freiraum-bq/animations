# animations

Interactive animation experiments as [marimo](https://marimo.io) notebooks; each project lives in
its own folder. Published so far:

| project | try it | what |
|---|---|---|
| [morph-py](morph-py/) | [GitHub Pages](https://freiraum-bq.github.io/animations/morph-py/) · [molab](https://molab.marimo.io/github/freiraum-bq/animations/blob/main/morph-py/morph_py.py/wasm?mode=read&show-code=false) | one image's cells fly into another's shape; music-reactive quakes and arrows; GIF / MP4 export with the music |

The links run the notebooks in your browser (WebAssembly): no install, no login, and uploads stay
on your computer. Run locally with `uvx marimo edit --sandbox morph-py/morph_py.py`.

Every push to `main` runs the tests and republishes the Pages site
(`.github/workflows/pages.yml`).

Licence: MIT (see [LICENSE](LICENSE)).
