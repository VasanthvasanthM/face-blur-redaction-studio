/**
 * LPD-YuNet post-processing: raw model tensors -> licence-plate quads.
 *
 * Pure arithmetic. No DOM, no ORT types, no `fetch`, so the exact code that
 * runs in the browser also runs under Node in `npm test` — the same contract
 * `yunet.js` keeps, and for the same reason: every number below is a
 * convention of this particular export, and getting one wrong produces
 * quadrilaterals that are plausible, wrong, and completely silent.
 *
 * ## It is NOT the face model with different weights
 *
 * The face detector is anchor-free with three stride levels and a square
 * 640x640 input. This one is none of those things:
 *
 * - **Anchor-based.** Boxes are offsets from prior boxes, SSD style, decoded
 *   through a variance. The priors have to be generated in exactly the order
 *   the network emits them or every detection lands somewhere else.
 * - **Four stride levels**, 8/16/32/64, with two or three prior sizes each.
 * - **A non-square input**, 320x240, so the aspect correction matters.
 * - **A quadrilateral output**, four corners rather than an axis-aligned
 *   box — plates are photographed at an angle far more often than faces are.
 *
 * ## What it is trained on
 *
 * Chinese licence plates. The model card says so, and says results on other
 * plates "may be limited". That is recorded in `docs/CODE-REVIEW.md` along
 * with what was actually measured, because shipping a detector whose
 * training set does not match the user's country, under a button that just
 * says "find plates", is precisely the kind of quiet overclaim this project
 * exists not to make.
 */

/** The export's input, width then height. Not square, unlike the face model. */
export const PLATE_INPUT = Object.freeze({ w: 320, h: 240 });

/** Feature-map strides, coarse to fine. */
export const PLATE_STEPS = Object.freeze([8, 16, 32, 64]);

/**
 * Prior sizes per stride level, in input pixels.
 *
 * Lifted from the reference implementation rather than invented. The smallest
 * is 10px against a 320px input, which is the floor on what this model can
 * resolve: a plate narrower than about 3% of the frame has no prior that can
 * claim it. That arithmetic is what the landing page should quote rather than
 * implying the detector sees everything.
 */
export const PLATE_MIN_SIZES = Object.freeze([
  Object.freeze([10, 16, 24]),
  Object.freeze([32, 48]),
  Object.freeze([64, 96]),
  Object.freeze([128, 192, 256]),
]);

/** SSD decoding variances. Only the first is used; the second scales sizes. */
export const PLATE_VARIANCE = Object.freeze([0.1, 0.2]);

/**
 * Generate the prior boxes, in the network's own emission order.
 *
 * The feature-map sizes are derived by repeated halving from the input rather
 * than by dividing by the stride, which is NOT always the same number: 240/32
 * is 7.5, and the network's map is 7, because each stage halves an already
 * floored value. Dividing by the stride and rounding would give 8 rows at
 * that level and silently shift every prior below it.
 */
export function platePriors(width = PLATE_INPUT.w, height = PLATE_INPUT.h) {
  let h2 = Math.floor(Math.floor((height + 1) / 2) / 2);
  let w2 = Math.floor(Math.floor((width + 1) / 2) / 2);

  const maps = [];
  for (let level = 0; level < 5; level += 1) {
    h2 = level === 0 ? h2 : Math.floor(h2 / 2);
    w2 = level === 0 ? w2 : Math.floor(w2 / 2);
    maps.push([h2, w2]);
  }

  // The head reads the 3rd through 6th maps; the first two are too fine.
  const used = maps.slice(1);

  const priors = [];
  for (let k = 0; k < used.length; k += 1) {
    const [rows, cols] = used[k];
    const step = PLATE_STEPS[k];
    for (let i = 0; i < rows; i += 1) {
      for (let j = 0; j < cols; j += 1) {
        for (const size of PLATE_MIN_SIZES[k]) {
          priors.push([
            ((j + 0.5) * step) / width,
            ((i + 0.5) * step) / height,
            size / width,
            size / height,
          ]);
        }
      }
    }
  }
  return priors;
}

/** Axis-aligned bounds of a quadrilateral, for suppression and for redaction. */
export function quadBounds(corners) {
  const xs = corners.map((c) => c[0]);
  const ys = corners.map((c) => c[1]);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

function iouBox(a, b) {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  const overlap = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const union = a.w * a.h + b.w * b.h - overlap;
  return union <= 0 ? 0 : overlap / union;
}

/**
 * Decode the raw outputs into plates, in INPUT-space coordinates.
 *
 * `loc` is [priors x 14]. Only four of its seven point pairs are the corners:
 * indices 2,3,5,6 — the first pair is the box centre and the fourth is a
 * point the plate head does not use. Reading them in order would produce a
 * quadrilateral with one corner in the wrong place, which looks like a
 * slightly skewed plate rather than like a bug.
 *
 * The score is `sqrt(cls * iou)`, the same geometric mean the face model
 * uses, with the IoU branch clamped because the network can emit values
 * slightly outside [0, 1] and a negative under the square root is NaN.
 */
export function decodePlates(outputs, options = {}) {
  const {
    scoreThreshold = 0.8,
    nmsThreshold = 0.3,
    width = PLATE_INPUT.w,
    height = PLATE_INPUT.h,
    priors = platePriors(width, height),
  } = options;

  const { loc, conf, iou } = outputs;
  const found = [];

  for (let i = 0; i < priors.length; i += 1) {
    const cls = conf[i * 2 + 1];
    let overlap = iou[i];
    if (!(overlap > 0)) overlap = 0;
    if (overlap > 1) overlap = 1;

    const score = Math.sqrt(cls * overlap);
    if (!(score >= scoreThreshold)) continue;

    const [cx, cy, sw, sh] = priors[i];
    const base = i * 14;
    const corners = [];
    for (const pair of [2, 3, 5, 6]) {
      const dx = loc[base + pair * 2];
      const dy = loc[base + pair * 2 + 1];
      corners.push([
        (cx + dx * PLATE_VARIANCE[0] * sw) * width,
        (cy + dy * PLATE_VARIANCE[0] * sh) * height,
      ]);
    }

    found.push({ corners, box: quadBounds(corners), score });
  }

  found.sort((a, b) => b.score - a.score);

  // Suppression on the axis-aligned bounds. The reference uses two of the
  // corners as if they were x/y/w/h, which is not a box at all; real bounds
  // are both cheaper to reason about and strictly more correct.
  const kept = [];
  for (const plate of found) {
    if (kept.every((other) => iouBox(plate.box, other.box) < nmsThreshold)) kept.push(plate);
  }
  return kept;
}

/**
 * Letterbox geometry for fitting a source image into the model's input.
 *
 * The reference resizes straight to 320x240, distorting anything that is not
 * 4:3. This project letterboxes everywhere else and does so here too: a plate
 * squashed by a non-uniform scale is a different shape from the ones the
 * model was trained on, and the cost of the distortion lands exactly on the
 * hard detections.
 */
export function plateLetterbox(srcW, srcH, w = PLATE_INPUT.w, h = PLATE_INPUT.h) {
  if (!(srcW > 0) || !(srcH > 0)) throw new Error('plateLetterbox needs positive dimensions');
  const scale = Math.min(w / srcW, h / srcH);
  const drawW = Math.round(srcW * scale);
  const drawH = Math.round(srcH * scale);
  return {
    scale,
    drawW,
    drawH,
    dx: Math.floor((w - drawW) / 2),
    dy: Math.floor((h - drawH) / 2),
  };
}

/** Map decoded plates from input space back to source pixels. */
export function platesToSource(plates, box) {
  return plates.map((plate) => {
    const corners = plate.corners.map(([x, y]) => [
      (x - box.dx) / box.scale,
      (y - box.dy) / box.scale,
    ]);
    return { corners, box: quadBounds(corners), score: plate.score };
  });
}
