/**
 * Finding text-like and plate-like regions, without a model.
 *
 * ## Why there is no second model here
 *
 * The obvious implementation is another ONNX export — a text detector, or a
 * plate detector — and it was rejected on size. The face runtime already
 * costs 13.6 MiB and is gated behind an explicit click; adding a second
 * several-megabyte model for the document half of the tool would double the
 * cost of the thing most visitors never touch. What follows is classical,
 * runs on the pixels already decoded, and downloads nothing.
 *
 * ## What it does
 *
 * Printed text and vehicle plates share one property that is cheap to
 * measure: densely packed vertical strokes. A line of type produces far more
 * horizontal intensity change per unit area than a face, a wall or the sky.
 * So: gradient, threshold, close the gaps between characters horizontally
 * until a word becomes one blob, label the blobs, and keep the ones whose
 * shape looks like writing.
 *
 * ## What it is not
 *
 * It is not recognition, and it does not read anything. It cannot tell an
 * account number from a column heading, and it will box a picture frame, a
 * railing or a window blind — all three are repeating vertical edges, which
 * is the entire basis of the measurement. The interface therefore presents
 * the output as *candidates to review*, never as a finished redaction, and
 * nothing is applied without the user confirming it. Given what this tool is
 * for, a suggestion the user checks is honest and an automatic redaction they
 * trusted would not be.
 *
 * Pure arithmetic over a plain array: no DOM, no canvas, so `npm test` runs
 * the exact code the browser runs.
 */

/** Longest edge the analysis runs at. Beyond this the extra detail is noise. */
export const WORK_MAX = 1000;

/** Defaults, all in working-scale pixels unless noted. */
export const DEFAULTS = Object.freeze({
  /** How far apart two strokes can be and still count as the same word. */
  gapClose: 5,
  /** Minimum blob height. Below this it is speckle, not type. */
  minHeight: 7,
  /** Maximum blob height, as a fraction of the working image's shorter side. */
  maxHeightFrac: 0.4,
  /** Text is wider than it is tall. Plates sit near the bottom of this. */
  minAspect: 1.3,
  /** Share of the blob's own box that must be ink. Catches hollow frames. */
  minDensity: 0.22,
  /** Blobs smaller than this are dropped outright. */
  minArea: 80,
  /** Sensitivity: multiplies the adaptive gradient threshold. */
  sensitivity: 1,
});

/**
 * Luma, at a working scale.
 *
 * Nearest-neighbour sampling rather than an area average, because averaging
 * is a low-pass filter and the entire signal being measured here is high
 * frequency. Smoothing first would quietly erase the thing being looked for.
 */
function toWorkingLuma(rgba, imgW, imgH, maxEdge) {
  const scale = Math.min(1, maxEdge / Math.max(imgW, imgH));
  const w = Math.max(1, Math.round(imgW * scale));
  const h = Math.max(1, Math.round(imgH * scale));
  const luma = new Uint8ClampedArray(w * h);

  for (let y = 0; y < h; y += 1) {
    const sy = Math.min(imgH - 1, Math.floor((y / h) * imgH));
    for (let x = 0; x < w; x += 1) {
      const sx = Math.min(imgW - 1, Math.floor((x / w) * imgW));
      const i = (sy * imgW + sx) * 4;
      luma[y * w + x] = (rgba[i] * 299 + rgba[i + 1] * 587 + rgba[i + 2] * 114) / 1000;
    }
  }

  return { luma, w, h, scale };
}

/**
 * Horizontal stroke energy, thresholded to a binary ink mask.
 *
 * The threshold is derived from the image's own gradient statistics rather
 * than being a constant, because a scanned payslip and a photograph of a car
 * in sunlight differ by an order of magnitude in contrast and no fixed number
 * serves both.
 */
function inkMask(luma, w, h, sensitivity) {
  const grad = new Uint16Array(w * h);
  let total = 0;

  for (let y = 0; y < h; y += 1) {
    for (let x = 1; x < w - 1; x += 1) {
      const i = y * w + x;
      const g = Math.abs(luma[i + 1] - luma[i - 1]);
      grad[i] = g;
      total += g;
    }
  }

  const mean = total / (w * h);
  const threshold = Math.max(10, mean * 2.2) / Math.max(0.2, sensitivity);

  const mask = new Uint8Array(w * h);
  for (let i = 0; i < mask.length; i += 1) mask[i] = grad[i] >= threshold ? 1 : 0;
  return mask;
}

/**
 * Close horizontal gaps: dilate then erode along rows only.
 *
 * Only along rows. A vertical close would join a line of text to the line
 * beneath it and return one blob covering the whole paragraph, which is both
 * useless as a suggestion and alarming as a proposed redaction.
 */
function closeRows(mask, w, h, radius) {
  const dilated = new Uint8Array(w * h);
  for (let y = 0; y < h; y += 1) {
    const row = y * w;
    let run = -1;
    for (let x = 0; x < w; x += 1) {
      if (mask[row + x]) run = x;
      if (run >= 0 && x - run <= radius) dilated[row + x] = 1;
    }
    run = -1;
    for (let x = w - 1; x >= 0; x -= 1) {
      if (mask[row + x]) run = x;
      if (run >= 0 && run - x <= radius) dilated[row + x] = 1;
    }
  }

  const eroded = new Uint8Array(w * h);
  for (let y = 0; y < h; y += 1) {
    const row = y * w;
    for (let x = 0; x < w; x += 1) {
      if (!dilated[row + x]) continue;
      let keep = 1;
      for (let k = -radius; k <= radius; k += 1) {
        const xx = x + k;
        if (xx < 0 || xx >= w || !dilated[row + xx]) { keep = 0; break; }
      }
      eroded[row + x] = keep;
    }
  }
  return eroded;
}

/** Label 8-connected blobs with an explicit stack — recursion overflows here. */
function components(mask, w, h) {
  const seen = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  const blobs = [];

  for (let start = 0; start < mask.length; start += 1) {
    if (!mask[start] || seen[start]) continue;

    // Post-increment on push, pre-decrement on pop. Writing `stack[top += 1]`
    // instead puts the first entry at index 1 while the first pop reads index
    // 0, so every flood fill starts from the top-left pixel rather than from
    // the seed — which labels one meaningless blob and finds nothing.
    let top = 0;
    stack[top++] = start;
    seen[start] = 1;

    let minX = w, minY = h, maxX = 0, maxY = 0, count = 0;

    while (top > 0) {
      const at = stack[--top];
      const x = at % w;
      const y = (at - x) / w;
      count += 1;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;

      for (let dy = -1; dy <= 1; dy += 1) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx += 1) {
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          const n = yy * w + xx;
          if (mask[n] && !seen[n]) { seen[n] = 1; stack[top++] = n; }
        }
      }
    }

    blobs.push({ minX, minY, maxX, maxY, count });
  }

  return blobs;
}

/**
 * Find text-like regions. Returns boxes in SOURCE pixel coordinates, with a
 * score in 0..1, strongest first.
 */
export function findTextRegions(rgba, imgW, imgH, options = {}) {
  const opts = { ...DEFAULTS, ...options };
  const { luma, w, h, scale } = toWorkingLuma(rgba, imgW, imgH, opts.workMax ?? WORK_MAX);
  if (w < 8 || h < 8) return [];

  const mask = closeRows(inkMask(luma, w, h, opts.sensitivity), w, h, opts.gapClose);
  const maxHeight = Math.max(opts.minHeight + 1, Math.min(w, h) * opts.maxHeightFrac);

  const found = [];
  for (const blob of components(mask, w, h)) {
    const bw = blob.maxX - blob.minX + 1;
    const bh = blob.maxY - blob.minY + 1;
    const area = bw * bh;
    if (area < opts.minArea) continue;
    if (bh < opts.minHeight || bh > maxHeight) continue;
    if (bw / bh < opts.minAspect) continue;

    const density = blob.count / area;
    if (density < opts.minDensity) continue;

    // Longer, denser runs are more confidently writing. Neither term alone
    // is enough: a dense square is a logo, a sparse strip is a railing.
    const aspectScore = Math.min(1, (bw / bh) / 8);
    const score = Math.min(1, density * 0.6 + aspectScore * 0.6);

    found.push({
      box: {
        x: Math.round(blob.minX / scale),
        y: Math.round(blob.minY / scale),
        w: Math.round(bw / scale),
        h: Math.round(bh / scale),
      },
      score,
    });
  }

  found.sort((a, b) => b.score - a.score);
  return found;
}
