# torcular-reader

A browser PDF reader built on the [torcular](https://github.com/typographia/torcular)
wasm engine.  This is the reader *product*: the engine parses and rasterises,
this repository owns the chrome — open, scroll, zoom, find, contents, pages.

It is intended to become the built-in PDF reader of Firefox in place of
pdf.js, so the constraints that shape it are Firefox's:

- **WebGL2 is the floor.** The worker composites tiles on WebGPU where it
  exists and on WebGL2 everywhere else; there is no CPU (Canvas2D) fallback
  tier, because a silent degrade would hide a real defect.  Firefox ships
  WebGPU on Windows only (141+); on Linux it still needs
  `dom.webgpu.enabled`, so the Linux path is WebGL2 — which is exactly what
  Firefox's own WebRender GL stack provides, including Mesa/llvmpipe on
  machines without a GPU.
- **One copy of the engine glue.** `src/worker.js` re-exports the tile worker
  that ships with `torcular-web`; the reader does not fork the wasm bridge,
  the tile protocol or the text layer.
- **No runtime dependencies.** Plain ES modules, a 60-line static server for
  development, no bundler, no framework.

## Layout

```
index.html                     toolbar, sidebar, page column
src/app.js                     reader chrome: open, paging, zoom, find, outline, thumbnails
src/worker.js                  re-export of vendor/torcular-web/examples/worker.js
src/styles.css                 light/dark, selection, hit highlight
scripts/dev.mjs                static server (COOP/COEP, wasm MIME, no-store)
scripts/build-wasm.mjs         cargo + wasm-bindgen -> vendor/torcular-web/examples/pkg
vendor/torcular-web            git submodule: the engine crate, its worker and text layer
```

## Build and run

```sh
git submodule update --init --recursive
npm run build:wasm -- --workspace ../torcular    # needs wasm-bindgen-cli on PATH (passes --features xfa)
npm run dev                                      # http://localhost:8080/
npm run smoke -- --url 'http://localhost:8080/?file=samples/tricky.pdf'
```

`build:wasm` writes the package where the engine's worker imports it
(`vendor/torcular-web/examples/pkg/torcular_web.js`), so the reader and the
engine's own demo load the same artefact.

## What works today

- open a file (picker, drag and drop), range-loading first then streaming
- continuous scroll with lazy tile rendering and a ±10-page cache window
- zoom (Ctrl +/-, buttons, fit width), page navigation, Home/End, j/k
- selectable text layer (the engine's own line geometry, bidi spans included)
- find in document with per-page highlight boxes and Enter/Shift+Enter cycling
- contents tree from `/Outlines`, page thumbnails on demand
- the badge in the toolbar reports the render path the engine actually used
- AcroForm overlay: text, checkbox/radio and choice widgets are placed on the
  page and filled in place; Save reopens the file without the range reader
  (the engine needs the full bytes to edit), replays the edits and downloads
  an incrementally saved PDF
- annotation authoring: selecting text opens a markup menu (Highlight,
  Underline, StrikeOut); the Ink toggle draws strokes on the page; the Note,
  Box, Circle and Line tools create notes and shapes.  All go through the
  engine's annotation spec / `add_ink` (display-space points, rotation-aware
  inverse mapping) and the viewer reloads the returned bytes so the new mark
  paints immediately
- annotation editing: every annotation gets a clickable box on the page and a
  row in the sidebar; the dialog edits contents, colour, opacity, border width
  and style and the PDF flag bits, regenerates the appearance, or deletes the
  annotation (`annotate_spec` edits/deletes by object id)
- annotation list in the sidebar (subtype, author, jump to page) and a
  signatures panel showing each field's verification status and signer
- redaction tool: draw boxes per page, apply through the engine's `redact`
  (annotations removed, pixels paper-white), then download the result
- properties dialog: reads `metadata()`, writes through `metadata-set` with
  optional XMP sync, then reloads the bytes
- XFDF export and import share the engine's single XFDF implementation;
  import reuses the same reopen-for-editing path as Save
- print through the browser sheet, per-page thumbnails on demand, and an
  overlay layer for link annotations
- XFA (optional `xfa` wasm feature): the sidebar lists the packets, the
  static dataset values and the logical page count of a dynamic template;
  field/XFA scripts run in the browser's own JS realm through the worker's
  host provider (no embedded QuickJS)
- drag an annotation box to move it or its corner handle to resize it (one
  edit with the new rect, converted through the engine's display->user page
  matrix so crop offsets and /Rotate are exact); the text layer is rebuilt
  from a cached item list on zoom, so zooming no longer re-runs text
  extraction in the worker
- keyboard and screen-reader pass: visible :focus-visible rings (the viewer no
  longer suppresses its outline), ARIA labels/shortcuts on every toolbar control,
  live-region page announcements (Page N of M), ria-current on the outline
  and thumbnails, Escape closes the selection menu, and Ctrl+S saves forms

## Next

- deeper keyboard/focus pass against Firefox's a11y expectations (resize handle
  keyboard operation, full menu semantics)
- out of scope, matching the engine: dynamic XFA/FormCalc, 3D/PRC, OCR, a full
  annotation-editor UI and a dedicated print pipeline
## Licence

MIT OR Apache-2.0, matching the engine.
