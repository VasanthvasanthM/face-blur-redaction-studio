/**
 * Detection and full-resolution rendering worker.
 *
 * Two jobs live here, both chosen because they are the ones that would freeze
 * the tab:
 *
 * - **Detection.** A YuNet forward pass is hundreds of milliseconds of
 *   WebAssembly, and the preprocessing walk over a 40-megapixel photo is not
 *   free either.
 * - **The export render.** Redacting at full resolution means box-blurring
 *   regions of an image that may be 8000px wide. The *preview* is redacted on
 *   the main thread instead, against a downscaled copy, because at preview
 *   size the same work is a few milliseconds and a round trip per mouse-move
 *   would feel worse than the computation it avoids.
 *
 * The full-resolution pixels are uploaded once and kept here, so adjusting a
 * box sends a few numbers rather than re-posting megabytes on every change.
 *
 * Loaded as a module worker from this origin, so it imports exactly the
 * modules the Node tests exercise — there is no second implementation to
 * drift. Same-origin matters structurally and not only for the CSP: a worker
 * constructed from a cross-origin URL throws in every browser, no header can
 * permit it, and the vendored runtime is what keeps this one legal.
 */

import { detectFaces } from './detect.js';
import { applyAll, applyInverted, regionChanged } from './redact.js';

/** The full-resolution image, held between messages. */
let image = null; // { rgba, width, height }

self.onmessage = async (event) => {
  const { type, token } = event.data || {};
  try {
    switch (type) {
      case 'load': return onLoad(event.data);
      case 'detect': return await onDetect(event.data);
      case 'render': return onRender(event.data);
      case 'release': {
        image = null;
        return;
      }
      default:
        self.postMessage({ type: 'error', token, message: `unknown message "${type}"` });
    }
  } catch (error) {
    self.postMessage({ type: 'error', token, message: error?.message ?? String(error) });
  }
};

function onLoad({ token, rgba, width, height }) {
  image = { rgba: new Uint8ClampedArray(rgba), width, height };
  self.postMessage({ type: 'loaded', token, width, height });
}

async function onDetect({ token, scoreThreshold, nmsThreshold }) {
  if (!image) throw new Error('detect before load');

  const faces = await detectFaces(image.rgba, image.width, image.height, {
    scoreThreshold,
    nmsThreshold,
    onProgress: (progress) => self.postMessage({ type: 'progress', token, stage: 'model', ...progress }),
  });

  self.postMessage({ type: 'faces', token, faces });
}

/**
 * Render the regions at full resolution and hand back the pixels.
 *
 * The source is copied before the regions are applied, so re-rendering after
 * an edit starts from the original rather than compounding the last render —
 * a blur applied twice is not the same picture, and a user who nudges a box
 * would otherwise watch the image degrade with every adjustment.
 *
 * The verification afterwards is not ceremony. Given what this tool is for,
 * handing back a file that looks redacted but is not is the worst available
 * outcome, so each region is checked to have actually changed pixels and any
 * that did not are named in the reply.
 */
function onRender({ token, regions, invert = false, settings = {} }) {
  if (!image) throw new Error('render before load');

  const source = image.rgba;
  const out = new Uint8ClampedArray(source);

  if (invert) applyInverted(out, image.width, image.height, regions, settings);
  else applyAll(out, image.width, image.height, regions);

  // Inverted, a region is a hole rather than a redaction, so "this region
  // changed no pixels" is the wrong question — a hole is *supposed* to leave
  // its pixels alone. What matters instead is that the background actually
  // changed, which is checked once over the whole frame.
  const ineffective = [];
  if (invert) {
    const whole = { x: 0, y: 0, w: image.width, h: image.height };
    if (!regionChanged(source, out, image.width, image.height, whole)) ineffective.push(0);
  } else {
    regions.forEach((region, index) => {
      if (region.kept) return;
      if (!regionChanged(source, out, image.width, image.height, region.box)) ineffective.push(index);
    });
  }

  self.postMessage(
    { type: 'rendered', token, rgba: out.buffer, width: image.width, height: image.height, ineffective },
    [out.buffer],
  );
}
