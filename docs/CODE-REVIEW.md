# Code review notes

What this project is, where the risk sits, and what was actually verified
rather than assumed.

## The one property that matters

A redaction that can be undone is worse than no redaction, because the person
who applied it believes they are safe and publishes accordingly. Everything
below follows from that.

Three decisions implement it:

1. **Styles are ranked honestly, in code and in the interface.**
   `STYLE_SAFETY` in `assets/js/redact.js` is the machine-readable claim:
   `bar` and `fill` are `irreversible`, `blur` and `pixelate` are `lossy`.
   The editor recomputes a note from the regions actually on the image — not
   from the current toolbar setting — so one blurred region among nine black
   bars still says the result is not fully recoverable-proof. `npm run check`
   asserts that exactly `bar` and `fill` claim irreversibility.

2. **Nothing is overlaid.** Every operation reads the region, transforms it,
   and writes back into the pixel buffer handed to the encoder. An overlay
   would survive as a separate layer in some formats and be trivially peeled
   off in all of them.

3. **The export verifies itself.** `worker.js` snapshots the source, applies
   the regions, and then checks each region actually changed pixels. If any
   did not, the file is **not** saved and the UI says which. Shipping a file
   that looks redacted and is not is the worst available outcome, so the code
   checks rather than assumes.

## Where the real risk is

**The detector's post-processing, not the model.** YuNet's ONNX export is
anchor-free with three stride levels, a `sqrt(cls * obj)` score, log-encoded
box dimensions and five landmarks. Every one of those is a convention of this
particular export, and getting one wrong produces boxes that are plausible,
wrong, and completely silent.

So it was verified against real photographs before anything was built on top
of it, and the expected geometry is checked in. Two findings worth recording:

- **The export is statically 1×3×640×640.** OpenCV's `FaceDetectorYN`
  reshapes the graph through its C++ API; the raw `.onnx` cannot. ORT rejects
  any other input shape outright. Every image is therefore letterboxed —
  fitted, centred, zero-padded, never cropped, because a crop would silently
  drop the faces nearest the edge.

- **BGR, not RGB.** YuNet was trained through OpenCV, whose `Mat` is BGR.
  Feeding RGB still detects most faces, which is exactly what makes it
  dangerous. Measured on the reference photographs: the large face scores
  0.910 either way, but the small one drops from 0.911 to 0.865. The cost of
  the mistake is paid only on the hard detections — the ones that matter.

**The model file is Git LFS-backed upstream.** Fetching it from the plain
`raw.githubusercontent.com` URL returns a 131-byte pointer file, not a model.
Use the `media.githubusercontent.com/media/...` URL. The committed file is
232,589 bytes; anything near 131 bytes is the pointer.

## What was verified, and how

Not all of this is reachable by unit tests, so the method differs by layer.

| Layer | How it was checked |
|---|---|
| Decoder arithmetic | `npm test` — synthetic outputs with one cell lit, asserting the decoded box lands where the stride geometry says it must. |
| Decoder against reality | Run against two reference photographs under Node with `onnxruntime-node`; both faces found at correct coordinates with plausible landmark arrangements. |
| Pixel operations | `npm test` — flat-region blur is the identity (catches the clamped-edge bug), blur stays inside its box, pixelation of a flat image is a no-op (catches edge-block darkening), ellipse masking leaves corners untouched. |
| Metadata parser | Cross-checked against `exifr` on real camera files, including two with GPS. Coordinates agree to four decimal places. Hostile inputs — empty, truncated, random bytes, an APP1 segment claiming a length past the end — all produce an empty report rather than an exception. |
| The built site | Driven in headless Chrome: load a file, drag a region, confirm the redaction is painted into the preview, confirm no console errors, confirm no horizontal overflow at 390px in both LTR and RTL. |
| The detection path | Driven end to end in headless Chrome against a real photograph: the vendored runtime, the module worker, the forward pass and the redaction. One face, 1.1 seconds, no console errors. This is the only check that exercises the CSP, worker construction and wasm instantiation together. |
| The tool shell | `npm run smoke` in headless Chrome: the shell replaces the marketing copy, undo/redo, zoom, the tabs, the lossy-format warning, the verification panel, the text finder, and that regions do not leak between images in a batch. 27 assertions. |
| Appearance | Looked at. Three times — see below. |

## Four defects that only rendering revealed

All four passed every automated check at the time.

**The mosaic was too fine.** `blocksAcross(0.5)` returned 14 blocks while the
comment four lines above promised 8, because the slider interpolated linearly
across the full range instead of through the documented default. At 14 blocks
a face is still legible as that face. Rendering it made this obvious in a way
no assertion had; `blocksAcross` now interpolates through `DEFAULT_BLOCKS` at
the midpoint, and `npm run check` asserts the two agree.

**The redaction bar was missing from the product mark.** `Canvas.fillRect` in
`generate-assets.js` walked from a raw, unrounded `x`, so fractional
coordinates produced fractional buffer indices, which wrote nothing and
reported nothing. The icon was a plain white circle. `fillRect` now rounds its
bounds, which protects every caller.

The lesson is in `generate-assets.js` and worth repeating: **look at the
generated image.** It is the one artefact where wrongness is pictorial and no
grep can see it.

### The third: a feather on a mosaic produced a halo

**The feather on a mosaic produced a halo.** Softening the edge was added to
fix a real complaint — a hard elliptical boundary with the mosaic blocks
sliced through it reads as a sticker pasted onto the photograph rather than as
a redaction. Feathering is right for a blur and it looks it. On pixelation it
is not, and the reason is structural: a feather fades whatever the operation
produced, and what pixelation produces is blocks. With a band about one block
wide the fade acts on *whole blocks*, so the result is a stepped halo of
half-transparent squares standing outside the subject — worse than the hard
edge it was meant to fix, and in a way that looks like a rendering fault.

Every assertion passed throughout. The four panels rendered side by side are
what settled it. The two real defects in a mosaic were the **stretched
blocks** — each axis was divided by the block count independently, so a tall
region got tall blocks — and the **stair-stepped rim** from a binary
inside/outside test. Square blocks and the ellipse's one-pixel antialiasing
band fix both without inventing a halo, so `DEFAULT_FEATHER.pixelate` is zero
and `DEFAULT_FEATHER.blur` is not. The slider remains for anyone who wants
one.

### The fourth: the mask drew a perfect oval on a blocky mosaic

Reported by a user, not by a test, and obvious the moment it was rendered
beside the alternative. The ellipse mask cut the mosaic with a **smooth
analytic curve**, so the result was a chunky blocky interior bounded by a
geometrically perfect ellipse. The eye reads that mismatch as an oval sticker
laid *on* the photograph rather than as a redaction *of* it — the same region
as a rectangle showed no such artefact, because there the mosaic's own square
edges formed the silhouette.

The fix is to quantise the mask to the block grid: coverage is decided per
block, from the block's own centre, and is all-or-nothing. The silhouette
still approximates the shape but is built from the same blocks as the
interior, so there is no curve left to see. A consequence worth stating,
because it removed a control: once coverage is quantised, **feather has no
meaning for pixelation** — all a band could do is enlarge the mosaic past the
drawn box and expose the subject's real outline above it. Softening is a blur
control, and the interface now disables the slider for every other style
rather than offering one that does nothing.

The safety property that constrains all of this: **the band only ever grows
outward.** Whatever the feather is set to, every pixel of the box the user
drew is still replaced at full strength, so softening the edge can only add
coverage and never subtract it. A feather that ate inward would leave a
partly-original rim — which is precisely the failure that made the December
2025 releases recoverable by raising the exposure. `npm test` asserts this
directly at four feather settings.

## Defects inherited from the copied harness

This project's build scripts began as a copy of a sibling project's. Five
defects came with them, all syntactically valid, all silent, and all still
live in the project they came from:

1. `appJsonLd`'s `featureList` indexed dictionary keys from a *date
   calculator*, so every page shipped `"featureList":[null,null,null,null]` to
   Google. Now read through a function that throws on a missing key.
2. The language switcher's current-language link used `text-clock-700`, a
   palette token that exists in no project but the time suite. It resolves to
   no rule at all, so the link renders unstyled on every page.
3. `theme.js` read the storage key `tdas.state.v1` while `store.js` wrote
   `csbr.state.v1`. Reading an absent key is not an error — the value is
   simply `null`, the `catch` is never entered, and the saved theme silently
   never restores.
4. The landing template applied `.sr-only-focusable`, `.card-pad` and `.hint`,
   none of which were declared anywhere. The skip link is therefore
   permanently visible at the top of every landing page.
5. `i18n.js` called `fmt.pluralCategory(...)`, and `fmt` was defined nowhere.
   **Every plural string threw a `ReferenceError` at runtime**, taking its
   caller's whole operation down with it. Replaced with `Intl.PluralRules`.

Two checks now catch this class mechanically, and both are in
`checkCouplings` in `scripts/check.js`:

- The theme storage key is extracted from `theme.js` and asserted equal to
  `store.js`'s.
- Every palette token named by a colour utility in `src/` or `assets/js/` is
  asserted to exist in `tailwind.config.js`. This one is the general fix:
  grepping for the previous project's *name* never catches it, because `cut`
  and `clock` contain no product noun.

## Shapes, and the one field that must travel

Regions started as a box plus the name of a shape, which was fine while there
were two shapes and both were defined by the box. Lasso, polygon and brush
are not: their geometry is a run of points, and a brush stroke also carries a
radius.

Rather than special-case them through the pipeline, all four shapes answer
the same two questions — is this pixel inside, and how far outside is it —
through one `distanceToEdge(px, py, region)`. Everything downstream of the
mask is written once against that: the feather band, the block quantisation,
the hit test and the verification panel. Adding a fifth shape costs two small
functions rather than an audit.

The decisions worth recording:

- **A stroke has no winding rule.** It is the set of points within `radius`
  of a polyline, so its distance is distance-to-line minus radius. Applying a
  polygon's even-odd rule instead would punch holes where the stroke crosses
  itself — a brush that quietly un-covers the spot you went over twice, which
  on this tool is the worst possible behaviour. Asserted directly.

- **Freehand input is simplified before it is stored.** Coverage is evaluated
  per pixel against every edge, so an unsimplified 3,000-point lasso costs
  3,000 operations per pixel and turns a drag into a slideshow. Douglas–
  Peucker, iterative rather than recursive, because the recursive form
  overflows the stack on exactly the input that most needs simplifying — a
  20,000-point drag is in the tests for that reason.

- **Freeform regions are hit-tested on their outline, not their box.** A thin
  diagonal brush stroke would otherwise swallow clicks across a large empty
  rectangle and make regions beneath it unselectable for no visible reason.

- **No resize handles on a freeform shape.** Handles mean "drag to stretch",
  and stretching an outline is not implemented; offering them would be a
  promise the editor does not keep. Freeform regions move and delete.

### The defect this exposed

`stripForWorker` — the function that decides which fields cross into the
worker for the full-resolution render — did not carry `points` or `radius`.
The worker therefore received a shape named "polygon" with no outline,
computed a coverage of nothing, and **left the region entirely unredacted**.
It also dropped `feather`, so an exported blur had a hard edge where the
preview showed a soft one, breaking the "what you see is what you get"
promise that the preview and the export share one engine to keep.

Nothing in the unit tests could see this: both renderers were correct, and
the bug lived in the boundary between them. **The verification panel caught
it** on its first real outing, by measuring the finished pixels and reporting
two of three freeform bars as lossy when they should have been solid — which
is precisely the failure that feature exists to catch, found on the feature
that introduced it. There is now a test that renders a region and its
stripped copy and asserts the two are identical, plus its negative, so a
field added to regions and not to `stripForWorker` fails immediately.

### The fifth: a region is not always its own subject

Reported as "we can't blur like this" against a reference photo where the
face was clearly still a face — recognisably a person, no recoverable
detail. Ours produced a featureless smear.

`blurRadius` scales with the region's shorter side, which is right while the
region is a face: the thing being hidden and the box around it are the same
size. It is wrong the moment the region is the whole photograph, because what
needs hiding inside it is *still a face* — a fraction of the frame, not the
frame. On a 1882px photo a whole-image blur therefore asked for a **395px
radius, 21% of the image**, and even the weakest setting gave 188px. There
was no way to reach the blur people actually want.

Two changes. A region larger than `SUBJECT_FRACTION` of the image is now
scaled as if the subject inside it were that size, so a whole-image blur
lands near 4% of the frame instead of 21%; and the range runs 4%–30% of the
subject rather than 10%–32%, so the weak end is genuinely weak. Face-sized
regions are unaffected — their own shorter side is already below the cap, and
a test asserts that directly.

Worth noting what this trades: a lighter blur is a more reversible one. That
is a real cost, and the honest answer is the one the interface already gives
— blur is ranked `lossy`, the warning says so on every export, and anything
that must not come back wants the bar. Forcing an unusable blur was not
buying safety, it was just losing the user.

## The service worker and advertising

The site is installable and works with no connection. That sits next to
AdSense, and the two have exactly one hard constraint between them: Google's
ad and analytics code must reach Google's servers untouched on every page
view. A worker that cached or replayed it would break impression counting and
would be modifying ad code, which the programme policies prohibit.

So `sw.js` returns from its fetch handler without calling `respondWith` for
**anything** whose origin is not this one. It names no Google host at all —
an allowlist would be the version that rots the moment another endpoint is
added. Documents are network-first, so a landing page always carries fresh ad
markup when online and falls back to cache only when there is no connection.
Offline therefore means an empty ad slot, which is correct rather than a
defect: creatives are never cacheable and only load online, and `.ad-slot`
already reserves its height so nothing shifts.

`check-ads.js` asserts this structurally — that the bail-out exists, that it
precedes any `respondWith`, and that no Google host is named anywhere in the
file. Verified by breaking it on purpose: three assertions fail.

The model and the runtime are also excluded from the worker's cache.
`detect.js` already manages those through the Cache API, and precaching
13.6 MiB on a first visit would spend exactly the budget this product is
designed not to spend without asking.

## Deliberate limitations

Stated here rather than hidden, because a privacy tool that overclaims is
worse than one that underdelivers.

- **Detection misses faces.** Small faces in crowds, people turned away, heavy
  motion blur. The subject landing pages publish the arithmetic rather than
  implying otherwise, and the crowd page says outright that automatic
  detection will not work at that framing. The review step is the product.
- **Blur and pixelation are not secure.** Said plainly in the interface, on
  every landing page and in the FAQ.
- **The runtime is 13.6 MiB.** Large, and stated before the download starts
  rather than after. It is gated behind an explicit action and cached
  permanently; manual redaction and metadata stripping cost zero bytes.
- **The metadata parser is deliberately small.** It reads the tags with a
  privacy consequence plus orientation, and is not a general EXIF library.
  Every additional tag is more parsing surface against untrusted bytes for no
  gain to the person reading the report. Removal does not depend on it — the
  canvas re-encode drops everything regardless of what was parsed.
- **Orientation is applied, not preserved.** `createImageBitmap` is called
  with `imageOrientation: 'from-image'`, so a sideways phone photo is decoded
  upright and the coordinates match what the user sees. Stripping the
  orientation tag without baking the rotation in would export the photo
  rotated — a bug the user would reasonably blame on the redaction.

## If you change one thing, re-check these

- Touching `yunet.js` → rerun the decoder against the reference photographs,
  not just `npm test`. The unit tests use synthetic tensors and would not
  notice a channel-order regression.
- Touching `redact.js` → render a face and look at it. The tests assert
  arithmetic; they cannot tell you the mosaic got legible again.
- Touching `tailwind.config.js` colours → `npm run check` now catches dead
  tokens, but renaming the palette means re-rendering the icons too.
- Touching `generate-assets.js` → open the PNGs.
