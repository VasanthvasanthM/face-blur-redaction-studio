/**
 * Optional face detection.
 *
 * Nothing here is imported at page load. Manual redaction and metadata
 * stripping — the two things most visitors came for — run at zero bytes of
 * machine learning, and this module is pulled in only once someone asks for
 * faces to be found automatically.
 *
 * The property that matters is unchanged either way: the model travels to the
 * browser, the photo never travels anywhere. Both files below are served from
 * this origin, so turning detection on still makes no third-party request —
 * which is the whole claim the product rests on, and would be worthless if
 * enabling the headline feature quietly posted the image to a CDN.
 *
 * ## The two downloads, and why they are this size
 *
 * - `face_detection_yunet_2023mar.onnx` — 227 KB. YuNet, from OpenCV Zoo,
 *   MIT licensed. Genuinely small, because it is a purpose-built face
 *   detector rather than a general object model.
 * - ONNX Runtime Web — 13.58 MB of WebAssembly. This is the honest cost, and
 *   it dwarfs the model. It is fetched once, kept in the Cache API, and never
 *   fetched again; the UI states the figure before starting rather than after.
 *
 * ## Single-threaded, deliberately
 *
 * Threads need `SharedArrayBuffer`, which needs cross-origin isolation, which
 * means sending `Cross-Origin-Embedder-Policy`. That header blocks every
 * cross-origin subresource that does not opt in — including the analytics and
 * advertising scripts this site is funded by. One forward pass at 640x640
 * takes a fraction of a second on one thread, and it happens once per photo,
 * not once per frame. Reshaping the whole site's headers around that would be
 * a bad trade.
 */

import { preprocess, decode, INPUT_SIZE } from './yunet.js';

/** Where the vendored runtime sits, relative to this module. */
const ORT_DIR = new URL('../vendor/ort/', import.meta.url);

/** Where the weights sit. */
export const MODEL_URL = new URL('../model/face_detection_yunet_2023mar.onnx', import.meta.url);

/** The runtime's measured size, stated in the UI before the download starts. */
export const RUNTIME_BYTES = 14_239_897;
export const MODEL_BYTES = 232_589;

/**
 * Bumped whenever the model file changes, so a stale cached copy from an
 * earlier deploy is never paired with a newer build.
 */
const CACHE_NAME = 'fbrs-model-v1';

/** Built at most once and kept for the page's life. */
let sessionPromise = null;

/**
 * Fetch the weights, reporting progress, and keep them in the Cache API.
 *
 * The HTTP cache would also hold them, but it may evict a multi-megabyte
 * entry at any time. On a metered connection that is a nasty surprise, so the
 * copy is kept explicitly and `isModelCached()` can promise honestly that a
 * second run costs nothing.
 */
async function loadModelBytes(onProgress) {
  const cache = typeof caches !== 'undefined' ? await caches.open(CACHE_NAME).catch(() => null) : null;

  const hit = cache ? await cache.match(MODEL_URL).catch(() => null) : null;
  if (hit) {
    onProgress?.({ loaded: MODEL_BYTES, total: MODEL_BYTES, cached: true });
    return hit.arrayBuffer();
  }

  const response = await fetch(MODEL_URL);
  if (!response.ok) throw new Error(`model fetch failed: ${response.status}`);

  // Stash before reading the body, so the cached copy is the untouched one.
  if (cache) await cache.put(MODEL_URL, response.clone()).catch(() => {});

  const total = Number(response.headers.get('content-length')) || MODEL_BYTES;
  const reader = response.body?.getReader();
  if (!reader) return response.arrayBuffer();

  const chunks = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    onProgress?.({ loaded, total, cached: false });
  }

  const bytes = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes.buffer;
}

/**
 * Load the runtime and build an inference session, once.
 *
 * A failed load nulls the promise rather than leaving it rejected, so one
 * flaky network moment does not poison every later attempt for the life of
 * the page.
 */
export function loadSession(onProgress) {
  if (sessionPromise) return sessionPromise;

  sessionPromise = (async () => {
    // The wasm-only bundle, not the default one. `ort.min.mjs` bundles every
    // backend and reaches for the WebGPU glue, which pairs with a far larger
    // wasm this project has no use for. The bundle and its glue file are a
    // matched pair; `npm run check` enforces that they stay in step.
    const ort = await import(/* @vite-ignore */ new URL('ort.wasm.min.mjs', ORT_DIR).href);

    ort.env.wasm.numThreads = 1;
    ort.env.wasm.simd = true;
    // Serve the .wasm from this origin rather than ORT's default CDN.
    ort.env.wasm.wasmPaths = ORT_DIR.href;

    const bytes = await loadModelBytes(onProgress);

    return {
      ort,
      session: await ort.InferenceSession.create(bytes, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all',
      }),
    };
  })().catch((error) => {
    sessionPromise = null;
    throw error;
  });

  return sessionPromise;
}

/** True once the weights are on disk, so the UI can skip the download prompt. */
export async function isModelCached() {
  if (typeof caches === 'undefined') return false;
  try {
    const cache = await caches.open(CACHE_NAME);
    return Boolean(await cache.match(MODEL_URL));
  } catch {
    return false;
  }
}

/** Forget the downloaded weights. */
export async function clearModelCache() {
  if (typeof caches === 'undefined') return;
  try {
    await caches.delete(CACHE_NAME);
  } catch {
    /* Nothing to do: the cache is a convenience, not state we rely on. */
  }
}

/**
 * Find faces in an RGBA buffer.
 *
 * `scoreThreshold` is exposed because the right value is genuinely
 * subject-dependent, and the UI offers it: a group photo wants it lowered to
 * catch the back row, a document scan wants it raised so a face in a printed
 * photograph on the page is not treated as a person to protect.
 */
export async function detectFaces(rgba, width, height, options = {}) {
  const { scoreThreshold = 0.6, nmsThreshold = 0.3, onProgress } = options;

  const { ort, session } = await loadSession(onProgress);
  const { data, box } = preprocess(rgba, width, height);

  const tensor = new ort.Tensor('float32', data, [1, 3, INPUT_SIZE, INPUT_SIZE]);
  const outputs = await session.run({ [session.inputNames[0]]: tensor });

  // ORT returns tensors; the decoder wants plain typed arrays so that it can
  // be exercised under Node with no ORT present at all.
  const plain = {};
  for (const [name, value] of Object.entries(outputs)) plain[name] = value.data;

  return decode(plain, box, { scoreThreshold, nmsThreshold });
}
