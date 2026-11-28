/**
 * YuNet post-processing: raw model tensors -> face boxes in source pixels.
 *
 * Pure arithmetic. No DOM, no ORT types, no `fetch` — so the exact code that
 * runs in the browser also runs under Node in `npm test`, against the two
 * reference photos whose expected boxes are checked in. That matters more
 * here than usual: every number below (the stride list, the score formula,
 * the `exp` on width and height) is a convention of this particular export,
 * and getting one wrong produces boxes that are plausible, wrong, and silent.
 *
 * ## The export's fixed input size
 *
 * OpenCV's `FaceDetectorYN` reshapes the graph at runtime through its C++
 * API. The raw `.onnx` has no such affordance: its input is statically
 * 1x3x640x640 and ORT rejects anything else outright. Every image is
 * therefore letterboxed into 640x640 — fitted, centred, zero-padded, never
 * cropped, because a crop would silently drop the faces nearest the edge.
 *
 * ## Why score = sqrt(cls * obj)
 *
 * The head emits two independent scores per cell: `obj` ("something is here")
 * and `cls` ("it is a face"). The geometric mean is what OpenCV uses, and it
 * is the conservative choice — one low score drags the product down, so a
 * confident-but-wrong branch cannot carry a detection on its own.
 */

/** This export's static input side. Not configurable; the graph fixes it. */
export const INPUT_SIZE = 640;

/** The three feature-map strides the head emits, coarse to fine. */
export const STRIDES = [8, 16, 32];

/**
 * The smallest face the finest stride can resolve, in model pixels.
 *
 * Each cell of the stride-8 map covers an 8x8 patch, so a face occupying
 * fewer than about one cell has no anchor that can claim it. This is the
 * number the landing pages quote when they work out whether a face in a
 * crowd photo is findable at all — see `scripts/landing-content.js`.
 */
export const MIN_FACE_PX = STRIDES[0];

/**
 * Letterbox geometry for fitting (srcW x srcH) into size x size.
 *
 * Returns the scale and the centring offsets, which together are everything
 * needed to map a detection back to source coordinates.
 */
export function letterbox(srcW, srcH, size = INPUT_SIZE) {
  if (!(srcW > 0) || !(srcH > 0)) throw new Error('letterbox needs positive dimensions');
  const scale = Math.min(size / srcW, size / srcH);
  const drawW = Math.round(srcW * scale);
  const drawH = Math.round(srcH * scale);
  return {
    scale,
    drawW,
    drawH,
    dx: Math.floor((size - drawW) / 2),
    dy: Math.floor((size - drawH) / 2),
  };
}

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

/** Decode one stride level into `faces`, in model-space pixels. */
function decodeLevel(stride, size, outputs, threshold, faces) {
  const cls = outputs[`cls_${stride}`];
  const obj = outputs[`obj_${stride}`];
  const bbox = outputs[`bbox_${stride}`];
  const kps = outputs[`kps_${stride}`];
  if (!cls || !obj || !bbox || !kps) throw new Error(`missing outputs for stride ${stride}`);

  const cols = size / stride;
  const rows = size / stride;

  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const i = r * cols + c;
      const score = Math.sqrt(clamp01(cls[i]) * clamp01(obj[i]));
      if (score < threshold) continue;

      // Centre is an offset from the cell origin; size is log-encoded. Both
      // are in units of the stride, which is why every term is multiplied by
      // it rather than by the scale factor.
      const b = i * 4;
      const cx = (c + bbox[b]) * stride;
      const cy = (r + bbox[b + 1]) * stride;
      const w = Math.exp(bbox[b + 2]) * stride;
      const h = Math.exp(bbox[b + 3]) * stride;

      const k = i * 10;
      const landmarks = [];
      for (let p = 0; p < 5; p += 1) {
        landmarks.push([(c + kps[k + p * 2]) * stride, (r + kps[k + p * 2 + 1]) * stride]);
      }

      faces.push({ x: cx - w / 2, y: cy - h / 2, w, h, score, landmarks });
    }
  }
}

/** Intersection over union of two `{x, y, w, h}` boxes. */
export function iou(a, b) {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  if (inter <= 0) return 0;
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * Greedy non-maximum suppression, highest score first.
 *
 * `limit` is a guard, not a quality setting. The three feature maps together
 * hold 8,400 cells; a pathological image that clears the threshold almost
 * everywhere would otherwise make this quadratic over thousands of boxes and
 * lock the worker.
 */
export function nms(faces, nmsThreshold = 0.3, limit = 256) {
  const sorted = [...faces].sort((p, q) => q.score - p.score);
  const kept = [];
  for (const face of sorted) {
    if (kept.length >= limit) break;
    let overlaps = false;
    for (const k of kept) {
      if (iou(k, face) > nmsThreshold) { overlaps = true; break; }
    }
    if (!overlaps) kept.push(face);
  }
  return kept;
}

/**
 * Full decode: model outputs -> faces in source-image pixels.
 *
 * `outputs` maps each of the twelve output names to its Float32Array.
 * `box` is the `letterbox()` result used to build the input tensor.
 */
export function decode(outputs, box, options = {}) {
  const {
    scoreThreshold = 0.6,
    nmsThreshold = 0.3,
    size = INPUT_SIZE,
  } = options;

  const faces = [];
  for (const stride of STRIDES) decodeLevel(stride, size, outputs, scoreThreshold, faces);

  // Undo the centring offset first, then the scale. Doing it after NMS rather
  // than before keeps the IoU comparisons in a single consistent space.
  return nms(faces, nmsThreshold).map((f) => ({
    x: (f.x - box.dx) / box.scale,
    y: (f.y - box.dy) / box.scale,
    w: f.w / box.scale,
    h: f.h / box.scale,
    score: f.score,
    landmarks: f.landmarks.map(([lx, ly]) => [(lx - box.dx) / box.scale, (ly - box.dy) / box.scale]),
  }));
}

/**
 * Letterbox an RGBA buffer into the planar BGR tensor the model expects.
 *
 * Two conventions worth stating, because both are invisible when wrong:
 *
 * - **BGR, not RGB.** YuNet was trained through OpenCV, whose `Mat` is BGR.
 *   Feeding RGB still detects most faces, which is exactly what makes it
 *   dangerous: measured on the reference photos, the large face scores 0.909
 *   either way, but the small one drops from 0.911 to 0.865. The cost of the
 *   mistake is paid only on the hard detections.
 * - **Raw 0-255, not normalised.** There is no mean subtraction or /255 here;
 *   the graph expects the byte values as they come.
 *
 * Nearest-neighbour sampling is deliberate: the input is already being
 * downscaled to at most 640px, and a box filter costs noticeably more for no
 * measured gain in detection.
 */
export function preprocess(rgba, srcW, srcH, size = INPUT_SIZE) {
  const box = letterbox(srcW, srcH, size);
  // Zero-filled, so the padding bars are black rather than uninitialised.
  const data = new Float32Array(3 * size * size);
  const plane = size * size;

  for (let y = 0; y < box.drawH; y += 1) {
    const sy = Math.min(srcH - 1, Math.floor(y / box.scale));
    const rowBase = (y + box.dy) * size + box.dx;
    const srcRow = sy * srcW;
    for (let x = 0; x < box.drawW; x += 1) {
      const sx = Math.min(srcW - 1, Math.floor(x / box.scale));
      const si = (srcRow + sx) * 4;
      const di = rowBase + x;
      data[di] = rgba[si + 2];               // B
      data[plane + di] = rgba[si + 1];       // G
      data[2 * plane + di] = rgba[si];       // R
    }
  }

  return { data, box, size };
}
