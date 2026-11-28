# Launch copy

Replace `https://yourdomain.com` throughout before posting.

Three rules that matter more than the copy:

1. **Post where you already participate.** A first-ever post that is a product
   link gets removed. r/privacy and r/photography are both strict, and
   r/privacy in particular has seen a hundred "private" tools that upload.
2. **Lead with the limitation, not the feature.** This tool's distinguishing
   claim is that it tells you blur is reversible. Every competitor is quiet
   about that. Burying it to sound more impressive throws away the only thing
   that cannot be copied in an afternoon.
3. **Do not say "secure" or "military-grade".** The honest claim is narrower
   and stronger: the photo never leaves the tab, and two of the four styles
   genuinely destroy pixels. Overclaiming on a privacy tool is how you get
   taken apart in the comments, deservedly.

---

## Show HN

**Title** — 69 characters:

```
Show HN: Blurring a face is reversible. My tool says so on every page
```

Alternatives, 73 each:

```
Show HN: Face blur that tells you which of its four styles are reversible
Show HN: A redaction tool with no server, because that is the whole point
```

**Body:**

```
Blur or black-bar faces and sensitive text in a photo, and strip the EXIF and
GPS data on the way out. It is a static page: nothing is uploaded, because
there is nowhere to upload it to. Load it once and you can disconnect.

That is the premise, and it is almost obligatory for this category — an online
redaction tool asks you to upload the exact picture you are trying to keep
private. The part I want to argue about is the second decision.

1. The four redaction styles are not equally safe, and the tool says which.

   Black bar and solid fill replace every pixel in the region with one
   constant. Nothing is attenuated or spread; the information is absent.

   Blur and pixelation only hide. A box blur is a convolution, and
   convolutions can in principle be inverted. Pixelation is worse than it
   looks: each block becomes the mean of its pixels, so what you are left
   with is a very low-resolution photograph of what was there, which is
   exactly how a mosaic over a seven-character password gets read back.

   So `STYLE_SAFETY` in the source is the machine-readable form of that claim
   — bar and fill are `irreversible`, blur and pixelate are `lossy` — and the
   interface, every landing page and the FAQ all say it in words. The export
   warns if any region on the image is one of the lossy kinds, counted from
   the regions actually present rather than from the current toolbar setting,
   so one blurred region among nine bars still warns.

   A pre-deploy check asserts that exactly bar and fill claim
   irreversibility. If someone later adds a style and marks it safe without
   thinking, the build fails.

2. Nothing is overlaid. Every operation reads the region, transforms the
   pixels and writes them back into the buffer handed to the encoder. Drawing
   a translucent rectangle on top is the obvious implementation and it is the
   wrong one: in some formats the overlay survives as a separate layer, and
   in all of them it is peelable.

3. The export verifies itself. The worker snapshots the source, applies the
   regions, then checks each region actually changed pixels. If any did not,
   the file is not saved and the UI names them. A zero-width drag, a region
   left outside the image, a style that silently no-ops — all of those
   produce a file that looks redacted and is not, which is the worst
   available outcome, so the code checks rather than assumes.

The detector is YuNet (227 KB, OpenCV Zoo) on ONNX Runtime Web. Notes from
getting it working, since the post-processing is where the real risk is and
not the model:

- The ONNX export's input is statically 1x3x640x640. OpenCV's FaceDetectorYN
  reshapes the graph through its C++ API; the raw .onnx has no such
  affordance and ORT rejects any other shape outright. So every image is
  letterboxed — fitted, centred, zero-padded — and never cropped, because a
  crop silently drops the faces nearest the edge.

- It wants BGR, not RGB. YuNet was trained through OpenCV, whose Mat is BGR.
  Feeding RGB still finds most faces, which is precisely what makes the
  mistake expensive. Measured on two reference photographs: the large face
  scores 0.910 either way, but the small one drops from 0.911 to 0.865. You
  pay for it only on the hard detections — the ones you needed the detector
  for.

- The score is sqrt(cls * obj), the geometric mean of "something is here" and
  "it is a face". That is what OpenCV uses and it is the conservative choice:
  one low score drags the product down, so a confident-but-wrong branch
  cannot carry a detection alone.

- Three stride levels, 8/16/32, anchor-free, with log-encoded box dimensions.
  Every one of those is a convention of this particular export, and getting
  one wrong produces boxes that are plausible, wrong and completely silent.
  Which is why the decoder is pure arithmetic with no DOM or ORT types in it,
  so the exact code that runs in your browser also runs under Node in the
  tests against the two reference photos whose expected boxes are checked in.

- The model file is Git LFS-backed upstream. Fetching the plain
  raw.githubusercontent.com URL gets you a 131-byte pointer file that is a
  perfectly valid text file and not a model. Use media.githubusercontent.com
  /media/... The real file is 232,589 bytes.

Two things about the cost. The runtime is 13.6 MiB, which is most of the
deployment, so face detection is opt-in behind a click that names the size
first; manual redaction and metadata stripping cost zero extra bytes and are
what most visitors came for. And it is single-threaded deliberately: threads
need SharedArrayBuffer, which needs COEP: require-corp, which blocks every
cross-origin subresource that has not opted in — including analytics. The
credentialless variant that would avoid that is not in Safari. One 640x640
forward pass takes about a second, once per photo, which is a fair price.

The runtime is vendored rather than CDN-loaded, and that one is not a
preference: new Worker(crossOriginURL) throws in every browser. It is not a
CORS or CSP decision and no header on any CDN can permit it. Serving it from
the same origin is what keeps script-src and worker-src at a plain 'self'.

The metadata parser is deliberately small — the tags with a privacy
consequence, plus orientation. Every extra tag is more parsing surface
against untrusted bytes for no gain to the person reading the report, and
removal does not depend on it anyway: the canvas re-encode drops everything
regardless of what was parsed. It was cross-checked against exifr on real
camera files including two with GPS, agreeing to four decimal places, and
hostile inputs — truncated, random bytes, an APP1 segment claiming a length
past the end — produce an empty report rather than an exception.

Orientation is applied rather than preserved: createImageBitmap is called
with imageOrientation: 'from-image', so a sideways phone photo decodes
upright and the boxes you drag match what you see. Stripping the orientation
tag without baking the rotation in exports the photo rotated — a bug the user
would reasonably blame on the redaction.

The bug worth confessing is the one no assertion caught. blocksAcross(0.5)
returned 14 blocks while the comment four lines above it promised 8, because
the slider interpolated linearly across the full range instead of through the
documented default. At 14 blocks a face is still perfectly legible as that
face — the default setting of a privacy tool was not doing the job it
claimed. Nothing failed; the arithmetic was self-consistent. Rendering one
and looking at it is what showed it up. It now interpolates through the
default at the midpoint, and the check asserts the two agree.

105 assertions over the pure parts: the decoder geometry against synthetic
tensors with one cell lit, flat-region blur being the identity (that one
catches a clamped-edge bug), blur staying inside its box, pixelating a flat
image being a no-op, ellipse masking leaving the corners untouched. What
those cannot cover is the runtime, the module worker and the CSP working
together, which is checked by driving the built site in headless Chrome
against a real photograph.

Seven languages, Arabic right-to-left throughout.

It will miss faces: small ones in crowds, people turned away, heavy motion
blur. The subject pages publish the arithmetic for their own framing from the
model's geometry rather than implying otherwise, and the crowd-photo page
concludes outright that automatic detection will not work at that framing and
tells you to drag boxes instead. The review step is the product.

https://yourdomain.com
```

**Why this shape:** the no-server premise is table stakes in this category and
every reader has heard it, so it gets three lines and then gets out of the way.
The honest-reversibility ranking is the genuinely unusual decision and the one
HN will engage with, so it leads and it is stated in terms of what the pixels
actually do. The YuNet notes are the checkable part — anyone who has fought the
same export will recognise all five, and that is the paragraph that gets a post
saved rather than just upvoted. The mosaic confession is the strongest thing in
the post: it is an admission that the tool's own default was failing at the one
thing it exists to do, found by looking rather than by testing.

Post Tuesday–Thursday, 8–10am ET. Never ask for upvotes.

---

## Reddit — r/privacy

**Title:**

```
PSA: pixelation is a low-resolution photograph of what you pixelated
```

**Body:**

```
This gets posted every few months and it is worth repeating with the reason
rather than just the warning, because the reason tells you which tool setting
to actually use.

Pixelation replaces each block with the mean of the pixels inside it. That is
a downscale. What you are left with is a genuine, if tiny, photograph of
whatever was there — and the recovery attack is not clever: for a known
alphabet and a known font you can render every candidate, pixelate it with
the same grid, and compare. That is how mosaicked account numbers,
postcodes, number plates and short passwords get read back. It gets easier
the smaller the alphabet, which means digits are the worst case, which means
the fields you are most likely to want hidden are the ones most at risk.

Blur is the same category of mistake for a different reason: it is a
convolution, and convolutions can in principle be inverted. A heavy Gaussian
on a face is not nothing, but it is not erasure either, and the people
publishing "we deblurred this" papers are not working with secret techniques.

What actually works is boring. Replace the region with one constant colour.
A black bar destroys the information because there is nothing left that
varies — and it survives screenshotting, recompression and anything else
done to the file afterwards, because the pixels are simply gone.

Two practical notes that catch people:

1. Do not draw a box in a layered editor and export without flattening. In
   some formats the rectangle is still a separate object, and peeling it off
   is a menu item. Whatever tool you use, check that the exported file has
   the pixels changed, not an annotation on top of them.

2. Strip the metadata too. A redacted photo whose EXIF still has the GPS
   coordinates, the timestamp and the camera's serial number has not been
   redacted, it has been cropped. Re-encoding the image through any tool that
   rebuilds the file from raw pixels drops all of it.

I built a browser tool for this partly because every online option asks you
to upload the thing you are trying to keep private: https://yourdomain.com —
static page, no server, the face detector is a file your browser downloads
and runs locally. It ranks its own four styles by whether they destroy
anything, warns on export if any region used blur or pixelation, and refuses
to save the file if a region did not actually change any pixels. MIT, and the
reversibility table is in the README.

Not a sales pitch for the tool as much as for the bar. Use the bar.
```

**Why this shape:** r/privacy rewards the mechanism and punishes the pitch. The
post is useful with the link removed, which is the test. The recovery attack is
described plainly because "trust me, it is reversible" is what everyone already
says and nobody believes.

---

## Reddit — r/webdev (Showoff Saturday)

**Title:**

```
Face blur in the browser: ONNX Runtime, a module worker, and no server
```

**Body:**

```
Showoff Saturday. A static page that detects faces with YuNet in WebAssembly,
redacts them, and strips EXIF and GPS, with nothing uploaded:
https://yourdomain.com

The web-platform parts worth sharing, since most of the work was not the
model:

You cannot CDN-load a worker. new Worker(crossOriginURL) throws in every
browser. It is not a CORS failure and not a CSP failure — no header anywhere
fixes it, and the workaround everybody reaches for (fetch the script, make a
blob URL) needs blob: in script-src, which is most of what you wanted a strict
policy for. Vendoring the 13.6 MiB runtime to the same origin is what keeps
script-src and worker-src at a plain 'self'. The CSP needs
'wasm-unsafe-eval', and that is the whole concession.

Cross-origin isolation is a trap if you serve adverts or analytics. Threaded
WASM needs SharedArrayBuffer, which needs COEP: require-corp, which blocks
every cross-origin subresource that has not explicitly opted in. The
credentialless variant exists and Safari does not implement it. So:
single-threaded, about a second per forward pass, and the third-party scripts
keep working.

createImageBitmap(file, { imageOrientation: 'from-image' }) is the one line
that makes phone photos behave. Decode it upright and the coordinates you
drag match the pixels you see. Skip it and every portrait photo from an
iPhone is sideways in the canvas but upright in the browser's own preview,
which is a confusing afternoon.

Transferables, not copies. The worker gets the pixel buffer and hands it back
in the postMessage transfer list, so a 12-megapixel RGBA array (48 MB) moves
by pointer. Structured-cloning that on every slider nudge is visible jank.

Re-render from a snapshot, never from the last render. The worker keeps the
original pixels and copies them before applying regions. Compounding is
subtly wrong and looks like a performance bug: a blur applied twice is not
the same picture, so a user nudging a box watches the image quietly degrade.

The thing I would not have guessed is how much of the quality came from
asserting couplings rather than behaviour. The build scripts here started as
a copy of a sibling project's, and five defects came with them — all
syntactically valid, all silent. The best one: theme.js read a localStorage
key that store.js did not write. Reading an absent key is not an error, the
value is just null, the catch never fires, and the saved theme simply never
restores. There is nothing to grep for. The fix is a check that extracts the
key from one file and asserts it equals the other's. Same shape for the
palette: a colour utility naming a token that no longer exists resolves to no
CSS rule at all, so the element renders unstyled and no tool complains. The
check now asserts every token named in the source exists in the Tailwind
config, which is the general version of the fix — grepping for the old
project's name never catches it.

Stack: no framework, no bundler. Tailwind for the CSS, plain ES modules, and
Node scripts that write 315 pages in place. MIT.
```

**Why this shape:** r/webdev wants the platform gotchas, not the privacy
argument, and four of these cost a real afternoon each. The coupling-check
section is the part that transfers to projects with nothing to do with faces.

---

## Product Hunt

**Name:**

```
Face Blur & Redaction Studio
```

**Tagline** — 54 characters:

```
Blur faces and redact documents without uploading them
```

Alternatives:

```
Face blur that admits blurring can be undone          (44)
Redact photos in your tab. Nothing is ever uploaded   (51)
```

**Description** (248 characters):

```
Blur faces, pixelate, black-bar sensitive text and strip EXIF and GPS data
entirely inside your browser. Automatic face detection runs on YuNet in
WebAssembly, downloaded only when you ask for it. There is no server, so the
photo is never uploaded.
```

**First comment (maker's comment):**

```
Hi Product Hunt

Every "blur faces online" tool has the same problem: to use it you upload the
picture you are trying to keep private. This one has no server to upload to.
It is a static page, the face detector is a file your browser downloads and
runs locally, and every pixel stays in the tab. Load it once and you can go
offline.

🙂 **Find the faces automatically** — YuNet, 227 KB, running in WebAssembly.
One click, about a second. Then you check its work, because it will miss
people turned away from the camera.

✏️ **Or drag a box yourself** — four styles: blur, pixelate, black bar, solid
fill. Works on a phone. Costs zero extra download.

📍 **See what your photo was carrying** — GPS coordinates, the timestamp, the
camera's make, model and serial number, the editing software. The panel lists
what was found before removing it, which is usually the moment people realise
what they have been posting.

🧾 **Redact documents too** — payslips, bank statements, ID scans, invoices.
The pages for each one list the fields that actually identify the holder,
which is more than you would guess from looking.

**The part other tools leave out:**

Two of those four styles do not destroy anything. Pixelation turns each block
into its average, which leaves you a very low-resolution photograph of what
was there — that is how mosaicked account numbers get read back. Blur is a
convolution, and convolutions can in principle be inverted.

Black bar and solid fill replace every pixel with one constant. Those are
real.

The tool says this in the interface, on every page and in the FAQ, and the
export warns you if any region on the image used a lossy style. It also
checks that every region actually changed pixels, and refuses to save the
file if one did not — a file that looks redacted and is not is the one
failure this cannot ship quietly.

**Two things I will not pretend:**

Detection misses faces. Small ones in a crowd, people in profile, heavy
motion blur. The page for crowd photos says outright that automatic detection
will not work at that framing and tells you to drag boxes instead. Reviewing
the result is part of using it, not a disclaimer.

The detection engine is a 13.6 MiB download. It is cached after the first
time and nothing is fetched until you click, and the button tells you the
size first — which is also why manual redaction and metadata stripping need
none of it.

Seven languages, Arabic right-to-left throughout. MIT licensed.
```

---

## Replies you should have ready

**"Blur is fine, you are being paranoid."**
For a face at a casual framing it is probably fine, and I would not argue
otherwise. For text it is not: blur and pixelation both leave a
reduced-information version of the original rather than no version, and the
recovery attack against a known font and a known alphabet is rendering every
candidate and comparing. Digits are the easiest case, which is unfortunate,
because account numbers and postcodes are digits. The tool offers blur because
people want it and warns on export when it is used.

**"Why not just use a black rectangle in Preview / Paint?"**
Do, that works, and the only trap is layers: if your editor keeps the
rectangle as an object and the format preserves it, removing it is a menu
item. Flatten or export through something that rebuilds the file from raw
pixels. The other half of this tool is the metadata — a redacted photo with
the GPS still in its EXIF has not been redacted.

**"How do I know it does not upload my photo?"**
Load the page, turn off your network, and use it. That is the test, it takes
ten seconds, and it is the only kind of proof worth having. Beyond that: the
Content-Security-Policy on the response names every origin the page may talk
to at all — this one, plus the analytics and advert endpoints, and nothing
else can be reached even by a bug — the source is MIT and small, and the only
file the page fetches is the model, from this same origin, before your photo
is involved.

**"13.6 MB? For face blur?"**
That is the ONNX Runtime WebAssembly build, and it is why detection is behind
a click that names the size first. Nothing downloads until you ask. Manual
boxes and metadata stripping need none of it — those are the two things most
people came for, and they cost nothing.

**"It missed a face."**
It will. Small faces in crowds, people turned away, heavy motion blur. The
finest feature-map stride is 8 pixels after the image is letterboxed to
640x640, so a face smaller than roughly that in model pixels has no anchor
that can claim it — which works out to a real size you can compute for your
photo, and the subject pages do exactly that for their own framing. Drag a box
over whatever it missed; that is why the manual tool is the primary one and
detection is the convenience.

**"Why is it slower than a desktop app?"**
One WebAssembly thread, no GPU. Threads would need SharedArrayBuffer, which
needs cross-origin isolation, which blocks every cross-origin subresource that
has not opted in. One forward pass is about a second and happens once per
photo, so the trade is worth it.

**"Can it do video?"**
No. Redacting video is a different problem — faces have to be tracked between
frames and a single missed frame undoes the whole job, which is exactly the
failure mode this tool is built to avoid. Doing it badly would be worse than
not doing it.

**"Does it work on a phone?"**
Yes, including the dragging. Detection on a phone works but is slower; large
photos are the limit rather than the model.

**"Is the EXIF reader complete?"**
Deliberately not. It reads the tags with a privacy consequence plus
orientation, and it is not a general EXIF library. Every extra tag is more
parsing surface against untrusted bytes for no gain to the person reading the
report. Removal does not depend on it either way — the export re-encodes from
raw pixels, so everything goes regardless of what was parsed.

**"Your icon looks like a plain white circle."**
It did, for a while, and the cause is worth knowing if you generate images in
a build. The icon generator's fillRect walked from an unrounded x, so
fractional coordinates produced fractional buffer indices, which wrote nothing
and reported nothing. Every automated check passed. Open the generated PNG —
it is the one artefact where wrongness is pictorial and no assertion can see
it.

**"Is this open source?"**
MIT. YuNet is MIT from OpenCV Zoo, ONNX Runtime Web is MIT from Microsoft.
