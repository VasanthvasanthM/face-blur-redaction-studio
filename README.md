# Face Blur & Redaction Studio

Blur faces, black-bar sensitive text, and strip EXIF and GPS data — entirely
inside the browser. No upload, no server, no account.

There is an obvious problem with an online redaction tool: to use it you would
have to upload the very picture you are trying to keep private. This one has
no server to upload to. The pages are static files, the face detector is a
file your browser downloads and runs locally, and every pixel stays in the
tab. Load the page once and you can disconnect entirely.

## What it does

| | Cost | |
|---|---|---|
| **Manual redaction** | 0 bytes | Rectangle, oval, lasso, polygon or brush; blur, pixelate, black bar or solid fill. Works on any phone. |
| **Metadata stripping** | 0 bytes | Shows what the file was carrying — coordinates, timestamps, camera serial — then removes all of it. |
| **Automatic face detection** | opt-in download | YuNet (227 KB) on ONNX Runtime Web (13.6 MiB), fetched once and cached. |

The heavy download is gated behind an explicit action, so the two things most
visitors came for cost nothing.

## The honest part

Two of the four redaction styles do not destroy anything:

| Style | Reversible? | Why |
|---|---|---|
| Black bar | **No** | Every pixel replaced by one constant. Not attenuated, not spread — absent. |
| Solid fill | **No** | Identical, in a colour of your choosing. |
| Pixelate | **Partly** | Each block becomes its mean. The grid of means is still a very low-resolution photograph of what was there. |
| Blur | **Partly** | A convolution, and convolutions can in principle be inverted. |

The tool says this in the interface, on every landing page, and in the FAQ,
and the export warns when any region on the image is one of the lossy kinds.
For anything that must not be recoverable — an account number, a face in a
sensitive context — use the bar.

## Development

```bash
npm install
npm run build      # writes every page in place
npm run serve      # http://localhost:4193
npm run dev        # build + serve
npm test           # engine tests, no DOM required
npm run check      # pre-deploy integrity check
npm run smoke      # drives the built site in headless Chrome
```

`npm run smoke` needs a Chrome and a `puppeteer-core`, neither of which is a
dependency of this project — it skips cleanly when they are absent, and is
pointed at them with `CHROME_PATH` and `PUPPETEER_CORE`. It covers what no
static check reaches: that the tool shell replaces the marketing copy, that
undo, zoom, the tabs and the batch filmstrip work, that regions do not leak
between images in a batch, and that the console stays clean under the real
CSP. It ends with a screenshot, because the defect class that matters most
here is pictorial.

`npm run check` is the one that matters before a deploy. It verifies parity
across seven hand-written dictionaries, URL uniqueness across four
programmatic page families, that every hreflang alternate is a page that
actually gets built, that the CSP matches what the pages load, and — because
this class of bug has bitten this codebase repeatedly — that the theme storage
key `theme.js` reads is the one `store.js` writes, and that every palette
token a utility class names actually exists.

## Layout

```
assets/js/
  yunet.js      decoder: model tensors -> face boxes. Pure, runs under Node.
  detect.js     ONNX runtime loading, caching, inference.
  redact.js     the pixel operations, the shapes, and the safety ranking.
  textfind.js   text and plate candidates, classically — no second model.
  history.js    undo/redo. Snapshots, not commands.
  zip.js        store-only archive writer, for the batch download.
  exif.js       metadata reading (removal is free via canvas re-encode).
  worker.js     detection + full-resolution render, off the main thread.
  app.js        the editor shell.
scripts/        the static site build, and check.js
src/            page templates and the Tailwind entry
assets/i18n/    seven dictionaries, 382 keys each
docs/           DEPLOY, CODE-REVIEW, ANALYTICS-SEO-SETUP
```

`yunet.js` and `redact.js` are deliberately free of DOM and ORT types, so the
exact code that runs in the browser also runs under Node in the tests. There
is no second implementation to drift.

## Notes worth knowing before changing things

- **The model's input is statically 640×640.** OpenCV reshapes YuNet through
  its C++ API; the raw ONNX cannot. Images are letterboxed, never cropped.
- **It expects BGR, not RGB.** Feeding RGB still finds most faces, which is
  what makes the mistake expensive: it only costs you the hard detections.
- **The runtime is vendored, not CDN-loaded.** `new Worker(crossOriginURL)`
  throws in every browser and no header can permit it. Vendoring is what keeps
  `script-src` and `worker-src` at a plain `'self'`.
- **Single-threaded on purpose.** Threads need `SharedArrayBuffer`, which
  needs COEP, which breaks analytics and ads. See `docs/DEPLOY.md`.

`docs/CODE-REVIEW.md` records what was actually verified and how, including
two defects that only rendering revealed and five inherited from the build
harness this project was copied from.

## Licence

MIT for this code. YuNet is MIT (OpenCV Zoo); ONNX Runtime Web is MIT
(Microsoft).
