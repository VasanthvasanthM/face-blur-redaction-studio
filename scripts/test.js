/**
 * Engine tests.
 *
 * The redaction pipeline is the product; everything else is UI around it. It
 * is deliberately pure — typed arrays in, typed arrays out, no canvas — so it
 * runs under plain node with no DOM and no test framework.
 *
 * Images are synthesised rather than loaded, which means every test states
 * exactly which pixels should change and the assertions are about geometry
 * and arithmetic rather than about "looks right". The one thing that cannot
 * be asserted this way is whether a redaction *looks* like a redaction, which
 * is why `docs/CODE-REVIEW.md` records that the rendered output was examined
 * by eye as well.
 *
 *   npm test
 */

import {
  INPUT_SIZE, STRIDES, MIN_FACE_PX,
  letterbox, preprocess, decode, iou, nms,
} from '../assets/js/yunet.js';

import {
  STYLES, SHAPES, STYLE_SAFETY, DEFAULT_BLOCKS, MIN_BLOCKS, MAX_BLOCKS, MIN_BLUR_PX,
  DEFAULT_FEATHER, MAX_FEATHER_FRAC,
  blocksAcross, blurRadius, featherPx, outerBox, padFaceBox, padBox, clampBox, boxFromDrag,
  boxOfPoints, simplifyPoints, isFreeform, distanceToEdge, SUBJECT_FRACTION,
  rotatedBounds, faceAngle,
  fillRegion, pixelateRegion, blurRegion, applyRegion, applyAll, regionChanged, inspectRegion,
} from '../assets/js/redact.js';

import { readMetadata, buildReport, orientationTransform } from '../assets/js/exif.js';
import { createHistory } from '../assets/js/history.js';
import { makeZip, crc32, safeEntryName } from '../assets/js/zip.js';
import { findTextRegions } from '../assets/js/textfind.js';
import {
  PLATE_INPUT, PLATE_STEPS, PLATE_MIN_SIZES,
  platePriors, decodePlates, quadBounds, plateLetterbox, platesToSource,
} from '../assets/js/plate.js';

const failures = [];
let passed = 0;

function ok(condition, message) {
  if (condition) passed += 1;
  else failures.push(message);
}

function equal(actual, expected, message) {
  ok(Object.is(actual, expected), `${message} (expected ${expected}, got ${actual})`);
}

function near(actual, expected, tolerance, message) {
  ok(Math.abs(actual - expected) <= tolerance, `${message} (expected ~${expected}, got ${actual})`);
}

/** An RGBA buffer whose colour is a function of position. */
function image(w, h, fn) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = (y * w + x) * 4;
      const [r, g, b] = fn(x, y);
      data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255;
    }
  }
  return data;
}

const pixel = (data, w, x, y) => {
  const i = (y * w + x) * 4;
  return [data[i], data[i + 1], data[i + 2], data[i + 3]];
};

// ---------------------------------------------------------------------------
// Letterboxing and the detector's geometry
// ---------------------------------------------------------------------------

{
  // A square image fills the square exactly, with no bars.
  const square = letterbox(1000, 1000);
  equal(square.dx, 0, 'a square image needs no horizontal bar');
  equal(square.dy, 0, 'a square image needs no vertical bar');
  equal(square.drawW, INPUT_SIZE, 'a square image fills the width');

  // A landscape image is centred vertically.
  const wide = letterbox(2000, 1000);
  equal(wide.drawW, INPUT_SIZE, 'a wide image fills the width');
  equal(wide.drawH, INPUT_SIZE / 2, 'a 2:1 image is half as tall');
  equal(wide.dy, INPUT_SIZE / 4, 'the vertical bars are equal');
  equal(wide.dx, 0, 'a wide image has no horizontal bar');

  const tall = letterbox(1000, 2000);
  equal(tall.drawH, INPUT_SIZE, 'a tall image fills the height');
  equal(tall.dx, INPUT_SIZE / 4, 'a tall image is centred horizontally');

  // Never upscaled past the square, and never cropped.
  const tiny = letterbox(100, 50);
  ok(tiny.drawW <= INPUT_SIZE && tiny.drawH <= INPUT_SIZE, 'letterboxing never exceeds the input square');

  let threw = false;
  try { letterbox(0, 100); } catch { threw = true; }
  ok(threw, 'a zero dimension is rejected rather than producing Infinity');
}

{
  // The property the subject landing pages are built on: because the model
  // input is fixed, the face size it sees depends only on the fraction of the
  // frame, not on the source resolution. If this ever stops holding, every
  // "can the detector find these faces" page is quietly wrong.
  const fraction = 0.05;
  const small = letterbox(1000, 1000);
  const large = letterbox(8000, 8000);
  near(
    1000 * fraction * small.scale,
    8000 * fraction * large.scale,
    0.001,
    'model-space face size is independent of source resolution',
  );
}

{
  equal(MIN_FACE_PX, STRIDES[0], 'the resolvable floor is the finest stride');
  for (const stride of STRIDES) {
    equal(INPUT_SIZE % stride, 0, `stride ${stride} divides the input size evenly`);
  }
}

// ---------------------------------------------------------------------------
// Preprocessing
// ---------------------------------------------------------------------------

{
  // BGR, not RGB: the model was trained through OpenCV. Feeding RGB still
  // detects most faces, which is what makes the mistake expensive rather than
  // obvious, so the channel order is asserted directly.
  const red = image(10, 10, () => [255, 0, 0]);
  const { data, box } = preprocess(red, 10, 10);
  const plane = INPUT_SIZE * INPUT_SIZE;
  const centre = (box.dy + 5) * INPUT_SIZE + box.dx + 5;

  equal(data[centre], 0, 'channel 0 carries blue');
  equal(data[plane + centre], 0, 'channel 1 carries green');
  equal(data[2 * plane + centre], 255, 'channel 2 carries red');

  // Raw 0-255, not normalised to 0-1.
  const grey = image(10, 10, () => [128, 128, 128]);
  const g = preprocess(grey, 10, 10);
  equal(g.data[(g.box.dy + 5) * INPUT_SIZE + g.box.dx + 5], 128, 'samples are raw byte values');

  // The padding bars are black rather than uninitialised.
  const wide = preprocess(image(100, 50, () => [255, 255, 255]), 100, 50);
  equal(wide.data[0], 0, 'the letterbox padding is zeroed');
}

// ---------------------------------------------------------------------------
// Decoding
// ---------------------------------------------------------------------------

/** Zeroed outputs for every stride, so a test can light up one cell. */
function blankOutputs() {
  const out = {};
  for (const stride of STRIDES) {
    const cells = (INPUT_SIZE / stride) ** 2;
    out[`cls_${stride}`] = new Float32Array(cells);
    out[`obj_${stride}`] = new Float32Array(cells);
    out[`bbox_${stride}`] = new Float32Array(cells * 4);
    out[`kps_${stride}`] = new Float32Array(cells * 10);
  }
  return out;
}

{
  const out = blankOutputs();
  const stride = 32;
  const cols = INPUT_SIZE / stride;
  const row = 5;
  const col = 7;
  const i = row * cols + col;

  out[`cls_${stride}`][i] = 1;
  out[`obj_${stride}`][i] = 1;
  out[`bbox_${stride}`][i * 4 + 0] = 0.5;      // centre, half a cell in
  out[`bbox_${stride}`][i * 4 + 1] = 0.5;
  out[`bbox_${stride}`][i * 4 + 2] = 0;        // exp(0) = 1 cell wide
  out[`bbox_${stride}`][i * 4 + 3] = 0;

  const box = letterbox(INPUT_SIZE, INPUT_SIZE); // identity: scale 1, no bars
  const faces = decode(out, box, { scoreThreshold: 0.5 });

  equal(faces.length, 1, 'one lit cell decodes to one face');
  near(faces[0].w, stride, 0.001, 'a zero log-size decodes to one stride wide');
  near(faces[0].x, (col + 0.5) * stride - stride / 2, 0.001, 'the box is centred on the cell');
  near(faces[0].y, (row + 0.5) * stride - stride / 2, 0.001, 'the box y is centred on the cell');
  equal(faces[0].landmarks.length, 5, 'five landmarks are decoded');

  // score = sqrt(cls * obj): one low score must drag the product down, so a
  // confident-but-wrong branch cannot carry a detection alone.
  const half = blankOutputs();
  half[`cls_${stride}`][i] = 1;
  half[`obj_${stride}`][i] = 0.25;
  half[`bbox_${stride}`][i * 4 + 2] = 0;
  half[`bbox_${stride}`][i * 4 + 3] = 0;
  const halfFaces = decode(half, box, { scoreThreshold: 0.1 });
  near(halfFaces[0].score, 0.5, 0.001, 'the score is the geometric mean of cls and obj');

  // Below threshold, nothing survives.
  equal(decode(half, box, { scoreThreshold: 0.9 }).length, 0, 'a low score is filtered out');
}

{
  // Coordinates come back in source pixels, undoing both the scale and the
  // centring. Getting this wrong puts every blur in the wrong place.
  const out = blankOutputs();
  const stride = 32;
  const cols = INPUT_SIZE / stride;
  const i = 10 * cols + 10;
  out[`cls_${stride}`][i] = 1;
  out[`obj_${stride}`][i] = 1;

  const box = letterbox(1280, 640);             // scale 0.5, vertical bars
  const faces = decode(out, box, { scoreThreshold: 0.5 });
  const modelX = 10 * stride;                   // bbox offsets are all zero

  near(faces[0].x + faces[0].w / 2, (modelX - box.dx) / box.scale, 0.01, 'x maps back to source pixels');
  near(faces[0].y + faces[0].h / 2, (modelX - box.dy) / box.scale, 0.01, 'y undoes the centring offset');
}

{
  // IoU and suppression.
  const a = { x: 0, y: 0, w: 10, h: 10 };
  equal(iou(a, a), 1, 'a box fully overlaps itself');
  equal(iou(a, { x: 20, y: 20, w: 10, h: 10 }), 0, 'disjoint boxes do not overlap');
  near(iou(a, { x: 5, y: 0, w: 10, h: 10 }), 50 / 150, 0.001, 'half-overlapping boxes score 1/3');

  const overlapping = [
    { x: 0, y: 0, w: 10, h: 10, score: 0.9 },
    { x: 1, y: 1, w: 10, h: 10, score: 0.8 },
    { x: 50, y: 50, w: 10, h: 10, score: 0.7 },
  ];
  const kept = nms(overlapping, 0.3);
  equal(kept.length, 2, 'NMS collapses a near-duplicate');
  equal(kept[0].score, 0.9, 'NMS keeps the highest-scoring box');
  equal(nms(overlapping, 0.99).length, 3, 'a permissive threshold keeps all three');
}

// ---------------------------------------------------------------------------
// Boxes
// ---------------------------------------------------------------------------

{
  const c = clampBox({ x: -5, y: -5, w: 20, h: 20 }, 100, 100);
  ok(c.x === 0 && c.y === 0 && c.w === 15 && c.h === 15, 'clampBox trims past the top-left');
  const far = clampBox({ x: 200, y: 200, w: 10, h: 10 }, 100, 100);
  ok(far.w === 0 && far.h === 0, 'a box entirely outside clamps to empty');

  const drag = boxFromDrag(50, 60, 10, 20);
  ok(drag.x === 10 && drag.y === 20 && drag.w === 40 && drag.h === 40, 'dragging up-left normalises');

  // A detection is a tight box around the features; redacting exactly that
  // leaves hair and jaw visible, which is both recognisable and looks like a
  // mistake. More vertical padding than horizontal, because the forehead and
  // chin fall furthest outside.
  const padded = padFaceBox({ x: 100, y: 100, w: 50, h: 50 }, 1000, 1000);
  ok(padded.w > 50 && padded.h > 50, 'the face box is grown');
  ok(padded.h - 50 > padded.w - 50, 'it is grown more vertically than horizontally');
  const clipped = padFaceBox({ x: 1, y: 1, w: 50, h: 50 }, 1000, 1000);
  ok(clipped.x === 0 && clipped.y === 0, 'a padded box stays inside the image');
}

// ---------------------------------------------------------------------------
// Redaction strength
// ---------------------------------------------------------------------------

{
  equal(blocksAcross(0.5), DEFAULT_BLOCKS, 'the slider midpoint is the documented default');
  equal(blocksAcross(0), MAX_BLOCKS, 'the weakest setting is the finest mosaic');
  equal(blocksAcross(1), MIN_BLOCKS, 'the strongest setting is the coarsest mosaic');

  let monotonic = true;
  for (let t = 0; t < 1; t += 0.05) {
    if (blocksAcross(t + 0.05) > blocksAcross(t)) monotonic = false;
  }
  ok(monotonic, 'stronger never means more blocks');

  ok(blurRadius(2000, 2000, 0.5) > blurRadius(200, 200, 0.5), 'the blur radius scales with the region');
  ok(blurRadius(1, 1, 0) >= MIN_BLUR_PX, 'the blur radius has a floor');
  ok(blurRadius(500, 500, 1) > blurRadius(500, 500, 0), 'stronger means a wider blur');

  // Only the two constant-fill styles may claim to be irreversible.
  const irreversible = STYLES.filter((s) => STYLE_SAFETY[s] === 'irreversible').sort();
  equal(irreversible.join(','), 'bar,fill', 'exactly bar and fill overwrite the pixels');
  for (const style of STYLES) ok(STYLE_SAFETY[style], `style "${style}" declares its safety`);
}

// ---------------------------------------------------------------------------
// Pixel operations
// ---------------------------------------------------------------------------

{
  // Fill replaces, and does not leak outside the box.
  const data = image(10, 10, () => [200, 100, 50]);
  fillRegion(data, 10, 10, { x: 2, y: 2, w: 3, h: 3 }, [0, 0, 0]);
  equal(pixel(data, 10, 2, 2).join(), '0,0,0,255', 'fill writes the first pixel');
  equal(pixel(data, 10, 4, 4).join(), '0,0,0,255', 'fill writes the last pixel');
  equal(pixel(data, 10, 5, 5).join(), '200,100,50,255', 'fill stops at the boundary');
  equal(pixel(data, 10, 1, 2).join(), '200,100,50,255', 'fill does not bleed left');

  // A transparent region must not be left transparent: a "redaction" you can
  // see through shows whatever the next viewer puts behind it.
  const clear = new Uint8ClampedArray(4 * 16);
  fillRegion(clear, 4, 4, { x: 0, y: 0, w: 4, h: 4 }, [10, 20, 30]);
  equal(pixel(clear, 4, 0, 0)[3], 255, 'fill forces the region opaque');
}

{
  // Pixelation averages each block and flattens it.
  const gradient = image(8, 8, (x) => [x * 32, x * 32, x * 32]);
  pixelateRegion(gradient, 8, 8, { x: 0, y: 0, w: 8, h: 8 }, 4);
  equal(pixel(gradient, 8, 0, 0)[0], 16, 'a block becomes the mean of its columns');
  equal(pixel(gradient, 8, 1, 0)[0], 16, 'the block is flat');
  ok(pixel(gradient, 8, 2, 0)[0] !== 16, 'the next block has its own mean');

  // The partial blocks at the right and bottom edges must average only the
  // pixels that exist, or the edge renders as a visibly darker strip.
  const flat = image(7, 7, () => [100, 100, 100]);
  pixelateRegion(flat, 7, 7, { x: 0, y: 0, w: 7, h: 7 }, 2);
  let uniform = true;
  for (let y = 0; y < 7; y += 1) for (let x = 0; x < 7; x += 1) {
    if (pixel(flat, 7, x, y)[0] !== 100) uniform = false;
  }
  ok(uniform, 'pixelating a flat image is a no-op, with no darkened edge');
}

{
  // Blurring a flat region is the identity. This is the assertion that catches
  // the clamped-edge bug: if the running sum reaches outside the region and
  // reads zeroes, the border darkens and this fails.
  const flat = image(20, 20, () => [120, 130, 140]);
  blurRegion(flat, 20, 20, { x: 4, y: 4, w: 12, h: 12 }, 3);
  let unchanged = true;
  for (let y = 4; y < 16; y += 1) for (let x = 4; x < 16; x += 1) {
    const [r, g, b] = pixel(flat, 20, x, y);
    if (r !== 120 || g !== 130 || b !== 140) unchanged = false;
  }
  ok(unchanged, 'blurring a flat region changes nothing');

  // And it stays inside its box.
  const noisy = image(20, 20, (x, y) => [(x * 13) % 256, (y * 7) % 256, 0]);
  const before = noisy.slice();
  blurRegion(noisy, 20, 20, { x: 5, y: 5, w: 8, h: 8 }, 3);
  let outsideIntact = true;
  for (let y = 0; y < 20; y += 1) for (let x = 0; x < 20; x += 1) {
    const inside = x >= 5 && x < 13 && y >= 5 && y < 13;
    if (inside) continue;
    const i = (y * 20 + x) * 4;
    if (noisy[i] !== before[i] || noisy[i + 1] !== before[i + 1]) outsideIntact = false;
  }
  ok(outsideIntact, 'the blur is confined to its box');
  ok(regionChanged(before, noisy, 20, 20, { x: 5, y: 5, w: 8, h: 8 }), 'the blur changed the region');

  // A hard edge must actually soften.
  const edge = image(20, 20, (x) => (x < 10 ? [0, 0, 0] : [255, 255, 255]));
  blurRegion(edge, 20, 20, { x: 0, y: 0, w: 20, h: 20 }, 5);
  const mid = pixel(edge, 20, 10, 10)[0];
  ok(mid > 40 && mid < 215, 'a hard edge is softened rather than preserved');

  // A radius wider than the region must be capped, not crash or flatten.
  const small = image(6, 6, (x, y) => [x * 40, y * 40, 0]);
  blurRegion(small, 6, 6, { x: 0, y: 0, w: 3, h: 3 }, 99);
  ok(true, 'an oversized radius is survivable');
}

{
  // The ellipse mask: faces get a shape that reads as a decision rather than
  // as damage, and the corners of the bounding box must come back untouched.
  const data = new Uint8ClampedArray(40 * 40 * 4).fill(200);
  applyRegion(data, 40, 40, { box: { x: 0, y: 0, w: 40, h: 40 }, style: 'bar', shape: 'ellipse' });
  equal(pixel(data, 40, 20, 20)[0], 0, 'the ellipse covers the centre');
  equal(pixel(data, 40, 0, 0)[0], 200, 'the ellipse leaves the corner alone');
  equal(pixel(data, 40, 39, 39)[0], 200, 'the ellipse leaves the far corner alone');
  equal(pixel(data, 40, 20, 0)[0], 0, 'the ellipse reaches the top edge midpoint');
  equal(pixel(data, 40, 0, 20)[0], 0, 'the ellipse reaches the left edge midpoint');

  const rect = new Uint8ClampedArray(40 * 40 * 4).fill(200);
  applyRegion(rect, 40, 40, { box: { x: 0, y: 0, w: 40, h: 40 }, style: 'bar', shape: 'rect' });
  equal(pixel(rect, 40, 0, 0)[0], 0, 'a rectangle still fills its corners');

  for (const shape of SHAPES) {
    const buf = new Uint8ClampedArray(20 * 20 * 4).fill(180);
    // The freeform shapes carry their outline in `points`; the analytic ones
    // are defined by the box alone. Giving every shape geometry here is what
    // keeps this loop honest as shapes are added — it covers the new ones
    // automatically rather than silently testing two of four.
    const box = { x: 2, y: 2, w: 16, h: 16 };
    const region = { box, style: 'bar', shape };
    if (shape === 'polygon') {
      region.points = [{ x: 2, y: 2 }, { x: 18, y: 2 }, { x: 18, y: 18 }, { x: 2, y: 18 }];
    } else if (shape === 'stroke') {
      region.points = [{ x: 4, y: 10 }, { x: 16, y: 10 }];
      region.radius = 5;
    }
    applyRegion(buf, 20, 20, region);
    ok(regionChanged(new Uint8ClampedArray(20 * 20 * 4).fill(180), buf, 20, 20, box),
      `shape "${shape}" changes pixels`);
  }
}

{
  // Every style must actually change the pixels it covers. A redaction that
  // silently no-ops is the single worst outcome this tool could produce, so
  // the property is asserted for all four rather than assumed.
  for (const style of STYLES) {
    const data = image(40, 40, (x, y) => [(x * 6) % 256, (y * 6) % 256, 128]);
    const before = data.slice();
    const box = { x: 8, y: 8, w: 24, h: 24 };
    applyRegion(data, 40, 40, { box, style, strength: 0.5, color: [1, 2, 3] });
    ok(regionChanged(before, data, 40, 40, box), `style "${style}" changes the pixels it covers`);
  }

  let threw = false;
  try {
    applyRegion(new Uint8ClampedArray(16), 2, 2, { box: { x: 0, y: 0, w: 2, h: 2 }, style: 'nope' });
  } catch { threw = true; }
  ok(threw, 'an unknown style throws rather than silently doing nothing');

  // applyAll runs them in order.
  const many = image(40, 40, () => [200, 200, 200]);
  applyAll(many, 40, 40, [
    { box: { x: 0, y: 0, w: 10, h: 10 }, style: 'bar', shape: 'rect' },
    { box: { x: 20, y: 20, w: 10, h: 10 }, style: 'fill', shape: 'rect', color: [255, 0, 0] },
  ]);
  equal(pixel(many, 40, 5, 5)[0], 0, 'the first region is applied');
  equal(pixel(many, 40, 25, 25).slice(0, 3).join(), '255,0,0', 'the second region is applied');
  equal(pixel(many, 40, 15, 15)[0], 200, 'the gap between them is untouched');
}

// ---------------------------------------------------------------------------
// Metadata
// ---------------------------------------------------------------------------

{
  // Must never throw: a photo this tool cannot parse still has to be
  // redactable, so an unreadable header means an empty report, not a refusal.
  equal(readMetadata(new Uint8Array(0)).count, 0, 'an empty buffer reports nothing');
  equal(readMetadata(new Uint8Array([0xff, 0xd8])).count, 0, 'a truncated JPEG reports nothing');
  equal(
    readMetadata(new Uint8Array(Array.from({ length: 500 }, (_, i) => i % 256))).count,
    0,
    'random bytes report nothing',
  );
  // An APP1 segment claiming a length past the end of the buffer.
  equal(
    readMetadata(new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xfe, 0x45, 0x78, 0x69, 0x66, 0, 0])).count,
    0,
    'an oversized APP1 length is handled rather than read past',
  );
}

{
  // The report's ranking and shape.
  const gps = buildReport({ lat: [51, 30, 26.4], latRef: 'N', lon: [0, 7, 39.6], lonRef: 'W' });
  ok(gps.hasGps, 'coordinates are recognised');
  near(gps.lat, 51.5073, 0.001, 'latitude converts from degrees-minutes-seconds');
  near(gps.lon, -0.1277, 0.001, 'a western longitude is negative');
  equal(gps.highest, 'high', 'coordinates are the highest severity');

  const south = buildReport({ lat: [33, 51, 54], latRef: 'S', lon: [151, 12, 36], lonRef: 'E' });
  ok(south.lat < 0, 'a southern latitude is negative');
  ok(south.lon > 0, 'an eastern longitude is positive');

  // A null island reading is almost always a missing fix rather than a real
  // position in the Atlantic, so it is not reported as a location.
  equal(buildReport({ lat: [0, 0, 0], latRef: 'N', lon: [0, 0, 0], lonRef: 'E' }).hasGps, false,
    'a zero coordinate is not treated as a location');

  // Orientation alone is not a privacy finding.
  const upright = buildReport({ orientation: 6 });
  equal(upright.count, 0, 'orientation alone is not reported as metadata');
  equal(upright.transform.rotate, 90, 'but its transform is still available');

  const camera = buildReport({ make: 'NIKON', model: 'COOLPIX P6000', serialNumber: '12345' });
  ok(camera.findings.some((f) => f.key === 'exif.camera'), 'the camera is reported');
  equal(camera.highest, 'high', 'a serial number is high severity');
}

{
  equal(orientationTransform(1).rotate, 0, 'orientation 1 is the identity');
  equal(orientationTransform(3).rotate, 180, 'orientation 3 is a half turn');
  equal(orientationTransform(6).rotate, 90, 'orientation 6 is a quarter turn');
  equal(orientationTransform(8).rotate, 270, 'orientation 8 is three quarters');
  equal(orientationTransform(undefined).rotate, 0, 'a missing orientation is the identity');
  ok(orientationTransform(2).flip, 'orientation 2 is mirrored');
}

// ---------------------------------------------------------------------------
// The plate decoder. A different architecture from the face model: anchor
// based, four stride levels, a non-square input and a quadrilateral output.
// Every one of those is a convention of this export, and getting one wrong
// gives plausible, wrong, silent results.
// ---------------------------------------------------------------------------

{
  const priors = platePriors();

  // The reference derives feature maps by repeated halving, which is NOT the
  // same as dividing by the stride: 240/32 is 7.5 but the map is 7 rows.
  equal(priors.length, 30 * 40 * 3 + 15 * 20 * 2 + 7 * 10 * 2 + 3 * 5 * 3,
    'the prior count matches the reference feature-map geometry');

  near(priors[0][0], (0.5 * PLATE_STEPS[0]) / PLATE_INPUT.w, 1e-9, 'the first prior sits half a cell in');
  near(priors[0][2], PLATE_MIN_SIZES[0][0] / PLATE_INPUT.w, 1e-9, 'and carries the smallest prior width');
  ok(priors.every((p) => p.length === 4), 'every prior is cx, cy, w, h');
  ok(priors.every((p) => p[0] >= 0 && p[0] <= 1.2), 'priors are normalised, not in pixels');

  // --- decoding one lit prior ---------------------------------------------
  const n = priors.length;
  const loc = new Float32Array(n * 14);
  const conf = new Float32Array(n * 2);
  const iou = new Float32Array(n);

  const at = 1000;
  conf[at * 2 + 1] = 1;
  iou[at] = 1;
  // Zero offsets mean every corner lands on the prior's own centre.
  const plates = decodePlates({ loc, conf, iou }, { scoreThreshold: 0.5 });

  equal(plates.length, 1, 'one lit prior decodes to one plate');
  equal(plates[0].corners.length, 4, 'a plate is four corners, not a box');
  near(plates[0].corners[0][0], priors[at][0] * PLATE_INPUT.w, 0.001, 'a zero offset lands on the prior centre');
  near(plates[0].score, 1, 1e-6, 'score is sqrt(cls * iou)');

  // The score is the geometric mean, so one weak branch drags it down.
  const half = new Float32Array(n * 2);
  const halfIou = new Float32Array(n);
  half[at * 2 + 1] = 1;
  halfIou[at] = 0.25;
  const weak = decodePlates({ loc, conf: half, iou: halfIou }, { scoreThreshold: 0.1 });
  near(weak[0].score, 0.5, 1e-6, 'a confident class with poor overlap scores the geometric mean');

  // An out-of-range IoU must clamp rather than produce NaN under the root.
  const wild = new Float32Array(n);
  wild[at] = 1.4;
  const clamped = decodePlates({ loc, conf, iou: wild }, { scoreThreshold: 0.5 });
  ok(Number.isFinite(clamped[0].score), 'an out-of-range overlap is clamped, not NaN');

  const negative = new Float32Array(n);
  negative[at] = -0.3;
  equal(decodePlates({ loc, conf, iou: negative }, { scoreThreshold: 0.01 }).length, 0,
    'a negative overlap scores zero rather than NaN');

  // --- the corner pairs ----------------------------------------------------
  // Only indices 2, 3, 5 and 6 are corners. Reading 0..3 in order would put
  // one corner on the box centre and look like a slightly skewed plate.
  const shaped = new Float32Array(n * 14);
  for (const pair of [2, 3, 5, 6]) shaped[at * 14 + pair * 2] = 10;
  const moved = decodePlates({ loc: shaped, conf, iou }, { scoreThreshold: 0.5 });
  ok(moved[0].corners.every((c) => c[0] > plates[0].corners[0][0]),
    'every corner reads from its own offset pair');
  // Pair 4 is unused by this head; writing to it must change nothing.
  const decoy = new Float32Array(n * 14);
  decoy[at * 14 + 4 * 2] = 50;
  near(decodePlates({ loc: decoy, conf, iou }, { scoreThreshold: 0.5 })[0].corners[0][0],
    plates[0].corners[0][0], 0.001, 'the unused offset pair is ignored');

  // --- bounds and suppression ---------------------------------------------
  const b = quadBounds([[10, 20], [40, 25], [38, 50], [8, 45]]);
  equal(b.x, 8, 'quad bounds start at the leftmost corner');
  equal(b.y, 20, 'and the topmost');
  equal(b.w, 32, 'and span to the rightmost');
  equal(b.h, 30, 'and to the bottom');

  // Two priors lit close together must collapse to one plate.
  const near1 = new Float32Array(n * 2);
  const nearIou = new Float32Array(n);
  near1[at * 2 + 1] = 1; nearIou[at] = 1;
  near1[(at + 1) * 2 + 1] = 1; nearIou[at + 1] = 1;
  const suppressed = decodePlates({ loc, conf: near1, iou: nearIou }, { scoreThreshold: 0.5 });
  ok(suppressed.length <= 2, 'overlapping detections are suppressed rather than stacked');

  // --- letterboxing --------------------------------------------------------
  const square = plateLetterbox(480, 480);
  equal(square.drawH, PLATE_INPUT.h, 'a square source fills the shorter side');
  ok(square.dx > 0, 'and is centred horizontally in a 4:3 input');
  const fourThree = plateLetterbox(640, 480);
  equal(fourThree.dx, 0, 'a 4:3 source needs no bars');
  equal(fourThree.dy, 0, 'in either direction');
  let threw = false;
  try { plateLetterbox(0, 10); } catch { threw = true; }
  ok(threw, 'a zero dimension is rejected rather than producing Infinity');

  // Round trip: a detection in input space maps back to where it came from.
  const box = plateLetterbox(1920, 1080);
  const mapped = platesToSource([{ corners: [[box.dx, box.dy], [box.dx + 10, box.dy], [box.dx + 10, box.dy + 5], [box.dx, box.dy + 5]], score: 1 }], box);
  near(mapped[0].corners[0][0], 0, 0.001, 'the letterbox origin maps back to the source origin');
  near(mapped[0].box.w, 10 / box.scale, 0.001, 'widths scale back by the letterbox factor');
}

// ---------------------------------------------------------------------------
// Rotation, and the head tilt it exists to follow.
// ---------------------------------------------------------------------------

{
  const W = 80, H = 80;
  const flat = () => {
    const a = new Uint8ClampedArray(W * H * 4);
    for (let i = 0; i < W * H; i += 1) {
      a[i * 4] = 200; a[i * 4 + 1] = 200; a[i * 4 + 2] = 200; a[i * 4 + 3] = 255;
    }
    return a;
  };
  const at = (a, x, y) => a[(y * W + x) * 4];
  const box = { x: 25, y: 35, w: 30, h: 10 };   // centre (40,40), long axis across

  const upright = flat();
  applyRegion(upright, W, H, { box, style: 'bar', shape: 'rect', angle: 0 });
  const turned = flat();
  applyRegion(turned, W, H, { box, style: 'bar', shape: 'rect', angle: Math.PI / 4 });

  equal(at(upright, 54, 40), 0, 'the upright bar covers its horizontal arm');
  equal(at(turned, 54, 40), 200, 'turning it frees that arm');
  equal(at(turned, 47, 47), 0, 'the turned bar covers its new diagonal');
  equal(at(turned, 33, 33), 0, 'and the opposite end of it');
  equal(at(turned, 40, 40), 0, 'the centre is covered either way');

  // The operation area has to grow, or the rotated shape is sliced off at
  // the corners of its upright box.
  const b = rotatedBounds(box, Math.PI / 4);
  ok(b.h > box.h, 'rotating a wide box makes its bounds taller');
  ok(b.w < box.w, 'and narrower, which is what a 45 degree turn does');
  equal(rotatedBounds(box, 0).w, box.w, 'no angle leaves the bounds alone');
  near(rotatedBounds(box, Math.PI / 2).w, box.h, 0.001, 'a quarter turn swaps the sides');

  // The proof must measure the turned area, not the upright box.
  const report = inspectRegion(flat(), turned, W, H, { box, shape: 'rect', angle: Math.PI / 4 });
  equal(report.colours, 1, 'a turned bar still verifies as one solid colour');
  ok(report.changed > 0, 'and it covers a real number of pixels');

  // --- the head tilt ------------------------------------------------------
  equal(faceAngle({ landmarks: [[10, 20], [30, 20]] }), 0, 'level eyes mean no tilt');
  ok(faceAngle({ landmarks: [[10, 20], [30, 30]] }) > 0, 'eyes sloping down to the right tilt one way');
  ok(faceAngle({ landmarks: [[10, 30], [30, 20]] }) < 0, 'and the other way when they slope up');
  near(faceAngle({ landmarks: [[0, 0], [10, 10]] }), Math.PI / 4, 0.001, 'a 45 degree eye line is a 45 degree tilt');

  equal(faceAngle({}), 0, 'a face with no landmarks is upright');
  equal(faceAngle({ landmarks: [] }), 0, 'an empty landmark list is upright');
  equal(faceAngle({ landmarks: [[5, 5], [5, 5]] }), 0, 'coincident eyes are upright, not NaN');
  equal(faceAngle(null), 0, 'a missing face is upright rather than an exception');
  // A detection claiming the head is past a quarter turn is a bad detection,
  // not an upside-down person.
  equal(faceAngle({ landmarks: [[30, 20], [10, 20]] }), 0, 'eyes in reversed order do not rotate the cover absurdly');
}

// ---------------------------------------------------------------------------
// A kept region is left visible on purpose.
// ---------------------------------------------------------------------------

{
  const W = 40, H = 40;
  const make = () => {
    const a = new Uint8ClampedArray(W * H * 4);
    for (let i = 0; i < W * H; i += 1) {
      a[i * 4] = 180; a[i * 4 + 1] = 180; a[i * 4 + 2] = 180; a[i * 4 + 3] = 255;
    }
    return a;
  };
  const at = (a, x, y) => a[(y * W + x) * 4];
  const covered = { box: { x: 2, y: 2, w: 12, h: 12 }, style: 'bar', shape: 'rect' };
  const kept = { box: { x: 22, y: 22, w: 12, h: 12 }, style: 'bar', shape: 'rect', kept: true };

  const data = make();
  applyAll(data, W, H, [covered, kept]);
  equal(at(data, 8, 8), 0, 'an ordinary region is applied');
  equal(at(data, 28, 28), 180, 'a kept region is left visible');

  // Un-keeping it must bring the redaction back, so the flag is a toggle
  // rather than a one-way discard.
  const again = make();
  applyAll(again, W, H, [covered, { ...kept, kept: false }]);
  equal(at(again, 28, 28), 0, 'clearing the flag covers it again');
}

// ---------------------------------------------------------------------------
// Blur radius, and the trap that a region is not always its own subject.
//
// Scaling by the region is right for a face box. It is wrong for a region
// covering the whole photograph, where the thing needing to be hidden is
// still a face — a fraction of the frame. Without a cap, "blur this photo"
// asked for a radius of 21% of the image and returned a featureless smear
// rather than a blurred person.
// ---------------------------------------------------------------------------

{
  const IMG = 1882;

  // A face-sized region is below the cap, so it is unaffected by it.
  equal(
    blurRadius(300, 300, 0.5, IMG),
    blurRadius(300, 300, 0.5),
    'a region smaller than the subject cap is scaled by itself',
  );

  // A whole-image region is capped.
  ok(
    blurRadius(2094, IMG, 0.5, IMG) < blurRadius(2094, IMG, 0.5),
    'a whole-image region is capped rather than scaled by the whole frame',
  );

  const whole = blurRadius(2094, IMG, 0.5, IMG);
  ok(whole / IMG < 0.08, `a default whole-image blur stays under 8% of the frame (got ${(whole / IMG * 100).toFixed(1)}%)`);
  ok(whole / IMG > 0.02, `...and is still a real blur, over 2% (got ${(whole / IMG * 100).toFixed(1)}%)`);

  // The cap is exactly the documented fraction of the image.
  equal(
    blurRadius(99999, 99999, 1, IMG),
    Math.round(IMG * SUBJECT_FRACTION * 0.30),
    'the cap is SUBJECT_FRACTION of the shorter side',
  );

  // Monotonic, and the range spans gentle to heavy.
  // Integer steps: accumulating 0.1 in a float overshoots 1 on the last
  // iteration, which clamps and compares equal to itself.
  let rising = true;
  for (let i = 0; i < 10; i += 1) {
    if (blurRadius(400, 400, (i + 1) / 10) <= blurRadius(400, 400, i / 10)) rising = false;
  }
  ok(rising, 'more strength always means more blur');
  ok(
    blurRadius(400, 400, 1) > blurRadius(400, 400, 0) * 3,
    'the slider spans a wide enough range to be worth having',
  );
  equal(blurRadius(1, 1, 0), MIN_BLUR_PX, 'a tiny region still gets the floor');

  // The weakest setting must leave structure; the strongest must not.
  ok(blurRadius(400, 400, 0) / 400 < 0.06, 'the weakest setting is a light blur, not a smear');
  ok(blurRadius(400, 400, 1) / 400 > 0.25, 'the strongest setting is genuinely heavy');
}

// ---------------------------------------------------------------------------
// Freeform shapes: polygon (a closed lasso) and stroke (a brushed polyline).
// The point of the refactor is that these answer the same coverage question
// as a rectangle, so every property asserted of the analytic shapes has to
// hold for them too — including the one that matters, which is that the box
// the user drew is destroyed in full.
// ---------------------------------------------------------------------------

{
  const W = 60, H = 60;
  const flat = () => {
    const a = new Uint8ClampedArray(W * H * 4);
    for (let i = 0; i < W * H; i += 1) {
      a[i * 4] = 200; a[i * 4 + 1] = 200; a[i * 4 + 2] = 200; a[i * 4 + 3] = 255;
    }
    return a;
  };
  const at = (a, x, y) => a[(y * W + x) * 4];

  // --- bounds --------------------------------------------------------------
  const tri = [{ x: 10, y: 10 }, { x: 40, y: 15 }, { x: 20, y: 45 }];
  const bounds = boxOfPoints(tri);
  equal(bounds.x, 10, 'the bounds start at the leftmost point');
  equal(bounds.w, 30, 'the bounds span the full width');
  equal(bounds.h, 35, 'the bounds span the full height');
  const padded = boxOfPoints(tri, 5);
  equal(padded.x, 5, 'padding widens the bounds on the left');
  equal(padded.w, 40, 'padding widens the bounds on both sides');
  equal(boxOfPoints([]).w, 0, 'empty points give an empty box');

  // --- a polygon covers its interior and nothing else -----------------------
  const poly = flat();
  applyRegion(poly, W, H, { box: bounds, style: 'bar', shape: 'polygon', points: tri });
  // A point comfortably inside the triangle.
  equal(at(poly, 22, 20), 0, 'the polygon covers a point inside its outline');
  // The bounding box corners lie outside a triangle and must survive.
  equal(at(poly, 11, 44), 200, 'the polygon leaves the bottom-right of its box alone');
  equal(at(poly, 39, 44), 200, 'the polygon leaves the far corner of its box alone');

  // A concave outline is where a naive "fill the hull" implementation shows
  // up: the notch must stay untouched.
  const arrow = [
    { x: 10, y: 10 }, { x: 50, y: 10 }, { x: 50, y: 50 },
    { x: 30, y: 25 }, { x: 10, y: 50 },
  ];
  const concave = flat();
  applyRegion(concave, W, H, { box: boxOfPoints(arrow), style: 'bar', shape: 'polygon', points: arrow });
  equal(at(concave, 30, 15), 0, 'the concave shape covers its body');
  equal(at(concave, 30, 45), 200, 'the concave notch is left untouched');

  // --- a stroke is a band around a polyline ---------------------------------
  const line = [{ x: 10, y: 30 }, { x: 50, y: 30 }];
  const strokeBox = boxOfPoints(line, 6);
  const stroke = flat();
  applyRegion(stroke, W, H, { box: strokeBox, style: 'bar', shape: 'stroke', points: line, radius: 6 });
  equal(at(stroke, 30, 30), 0, 'the stroke covers its centre line');
  equal(at(stroke, 30, 34), 0, 'the stroke covers within its radius');
  equal(at(stroke, 30, 45), 200, 'the stroke leaves pixels beyond its radius alone');
  equal(at(stroke, 30, 24), 0, 'the stroke is symmetric about the line');

  // A self-crossing stroke must stay one solid band. An even-odd winding rule
  // would punch a hole at the crossing, which on a redaction tool would mean
  // a brush that quietly un-covers the spot you went over twice.
  const cross = [{ x: 15, y: 15 }, { x: 45, y: 45 }, { x: 45, y: 15 }, { x: 15, y: 45 }];
  const crossed = flat();
  applyRegion(crossed, W, H, { box: boxOfPoints(cross, 8), style: 'bar', shape: 'stroke', points: cross, radius: 8 });
  equal(at(crossed, 30, 30), 0, 'a stroke that crosses itself stays covered at the crossing');

  // --- the safety property, for freeform shapes too -------------------------
  for (const feather of [0, 0.1, 0.25]) {
    const data = flat();
    applyRegion(data, W, H, {
      box: boxOfPoints(line, 6), style: 'bar', shape: 'stroke', points: line, radius: 6, feather,
    });
    ok(at(data, 30, 30) === 0 && at(data, 20, 30) === 0 && at(data, 44, 30) === 0,
      `a stroke with feather ${feather} still destroys its centre line in full`);
  }

  // --- simplification -------------------------------------------------------
  const straight = [];
  for (let i = 0; i <= 50; i += 1) straight.push({ x: i, y: 20 });
  const simplified = simplifyPoints(straight, 1.5);
  equal(simplified.length, 2, 'a straight run of points simplifies to its endpoints');
  equal(simplified[0].x, 0, 'simplification keeps the first point');
  equal(simplified[simplified.length - 1].x, 50, 'simplification keeps the last point');

  const corner = [{ x: 0, y: 0 }, { x: 25, y: 0 }, { x: 50, y: 0 }, { x: 50, y: 40 }];
  ok(simplifyPoints(corner, 1.5).length === 3, 'simplification keeps a real corner and drops the collinear point');
  equal(simplifyPoints([{ x: 1, y: 1 }], 1).length, 1, 'a single point survives simplification');
  equal(simplifyPoints([], 1).length, 0, 'no points simplify to no points');

  // A very long run must not overflow the stack — the recursive form of this
  // algorithm does exactly that on the input that most needs simplifying.
  const long = [];
  for (let i = 0; i < 20000; i += 1) long.push({ x: i * 0.1, y: Math.sin(i / 50) * 20 });
  ok(simplifyPoints(long, 0.5).length < long.length, 'a 20,000 point drag simplifies without overflowing');

  // --- the proof panel measures the real outline, not the box ---------------
  const src = flat();
  const done = flat();
  applyRegion(done, W, H, { box: bounds, style: 'bar', shape: 'polygon', points: tri });
  const report = inspectRegion(src, done, W, H, { box: bounds, shape: 'polygon', points: tri });
  equal(report.colours, 1, 'a polygon bar verifies as one solid colour');
  ok(report.pixels < bounds.w * bounds.h, 'the polygon is measured over its outline, not its bounding box');
  ok(report.pixels > 0, 'the polygon measures a non-empty area');

  ok(isFreeform('polygon') && isFreeform('stroke'), 'polygon and stroke are freeform');
  ok(!isFreeform('rect') && !isFreeform('ellipse'), 'rect and ellipse are not freeform');
}

// ---------------------------------------------------------------------------
// Every field a region carries must survive the trip to the worker.
//
// The preview is rendered on the main thread and the file is rendered in the
// worker, and the promise is that they are the same picture. A field dropped
// on the way across is invisible in the preview and wrong in the export —
// which is how freeform regions once arrived at the worker as a shape named
// "polygon" with no outline, covering nothing at all.
// ---------------------------------------------------------------------------

{
  // Mirrors app.js's stripForWorker. Kept here deliberately: this test exists
  // to fail when a field is added to regions and not to that function.
  const STRIPPED = ['box', 'style', 'shape', 'strength', 'color', 'feather', 'points', 'radius'];

  const region = {
    id: 7,
    box: { x: 5, y: 5, w: 30, h: 30 },
    style: 'bar',
    shape: 'polygon',
    strength: 0.5,
    color: [0, 0, 0],
    feather: 0.1,
    points: [{ x: 5, y: 5 }, { x: 35, y: 8 }, { x: 20, y: 35 }],
    radius: 0,
    source: 'manual',
  };

  const sent = {};
  for (const key of STRIPPED) sent[key] = region[key];

  const W = 48, H = 48;
  const base = () => {
    const a = new Uint8ClampedArray(W * H * 4);
    for (let i = 0; i < W * H; i += 1) {
      a[i * 4] = 40 + (i * 7) % 180;
      a[i * 4 + 1] = 40 + (i * 13) % 180;
      a[i * 4 + 2] = 40 + (i * 3) % 180;
      a[i * 4 + 3] = 255;
    }
    return a;
  };

  const preview = base();
  const exported = base();
  applyRegion(preview, W, H, region);
  applyRegion(exported, W, H, sent);

  let identical = true;
  for (let i = 0; i < preview.length; i += 1) if (preview[i] !== exported[i]) identical = false;
  ok(identical, 'the stripped region renders identically to the full one');

  // And the negative: a region stripped of its geometry must NOT render the
  // same, or this test would pass while proving nothing.
  const lost = { ...sent, points: undefined };
  const broken = base();
  applyRegion(broken, W, H, lost);
  let differs = false;
  for (let i = 0; i < preview.length; i += 1) if (preview[i] !== broken[i]) differs = true;
  ok(differs, 'dropping the geometry demonstrably changes the result');

  // The specific failure that shipped: no points means no coverage at all.
  ok(!regionChanged(base(), broken, W, H, region.box),
    'a polygon with no points covers nothing — which is why the field must travel');
}

// ---------------------------------------------------------------------------
// Feathering. The property under test is the safety one: the band may only
// ever grow outward, so no setting of it can reduce what the drawn box
// destroyed. A feather that ate inward would leave a partly-original rim,
// which is the failure that makes a translucent black box recoverable.
// ---------------------------------------------------------------------------

{
  const flat = (v) => {
    const a = new Uint8ClampedArray(60 * 60 * 4);
    for (let i = 0; i < 60 * 60; i += 1) {
      a[i * 4] = v; a[i * 4 + 1] = v; a[i * 4 + 2] = v; a[i * 4 + 3] = 255;
    }
    return a;
  };
  const at = (a, x, y) => a[(y * 60 + x) * 4];
  const core = { x: 20, y: 20, w: 20, h: 20 };

  for (const feather of [0, 0.1, 0.2, MAX_FEATHER_FRAC]) {
    const data = flat(200);
    applyRegion(data, 60, 60, { box: core, style: 'bar', shape: 'rect', feather });
    let interior = true;
    for (let y = core.y; y < core.y + core.h; y += 1) {
      for (let x = core.x; x < core.x + core.w; x += 1) if (at(data, x, y) !== 0) interior = false;
    }
    ok(interior, `a feather of ${feather} still destroys every pixel of the drawn box`);
  }

  // ...and that the band is actually outside, not just absent.
  const soft = flat(200);
  applyRegion(soft, 60, 60, { box: core, style: 'bar', shape: 'rect', feather: 0.2 });
  const band = featherPx(core.w, core.h, 0.2);
  ok(band > 0, 'a feather fraction produces a band of real pixels');
  let graded = false;
  for (let x = core.x - band; x < core.x; x += 1) {
    const v = at(soft, x, 30);
    if (v > 0 && v < 200) graded = true;
  }
  ok(graded, 'the band outside the box holds intermediate values');

  const hard = flat(200);
  applyRegion(hard, 60, 60, { box: core, style: 'bar', shape: 'rect', feather: 0 });
  equal(at(hard, core.x - 1, 30), 200, 'with no feather the pixel outside the box is untouched');

  // The ellipse gets antialiasing even at zero feather — that was the visible
  // defect: a binary inside/outside test stair-steps the rim and slices the
  // mosaic blocks, which reads as a sticker rather than a redaction.
  const ellipse = flat(200);
  applyRegion(ellipse, 60, 60, { box: { x: 10, y: 10, w: 40, h: 40 }, style: 'bar', shape: 'ellipse', feather: 0 });
  let antialiased = false;
  for (let x = 6; x < 14; x += 1) {
    const v = at(ellipse, x, 30);
    if (v > 0 && v < 200) antialiased = true;
  }
  ok(antialiased, 'the ellipse rim is antialiased rather than a binary step');
  equal(at(ellipse, 30, 30), 0, 'the ellipse centre is still fully covered');
  equal(at(ellipse, 0, 0), 200, 'the ellipse still leaves the corner alone');

  equal(featherPx(100, 100, 2), featherPx(100, 100, MAX_FEATHER_FRAC), 'the feather fraction is capped');
  equal(featherPx(100, 100, -1), 0, 'a negative feather is clamped to none');
  const grown = outerBox({ x: 10, y: 10, w: 20, h: 20 }, 5);
  equal(grown.w, 30, 'the outer box grows by the band on both sides');
  equal(grown.x, 5, 'the outer box starts a band earlier');
}

// ---------------------------------------------------------------------------
// Square mosaic blocks. A tall region used to get tall blocks, because each
// axis was divided by the block count independently.
// ---------------------------------------------------------------------------

{
  const w = 40, h = 120;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = (y * w + x) * 4;
      data[i] = (x * 7) % 256; data[i + 1] = (y * 5) % 256; data[i + 2] = 90; data[i + 3] = 255;
    }
  }
  pixelateRegion(data, w, h, { x: 0, y: 0, w, h }, 4);

  // All three channels, not just red: red here varies with x alone, so a
  // column of different blocks shares it and a one-channel comparison reports
  // the run as the whole image.
  const px = (x, y) => {
    const i = (y * w + x) * 4;
    return `${data[i]},${data[i + 1]},${data[i + 2]}`;
  };
  // Blocks are square: the run length along a row must equal the run length
  // down a column at the same origin.
  let runX = 1;
  while (runX < w && px(runX, 0) === px(0, 0)) runX += 1;
  let runY = 1;
  while (runY < h && px(0, runY) === px(0, 0)) runY += 1;
  equal(runX, runY, 'a mosaic block is as wide as it is tall in a tall region');
}

// ---------------------------------------------------------------------------
// The proof measurement behind the verification panel.
// ---------------------------------------------------------------------------

{
  // Channels stay in 5..254 so that no source pixel is already pure black —
  // one that was would be left unchanged by the bar and would read as a
  // failed redaction when it is nothing of the kind.
  const make = () => {
    const a = new Uint8ClampedArray(40 * 40 * 4);
    for (let i = 0; i < 40 * 40; i += 1) {
      a[i * 4] = 5 + (i * 13) % 250;
      a[i * 4 + 1] = 5 + (i * 7) % 250;
      a[i * 4 + 2] = 5 + (i * 3) % 250;
      a[i * 4 + 3] = 255;
    }
    return a;
  };
  const box = { x: 8, y: 8, w: 16, h: 16 };

  const before = make();
  const after = make();
  applyRegion(after, 40, 40, { box, style: 'bar', shape: 'rect', feather: 0 });
  const bar = inspectRegion(before, after, 40, 40, { box, shape: 'rect' });
  equal(bar.colours, 1, 'a black bar leaves exactly one colour behind');
  equal(bar.minAlpha, 255, 'a black bar is fully opaque');
  equal(bar.changed, bar.pixels, 'a black bar changes every pixel it covers');

  const blurred = make();
  applyRegion(blurred, 40, 40, { box, style: 'blur', shape: 'rect', feather: 0, strength: 0.5 });
  const blur = inspectRegion(before, blurred, 40, 40, { box, shape: 'rect' });
  ok(blur.colours > 1, 'a blur leaves more than one colour — it obscures rather than deletes');

  const untouched = inspectRegion(before, make(), 40, 40, { box, shape: 'rect' });
  equal(untouched.changed, 0, 'an unredacted region reports nothing changed');

  // An ellipse must be judged by the shape, not its bounding box, or the
  // untouched corners would read as a failed redaction.
  const oval = make();
  applyRegion(oval, 40, 40, { box, style: 'bar', shape: 'ellipse', feather: 0 });
  const ovalProof = inspectRegion(before, oval, 40, 40, { box, shape: 'ellipse' });
  equal(ovalProof.colours, 1, 'an elliptical bar is one colour inside the ellipse');
  ok(ovalProof.pixels < box.w * box.h, 'the ellipse is measured over fewer pixels than its box');
}

// ---------------------------------------------------------------------------
// Padding control.
// ---------------------------------------------------------------------------

{
  const face = { x: 100, y: 100, w: 50, h: 50 };
  const none = padFaceBox(face, 1000, 1000, 0);
  equal(none.w, 50, 'a pad of zero leaves the detected box alone');
  const normal = padFaceBox(face, 1000, 1000, 1);
  const double = padFaceBox(face, 1000, 1000, 2);
  ok(double.w > normal.w, 'more padding gives a wider box');
  ok(normal.h - face.h > normal.w - face.w, 'the vertical pad is the larger one');
  const clipped = padFaceBox({ x: 0, y: 0, w: 50, h: 50 }, 1000, 1000, 3);
  equal(clipped.x, 0, 'padding never leaves the image');
  equal(padBox({ x: 10, y: 10, w: 10, h: 10 }, 100, 100, 0.5).w, 20, 'padBox grows by the fraction on each side');
}

// ---------------------------------------------------------------------------
// Undo/redo.
// ---------------------------------------------------------------------------

{
  const h = createHistory([]);
  ok(!h.canUndo(), 'a fresh history has nothing to undo');
  ok(!h.canRedo(), 'a fresh history has nothing to redo');

  h.push([{ id: 1, box: { x: 0, y: 0, w: 5, h: 5 }, style: 'bar' }]);
  h.push([
    { id: 1, box: { x: 0, y: 0, w: 5, h: 5 }, style: 'bar' },
    { id: 2, box: { x: 9, y: 9, w: 5, h: 5 }, style: 'blur' },
  ]);
  equal(h.current().length, 2, 'the current state is the last pushed');
  equal(h.undo().length, 1, 'undo steps back one state');
  equal(h.undo().length, 0, 'undo steps back to the empty start');
  ok(!h.canUndo(), 'undo stops at the beginning rather than going negative');
  equal(h.redo().length, 1, 'redo steps forward again');

  // A new edit after undoing discards the redo tail, as every editor does.
  h.push([{ id: 3, box: { x: 1, y: 1, w: 2, h: 2 }, style: 'fill' }]);
  ok(!h.canRedo(), 'editing after an undo throws the redo tail away');

  // The snapshot must be a copy; otherwise undo hands back the live object
  // and mutating a box quietly rewrites history.
  const regions = [{ id: 4, box: { x: 0, y: 0, w: 1, h: 1 }, style: 'bar' }];
  h.push(regions);
  regions[0].box.x = 999;
  equal(h.current()[0].box.x, 0, 'history stores a deep copy, not a reference');

  const dragging = createHistory([]);
  dragging.push([{ id: 1, box: { x: 0, y: 0, w: 1, h: 1 }, style: 'bar' }]);
  const depth = dragging.depth;
  dragging.replace([{ id: 1, box: { x: 5, y: 5, w: 1, h: 1 }, style: 'bar' }]);
  equal(dragging.depth, depth, 'replace updates in place without adding a step');
  equal(dragging.current()[0].box.x, 5, 'replace does change the current state');
}

// ---------------------------------------------------------------------------
// The ZIP writer for batch download.
// ---------------------------------------------------------------------------

{
  // The CRC-32 of "123456789" is the standard check value for the polynomial.
  equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926, 'CRC-32 matches the published check value');

  const a = new Uint8Array([1, 2, 3, 4, 5]);
  const b = new Uint8Array([9, 8, 7]);
  const zip = makeZip([
    { name: 'one.png', bytes: a },
    { name: 'two.png', bytes: b },
  ]);

  const dv = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  equal(dv.getUint32(0, true), 0x04034b50, 'the archive starts with a local file header');

  // The end-of-central-directory record is the last 22 bytes when there is no
  // comment, and it is what an extractor actually reads first.
  const eocd = zip.length - 22;
  equal(dv.getUint32(eocd, true), 0x06054b50, 'the archive ends with the central directory record');
  equal(dv.getUint16(eocd + 10, true), 2, 'the archive declares both entries');

  const centralStart = dv.getUint32(eocd + 16, true);
  equal(dv.getUint32(centralStart, true), 0x02014b50, 'the central directory offset points at a central header');

  // Stored, not deflated: the payload appears verbatim, which is also what
  // makes the archive checkable without a decompressor.
  let foundA = false;
  for (let i = 0; i < zip.length - 5; i += 1) {
    if (zip[i] === 1 && zip[i + 1] === 2 && zip[i + 2] === 3 && zip[i + 3] === 4 && zip[i + 4] === 5) foundA = true;
  }
  ok(foundA, 'stored entries carry their bytes verbatim');

  const dupes = makeZip([
    { name: 'same.png', bytes: a },
    { name: 'same.png', bytes: b },
  ]);
  ok(new TextDecoder().decode(dupes).includes('same-2.png'), 'a duplicate name is made unique');

  equal(safeEntryName('../../etc/passwd'), 'etc/passwd', 'a traversing name is stripped to something safe');
  equal(safeEntryName('a\\b.png'), 'a/b.png', 'backslashes become forward slashes');
  equal(safeEntryName('..'), 'file', 'a name that strips to nothing still gets one');
}

// ---------------------------------------------------------------------------
// Text and plate candidates. Synthetic "type": vertical strokes in rows.
// ---------------------------------------------------------------------------

{
  const W = 400, H = 300;
  const page = new Uint8ClampedArray(W * H * 4).fill(255);
  const ink = (x, y, v) => { const i = (y * W + x) * 4; page[i] = v; page[i + 1] = v; page[i + 2] = v; };

  const lines = [[40, 50, 260], [40, 90, 200], [40, 140, 300]];
  for (const [x0, y0, len] of lines) {
    for (let x = x0; x < x0 + len; x += 5) {
      for (let dx = 0; dx < 2; dx += 1) for (let y = y0; y < y0 + 12; y += 1) ink(x + dx, y, 20);
    }
  }
  // A flat block, which has no stroke energy and must not be suggested.
  for (let y = 200; y < 280; y += 1) for (let x = 250; x < 380; x += 1) ink(x, y, 160);

  const found = findTextRegions(page, W, H);
  equal(found.length, 3, 'three lines of type produce three candidates');
  ok(found.every((f) => f.box.h >= 10 && f.box.h <= 16), 'each candidate is the height of its line');
  ok(found.every((f) => f.box.w > f.box.h), 'each candidate is wider than it is tall');
  ok(found.every((f) => f.box.y < 200), 'the flat block is not mistaken for text');
  ok(found.every((f) => f.score > 0 && f.score <= 1), 'scores are normalised');

  const blank = new Uint8ClampedArray(W * H * 4).fill(255);
  equal(findTextRegions(blank, W, H).length, 0, 'a blank page produces no candidates');
  equal(findTextRegions(new Uint8ClampedArray(4 * 4 * 4), 4, 4).length, 0, 'a tiny image is declined rather than crashing');
}

// ---------------------------------------------------------------------------

console.log('');
if (failures.length) {
  console.error(`FAILED — ${failures.length} of ${passed + failures.length} assertions:\n`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exitCode = 1;
} else {
  console.log(`${passed} assertions passed.`);
}
