/**
 * Redaction: destroying pixels, and being honest about how thoroughly.
 *
 * ## The one thing this file exists to get right
 *
 * A redaction that can be undone is worse than no redaction, because the
 * person who applied it believes they are safe. Three of the four styles
 * below are *obscuring*, not destroying, and the difference is not a matter
 * of degree:
 *
 * - **Solid fill / bar** replaces every pixel in the region with one constant.
 *   The original values are not attenuated, not spread, not encoded — they are
 *   gone. This is the only style here that is information-theoretically
 *   irreversible, and it is why it is the default for documents.
 *
 * - **Pixelate** replaces each block with its mean. Within a block the detail
 *   is genuinely destroyed. *Across* blocks it is not: a mosaic over a face is
 *   a very low-resolution photograph of that face, and a mosaic over text from
 *   a known alphabet has been read back by brute force many times over. Fewer,
 *   larger blocks leak less. `blocksAcross()` below is deliberately coarse.
 *
 * - **Blur** convolves the region with a kernel. Convolution is in principle
 *   invertible, and a weak blur is routinely undone. What makes a blur safe in
 *   practice is destroying enough high frequency that the inverse is
 *   hopelessly ill-conditioned — so the radius here scales with the region
 *   rather than being a fixed pixel count, and has a floor.
 *
 * The UI states this ranking rather than hiding it. `STYLE_SAFETY` is the
 * machine-readable form of the same claim, and the landing pages render it.
 *
 * ## Why everything is baked, never overlaid
 *
 * Nothing here draws a translucent rectangle on top of the picture. Every
 * operation reads the region, transforms it, and writes the result back into
 * the pixel buffer that is handed to the encoder. An overlay would survive as
 * a separate layer in some formats and would be trivially peeled off in all
 * of them.
 */

/** The styles, in the order the toolbar offers them. */
export const STYLES = Object.freeze(['bar', 'pixelate', 'blur', 'fill']);

/**
 * How thoroughly each style destroys the underlying pixels.
 *
 * `irreversible` is a claim about information, not about effort: there is no
 * algorithm, however expensive, that recovers the original from a constant.
 * The other two are honest about being obscuring.
 */
export const STYLE_SAFETY = Object.freeze({
  bar: 'irreversible',
  fill: 'irreversible',
  pixelate: 'lossy',
  blur: 'lossy',
});

/** Default style per subject. Documents get the irreversible one. */
export const DEFAULT_STYLE = Object.freeze({ face: 'blur', region: 'bar' });

/**
 * Blocks across the shorter side of a pixelated region.
 *
 * Capped low on purpose. A 40-block mosaic of a face is recognisable to a
 * human and trivially matchable by software; the published attacks on
 * pixelated text rely on exactly this residual structure. Eight blocks is
 * about where a face stops being identifiable while the redaction still reads
 * as deliberate rather than as damage.
 */
export const DEFAULT_BLOCKS = 8;
export const MIN_BLOCKS = 3;
export const MAX_BLOCKS = 20;

/**
 * Blocks for a strength in 0..1, interpolated through `DEFAULT_BLOCKS` at the
 * midpoint rather than linearly across the whole range.
 *
 * The linear version is what this had first, and a rendered mosaic is what
 * showed it up: it put the slider's *default* position at 14 blocks, fine
 * enough that the face underneath was still legible as a face — while the
 * comment four lines above promised 8. Anchoring the midpoint keeps the
 * documented default and the shipped default the same number.
 *
 * Inverted throughout: more strength means fewer, larger blocks, because that
 * is what leaks less. A slider that made the mosaic finer as you pushed
 * "stronger" would be actively misleading.
 */
export function blocksAcross(strength = 0.5) {
  const t = Math.min(1, Math.max(0, strength));
  const blocks = t <= 0.5
    ? MAX_BLOCKS + (t / 0.5) * (DEFAULT_BLOCKS - MAX_BLOCKS)
    : DEFAULT_BLOCKS + ((t - 0.5) / 0.5) * (MIN_BLOCKS - DEFAULT_BLOCKS);
  return Math.round(blocks);
}

/**
 * Gaussian radius for a region, in pixels.
 *
 * Proportional to the region's shorter side so that a thumbnail and a 40
 * megapixel original are blurred to the same *degree*, not to the same pixel
 * count — a 12px blur that hides a face in a 600px photo does nothing at all
 * in a 6000px one. The floor stops tiny regions being left legible.
 */
export const MIN_BLUR_PX = 6;

/**
 * The largest share of the picture a redaction's *subject* is assumed to be.
 *
 * Scaling the radius by the region works while the region is a face: the
 * thing being hidden and the box around it are the same size. It breaks when
 * the region is the whole photograph, because what needs hiding inside it is
 * still a face — a fraction of the frame, not the frame. Without this cap a
 * whole-image blur on a 1882px photo asked for a 395px radius, which is not a
 * blur but an erasure: no face, no posture, no scene, just a smear.
 *
 * So a region larger than this share of the image is scaled as if the subject
 * inside it were this size. Faces and small regions are unaffected — their
 * own shorter side is already below the cap.
 */
export const SUBJECT_FRACTION = 0.25;

/**
 * `imageShorter` is optional and, when given, caps the basis as above. It is
 * optional so the function stays callable with a region alone, which is what
 * the landing pages and the checks do.
 */
export function blurRadius(w, h, strength = 0.5, imageShorter = 0) {
  const t = Math.min(1, Math.max(0, strength));
  let basis = Math.max(1, Math.min(w, h));
  if (imageShorter > 0) basis = Math.min(basis, imageShorter * SUBJECT_FRACTION);

  // 4%–30% of the subject. The old floor was 10%, which made even the
  // weakest setting a heavy smear and left no way to produce the blur people
  // actually want: features gone, the person still visibly a person.
  return Math.max(MIN_BLUR_PX, Math.round(basis * (0.04 + t * 0.26)));
}

/**
 * Faces are detected as a tight box around the features. Redacting exactly
 * that leaves hair, jawline and ears — which is both recognisable and looks
 * like a mistake. The box is grown before use, and more vertically than
 * horizontally because the forehead and chin fall outside the detection.
 */
export const FACE_PAD_X = 0.22;
export const FACE_PAD_Y = 0.34;

/**
 * `amount` scales both pads, 1 being the defaults above. It is exposed in the
 * interface because the right value is a property of the photograph, not of
 * the detector: a tight crop of one person needs less than a wide shot where
 * the box lands high on the forehead. Too small is the dangerous direction —
 * a bar that clips a character leaves a partial stroke, and partial strokes
 * are what optical recognition reconstructs text from.
 */
/**
 * The head's roll angle, from the two eye landmarks.
 *
 * YuNet emits five points per face and this project decoded all five, mapped
 * them back into source coordinates, and then threw them away. The first two
 * are the eyes, and the line between them is the head's tilt — so an oval
 * that follows the head costs one `atan2` of work already paid for.
 *
 * It matters because an upright oval on a tilted head has to choose between
 * clipping the chin and covering half the shoulder. Returns 0 when the
 * landmarks are missing or degenerate, which is the upright behaviour.
 */
export function faceAngle(face) {
  const marks = face?.landmarks;
  if (!Array.isArray(marks) || marks.length < 2) return 0;
  const [ax, ay] = marks[0];
  const [bx, by] = marks[1];
  if (![ax, ay, bx, by].every(Number.isFinite)) return 0;
  const dx = bx - ax;
  const dy = by - ay;
  if (dx === 0 && dy === 0) return 0;

  const angle = Math.atan2(dy, dx);
  // A head is never upside down in a photograph someone is redacting, and a
  // landmark pair that says otherwise is a bad detection. Fold the angle into
  // a quarter turn either way rather than rotating the cover absurdly.
  const quarter = Math.PI / 2;
  if (angle > quarter || angle < -quarter) return 0;
  return angle;
}

export function padFaceBox(face, imgW, imgH, amount = 1) {
  const k = Math.max(0, amount);
  const px = face.w * FACE_PAD_X * k;
  const py = face.h * FACE_PAD_Y * k;
  return clampBox({ x: face.x - px, y: face.y - py, w: face.w + px * 2, h: face.h + py * 2 }, imgW, imgH);
}

/** Grow (or shrink) any box by a fraction of its own size, for the pad control. */
export function padBox(box, imgW, imgH, fraction) {
  const px = box.w * fraction;
  const py = box.h * fraction;
  return clampBox({ x: box.x - px, y: box.y - py, w: box.w + px * 2, h: box.h + py * 2 }, imgW, imgH);
}

/** Clip a box to the image and round to whole pixels. */
export function clampBox(box, imgW, imgH) {
  const x1 = Math.max(0, Math.floor(box.x));
  const y1 = Math.max(0, Math.floor(box.y));
  const x2 = Math.min(imgW, Math.ceil(box.x + box.w));
  const y2 = Math.min(imgH, Math.ceil(box.y + box.h));
  return { x: x1, y: y1, w: Math.max(0, x2 - x1), h: Math.max(0, y2 - y1) };
}

/**
 * Normalise a drag into a positive-area box, so dragging up-left works.
 */
export function boxFromDrag(x0, y0, x1, y1) {
  return {
    x: Math.min(x0, x1),
    y: Math.min(y0, y1),
    w: Math.abs(x1 - x0),
    h: Math.abs(y1 - y0),
  };
}

// ---------------------------------------------------------------------------
// Pixel operations — pure, so they are tested under Node without a canvas
// ---------------------------------------------------------------------------

/**
 * Replace every pixel in `box` with one colour. Alpha is forced opaque: a
 * "redaction" that left the region transparent would show whatever the next
 * viewer put behind it.
 */
export function fillRegion(rgba, imgW, imgH, box, [r, g, b]) {
  const { x, y, w, h } = clampBox(box, imgW, imgH);
  for (let row = y; row < y + h; row += 1) {
    let i = (row * imgW + x) * 4;
    for (let col = 0; col < w; col += 1) {
      rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = 255;
      i += 4;
    }
  }
  return rgba;
}

/**
 * Replace each block with the mean of the block.
 *
 * The mean is taken over the pixels actually inside the image, so the partial
 * blocks at the right and bottom edges are not darkened by counting pixels
 * that do not exist — an off-by-one that shows up as a visibly darker strip.
 */
export function pixelateRegion(rgba, imgW, imgH, box, blocks = DEFAULT_BLOCKS) {
  const { x, y, w, h } = clampBox(box, imgW, imgH);
  if (w === 0 || h === 0) return rgba;

  const n = Math.max(1, Math.round(blocks));
  // One SQUARE block size, taken from the shorter side. Dividing each axis by
  // `n` independently is the obvious version and it is wrong: a tall region
  // then gets tall blocks and a wide one wide blocks, so the mosaic visibly
  // stretches with the shape of the box. Every mosaic a reader has ever seen
  // is square, and a stretched one reads as a rendering fault rather than as
  // a redaction. `n` counts blocks across the shorter side; the longer side
  // simply receives more of them.
  const size = Math.max(1, Math.round(Math.min(w, h) / n));
  const blockW = size;
  const blockH = size;

  for (let by = y; by < y + h; by += blockH) {
    const rowEnd = Math.min(by + blockH, y + h);
    for (let bx = x; bx < x + w; bx += blockW) {
      const colEnd = Math.min(bx + blockW, x + w);

      let sr = 0, sg = 0, sb = 0, count = 0;
      for (let row = by; row < rowEnd; row += 1) {
        let i = (row * imgW + bx) * 4;
        for (let col = bx; col < colEnd; col += 1) {
          sr += rgba[i]; sg += rgba[i + 1]; sb += rgba[i + 2];
          count += 1; i += 4;
        }
      }
      if (count === 0) continue;

      const mr = Math.round(sr / count);
      const mg = Math.round(sg / count);
      const mb = Math.round(sb / count);
      for (let row = by; row < rowEnd; row += 1) {
        let i = (row * imgW + bx) * 4;
        for (let col = bx; col < colEnd; col += 1) {
          rgba[i] = mr; rgba[i + 1] = mg; rgba[i + 2] = mb; rgba[i + 3] = 255;
          i += 4;
        }
      }
    }
  }
  return rgba;
}

/**
 * Box-blur a region in place, repeated three times.
 *
 * Three passes of a box blur approximate a Gaussian closely enough that the
 * difference is invisible, and each pass is O(pixels) with a running sum
 * rather than O(pixels * radius). That matters: at the radii this tool uses on
 * a large photo, the naive kernel would take seconds per face.
 *
 * Sampling is clamped at the region edge rather than reaching outside it. The
 * alternative — pulling in surrounding pixels for a softer edge — would mean a
 * blurred face is partly made of its own background, which looks better and
 * leaks slightly less, but makes the operation depend on data outside the box
 * the user drew. Staying inside the box is the predictable choice.
 */
export function blurRegion(rgba, imgW, imgH, box, radius) {
  const { x, y, w, h } = clampBox(box, imgW, imgH);
  if (w === 0 || h === 0) return rgba;

  const r = Math.max(1, Math.round(radius));
  // A radius wider than the region would average the whole thing to a
  // constant, which is a fill wearing a blur's name. Cap it.
  const rx = Math.min(r, Math.max(1, Math.floor((w - 1) / 2)));
  const ry = Math.min(r, Math.max(1, Math.floor((h - 1) / 2)));

  const tmp = new Float32Array(w * h * 3);
  // Lift the region into a tight buffer once, so the passes below index
  // contiguously instead of striding across the whole image.
  for (let row = 0; row < h; row += 1) {
    let src = ((y + row) * imgW + x) * 4;
    let dst = row * w * 3;
    for (let col = 0; col < w; col += 1) {
      tmp[dst] = rgba[src]; tmp[dst + 1] = rgba[src + 1]; tmp[dst + 2] = rgba[src + 2];
      src += 4; dst += 3;
    }
  }

  const scratch = new Float32Array(tmp.length);
  for (let pass = 0; pass < 3; pass += 1) {
    blurPassH(tmp, scratch, w, h, rx);
    blurPassV(scratch, tmp, w, h, ry);
  }

  for (let row = 0; row < h; row += 1) {
    let dst = ((y + row) * imgW + x) * 4;
    let src = row * w * 3;
    for (let col = 0; col < w; col += 1) {
      rgba[dst] = Math.round(tmp[src]);
      rgba[dst + 1] = Math.round(tmp[src + 1]);
      rgba[dst + 2] = Math.round(tmp[src + 2]);
      rgba[dst + 3] = 255;
      dst += 4; src += 3;
    }
  }
  return rgba;
}

/** One horizontal box-blur pass with a running sum. */
function blurPassH(src, dst, w, h, r) {
  const span = r * 2 + 1;
  for (let row = 0; row < h; row += 1) {
    const base = row * w * 3;
    for (let ch = 0; ch < 3; ch += 1) {
      // Prime the window at column 0, clamping both ends.
      let sum = 0;
      for (let k = -r; k <= r; k += 1) {
        sum += src[base + clampIndex(k, w) * 3 + ch];
      }
      for (let col = 0; col < w; col += 1) {
        dst[base + col * 3 + ch] = sum / span;
        sum -= src[base + clampIndex(col - r, w) * 3 + ch];
        sum += src[base + clampIndex(col + r + 1, w) * 3 + ch];
      }
    }
  }
}

/** One vertical box-blur pass with a running sum. */
function blurPassV(src, dst, w, h, r) {
  const span = r * 2 + 1;
  const stride = w * 3;
  for (let col = 0; col < w; col += 1) {
    for (let ch = 0; ch < 3; ch += 1) {
      let sum = 0;
      for (let k = -r; k <= r; k += 1) {
        sum += src[clampIndex(k, h) * stride + col * 3 + ch];
      }
      for (let row = 0; row < h; row += 1) {
        dst[row * stride + col * 3 + ch] = sum / span;
        sum -= src[clampIndex(row - r, h) * stride + col * 3 + ch];
        sum += src[clampIndex(row + r + 1, h) * stride + col * 3 + ch];
      }
    }
  }
}

const clampIndex = (i, n) => (i < 0 ? 0 : i >= n ? n - 1 : i);

/** The two region outlines. Faces default to the ellipse. */
/**
 * The region outlines.
 *
 * `rect` and `ellipse` are analytic: they are defined entirely by the box and
 * cost nothing to store. `polygon` (a closed run of points, which is what a
 * lasso produces once it is simplified) and `stroke` (a brushed polyline with
 * a radius) carry their own geometry in `region.points`.
 *
 * All four answer the same two questions — "is this pixel inside?" and "how
 * far outside is it?" — so everything downstream of the mask, the feather
 * band and the block quantisation and the verification panel, is written once
 * against those and does not know which shape it is dealing with. That is the
 * whole reason for generalising rather than special-casing: a fifth shape
 * costs two small functions, not an audit of the pipeline.
 */
export const SHAPES = Object.freeze(['rect', 'ellipse', 'polygon', 'stroke']);
export const DEFAULT_SHAPE = Object.freeze({ face: 'ellipse', region: 'rect' });

/** Shapes whose geometry lives in `points` rather than in the box. */
export const FREEFORM_SHAPES = Object.freeze(['polygon', 'stroke']);

export const isFreeform = (shape) => FREEFORM_SHAPES.includes(shape);

/** Smallest brush radius worth drawing with, in image pixels. */
export const MIN_BRUSH_PX = 3;

/**
 * The axis-aligned bounds of a point run, grown by `pad`.
 *
 * Everything downstream still works in terms of `region.box`: the strength
 * scaling, the clamping, the outer box for the feather. Deriving the box once
 * when the shape is created keeps that contract and means a freeform region
 * is a normal region everywhere except in its coverage test.
 */
export function boxOfPoints(points, pad = 0) {
  if (!points || points.length === 0) return { x: 0, y: 0, w: 0, h: 0 };
  let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  return {
    x: minX - pad,
    y: minY - pad,
    w: (maxX - minX) + pad * 2,
    h: (maxY - minY) + pad * 2,
  };
}

/**
 * Drop points that sit within `tolerance` of the line they lie on.
 *
 * Ramer–Douglas–Peucker, iterative rather than recursive because a fast drag
 * across a large photograph produces thousands of points and the recursive
 * form overflows the stack on exactly the input that needs simplifying most.
 *
 * This is not cosmetic. Coverage is evaluated per pixel against every edge,
 * so a 3,000-point lasso costs 3,000 operations per pixel and turns a drag
 * into a slideshow. Simplified to a few dozen edges the shape is visually
 * identical and the cost disappears.
 */
export function simplifyPoints(points, tolerance = 1.5) {
  if (!points || points.length < 3) return points ? [...points] : [];

  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;

  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [first, last] = stack.pop();
    if (last <= first + 1) continue;

    const a = points[first];
    const b = points[last];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);

    let worst = 0;
    let worstAt = -1;
    for (let i = first + 1; i < last; i += 1) {
      const p = points[i];
      // Perpendicular distance, falling back to plain distance when the
      // segment has no length (a stationary pointer emits repeats).
      const d = len === 0
        ? Math.hypot(p.x - a.x, p.y - a.y)
        : Math.abs(dy * p.x - dx * p.y + b.x * a.y - b.y * a.x) / len;
      if (d > worst) { worst = d; worstAt = i; }
    }

    if (worst > tolerance && worstAt !== -1) {
      keep[worstAt] = 1;
      stack.push([first, worstAt], [worstAt, last]);
    }
  }

  const out = [];
  for (let i = 0; i < points.length; i += 1) if (keep[i]) out.push(points[i]);
  return out;
}

/** Squared distance from a point to a segment. Squared: the sqrt is deferred. */
function segDistSq(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  let t = lenSq === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / lenSq;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  return (px - cx) * (px - cx) + (py - cy) * (py - cy);
}

/** Even-odd crossing test. Points are in image pixels. */
function pointInPolygon(px, py, points) {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i, i += 1) {
    const a = points[i];
    const b = points[j];
    if ((a.y > py) !== (b.y > py)
      && px < ((b.x - a.x) * (py - a.y)) / (b.y - a.y) + a.x) {
      inside = !inside;
    }
  }
  return inside;
}

/**
 * How far the redaction fades out past the box, as a fraction of the shorter
 * side. Per style, because the right answer differs completely.
 *
 * A hard edge is correct on a document: the thing being covered is a line of
 * text, the boundary is meaningful, and a soft-edged black bar looks like a
 * smudge rather than a decision. A hard edge on a *face* is what makes the
 * result look pasted on — every redaction a reader has seen on television or
 * in a newspaper fades into the photograph, and the eye reads an abrupt
 * elliptical boundary as a rendering fault.
 *
 * So blur defaults to a real band and bar and fill default to nothing.
 *
 * **Pixelate defaults to nothing too, and that is not an oversight.** A
 * feather fades whatever the operation produced, and what pixelation produces
 * is blocks — so a band roughly one block wide fades *whole blocks*, and the
 * result is a stepped halo of half-transparent squares standing outside the
 * subject. Rendering it is what showed this up: it looks like a rendering
 * fault, and it is worse than the hard edge it was meant to fix. The two real
 * defects in a mosaic were the stretched blocks and the stair-stepped rim,
 * and square blocks plus the ellipse's one-pixel antialiasing band fix both
 * without inventing a halo. The slider is still there for anyone who wants
 * one.
 */
export const DEFAULT_FEATHER = Object.freeze({
  blur: 0.16,
  pixelate: 0,
  bar: 0,
  fill: 0,
});

export const MAX_FEATHER_FRAC = 0.35;

/** The feather band in pixels, for a region of this size. */
export function featherPx(w, h, frac) {
  const t = Math.min(MAX_FEATHER_FRAC, Math.max(0, frac));
  const shorter = Math.max(1, Math.min(w, h));
  return Math.round(shorter * t);
}

/**
 * The box the operation actually runs over: the drawn box grown by the band.
 *
 * The band only ever grows **outward**. That is the whole reason this is safe:
 * whatever the feather is set to, every pixel of the box the user drew is
 * still replaced at full strength, so softening the edge can only ever add
 * coverage and never subtract it. A feather that ate inward would leave a
 * partly-original rim — which is precisely the failure that makes a
 * translucent black box recoverable by raising the exposure.
 */
export function outerBox(box, band) {
  return { x: box.x - band, y: box.y - band, w: box.w + band * 2, h: box.h + band * 2 };
}

/**
 * The axis-aligned bounds of a box rotated about its own centre.
 *
 * Needed because every pixel operation runs over an axis-aligned rectangle.
 * Rotating the mask without widening that rectangle would clip the shape's
 * corners against the unrotated bounds — the redaction would come out with
 * its edges sliced off, which on this tool means uncovered pixels.
 */
export function rotatedBounds(box, angle = 0) {
  if (!angle) return { ...box };
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  const cos = Math.abs(Math.cos(angle));
  const sin = Math.abs(Math.sin(angle));
  const w = box.w * cos + box.h * sin;
  const h = box.w * sin + box.h * cos;
  return { x: cx - w / 2, y: cy - h / 2, w, h };
}

/** Rotate a point into a region's own frame, about the region's centre. */
function toLocal(px, py, box, angle) {
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  const cos = Math.cos(-angle);
  const sin = Math.sin(-angle);
  const dx = px - cx;
  const dy = py - cy;
  return { x: cx + dx * cos - dy * sin, y: cy + dx * sin + dy * cos };
}

const smoothstep = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));

/**
 * Signed distance from a pixel centre to the region's edge, in pixels.
 * Negative inside, zero on the boundary, positive outside.
 *
 * For the ellipse this is the first-order estimate `F / |grad F|` of the
 * implicit form, not the normalised radius. The difference matters: the
 * normalised radius is not a distance, so using it directly makes the fade
 * band several times wider at the flat ends of a tall ellipse than at its
 * sides, and the asymmetry is clearly visible on a face.
 */
function edgeDistance(px, py, box, shape, points = null, radius = 0) {
  if (shape === 'ellipse') {
    const rx = Math.max(0.5, box.w / 2);
    const ry = Math.max(0.5, box.h / 2);
    const nx = (px - (box.x + box.w / 2)) / rx;
    const ny = (py - (box.y + box.h / 2)) / ry;
    const f = nx * nx + ny * ny - 1;
    const gx = (2 * nx) / rx;
    const gy = (2 * ny) / ry;
    const g = Math.hypot(gx, gy);
    return g === 0 ? -Math.min(rx, ry) : f / g;
  }

  // A brushed stroke is the set of points within `radius` of a polyline, so
  // its signed distance is simply the distance to that line less the radius.
  // No winding test is needed and none would be correct: a stroke that
  // crosses itself is still one continuous band, whereas a polygon rule would
  // punch holes at the crossings.
  if (shape === 'stroke') {
    if (!points || points.length === 0) return Infinity;
    if (points.length === 1) {
      return Math.hypot(px - points[0].x, py - points[0].y) - radius;
    }
    let best = Infinity;
    for (let i = 1; i < points.length; i += 1) {
      const d = segDistSq(px, py, points[i - 1].x, points[i - 1].y, points[i].x, points[i].y);
      if (d < best) best = d;
    }
    return Math.sqrt(best) - radius;
  }

  // A closed polygon: distance to the nearest edge, signed by whether the
  // point is within the outline.
  if (shape === 'polygon') {
    if (!points || points.length < 3) return Infinity;
    let best = Infinity;
    for (let i = 0, j = points.length - 1; i < points.length; j = i, i += 1) {
      const d = segDistSq(px, py, points[j].x, points[j].y, points[i].x, points[i].y);
      if (d < best) best = d;
    }
    const dist = Math.sqrt(best);
    return pointInPolygon(px, py, points) ? -dist : dist;
  }

  const dx = Math.max(box.x - px, px - (box.x + box.w), 0);
  const dy = Math.max(box.y - py, py - (box.y + box.h), 0);
  if (dx === 0 && dy === 0) {
    return -Math.min(px - box.x, box.x + box.w - px, py - box.y, box.y + box.h - py);
  }
  return Math.hypot(dx, dy);
}

/**
 * The coverage test, as the rest of the file sees it.
 *
 * Takes a whole region so that a caller never has to remember which shapes
 * read `points` and which read `box` — forgetting that for one call site is
 * how a freeform region would silently fall back to covering its bounding
 * rectangle, which is both wrong and far too much.
 */
export function distanceToEdge(px, py, region) {
  const shape = region.shape ?? 'rect';
  let x = px;
  let y = py;

  // Freeform shapes carry their geometry as points, so a rotation is already
  // baked into where those points are. Only the two analytic shapes, which
  // are defined by an axis-aligned box, need the frame change.
  if (region.angle && !isFreeform(shape)) {
    const local = toLocal(px, py, region.box, region.angle);
    x = local.x;
    y = local.y;
  }

  return edgeDistance(x, y, region.box, shape, region.points ?? null, region.radius ?? 0);
}

/**
 * Blend the redacted pixels back towards the originals across the band.
 *
 * Coverage is 1 for any pixel whose centre lies inside the drawn shape, so
 * the destroyed core is exactly the shape the user drew. Only pixels *beyond*
 * it are ever partial.
 */
function blendEdge(rgba, before, imgW, outer, region, band, block = 0) {
  for (let row = 0; row < outer.h; row += 1) {
    // With a block grid, every pixel of a block is judged by the block's own
    // centre, so coverage is decided per block and never part-way through
    // one. Judging per pixel is what drew a perfectly smooth ellipse around a
    // chunky mosaic — and a smooth curve bounding square blocks is read by
    // the eye as an oval *drawn on top of* the picture rather than as a
    // redaction of it. Quantised, the silhouette is made of the same blocks
    // as the interior and there is no curve left to see.
    const py = block > 0
      ? outer.y + (Math.floor(row / block) + 0.5) * block
      : outer.y + row + 0.5;
    let i = ((outer.y + row) * imgW + outer.x) * 4;
    let b = row * outer.w * 4;
    for (let col = 0; col < outer.w; col += 1) {
      const px = block > 0
        ? outer.x + (Math.floor(col / block) + 0.5) * block
        : outer.x + col + 0.5;
      const d = distanceToEdge(px, py, region);
      // Quantised coverage is all-or-nothing. A partial alpha on a block
      // would reintroduce the smooth boundary the quantisation exists to
      // remove — and, on an irreversible style, a part-original block.
      const a = block > 0
        ? (d <= 0 ? 1 : 0)
        : (d <= 0 ? 1 : d >= band ? 0 : 1 - smoothstep(d / band));
      if (a < 1) {
        const inv = 1 - a;
        rgba[i] = Math.round(rgba[i] * a + before[b] * inv);
        rgba[i + 1] = Math.round(rgba[i + 1] * a + before[b + 1] * inv);
        rgba[i + 2] = Math.round(rgba[i + 2] * a + before[b + 2] * inv);
        rgba[i + 3] = Math.round(rgba[i + 3] * a + before[b + 3] * inv);
      }
      i += 4;
      b += 4;
    }
  }
}

/**
 * Copy just the pixels of one box, tightly.
 *
 * Tightly matters. The first version allocated a buffer the size of the whole
 * image for every masked region, which on a 40 megapixel photo is 160 MB per
 * region — survivable for one face and not for a dozen.
 */
function snapshotRegion(rgba, imgW, box) {
  const copy = new Uint8ClampedArray(box.w * box.h * 4);
  for (let row = 0; row < box.h; row += 1) {
    const src = ((box.y + row) * imgW + box.x) * 4;
    copy.set(rgba.subarray(src, src + box.w * 4), row * box.w * 4);
  }
  return copy;
}

/**
 * Apply one redaction to the buffer.
 *
 * `region` is `{ box, style, shape, strength, color }`. Returns the buffer so
 * calls chain; the mutation is in place because copying a 40-megapixel buffer
 * per region is how a dozen redactions turn into a stalled tab.
 */
export function applyRegion(rgba, imgW, imgH, region) {
  const {
    box, style, shape = 'rect', strength = 0.5, color = [0, 0, 0],
    feather = DEFAULT_FEATHER[style] ?? 0, angle = 0,
  } = region;
  if (!box || box.w <= 0 || box.h <= 0) return rgba;

  // An ellipse always gets at least a one-pixel band, because without one its
  // boundary is a binary test and the rim stair-steps. That single pixel is
  // antialiasing, not softening, and it sits entirely outside the drawn shape.
  // Pixelation takes no band at all. Its mask is quantised to the block grid
  // below, so coverage is all-or-nothing per block and a fade has nothing to
  // act on — all a band would do is enlarge the mosaic past the box the user
  // drew and expose the subject's real outline above it. Feather is a blur
  // control; the interface says so rather than offering a slider that does
  // something surprising.
  const wantsBand = style !== 'pixelate';
  // Every shape but the plain rectangle gets at least a one-pixel band, so
  // its outline is antialiased rather than a binary step. For pixelate that
  // band is quantised away again below; for everything else it is the
  // difference between a drawn edge and a stair-stepped one.
  const needsMask = shape !== 'rect' || Boolean(angle);
  const band = wantsBand
    ? Math.max(needsMask ? 1 : 0, featherPx(box.w, box.h, feather))
    : 0;
  const core = clampBox(box, imgW, imgH);
  // The operation area is the ROTATED extent, so a turned oval is not sliced
  // off at the corners of its upright bounding box.
  const outer = clampBox(outerBox(rotatedBounds(box, angle), band), imgW, imgH);
  if (outer.w === 0 || outer.h === 0) return rgba;

  const before = band > 0 || needsMask ? snapshotRegion(rgba, imgW, outer) : null;
  // Note the ellipse term: with no band, a pixelated ellipse still needs the
  // snapshot, because the mask has to put back everything outside the shape.

  // Set by the pixelate branch below, so the mask can be quantised to the
  // same block grid the mosaic was drawn on. Zero means "judge per pixel".
  let blockPx = 0;

  // The operation runs over the OUTER box so the band carries real redacted
  // pixels to fade from. Strength still comes from the drawn box, so widening
  // the feather does not quietly change the blur radius or the mosaic scale.
  switch (style) {
    case 'bar':
      fillRegion(rgba, imgW, imgH, outer, [0, 0, 0]);
      break;
    case 'fill':
      fillRegion(rgba, imgW, imgH, outer, color);
      break;
    case 'pixelate':
      // The same arithmetic pixelateRegion uses, so the mask lands on the
      // same grid the blocks were drawn on. Deriving it twice is the risk
      // here; if these ever disagree the mask cuts blocks in half again.
      blockPx = Math.max(1, Math.round(Math.min(outer.w, outer.h) / Math.max(1, Math.round(blocksAcross(strength)))));
      pixelateRegion(rgba, imgW, imgH, outer, blocksAcross(strength));
      break;
    case 'blur':
      blurRegion(rgba, imgW, imgH, outer, blurRadius(core.w, core.h, strength, Math.min(imgW, imgH)));
      break;
    default:
      throw new Error(`unknown redaction style: ${style}`);
  }

  if (before) blendEdge(rgba, before, imgW, outer, region, band, blockPx);
  return rgba;
}

/**
 * Redact everything except the regions.
 *
 * Implemented as "cover the frame, then restore the holes" rather than as a
 * complement mask, because the complement of a feathered, quantised,
 * possibly rotated shape is not something worth deriving a second time. The
 * restore reuses the very same coverage test, so a hole is exactly the shape
 * the region would otherwise have redacted.
 *
 * `settings` carries the style the background gets. The regions keep their
 * own geometry but contribute no style of their own — inverted, they are
 * holes, not redactions.
 */
export function applyInverted(rgba, imgW, imgH, regions, settings = {}) {
  const {
    style = 'blur', strength = 0.5, color = [0, 0, 0],
    feather = DEFAULT_FEATHER[style] ?? 0,
  } = settings;

  const whole = { x: 0, y: 0, w: imgW, h: imgH };
  const before = snapshotRegion(rgba, imgW, clampBox(whole, imgW, imgH));

  applyRegion(rgba, imgW, imgH, {
    box: whole, style, strength, color, feather, shape: 'rect',
  });

  // Put back every kept hole. A region marked `kept` is excluded here too:
  // inverted, "kept" would mean "do not punch this hole", which is the same
  // intent — leave this one alone — expressed against the opposite default.
  const holes = regions.filter((region) => !region.kept);
  if (holes.length === 0) return rgba;

  for (let row = 0; row < imgH; row += 1) {
    const py = row + 0.5;
    let i = row * imgW * 4;
    for (let col = 0; col < imgW; col += 1) {
      const px = col + 0.5;
      let coverage = 0;
      for (const hole of holes) {
        const band = Math.max(1, featherPx(hole.box.w, hole.box.h, hole.feather ?? 0));
        const d = distanceToEdge(px, py, hole);
        const a = d <= 0 ? 1 : d >= band ? 0 : 1 - smoothstep(d / band);
        if (a > coverage) coverage = a;
        if (coverage >= 1) break;
      }
      if (coverage > 0) {
        const inv = 1 - coverage;
        rgba[i] = Math.round(before[i] * coverage + rgba[i] * inv);
        rgba[i + 1] = Math.round(before[i + 1] * coverage + rgba[i + 1] * inv);
        rgba[i + 2] = Math.round(before[i + 2] * coverage + rgba[i + 2] * inv);
        rgba[i + 3] = Math.round(before[i + 3] * coverage + rgba[i + 3] * inv);
      }
      i += 4;
    }
  }

  return rgba;
}

/**
 * What is still readable inside a lossy redaction.
 *
 * Not an attack implementation — it is the *input* to one, shown honestly.
 * The published attacks on pixelated text do not extract anything clever;
 * they start from precisely this and match it against rendered candidates.
 * The point of being able to see it is that "blur and pixelation obscure
 * rather than delete" is a sentence people nod at and do not believe until
 * they have looked at what survived.
 *
 * For pixelation the mosaic *is* a downscaled photograph, so the recoverable
 * view is that photograph: one sample per block, at block resolution.
 * Enlarging it is the viewer's job.
 *
 * For blur the residual is low-contrast rather than low-resolution, so each
 * channel is stretched to its own range within the region. That is the
 * cheapest recovery there is and it already brings edges back; a real
 * attacker deconvolves.
 *
 * Returns null for the irreversible styles. Inventing a picture for a black
 * bar would be a lie in the opposite direction.
 */
export function recoverableView(rgba, imgW, imgH, region) {
  if (STYLE_SAFETY[region.style] !== 'lossy') return null;

  const { x, y, w, h } = clampBox(region.box, imgW, imgH);
  if (w === 0 || h === 0) return null;

  if (region.style === 'pixelate') {
    const n = Math.max(1, Math.round(blocksAcross(region.strength ?? 0.5)));
    const size = Math.max(1, Math.round(Math.min(w, h) / n));
    const cols = Math.max(1, Math.ceil(w / size));
    const rows = Math.max(1, Math.ceil(h / size));
    const out = new Uint8ClampedArray(cols * rows * 4);

    for (let row = 0; row < rows; row += 1) {
      for (let col = 0; col < cols; col += 1) {
        // One sample per block, at its centre. Every pixel in a block already
        // holds that block's mean, so the mean is simply the pixel.
        const sx = Math.min(imgW - 1, x + col * size + Math.floor(size / 2));
        const sy = Math.min(imgH - 1, y + row * size + Math.floor(size / 2));
        const src = (sy * imgW + sx) * 4;
        const dst = (row * cols + col) * 4;
        out[dst] = rgba[src];
        out[dst + 1] = rgba[src + 1];
        out[dst + 2] = rgba[src + 2];
        out[dst + 3] = 255;
      }
    }
    return { data: out, w: cols, h: rows, kind: 'pixelate' };
  }

  const out = new Uint8ClampedArray(w * h * 4);
  const lo = [255, 255, 255];
  const hi = [0, 0, 0];

  for (let row = 0; row < h; row += 1) {
    let i = ((y + row) * imgW + x) * 4;
    for (let col = 0; col < w; col += 1) {
      for (let c = 0; c < 3; c += 1) {
        if (rgba[i + c] < lo[c]) lo[c] = rgba[i + c];
        if (rgba[i + c] > hi[c]) hi[c] = rgba[i + c];
      }
      i += 4;
    }
  }

  for (let row = 0; row < h; row += 1) {
    let i = ((y + row) * imgW + x) * 4;
    let o = row * w * 4;
    for (let col = 0; col < w; col += 1) {
      for (let c = 0; c < 3; c += 1) {
        const span = hi[c] - lo[c];
        out[o + c] = span <= 0 ? rgba[i + c] : ((rgba[i + c] - lo[c]) * 255) / span;
      }
      out[o + 3] = 255;
      i += 4;
      o += 4;
    }
  }

  return { data: out, w, h, kind: 'blur' };
}

/** Apply every region, in order. */
export function applyAll(rgba, imgW, imgH, regions) {
  // A "kept" region is a face the user chose to leave visible — the
  // group-photo case, where everyone but you is covered. Skipping it here
  // rather than deleting it keeps it on the canvas, so it stays visible as a
  // deliberate decision and can be turned back on.
  for (const region of regions) if (!region.kept) applyRegion(rgba, imgW, imgH, region);
  return rgba;
}

/**
 * Assert a redaction actually changed the pixels it claimed to.
 *
 * Cheap, and it catches the whole class of bug where a region is clipped to
 * nothing, the style silently no-ops, or the buffer written is not the buffer
 * encoded. Given what this tool is for, shipping an unmodified photo while
 * reporting success is the worst thing it could do, so the export path checks
 * rather than assumes.
 */
/**
 * Measure what is actually left inside a region, for the proof panel.
 *
 * `irreversible` styles make a claim that is checkable in the output rather
 * than taken on trust: every pixel the shape covers should hold one single
 * fully-opaque colour. If it holds two, something is still varying in there,
 * and variation is information. This is the measurement that would have
 * caught the December 2025 releases whose black boxes were not opaque —
 * raising the exposure brought the text back, because the pixels underneath
 * were still present and merely darkened.
 *
 * Returns the distinct-colour count (capped, since the answer past a few is
 * just "lots"), the minimum alpha, and the mean absolute difference from the
 * original. For a bar or a fill, `colours === 1 && minAlpha === 255` is the
 * whole proof.
 */
export const PROOF_COLOUR_CAP = 64;

export function inspectRegion(before, after, imgW, imgH, region) {
  const { box } = region;
  // Walk the rotated extent: a turned region covers pixels outside its
  // upright box, and measuring only the upright box would miss them.
  const { x, y, w, h } = clampBox(rotatedBounds(box, region.angle ?? 0), imgW, imgH);
  if (w === 0 || h === 0) {
    return { pixels: 0, colours: 0, minAlpha: 255, changed: 0, meanDelta: 0 };
  }

  const seen = new Set();
  let minAlpha = 255;
  let pixels = 0;
  let changed = 0;
  let delta = 0;

  for (let row = y; row < y + h; row += 1) {
    const py = row + 0.5;
    let i = (row * imgW + x) * 4;
    for (let col = x; col < x + w; col += 1) {
      // Only pixels the shape actually covers. Judging an ellipse by its
      // bounding box would count the untouched corners as a failure.
      if (distanceToEdge(col + 0.5, py, region) <= 0) {
        pixels += 1;
        if (seen.size < PROOF_COLOUR_CAP) {
          seen.add(((after[i] << 16) | (after[i + 1] << 8) | after[i + 2]) >>> 0);
        }
        if (after[i + 3] < minAlpha) minAlpha = after[i + 3];
        const d = Math.abs(after[i] - before[i])
          + Math.abs(after[i + 1] - before[i + 1])
          + Math.abs(after[i + 2] - before[i + 2]);
        if (d !== 0) changed += 1;
        delta += d;
      }
      i += 4;
    }
  }

  return {
    pixels,
    colours: seen.size,
    minAlpha,
    changed,
    meanDelta: pixels === 0 ? 0 : delta / (pixels * 3),
  };
}

export function regionChanged(before, after, imgW, imgH, box) {
  const { x, y, w, h } = clampBox(box, imgW, imgH);
  if (w === 0 || h === 0) return false;
  for (let row = y; row < y + h; row += 1) {
    let i = (row * imgW + x) * 4;
    for (let col = 0; col < w; col += 1) {
      if (before[i] !== after[i] || before[i + 1] !== after[i + 1] || before[i + 2] !== after[i + 2]) {
        return true;
      }
      i += 4;
    }
  }
  return false;
}
