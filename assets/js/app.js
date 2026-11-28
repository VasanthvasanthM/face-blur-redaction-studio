/**
 * The redaction editor.
 *
 * ## The shape of the thing
 *
 * Regions are stored once, in **image pixel coordinates**, and converted to
 * screen coordinates only at draw time. The alternative — storing what the
 * user sees — seems simpler for about an hour, until the window is resized or
 * the preview is downscaled and every saved box is wrong. Image coordinates
 * are also what the worker needs for the full-resolution render, so there is
 * exactly one conversion, in one direction, in one place: `toImage()` and
 * `toScreen()` below.
 *
 * ## Two canvases
 *
 * `#preview` holds redacted *pixels* and nothing else. `#overlay` holds the
 * selection outlines, handles and labels, and is never exported. Keeping them
 * apart is what guarantees a handle cannot end up baked into someone's file —
 * which, on a tool whose output is supposed to be safe to publish, is not a
 * hypothetical worth risking.
 *
 * ## Preview versus export
 *
 * The preview is redacted on the main thread against a downscaled copy,
 * because at that size the work is a few milliseconds and a worker round trip
 * per pointer-move would feel worse than the computation it saves. The export
 * is rendered in the worker at full resolution, verified, and only then
 * encoded. The two share `redact.js`, so what you see is what you get.
 */

import { t, formatBytes, formatDimensions } from './i18n.js';
import { initChrome } from './chrome.js';
import { store, hexToRgb, SHAPE_FOR_TOOL } from './store.js';
import { readMetadata } from './exif.js';
import {
  applyAll, boxFromDrag, clampBox, padFaceBox, padBox,
  STYLE_SAFETY, blocksAcross, blurRadius, featherPx, inspectRegion, faceAngle,
  DEFAULT_FEATHER, MAX_FEATHER_FRAC, applyInverted, recoverableView,
  boxOfPoints, simplifyPoints, isFreeform, distanceToEdge, MIN_BRUSH_PX,
} from './redact.js';
import { createHistory } from './history.js';
import { findTextRegions } from './textfind.js';
import { makeZip } from './zip.js';
import { PLATFORM_ORDER, PLATFORM_LABELS, presetFor } from './platforms.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/** Longest edge of the preview buffer. Bigger buys nothing a screen can show. */
const PREVIEW_MAX = 1600;

/** Smallest box worth keeping, in image pixels — below this it is a stray click. */
const MIN_BOX_PX = 8;

/** Handle hit radius in CSS pixels. Generous, because this is used on phones. */
const HANDLE_HIT = 14;

/** How far above a region the rotate grip sits, in image pixels. */
const ROTATE_GAP = 28;

const state = {
  /** The decoded, orientation-corrected source. */
  bitmap: null,
  width: 0,
  height: 0,
  fileName: '',
  fileSize: 0,
  fileType: '',

  /** Downscaled original pixels, the base every preview render starts from. */
  previewSource: null,
  previewW: 0,
  previewH: 0,

  /** Regions in IMAGE pixel coordinates. */
  regions: [],
  nextId: 1,
  /**
   * Selection is a Set, not one id. Applying a style to nine of eleven
   * regions is otherwise nine separate operations, and the tenth one you
   * forget is the one that ships unredacted.
   */
  selected: new Set(),

  metadata: null,
  worker: null,
  workerToken: 0,
  detecting: false,
  busy: false,

  /**
   * The batch. Index 0 is always present once anything is open; the
   * filmstrip only appears from two. Each entry carries its own regions and
   * its own metadata report, because a shared region list across images is
   * the kind of convenience that puts a bar over the wrong person's face.
   */
  images: [],
  current: 0,

  /** Image -> screen: `scale` is absolute, `x`/`y` are the stage offset. */
  view: { scale: 1, x: 0, y: 0 },

  /**
   * The before/after wipe. `at` is a fraction of the image width, so the
   * divider stays on the same part of the picture across zoom and pan — a
   * split stored in screen pixels would slide off the subject the moment the
   * view moved.
   */
  compare: { on: false, at: 0.5 },
};

/** Undo/redo over the current image's regions. */
let history = createHistory([]);

/** Pointer gesture in progress. */
let gesture = null;

/** True while the compare divider is being dragged. */
let compareDrag = false;

/** Put the divider under the pointer, in image-fraction terms. */
function moveDivider(clientX) {
  const stage = $('#stage').getBoundingClientRect();
  const imageWidth = state.width * state.view.scale;
  if (imageWidth <= 0) return;
  const within = (clientX - stage.left - state.view.x) / imageWidth;
  state.compare.at = Math.min(1, Math.max(0, within));
  renderCompare();
}

/** Space turns a drag into a pan, the way every canvas editor does it. */
let spaceHeld = false;

/** Shift snaps rotation to 15-degree steps. */
let rotateSnap = false;

/**
 * The freeform shape being drawn right now.
 *
 * Separate from `gesture` because a polygon is not a gesture: it survives
 * between clicks, across pointer-up, until the user closes it. Holding it in
 * the gesture slot would mean it vanished the moment they released the mouse.
 */
let pending = null;

/** How close to the first vertex a click must land to close a polygon. */
const CLOSE_HIT_PX = 12;

const currentTool = () => store.get('tool');
const toolShape = () => SHAPE_FOR_TOOL[currentTool()] ?? 'rect';

/** Abandon whatever is half-drawn. */
function cancelPending() {
  if (!pending) return;
  pending = null;
  renderAll();
}

/**
 * Turn the collected points into a region, or discard them if the shape is
 * too small to be a deliberate act rather than a stray click.
 */
function commitPending() {
  if (!pending) return;
  const tool = pending.tool;
  const shape = SHAPE_FOR_TOOL[tool];
  let points = pending.points;

  if (tool !== 'polygon') {
    // Simplified at the tolerance the preview is drawn at, so the outline the
    // user saw is the outline they get.
    points = simplifyPoints(points, Math.max(0.75, state.width / 900));
  }

  const radius = tool === 'brush' ? Math.max(MIN_BRUSH_PX, store.get('brushSize')) : 0;
  const needed = shape === 'polygon' ? 3 : 1;
  const box = clampBox(boxOfPoints(points, radius), state.width, state.height);

  pending = null;

  if (points.length < needed || box.w < MIN_BOX_PX || box.h < MIN_BOX_PX) {
    renderAll();
    return;
  }

  const region = {
    id: state.nextId++,
    ...store.manualRegion(box),
    shape,
    points,
    radius,
  };
  state.regions.push(region);
  state.selected = new Set([region.id]);
  commit();
  renderAll();
}

/** A backwards-compatible alias: most call sites only ever want one region. */
const selectedId = () => (state.selected.size === 1 ? [...state.selected][0] : null);

// ---------------------------------------------------------------------------
// Coordinate conversion — the single place screen and image space meet
// ---------------------------------------------------------------------------

/**
 * Scale from image pixels to the displayed canvas, and the canvas origin.
 *
 * Measured from `#stage-inner` rather than computed from `state.view`,
 * because the element is what the pointer events actually land on. Deriving
 * it instead would mean two sources of truth for the same number, and they
 * disagree for one frame after every zoom.
 */
function viewport() {
  const rect = $('#stage-inner').getBoundingClientRect();
  return { rect, scale: rect.width / state.width };
}

// ---------------------------------------------------------------------------
// Zoom and pan
// ---------------------------------------------------------------------------

const MIN_SCALE = 0.05;
const MAX_SCALE = 8;

/** The scale at which the whole image is visible inside the stage. */
function fitScale() {
  const stage = $('#stage').getBoundingClientRect();
  if (!state.width || !state.height) return 1;
  return Math.min(
    (stage.width - 24) / state.width,
    (stage.height - 24) / state.height,
  );
}

function applyView() {
  const inner = $('#stage-inner');
  const w = state.width * state.view.scale;
  const h = state.height * state.view.scale;
  inner.style.width = `${w}px`;
  inner.style.height = `${h}px`;
  inner.style.transform = `translate(${Math.round(state.view.x)}px, ${Math.round(state.view.y)}px)`;
  // The absolute scale, so 100% means one image pixel per CSS pixel — the
  // number that tells you whether you are seeing real detail or an upscale.
  $('#zoom-level').textContent = `${Math.round(state.view.scale * 100)}%`;
  if (state.compare.on) renderCompare();
}

/** Centre the image in the stage at the given scale. */
function centreView(scale) {
  const stage = $('#stage').getBoundingClientRect();
  state.view.scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
  state.view.x = (stage.width - state.width * state.view.scale) / 2;
  state.view.y = (stage.height - state.height * state.view.scale) / 2;
  applyView();
  renderAll();
}

function fitView() {
  centreView(fitScale());
}

/**
 * Zoom about a point in stage space, so the pixel under the cursor stays put.
 * Zooming about the centre instead is the version that feels broken: the
 * detail you were aiming at slides away as you approach it.
 */
function zoomAt(nextScale, stageX, stageY) {
  const clamped = Math.min(MAX_SCALE, Math.max(MIN_SCALE, nextScale));
  const k = clamped / state.view.scale;
  state.view.x = stageX - (stageX - state.view.x) * k;
  state.view.y = stageY - (stageY - state.view.y) * k;
  state.view.scale = clamped;
  applyView();
  renderOverlay();
}

function zoomByStep(factor) {
  const stage = $('#stage').getBoundingClientRect();
  zoomAt(state.view.scale * factor, stage.width / 2, stage.height / 2);
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

/**
 * Record the current regions as one undoable step.
 *
 * Called at the END of a gesture, never during it: a drag that pushed on
 * every pointer-move would fill the stack with thirty near-identical states
 * and make undo useless for the one thing people reach for it for.
 */
function commit() {
  history.push(state.regions);
  syncHistoryButtons();
  persistCurrentImage();
}

function syncHistoryButtons() {
  $('#undo').disabled = !history.canUndo();
  $('#redo').disabled = !history.canRedo();
}

function restore(regions) {
  if (!regions) return;
  state.regions = regions;
  // An id that no longer exists would keep a stale outline on screen.
  state.selected = new Set([...state.selected].filter((id) => regions.some((r) => r.id === id)));
  syncHistoryButtons();
  persistCurrentImage();
  renderAll();
}

function toImage(clientX, clientY) {
  const { rect, scale } = viewport();
  return {
    x: (clientX - rect.left) / scale,
    y: (clientY - rect.top) / scale,
  };
}

function toScreen(box) {
  const { scale } = viewport();
  return { x: box.x * scale, y: box.y * scale, w: box.w * scale, h: box.h * scale };
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

async function loadFile(file) {
  if (!file || !file.type.startsWith('image/')) {
    setStatus(t('err.notAnImage'), 'error');
    return;
  }

  setBusy(true);
  try {
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);

    // Read the metadata from the ORIGINAL bytes. Once the file is decoded to
    // a bitmap there is nothing left to read: a canvas holds pixels and no
    // headers at all, which is exactly why re-encoding strips metadata for
    // free — and exactly why the report has to be taken first.
    const metadata = readMetadata(bytes);

    // `from-image` applies the EXIF orientation while decoding, so the bitmap
    // is already upright and every coordinate below is in the space the user
    // sees. Without it, a sideways phone photo would be redacted in the wrong
    // place — and then exported upright, putting the blur on the wrong part
    // of the picture.
    const bitmap = await createImageBitmap(new Blob([bytes], { type: file.type }), {
      imageOrientation: 'from-image',
    });

    state.images.push({
      bitmap,
      name: file.name,
      size: file.size,
      type: file.type,
      metadata,
      regions: [],
      nextId: 1,
      thumb: makeThumb(bitmap),
    });

    $('#intro').hidden = true;
    $('#editor').hidden = false;
    $('#dropzone').classList.add('has-image');

    // Show the one just added, which is what a person dropping a second file
    // expects; staying put would make the drop look as though it failed.
    await showImage(state.images.length - 1);

    // F6: for someone who blurs every photo they open, this is the whole
    // workflow — drop the file and it is done. Only on the first image of a
    // session's drop, so adding to a batch does not re-run it per file.
    if (store.get('autoBlur') && !state.detecting) {
      await detect();
    }

    setStatus(t('out.loaded', {
      name: file.name,
      size: formatBytes(file.size),
      dims: formatDimensions(bitmap.width, bitmap.height),
    }), 'ok');
  } catch (error) {
    setStatus(t('err.decodeFailed', { message: error?.message ?? String(error) }), 'error');
  } finally {
    setBusy(false);
  }
}

/** A filmstrip thumbnail, as a data URL so it survives the bitmap closing. */
function makeThumb(bitmap) {
  const w = 64;
  const h = 48;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  // Cover, not contain: a letterboxed thumbnail of a tall photo is mostly
  // background and tells you nothing about which image it is.
  const k = Math.max(w / bitmap.width, h / bitmap.height);
  const dw = bitmap.width * k;
  const dh = bitmap.height * k;
  ctx.drawImage(bitmap, (w - dw) / 2, (h - dh) / 2, dw, dh);
  return canvas.toDataURL('image/jpeg', 0.6);
}

/**
 * Rasterise the source once at preview resolution.
 *
 * Held as raw RGBA rather than re-read from the bitmap on every render: the
 * preview is rebuilt on every pointer-move while a box is being dragged, and
 * `drawImage` + `getImageData` of a 40-megapixel bitmap at that rate is the
 * difference between a smooth drag and a slideshow.
 */
function buildPreviewSource() {
  const scale = Math.min(1, PREVIEW_MAX / Math.max(state.width, state.height));
  const w = Math.max(1, Math.round(state.width * scale));
  const h = Math.max(1, Math.round(state.height * scale));

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(state.bitmap, 0, 0, w, h);

  state.previewSource = ctx.getImageData(0, 0, w, h);
  state.previewW = w;
  state.previewH = h;
}

function sizeCanvases() {
  for (const id of ['#preview', '#overlay', '#compare']) {
    const canvas = $(id);
    canvas.width = state.previewW;
    canvas.height = state.previewH;
    // The buffer stays at preview resolution; the element is stretched to
    // whatever the zoom says. Resizing the buffer per zoom step would mean
    // re-rasterising the whole picture on every notch of the wheel.
    canvas.style.width = '100%';
    canvas.style.height = '100%';
  }
}

// ---------------------------------------------------------------------------
// The batch
// ---------------------------------------------------------------------------

/** Write the live editing state back into the batch entry it came from. */
function persistCurrentImage() {
  const entry = state.images[state.current];
  if (!entry) return;
  entry.regions = state.regions;
  entry.nextId = state.nextId;
}

/** Load one entry of the batch into the editor. */
async function showImage(index) {
  const entry = state.images[index];
  if (!entry) return;

  persistCurrentImage();
  state.current = index;
  state.bitmap = entry.bitmap;
  state.width = entry.bitmap.width;
  state.height = entry.bitmap.height;
  state.fileName = entry.name;
  state.fileSize = entry.size;
  state.fileType = entry.type;
  state.metadata = entry.metadata;
  state.regions = entry.regions;
  state.nextId = entry.nextId;
  state.selected.clear();

  history = createHistory(state.regions);
  syncHistoryButtons();

  buildPreviewSource();
  sizeCanvases();
  renderCompareSource();
  await uploadToWorker();

  fitView();
  renderAll();
  renderMetadata();
  renderFilmstrip();
  renderFileInfo();
}

/**
 * Refresh just the region counts on the filmstrip.
 *
 * Separate from `renderFilmstrip`, which rebuilds the whole list: that runs
 * on every render, and replacing the thumbnails sixty times a second during
 * a drag makes the images flicker as each one re-decodes its data URL.
 */
/**
 * A small crop of the region, for the list.
 *
 * "Face 7" is meaningless in a photograph of twelve people. Drawn from the
 * preview buffer rather than the full bitmap, because this runs for every
 * region on every render.
 */
function regionThumb(region) {
  if (!state.previewSource) return null;
  const k = state.previewW / state.width;
  const sx = Math.max(0, Math.round(region.box.x * k));
  const sy = Math.max(0, Math.round(region.box.y * k));
  const sw = Math.max(1, Math.round(region.box.w * k));
  const sh = Math.max(1, Math.round(region.box.h * k));

  const src = document.createElement('canvas');
  src.width = state.previewW;
  src.height = state.previewH;
  src.getContext('2d').putImageData(state.previewSource, 0, 0);

  const out = document.createElement('canvas');
  out.width = 32;
  out.height = 32;
  out.getContext('2d').drawImage(src, sx, sy, sw, sh, 0, 0, 32, 32);
  return out.toDataURL('image/jpeg', 0.6);
}

function renderFilmstripBadges() {
  if (state.images.length < 2) return;
  const badges = $$('#filmstrip .thumb-badge');
  state.images.forEach((entry, index) => {
    const live = index === state.current ? state.regions : entry.regions;
    if (badges[index]) badges[index].textContent = String(live.length);
  });
}

/**
 * Paint the untouched original into the compare layer and clip it.
 *
 * Drawn once per image rather than per frame: the original never changes, so
 * dragging the divider only moves a clip-path, which is free.
 */
function renderCompareSource() {
  if (!state.previewSource) return;
  const canvas = $('#compare');
  canvas.getContext('2d').putImageData(state.previewSource, 0, 0);
}

/** Position the clip and the divider for the current wipe fraction. */
function renderCompare() {
  const on = state.compare.on && Boolean(state.bitmap);
  const canvas = $('#compare');
  const divider = $('#compare-divider');
  canvas.hidden = !on;
  divider.hidden = !on;
  document.body.classList.toggle('is-comparing', on);
  if (!on) return;

  const at = Math.min(1, Math.max(0, state.compare.at));
  // The original shows to the RIGHT of the divider, so the redacted result
  // reads as the "after" on the left — the order people expect from a wipe.
  canvas.style.clipPath = `inset(0 0 0 ${at * 100}%)`;
  divider.style.left = `${state.view.x + at * state.width * state.view.scale}px`;
}

function renderFileInfo() {
  $('#file-name').textContent = state.fileName;
  $('#file-meta').textContent = `${formatDimensions(state.width, state.height)} · ${formatBytes(state.fileSize)}`;
}

function renderFilmstrip() {
  const many = state.images.length > 1;
  $('#filmstrip-wrap').hidden = !many;
  $('#batch-card').hidden = !many;
  if (!many) return;

  const list = $('#filmstrip');
  list.replaceChildren();

  state.images.forEach((entry, index) => {
    const li = document.createElement('li');
    li.className = 'thumb' + (index === state.current ? ' is-current' : '');

    const button = document.createElement('button');
    button.type = 'button';
    button.title = entry.name;
    const img = document.createElement('img');
    img.alt = entry.name;
    img.src = entry.thumb;
    button.append(img);
    button.addEventListener('click', () => { showImage(index); });

    const badge = document.createElement('span');
    badge.className = 'thumb-badge';
    badge.textContent = String(entry.regions.length);

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'thumb-remove';
    remove.textContent = '×';
    remove.setAttribute('aria-label', t('batch.remove', { n: index + 1 }));
    remove.addEventListener('click', (event) => {
      event.stopPropagation();
      removeImage(index);
    });

    li.append(button, badge, remove);
    list.append(li);
  });
}

function removeImage(index) {
  const entry = state.images[index];
  if (!entry) return;
  entry.bitmap?.close?.();
  state.images.splice(index, 1);

  if (state.images.length === 0) {
    closeEditor();
    return;
  }
  const next = Math.min(index, state.images.length - 1);
  // `current` is about to be overwritten; clearing it first stops
  // persistCurrentImage writing this image's regions into its neighbour.
  state.current = next;
  showImage(next);
}

function closeEditor() {
  for (const entry of state.images) entry.bitmap?.close?.();
  state.images = [];
  state.current = 0;
  state.bitmap = null;
  state.regions = [];
  state.selected.clear();
  state.previewSource = null;
  history = createHistory([]);
  state.compare.on = false;
  $('#compare-toggle').setAttribute('aria-pressed', 'false');
  document.body.classList.remove('is-comparing');
  $('#editor').hidden = true;
  $('#intro').hidden = false;
  $('#dropzone').classList.remove('has-image');
  $('#file').value = '';
  setStatus('');
}

// ---------------------------------------------------------------------------
// The detector download
//
// A 13.6 MiB fetch followed by a multi-second WebAssembly compile. Reported as
// one line of changing text, that reads as a hung tab — which is what it used
// to be. Three named phases with a bar is the difference between "it is
// working" and "it is broken".
// ---------------------------------------------------------------------------

function showLoader(phase, { percent = null, detail = '', note = '', cancellable = true } = {}) {
  $('#loader').hidden = false;
  $('#loader-phase').textContent = phase;
  $('#loader-detail').textContent = detail;
  $('#loader-note').textContent = note;
  $('#loader-cancel').hidden = !cancellable;

  const bar = $('#loader-bar');
  const track = $('#loader-track');
  if (percent === null) {
    bar.classList.add('is-indeterminate');
    bar.style.width = '';
    track.removeAttribute('aria-valuenow');
  } else {
    bar.classList.remove('is-indeterminate');
    bar.style.width = `${percent}%`;
    track.setAttribute('aria-valuenow', String(Math.round(percent)));
  }
}

function hideLoader() {
  $('#loader').hidden = true;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** Scale a region from image space into preview-buffer space. */
function toPreviewRegion(region) {
  const k = state.previewW / state.width;
  return {
    ...region,
    box: { x: region.box.x * k, y: region.box.y * k, w: region.box.w * k, h: region.box.h * k },
  };
}

function renderPreview() {
  if (!state.previewSource) return;
  const ctx = $('#preview').getContext('2d');

  // Start from a copy of the untouched preview every time. Applying regions
  // on top of the last render would compound them — a blur applied twice is
  // not the same picture, so nudging a box would visibly degrade the image.
  const image = new ImageData(
    new Uint8ClampedArray(state.previewSource.data),
    state.previewW,
    state.previewH,
  );

  const previewRegions = state.regions.map(toPreviewRegion);
  if (store.get('invert')) {
    applyInverted(image.data, state.previewW, state.previewH, previewRegions, {
      style: store.get('regionStyle'),
      strength: store.get('strength'),
      color: hexToRgb(store.get('fillColour')),
      feather: store.featherFor(store.get('regionStyle')),
    });
  } else {
    applyAll(image.data, state.previewW, state.previewH, previewRegions);
  }
  ctx.putImageData(image, 0, 0);
}

function renderOverlay() {
  const canvas = $('#overlay');
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  const k = state.previewW / state.width;
  // Keep outlines a constant thickness on screen regardless of how far the
  // preview buffer is scaled down to fit.
  const lw = Math.max(1.5, 2 / (canvas.getBoundingClientRect().width / canvas.width || 1));

  for (const region of state.regions) {
    const b = region.box;
    const x = b.x * k;
    const y = b.y * k;
    const w = b.w * k;
    const h = b.h * k;
    const selected = state.selected.has(region.id);

    ctx.save();
    // Rotating the CONTEXT rather than the maths keeps the outline and the
    // mask in step: both are the same box in the same turned frame, so a
    // drawn oval can never disagree with the pixels it covers.
    if (region.angle && !isFreeform(region.shape)) {
      ctx.translate(x + w / 2, y + h / 2);
      ctx.rotate(region.angle);
      ctx.translate(-(x + w / 2), -(y + h / 2));
    }
    ctx.lineWidth = lw;
    ctx.setLineDash(selected ? [] : [lw * 3, lw * 2]);
    ctx.strokeStyle = selected ? '#2cc4b5' : 'rgba(255,255,255,0.85)';
    ctx.shadowColor = 'rgba(0,0,0,0.6)';
    ctx.shadowBlur = lw * 2;

    if (region.shape === 'ellipse') {
      ctx.beginPath();
      ctx.ellipse(x + w / 2, y + h / 2, Math.max(1, w / 2), Math.max(1, h / 2), 0, 0, Math.PI * 2);
      ctx.stroke();
    } else if (region.shape === 'polygon') {
      tracePolygon(ctx, region.points, k);
      ctx.stroke();
    } else if (region.shape === 'stroke') {
      // Outlined as the band it actually is — a round-capped line of the
      // brush's own width — rather than as its bounding box, which would
      // claim to cover a great deal more than the stroke does.
      traceStroke(ctx, region.points, k, Math.max(1, region.radius * 2 * k), lw, selected ? 0.3 : 0.12);
    } else {
      ctx.strokeRect(x, y, w, h);
    }

    // Corner handles mean "drag to resize", and resizing is only meaningful
    // for a shape defined by its box. A freeform outline is moved and deleted
    // but not stretched, so offering handles would be a promise the editor
    // does not keep.
    if (selected && !isFreeform(region.shape)) {
      ctx.setLineDash([]);
      ctx.fillStyle = '#2cc4b5';
      const r = lw * 3;
      for (const [hx, hy] of corners(x, y, w, h)) {
        ctx.beginPath();
        ctx.arc(hx, hy, r, 0, Math.PI * 2);
        ctx.fill();
      }
      // The rotate grip, held off the top edge so it cannot be confused with
      // a resize corner.
      const gx = x + w / 2;
      const gy = y - ROTATE_GAP * (state.previewW / state.width);
      ctx.beginPath();
      ctx.moveTo(gx, y);
      ctx.lineTo(gx, gy);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(gx, gy, r * 1.4, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  drawPendingShape(ctx, k, lw);
}

/** Trace a closed outline in preview-buffer space. */
function tracePolygon(ctx, points, k, close = true) {
  if (!points || points.length === 0) return;
  ctx.beginPath();
  ctx.moveTo(points[0].x * k, points[0].y * k);
  for (let i = 1; i < points.length; i += 1) ctx.lineTo(points[i].x * k, points[i].y * k);
  if (close) ctx.closePath();
}

/**
 * Trace a brushed band: the polyline drawn at the brush's own width.
 *
 * Kept faint, and fainter still when the region is not selected. The band is
 * drawn over pixels that have already been redacted, so a heavy overlay
 * changes the apparent colour of the redaction itself — a black bar under a
 * strong white band reads as grey, and the user is entitled to see what they
 * are actually going to publish.
 */
function traceStroke(ctx, points, k, width, lw, alpha = 0.3) {
  if (!points || points.length === 0) return;
  ctx.save();
  ctx.lineWidth = width;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.setLineDash([]);
  ctx.globalAlpha = alpha;
  ctx.beginPath();
  if (points.length === 1) {
    ctx.arc(points[0].x * k, points[0].y * k, width / 2, 0, Math.PI * 2);
    ctx.fillStyle = ctx.strokeStyle;
    ctx.fill();
  } else {
    ctx.moveTo(points[0].x * k, points[0].y * k);
    for (let i = 1; i < points.length; i += 1) ctx.lineTo(points[i].x * k, points[i].y * k);
    ctx.stroke();
  }
  ctx.restore();
  ctx.save();
  ctx.lineWidth = lw;
  ctx.restore();
}

/**
 * The shape currently being drawn, which has no region yet.
 *
 * Drawn every frame on top of the committed regions so that a lasso or an
 * unfinished polygon is visible while it is being made. Without it the user
 * is drawing blind until they let go, which on a tool about covering exactly
 * the right thing is not acceptable.
 */
function drawPendingShape(ctx, k, lw) {
  if (!pending) return;
  ctx.save();
  ctx.lineWidth = lw;
  ctx.strokeStyle = '#2cc4b5';
  ctx.shadowColor = 'rgba(0,0,0,0.6)';
  ctx.shadowBlur = lw * 2;

  if (pending.tool === 'brush') {
    traceStroke(ctx, pending.points, k, Math.max(1, store.get('brushSize') * 2 * k), lw);
  } else if (pending.tool === 'lasso') {
    ctx.setLineDash([lw * 3, lw * 2]);
    tracePolygon(ctx, pending.points, k, false);
    ctx.stroke();
  } else if (pending.tool === 'polygon') {
    ctx.setLineDash([lw * 3, lw * 2]);
    tracePolygon(ctx, pending.points, k, false);
    if (pending.cursor) ctx.lineTo(pending.cursor.x * k, pending.cursor.y * k);
    ctx.stroke();

    // The first vertex is a target: clicking it closes the shape, so it is
    // drawn as something clickable rather than as another line end.
    ctx.setLineDash([]);
    ctx.fillStyle = '#2cc4b5';
    for (const [i, pt] of pending.points.entries()) {
      ctx.beginPath();
      ctx.arc(pt.x * k, pt.y * k, i === 0 ? lw * 4 : lw * 2.5, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.restore();
}

const corners = (x, y, w, h) => [
  [x, y], [x + w, y], [x, y + h], [x + w, y + h],
];

function renderAll() {
  renderFeatherLabel();
  renderChecklist();
  syncPresetButtons();
  renderCompare();
  syncToolControls();
  renderFillColourRow();
  renderFormatWarning();
  renderFilmstripBadges();
  renderPreview();
  renderOverlay();
  renderRegionList();
  renderSafetyNote();
}

/** The list of regions, which doubles as the only keyboard route to each one. */
function renderRegionList() {
  const list = $('#region-list');
  const empty = $('#region-empty');
  list.innerHTML = '';

  empty.hidden = state.regions.length > 0;
  $('#region-count').textContent = t('out.regionCount', { count: state.regions.length });

  state.regions.forEach((region, index) => {
    const li = document.createElement('li');
    li.className = 'region-row'
      + (state.selected.has(region.id) ? ' is-selected' : '')
      + (region.kept ? ' is-kept' : '');

    const thumb = document.createElement('img');
    thumb.className = 'region-thumb';
    thumb.alt = '';
    const src = regionThumb(region);
    if (src) thumb.src = src; else thumb.hidden = true;

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'region-pick';
    button.textContent = t(region.source === 'face' ? 'out.regionFace' : 'out.regionManual', {
      n: index + 1,
      style: region.kept ? t('keep.badge') : t(`redact.style.${region.style}`),
    });
    button.addEventListener('click', () => {
      state.selected = new Set([region.id]);
      renderAll();
    });

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'region-remove';
    remove.setAttribute('aria-label', t('a11y.removeRegion', { n: index + 1 }));
    remove.textContent = '×';
    remove.addEventListener('click', () => {
      state.regions = state.regions.filter((r) => r.id !== region.id);
      state.selected.delete(region.id);
      commit();
      renderAll();
    });

    li.append(thumb, button, remove);
    list.append(li);
  });
}

/**
 * The honesty line.
 *
 * Recomputed from what is actually on the image rather than from the current
 * toolbar setting, because the question a reader has is "is the file I am
 * about to publish safe", not "what is this dropdown showing". A single
 * blurred region among nine black bars still makes the answer "no".
 */
function renderSafetyNote() {
  const node = $('#safety-note');
  if (!state.regions.length) {
    node.hidden = true;
    return;
  }
  node.hidden = false;

  const lossy = state.regions.filter((r) => STYLE_SAFETY[r.style] === 'lossy');
  if (lossy.length === 0) {
    node.className = 'note note-ok';
    node.textContent = t('warn.allIrreversible');
  } else {
    node.className = 'note note-warn';
    node.textContent = t('warn.someLossy', { count: lossy.length });
  }
}

function renderMetadata() {
  const panel = $('#metadata');
  const list = $('#metadata-list');
  const summary = $('#metadata-summary');
  list.innerHTML = '';

  const report = state.metadata;
  if (!report || report.count === 0) {
    summary.textContent = t('exif.none');
    panel.dataset.severity = 'none';
    return;
  }

  summary.textContent = t('exif.found', { count: report.count });
  panel.dataset.severity = report.highest;

  for (const finding of report.findings) {
    const li = document.createElement('li');
    li.className = `exif-row sev-${finding.severity}`;

    const label = document.createElement('span');
    label.className = 'exif-label';
    label.textContent = t(finding.key);

    const value = document.createElement('span');
    value.className = 'exif-value';
    value.textContent = finding.value;

    li.append(label, value);

    // The coordinates are the finding that lands. A map link makes the point
    // in a way a decimal pair never does — and it is built as a link the
    // visitor chooses to follow, not a request the page makes on its own.
    if (finding.key === 'exif.gps' && Number.isFinite(finding.lat)) {
      const link = document.createElement('a');
      link.className = 'exif-map';
      link.href = `https://www.openstreetmap.org/?mlat=${finding.lat}&mlon=${finding.lon}#map=15/${finding.lat}/${finding.lon}`;
      link.target = '_blank';
      link.rel = 'noopener noreferrer external';
      link.textContent = t('exif.viewOnMap');
      li.append(link);
    }
    list.append(li);
  }
}

// ---------------------------------------------------------------------------
// Pointer editing
// ---------------------------------------------------------------------------

function hitTest(point) {
  // Topmost first, so a box drawn over another takes the click.
  for (let i = state.regions.length - 1; i >= 0; i -= 1) {
    const region = state.regions[i];
    // A freeform region is tested against its actual outline. Using the
    // bounding box would make a thin diagonal brush stroke swallow clicks
    // across a large empty rectangle, so regions underneath it would become
    // unselectable for no visible reason.
    if (isFreeform(region.shape)) {
      if (distanceToEdge(point.x, point.y, region) <= 0) return region;
      continue;
    }
    const b = region.box;
    if (point.x >= b.x && point.x <= b.x + b.w && point.y >= b.y && point.y <= b.y + b.h) return region;
  }
  return null;
}

/** True when the pointer is on the selected region's rotate grip. */
function rotateGripAt(point) {
  const region = state.regions.find((r) => r.id === selectedId());
  if (!region || isFreeform(region.shape)) return null;
  const { scale } = viewport();
  const tolerance = (HANDLE_HIT + 4) / scale;

  const b = region.box;
  const cx = b.x + b.w / 2;
  const cy = b.y + b.h / 2;
  // The grip travels with the region, so its position is the unrotated spot
  // turned by the region's own angle.
  const angle = region.angle || 0;
  const localX = cx;
  const localY = b.y - ROTATE_GAP;
  const dx = localX - cx;
  const dy = localY - cy;
  const gx = cx + dx * Math.cos(angle) - dy * Math.sin(angle);
  const gy = cy + dx * Math.sin(angle) + dy * Math.cos(angle);

  return Math.hypot(point.x - gx, point.y - gy) <= tolerance ? region : null;
}

function handleAt(point) {
  const region = state.regions.find((r) => r.id === selectedId());
  if (!region || isFreeform(region.shape)) return null;
  const { scale } = viewport();
  const tolerance = HANDLE_HIT / scale;
  const b = region.box;
  const spots = [
    { name: 'nw', x: b.x, y: b.y },
    { name: 'ne', x: b.x + b.w, y: b.y },
    { name: 'sw', x: b.x, y: b.y + b.h },
    { name: 'se', x: b.x + b.w, y: b.y + b.h },
  ];
  for (const spot of spots) {
    if (Math.abs(point.x - spot.x) <= tolerance && Math.abs(point.y - spot.y) <= tolerance) return spot.name;
  }
  return null;
}

function onPointerDown(event) {
  if (!state.bitmap) return;

  // Pan with the middle button or with space held. Both are what an editor
  // user already has in their fingers; neither competes with drawing a box.
  if (event.button === 1 || spaceHeld) {
    event.preventDefault();
    $('#overlay').setPointerCapture(event.pointerId);
    gesture = { kind: 'pan', startX: event.clientX, startY: event.clientY, originX: state.view.x, originY: state.view.y };
    return;
  }

  if (event.button !== 0) return;
  const point = toImage(event.clientX, event.clientY);

  const tool = currentTool();

  // Polygon is click-to-place, so it never captures the pointer: each click
  // is a separate event and the shape persists between them.
  if (tool === 'polygon') {
    if (pending && pending.points.length >= 3) {
      const first = pending.points[0];
      const { scale } = viewport();
      if (Math.hypot(point.x - first.x, point.y - first.y) * scale <= CLOSE_HIT_PX) {
        commitPending();
        return;
      }
    }
    if (!pending) pending = { tool, points: [], cursor: point };
    pending.points.push(point);
    renderAll();
    return;
  }

  $('#overlay').setPointerCapture(event.pointerId);

  if (tool === 'lasso' || tool === 'brush') {
    pending = { tool, points: [point] };
    gesture = { kind: 'freehand' };
    renderAll();
    return;
  }

  const grip = rotateGripAt(point);
  if (grip) {
    gesture = { kind: 'rotate', id: grip.id, origin: grip.angle || 0, start: point };
    return;
  }

  const handle = handleAt(point);
  if (handle) {
    const region = state.regions.find((r) => r.id === selectedId());
    gesture = { kind: 'resize', handle, id: region.id, origin: { ...region.box } };
    return;
  }

  const hit = hitTest(point);
  if (hit) {
    if (event.shiftKey) {
      if (state.selected.has(hit.id)) state.selected.delete(hit.id);
      else state.selected.add(hit.id);
    } else if (!state.selected.has(hit.id)) {
      state.selected = new Set([hit.id]);
    }
    gesture = {
      kind: 'move', id: hit.id, start: point, origin: { ...hit.box },
      originPoints: hit.points ? hit.points.map((pt) => ({ ...pt })) : null,
    };
    renderAll();
    return;
  }

  state.selected.clear();
  gesture = { kind: 'draw', start: point };
  renderAll();
}

function onPointerMove(event) {
  if (!gesture) return;

  if (gesture.kind === 'pan') {
    state.view.x = gesture.originX + (event.clientX - gesture.startX);
    state.view.y = gesture.originY + (event.clientY - gesture.startY);
    applyView();
    return;
  }

  const point = toImage(event.clientX, event.clientY);

  if (gesture.kind === 'freehand') {
    const last = pending.points[pending.points.length - 1];
    // Drop points that have barely moved. A stationary pointer emits a steady
    // stream of them, and thousands of coincident points cost real time in
    // the coverage test for no gain in fidelity.
    if (!last || Math.hypot(point.x - last.x, point.y - last.y) >= 1) {
      pending.points.push(point);
      renderOverlay();
    }
    return;
  }

  if (gesture.kind === 'draw') {
    gesture.current = point;
    drawPending(gesture.start, point);
    return;
  }

  const region = state.regions.find((r) => r.id === gesture.id);
  if (!region) return;

  if (gesture.kind === 'move') {
    const dx = point.x - gesture.start.x;
    const dy = point.y - gesture.start.y;
    region.box = clampBox(
      { x: gesture.origin.x + dx, y: gesture.origin.y + dy, w: gesture.origin.w, h: gesture.origin.h },
      state.width, state.height,
    );
  } else if (gesture.kind === 'rotate') {
    const b = region.box;
    const cx = b.x + b.w / 2;
    const cy = b.y + b.h / 2;
    // Measured from straight up, because the grip starts there.
    const angle = Math.atan2(point.y - cy, point.x - cx) + Math.PI / 2;
    // Shift snaps to 15 degrees, which is how you get a level bar back.
    region.angle = rotateSnap ? Math.round(angle / (Math.PI / 12)) * (Math.PI / 12) : angle;
    renderAll();
    return;
  } else if (gesture.kind === 'move' && isFreeform(region.shape)) {
    // The points are the geometry; the box is derived from them. Moving the
    // box alone would slide the outline's bounds while leaving the outline
    // itself behind, and the redaction would stop matching what is drawn.
    const dx = point.x - gesture.start.x;
    const dy = point.y - gesture.start.y;
    region.points = gesture.originPoints.map((pt) => ({ x: pt.x + dx, y: pt.y + dy }));
    region.box = clampBox(
      boxOfPoints(region.points, region.radius || 0),
      state.width, state.height,
    );
    renderAll();
    return;
  } else if (gesture.kind === 'resize') {
    const o = gesture.origin;
    const left = gesture.handle.includes('w') ? point.x : o.x;
    const top = gesture.handle.includes('n') ? point.y : o.y;
    const right = gesture.handle.includes('e') ? point.x : o.x + o.w;
    const bottom = gesture.handle.includes('s') ? point.y : o.y + o.h;
    region.box = clampBox(boxFromDrag(left, top, right, bottom), state.width, state.height);
  }
  renderAll();
}

function onPointerUp(event) {
  if (!gesture) return;
  const finished = gesture;
  gesture = null;

  try { $('#overlay').releasePointerCapture(event.pointerId); } catch { /* already released */ }

  if (finished.kind === 'freehand') {
    commitPending();
    return;
  }

  if (finished.kind === 'draw') {
    const end = finished.current || toImage(event.clientX, event.clientY);
    const box = clampBox(
      boxFromDrag(finished.start.x, finished.start.y, end.x, end.y),
      state.width, state.height,
    );
    // A click that was not a drag selects nothing and must not leave a
    // zero-area region behind that the user then cannot see to delete.
    if (box.w >= MIN_BOX_PX && box.h >= MIN_BOX_PX) {
      const region = { id: state.nextId++, ...store.manualRegion(box), shape: toolShape() };
      state.regions.push(region);
      state.selected = new Set([region.id]);
      commit();
    }
  } else if (finished.kind === 'move' || finished.kind === 'resize' || finished.kind === 'rotate') {
    commit();
  }
  renderAll();
}

/** Live outline while a new box is being dragged out. */
function drawPending(start, current) {
  renderOverlay();
  const canvas = $('#overlay');
  const ctx = canvas.getContext('2d');
  const k = state.previewW / state.width;
  const box = boxFromDrag(start.x, start.y, current.x, current.y);

  ctx.save();
  ctx.strokeStyle = '#2cc4b5';
  ctx.lineWidth = 2;
  ctx.setLineDash([6, 4]);
  ctx.strokeRect(box.x * k, box.y * k, box.w * k, box.h * k);
  ctx.restore();
}

function onKeyDown(event) {
  if (event.code === 'Space' && !event.repeat) spaceHeld = true;
  rotateSnap = event.shiftKey;

  if (event.key === 'Escape' && pending) {
    event.preventDefault();
    cancelPending();
    return;
  }
  if (event.key === 'Enter' && pending && pending.tool === 'polygon') {
    event.preventDefault();
    commitPending();
    return;
  }

  const accel = event.ctrlKey || event.metaKey;
  if (accel && event.key.toLowerCase() === 'z') {
    event.preventDefault();
    restore(event.shiftKey ? history.redo() : history.undo());
    return;
  }
  if (accel && event.key.toLowerCase() === 'y') {
    event.preventDefault();
    restore(history.redo());
    return;
  }
  if (accel && event.key.toLowerCase() === 'a' && state.bitmap) {
    event.preventDefault();
    selectAll();
    return;
  }

  if (state.selected.size === 0) return;
  const region = state.regions.find((r) => r.id === selectedId());
  if (!region) return;

  if (event.key === 'Delete' || event.key === 'Backspace') {
    event.preventDefault();
    state.regions = state.regions.filter((r) => !state.selected.has(r.id));
    state.selected.clear();
    commit();
    renderAll();
    return;
  }

  const step = event.shiftKey ? 10 : 1;
  const moves = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
  const move = moves[event.key];
  if (move) {
    event.preventDefault();
    region.box = clampBox(
      { x: region.box.x + move[0], y: region.box.y + move[1], w: region.box.w, h: region.box.h },
      state.width, state.height,
    );
    commit();
    renderAll();
  }
}

// ---------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------

function ensureWorker() {
  if (state.worker) return state.worker;
  // Same-origin module worker. A worker built from a cross-origin URL throws
  // in every browser and no header can permit it, which is why the ONNX
  // runtime is vendored into this repo rather than pulled from a CDN.
  state.worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  return state.worker;
}

/** One request, one reply, keyed by token so stale replies are ignored. */
function ask(message, transfer = [], onProgress) {
  const worker = ensureWorker();
  const token = ++state.workerToken;
  return new Promise((resolve, reject) => {
    const onMessage = (event) => {
      const data = event.data || {};
      if (data.token !== token) return;
      if (data.type === 'progress') { onProgress?.(data); return; }
      worker.removeEventListener('message', onMessage);
      if (data.type === 'error') reject(new Error(data.message));
      else resolve(data);
    };
    worker.addEventListener('message', onMessage);
    worker.postMessage({ ...message, token }, transfer);
  });
}

async function uploadToWorker() {
  const canvas = document.createElement('canvas');
  canvas.width = state.width;
  canvas.height = state.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(state.bitmap, 0, 0);
  const full = ctx.getImageData(0, 0, state.width, state.height);

  await ask(
    { type: 'load', rgba: full.data.buffer, width: state.width, height: state.height },
    [full.data.buffer],
  );
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

async function detect() {
  if (!state.bitmap || state.detecting) return;

  if (!store.get('detectorAccepted')) {
    const total = formatBytes(14_239_897 + 232_589);
    // Asked once, before anything is fetched. A multi-megabyte download that
    // starts on its own is exactly the behaviour this product is positioned
    // against.
    if (!window.confirm(t('det.consent', { size: total }))) return;
    store.set({ detectorAccepted: true });
  }

  state.detecting = true;
  setBusy(true);
  const button = $('#detect');
  button.disabled = true;

  try {
    setStatus(t('det.loading'), 'busy');
    showLoader(t('det.phasePrepare'), { percent: null, note: t('det.phaseNote') });

    let sawBytes = false;
    const reply = await ask(
      { type: 'detect', scoreThreshold: store.get('scoreThreshold'), nmsThreshold: 0.3 },
      [],
      (progress) => {
        if (progress.stage === 'model' && progress.total) {
          // Real bytes with a real total: a determinate bar and the actual
          // sizes, because "63%" of an unnamed quantity tells you nothing
          // about whether to go and make tea.
          sawBytes = true;
          const percent = (progress.loaded / progress.total) * 100;
          showLoader(t('det.phaseFetch'), {
            percent,
            detail: t('det.bytes', {
              done: formatBytes(progress.loaded),
              total: formatBytes(progress.total),
            }),
          });
          setStatus(t('det.downloading', { percent: Math.round(percent) }), 'busy');
          return;
        }

        // Everything after the bytes land: compiling the WebAssembly and
        // warming the session. Several seconds during which nothing is
        // fetched, which is exactly the stretch that used to look hung.
        showLoader(
          progress.stage === 'run' ? t('det.phaseRun') : t('det.phasePrepare'),
          { percent: null, note: t('det.phaseNote'), cancellable: progress.stage !== 'run' },
        );
      },
    );

    if (!sawBytes) setStatus(t('det.ready'), 'ok');

    const faces = reply.faces || [];
    // Replace previous automatic regions rather than stacking a second set on
    // top; hand-drawn ones are the user's and are left alone.
    state.regions = state.regions.filter((r) => r.source !== 'face');
    // Remembered beyond the regions, so the coverage check still knows a
    // face was there after its region is deleted or kept.
    state.faces = faces.map((f) => ({
      cx: f.x + f.w / 2, cy: f.y + f.h / 2, w: f.w, h: f.h, score: f.score,
    }));

    for (const face of faces) {
      const box = padFaceBox(face, state.width, state.height, 1 + store.get('pad'));
      state.regions.push({
        id: state.nextId++,
        ...store.faceRegion(box),
        angle: faceAngle(face),
        score: face.score,
      });
    }

    state.selected.clear();
    commit();
    renderAll();
    setStatus(
      faces.length ? t('det.found', { count: faces.length }) : t('det.none'),
      faces.length ? 'ok' : 'warn',
    );
  } catch (error) {
    setStatus(t('err.detectFailed', { message: error?.message ?? String(error) }), 'error');
  } finally {
    state.detecting = false;
    button.disabled = false;
    hideLoader();
    setBusy(false);
  }
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

async function exportImage() {
  if (!state.bitmap) return;
  if (!state.regions.length && !window.confirm(t('warn.noRegions'))) return;

  // F3: the check only this tool can make. A face the detector found and
  // nothing covers is the failure that matters, and it is invisible in a
  // preview once you have stopped looking at that corner of the picture.
  const coverage = faceCoverage();
  if (coverage.missing > 0) {
    const message = `${t('cover.missing', coverage)} ${t('cover.confirm')}`;
    if (!window.confirm(message)) return;
  }

  setBusy(true);
  try {
    setStatus(t('out.rendering'), 'busy');
    const reply = await ask({ type: 'render', regions: state.regions.map(stripForWorker), invert: store.get('invert'), settings: invertSettings() });

    // The worker checked that every region actually changed pixels. Saying so
    // out loud matters more than usual here: a file that looks redacted and
    // is not is the one failure this tool must never ship quietly.
    if (reply.ineffective?.length) {
      setStatus(t('err.ineffective', { count: reply.ineffective.length }), 'error');
      return;
    }

    const canvas = canvasForExport(reply);

    const format = store.get('exportFormat');
    const mime = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' }[format];
    const quality = format === 'png' ? undefined : store.get('exportQuality') / 100;

    const blob = await new Promise((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('encode failed'))), mime, quality);
    });

    download(blob, outputName(format));
    setStatus(t('out.saved', { size: formatBytes(blob.size) }), 'ok');
  } catch (error) {
    setStatus(t('err.exportFailed', { message: error?.message ?? String(error) }), 'error');
  } finally {
    setBusy(false);
  }
}

/** Only the fields the worker needs — ids and scores would just be noise. */
/**
 * The fields the worker needs to reproduce a region exactly.
 *
 * "Exactly" is the whole point: the preview is rendered on the main thread
 * and the file is rendered here, and the promise this tool makes is that they
 * are the same picture. Any field omitted from this list is a field the
 * export silently ignores.
 *
 * Two were missing and both were caught by the verification panel rather than
 * by a test. `points` and `radius` carry the geometry of a lasso, polygon or
 * brush stroke — without them the worker saw a shape named "polygon" with no
 * outline, computed a coverage of nothing, and **left the region completely
 * unredacted**. `feather` was dropped too, so an exported blur had a hard
 * edge where the preview showed a soft one.
 *
 * The id is deliberately still absent: the worker answers positionally and
 * has no use for it.
 */
const stripForWorker = (region) => ({
  box: region.box,
  style: region.style,
  shape: region.shape,
  strength: region.strength,
  color: region.color,
  feather: region.feather,
  points: region.points,
  radius: region.radius,
});

function outputName(format) {
  const base = (state.fileName || 'image').replace(/\.[^.]+$/, '');
  const ext = format === 'jpeg' ? 'jpg' : format;
  return `${base}-redacted.${ext}`;
}

function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  // Revoked on a later turn of the loop: revoking synchronously races the
  // browser's own read of the URL in some versions and yields an empty file.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

// ---------------------------------------------------------------------------
// Chrome
// ---------------------------------------------------------------------------

function setStatus(message, kind = '') {
  const node = $('#status');
  node.textContent = message;
  node.dataset.kind = kind;
}

function setBusy(busy) {
  state.busy = busy;
  document.body.classList.toggle('is-busy', busy);
  $('#export').disabled = busy || !state.bitmap;
  $('#detect').disabled = busy || !state.bitmap;
}

/** Re-apply the current style to everything, or only to the selection. */
function applyStyleChange(patch) {
  store.set(patch);
  const selected = state.regions.find((r) => r.id === selectedId());
  const targets = selected ? [selected] : state.regions;

  for (const region of targets) {
    const isFace = region.source === 'face';
    if (patch.strength !== undefined) region.strength = store.get('strength');
    if (patch.faceStyle && isFace) region.style = patch.faceStyle;
    if (patch.regionStyle && !isFace) region.style = patch.regionStyle;
    if (patch.faceShape && isFace) region.shape = patch.faceShape;
    if (patch.regionShape && !isFace) region.shape = patch.regionShape;
  }
  // Push the value back into the slider. A preset button changes the stored
  // strength, and without this the slider keeps showing the old position —
  // the control and the thing it controls disagreeing on screen.
  if (patch.strength !== undefined) {
    $('#strength').value = String(Math.round(store.get('strength') * 100));
  }
  renderAll();
  renderStrengthLabel();
}

/**
 * Say what the strength slider currently means in real units.
 *
 * "0.5" tells a reader nothing. "8 blocks" and "34 px" are checkable, and
 * they make the inverted mosaic scale — stronger means fewer, larger blocks —
 * visible instead of surprising.
 */
function renderStrengthLabel() {
  const strength = store.get('strength');
  const selected = state.regions.find((r) => r.id === selectedId());
  const style = selected ? selected.style : store.get('faceStyle');
  const node = $('#strength-label');

  if (style === 'pixelate') {
    node.textContent = t('redact.blocksLabel', { count: blocksAcross(strength) });
  } else if (style === 'blur') {
    const box = selected ? selected.box : { w: state.width || 400, h: state.height || 400 };
    node.textContent = t('redact.radiusLabel', { px: blurRadius(box.w, box.h, strength, Math.min(state.width, state.height) || 0) });
  } else {
    node.textContent = t('redact.noStrength');
  }
}

function renderFeatherLabel() {
  const selected = state.regions.find((r) => r.id === selectedId());
  const style = selected ? selected.style : store.get('regionStyle');
  const box = selected ? selected.box : { w: state.width || 400, h: state.height || 400 };

  // Softening only means anything for a blur. A bar and a fill want a hard
  // edge by definition, and pixelation's mask is quantised to its own block
  // grid so a fade has nothing to act on. Rather than leave a slider that
  // silently does nothing for three of the four styles, it says so and is
  // disabled — a dead control is read as a broken one.
  const adjustable = style === 'blur';
  $('#feather').disabled = !adjustable;
  $('#feather-label').textContent = adjustable
    ? t('redact.featherLabel', { px: featherPx(box.w, box.h, store.featherFor(style)) })
    : t('redact.noStrength');
}

/**
 * Warn when a lossy container is chosen and something irreversible is on the
 * image. JPEG and WebP re-compress the whole picture, and the ringing that
 * leaves around a hard edge is one of the documented ways a bar gets read
 * back. PNG is the answer; saying so is cheaper than explaining afterwards.
 */
const TOOL_HINTS = {
  rect: 'shape.hintRect',
  ellipse: 'shape.hintRect',
  lasso: 'shape.hintLasso',
  polygon: 'shape.hintPolygon',
  brush: 'shape.hintBrush',
};

function syncToolControls() {
  const tool = currentTool();
  $$('[data-tool]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.tool === tool)));
  $('#brush-row').hidden = tool !== 'brush';
  $('#brush-size').value = String(store.get('brushSize'));
  $('#brush-label').textContent = t('shape.brushLabel', { px: store.get('brushSize') });
  // The hint carries the cancel key only while something is half-drawn, so
  // it is advice at the moment it is actionable rather than standing noise.
  const hint = t(TOOL_HINTS[tool] ?? 'shape.hintRect');
  $('#tool-hint').textContent = pending ? `${hint} ${t('shape.cancel')}` : hint;
}

function renderFillColourRow() {
    const selected = state.regions.find((r) => r.id === selectedId());
    const style = selected ? selected.style : store.get('regionStyle');
    $('#fill-colour-row').hidden = style !== 'fill';
}

function renderFormatWarning() {
  const lossyFormat = store.get('exportFormat') !== 'png';
  const hasIrreversible = state.regions.some((r) => STYLE_SAFETY[r.style] === 'irreversible');
  $('#format-warning').hidden = !(lossyFormat && hasIrreversible);
}

/**
 * Cover the entire picture with one region.
 *
 * What most people mean by "blur a photo". Doing it by hand meant dragging a
 * box to the edges and trusting you got there; a region that stops a few
 * pixels short leaves a readable border, which on a redaction tool is the
 * kind of near-miss that matters.
 */
function redactWholeImage() {
  if (!state.bitmap) return;
  const box = { x: 0, y: 0, w: state.width, h: state.height };

  // Replace an existing whole-image region rather than stacking a second one:
  // blurring twice is not the same picture as blurring once.
  state.regions = state.regions.filter((r) => r.source !== 'whole');

  const region = {
    id: state.nextId++,
    ...store.manualRegion(box),
    shape: 'rect',
    source: 'whole',
  };
  // Behind anything already drawn, so a bar over an account number still sits
  // on top of a blurred page.
  state.regions.unshift(region);
  state.selected = new Set([region.id]);
  commit();
  renderAll();
}

/**
 * Toggle whether the selected regions are applied.
 *
 * The group-photo case: detect everyone, then mark your own face as kept.
 * Deleting the region instead would work once, but it loses the record that
 * a face is there — and the coverage check below exists precisely to notice
 * a face nobody covered.
 */
function toggleKeep() {
  const targets = state.regions.filter((region) => state.selected.has(region.id));
  if (!targets.length) return;
  const makeKept = targets.some((region) => !region.kept);
  for (const region of targets) region.kept = makeKept;
  commit();
  renderAll();
  setStatus(t(makeKept ? 'keep.kept' : 'keep.covered', { count: targets.length }), 'ok');
}

/**
 * How many detected faces a redaction actually covers.
 *
 * A face counts as covered when its centre falls inside some region that is
 * being applied. Kept faces are counted separately: they are a decision, not
 * an oversight, and warning about them would train people to ignore the
 * warning that matters.
 */
function faceCoverage() {
  const faces = state.faces ?? [];
  let covered = 0;
  let kept = 0;

  for (const face of faces) {
    const inKept = state.regions.some((region) => (
      region.kept && distanceToEdge(face.cx, face.cy, region) <= 0
    ));
    if (inKept) { kept += 1; continue; }
    const inLive = state.regions.some((region) => (
      !region.kept && distanceToEdge(face.cx, face.cy, region) <= 0
    ));
    if (inLive) covered += 1;
  }

  return { found: faces.length, covered, kept, missing: faces.length - covered - kept };
}

const BLUR_PRESETS = Object.freeze({ light: 0.18, strong: 0.5, max: 0.85 });

function applyBlurPreset(name) {
  const value = BLUR_PRESETS[name];
  if (value === undefined) return;
  applyStyleChange({ strength: value });
  syncPresetButtons();
}

/** Light up whichever preset the current strength corresponds to, if any. */
function syncPresetButtons() {
  const strength = store.get('strength');
  for (const button of $$('[data-preset]')) {
    const value = BLUR_PRESETS[button.dataset.preset];
    button.setAttribute('aria-pressed', String(Math.abs(value - strength) < 0.02));
  }
  // Presets describe blur; for the other styles the slider means something
  // else entirely, so the row steps aside rather than mislabelling it.
  const style = state.regions.find((r) => r.id === selectedId())?.style ?? store.get('regionStyle');
  $('#preset-row').hidden = style !== 'blur';
}

/** The style the background takes when the redaction is inverted. */
/**
 * The canvas the finished pixels are encoded from, downscaled if asked.
 *
 * Downscaling is the last step, after the redaction and its verification, so
 * what is checked is what is shrunk. It is not a fix for a weak redaction —
 * it cannot restore information the blur failed to destroy — but it does
 * discard the fine detail an attacker would work from.
 */
function canvasForExport(reply) {
  const full = document.createElement('canvas');
  full.width = reply.width;
  full.height = reply.height;
  full.getContext('2d').putImageData(
    new ImageData(new Uint8ClampedArray(reply.rgba), reply.width, reply.height), 0, 0,
  );

  const cap = store.get('resizeTo');
  const longest = Math.max(reply.width, reply.height);
  if (!cap || longest <= cap) return full;

  const k = cap / longest;
  const small = document.createElement('canvas');
  small.width = Math.max(1, Math.round(reply.width * k));
  small.height = Math.max(1, Math.round(reply.height * k));
  const ctx = small.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(full, 0, 0, small.width, small.height);
  return small;
}

function invertSettings() {
  const style = store.get('regionStyle');
  return {
    style,
    strength: store.get('strength'),
    color: hexToRgb(store.get('fillColour')),
    feather: store.featherFor(style),
  };
}

/**
 * Copy the selected regions, offset slightly so the copy is visible.
 *
 * Documents repeat the same field shape a dozen times — a payslip, a
 * statement — and redrawing an identical bar for each is where the
 * near-misses come from.
 */
function duplicateRegions() {
  const targets = state.regions.filter((region) => state.selected.has(region.id));
  if (!targets.length) return;
  const offset = Math.max(6, Math.round(Math.min(state.width, state.height) * 0.02));

  const copies = targets.map((region) => ({
    ...region,
    id: state.nextId++,
    box: clampBox({
      x: region.box.x + offset, y: region.box.y + offset, w: region.box.w, h: region.box.h,
    }, state.width, state.height),
    points: region.points
      ? region.points.map((p) => ({ x: p.x + offset, y: p.y + offset }))
      : undefined,
  }));

  state.regions.push(...copies);
  state.selected = new Set(copies.map((c) => c.id));
  commit();
  renderAll();
}

/**
 * Fit the selected region to the text block beneath it.
 *
 * A hand-drawn bar that clips a character leaves a partial stroke, and
 * partial strokes are what recognition reconstructs text from. Snapping uses
 * the same finder as the Detect tab, restricted to what overlaps the region.
 */
function snapToText() {
  const region = state.regions.find((r) => r.id === selectedId());
  if (!region || !state.previewSource) return;

  const found = findTextRegions(
    state.previewSource.data, state.previewW, state.previewH,
    { sensitivity: store.get('findSensitivity') },
  );
  if (!found.length) { setStatus(t('snap.none'), 'warn'); return; }

  const k = state.width / state.previewW;
  const overlapping = found
    .map((hit) => ({
      x: hit.box.x * k, y: hit.box.y * k, w: hit.box.w * k, h: hit.box.h * k,
    }))
    .filter((box) => (
      box.x < region.box.x + region.box.w && box.x + box.w > region.box.x
      && box.y < region.box.y + region.box.h && box.y + box.h > region.box.y
    ));

  if (!overlapping.length) { setStatus(t('snap.none'), 'warn'); return; }

  // The union of everything it overlaps, so a bar spanning two lines keeps
  // covering both rather than snapping to whichever it touched most.
  const x1 = Math.min(...overlapping.map((b) => b.x));
  const y1 = Math.min(...overlapping.map((b) => b.y));
  const x2 = Math.max(...overlapping.map((b) => b.x + b.w));
  const y2 = Math.max(...overlapping.map((b) => b.y + b.h));

  region.box = clampBox({ x: x1, y: y1, w: x2 - x1, h: y2 - y1 }, state.width, state.height);
  region.points = undefined;
  region.shape = 'rect';
  commit();
  renderAll();
  setStatus(t('snap.done'), 'ok');
}

/** Fill the destination picker from the platform table. */
function initPlatforms() {
  const select = $('#platform');
  for (const name of PLATFORM_ORDER) {
    const option = document.createElement('option');
    option.value = name;
    option.textContent = PLATFORM_LABELS[name];
    select.append(option);
  }
}

/**
 * Apply a destination's own limits.
 *
 * Only the format and the size: nothing here touches the redaction itself,
 * because what a platform does to a file has no bearing on whether the
 * redaction was adequate. A preset that also chose a blur strength would be
 * implying otherwise.
 */
function applyPlatform(name) {
  const preset = presetFor(name);
  if (!preset) return;

  store.set({ exportFormat: preset.format, resizeTo: preset.resizeTo });
  $('#format').value = preset.format;
  $('#resize').value = String(preset.resizeTo);
  $('#quality-row').hidden = preset.format === 'png';
  renderFormatWarning();

  setStatus(t(preset.resizeTo ? 'plat.applied' : 'plat.fullSize', {
    format: preset.format.toUpperCase(),
    size: preset.resizeTo,
    name: PLATFORM_LABELS[name],
  }), 'ok');
}

/** Live counts for the pre-publish list. */
function renderChecklist() {
  const coverage = faceCoverage();
  const faces = $('#list-faces');
  faces.hidden = coverage.found === 0;
  if (coverage.found) faces.textContent = t('list.faces', coverage);

  const items = state.metadata?.items?.length ?? 0;
  const meta = $('#list-meta');
  meta.hidden = items === 0;
  if (items) meta.textContent = t('list.meta', { count: items });
}

/**
 * Show what a lossy redaction left behind.
 *
 * Read from the PREVIEW buffer, which holds the redacted pixels — the same
 * ones the exported file would carry. Reading the original instead would
 * demonstrate nothing at all.
 */
function showAttack() {
  const region = state.regions.find((r) => r.id === selectedId())
    ?? state.regions.find((r) => STYLE_SAFETY[r.style] === 'lossy');

  if (!region || STYLE_SAFETY[region.style] !== 'lossy') {
    setStatus(t('attack.none'), 'warn');
    return;
  }

  const ctx = $('#preview').getContext('2d', { willReadFrequently: true });
  const shot = ctx.getImageData(0, 0, state.previewW, state.previewH);
  const view = recoverableView(shot.data, state.previewW, state.previewH, toPreviewRegion(region));
  if (!view) { setStatus(t('attack.none'), 'warn'); return; }

  const canvas = $('#attack-canvas');
  canvas.width = view.w;
  canvas.height = view.h;
  canvas.getContext('2d').putImageData(new ImageData(view.data, view.w, view.h), 0, 0);
  $('#attack-note').textContent = t(view.kind === 'pixelate' ? 'attack.pixelate' : 'attack.blur');
  $('#attack-panel').hidden = false;
}

function selectAll() {
  state.selected = new Set(state.regions.map((r) => r.id));
  renderAll();
}

/**
 * Give every region the current style.
 *
 * The single most useful bulk action here: detection applies one style to
 * every face it found, and the usual next thought is "actually, all of these
 * should be bars".
 */
function applyToAll() {
  if (!state.regions.length) return;
  const style = store.get('regionStyle');
  for (const region of state.regions) {
    region.style = style;
    region.feather = store.featherFor(style);
    region.strength = store.get('strength');
  }
  commit();
  renderAll();
}

/** Re-pad every region from the current pad setting, from its own origin. */
function applyPad() {
  const pad = store.get('pad');
  for (const region of state.regions) {
    const base = region.baseBox || region.box;
    region.baseBox = { ...base };
    region.box = pad === 0 ? { ...base } : padBox(base, state.width, state.height, pad);
  }
  renderAll();
}

/**
 * Suggest text-like regions.
 *
 * Suggestions, never applications: they land selected and unconfirmed so the
 * next thing the user does is look at them. Applying them silently would be
 * the one behaviour this tool has spent its whole design avoiding.
 */
function findText() {
  if (!state.previewSource) return;
  setBusy(true);
  try {
    const found = findTextRegions(
      state.previewSource.data, state.previewW, state.previewH,
      { sensitivity: store.get('findSensitivity') },
    );

    if (!found.length) {
      setStatus(t('find.none'), 'warn');
      return;
    }

    // The finder worked on the preview buffer, so its boxes are in preview
    // space and have to come back up to image space before they are stored.
    const k = state.width / state.previewW;
    const added = [];
    for (const hit of found) {
      const box = clampBox({
        x: hit.box.x * k, y: hit.box.y * k, w: hit.box.w * k, h: hit.box.h * k,
      }, state.width, state.height);
      if (box.w < MIN_BOX_PX || box.h < MIN_BOX_PX) continue;
      const region = { id: state.nextId++, ...store.manualRegion(box), source: 'found' };
      state.regions.push(region);
      added.push(region.id);
    }

    state.selected = new Set(added);
    commit();
    renderAll();
    setStatus(t('find.review'), 'warn');
  } finally {
    setBusy(false);
  }
}

/**
 * Verify the finished pixels rather than trusting that the operation ran.
 *
 * Renders at full resolution in the worker exactly as the export does, then
 * measures what is left inside each region. For a bar or a fill the claim is
 * checkable and is checked: one colour, fully opaque.
 */
async function runProof() {
  if (!state.bitmap || !state.regions.length) return;
  setBusy(true);
  const list = $('#proof-list');
  list.replaceChildren();

  try {
    setStatus(t('out.rendering'), 'busy');
    const reply = await ask({ type: 'render', regions: state.regions.map(stripForWorker), invert: store.get('invert'), settings: invertSettings() });
    const after = new Uint8ClampedArray(reply.rgba);
    const before = await sourcePixels();

    let allSolid = true;
    state.regions.forEach((region, index) => {
      const report = inspectRegion(before, after, state.width, state.height, region);
      const irreversible = STYLE_SAFETY[region.style] === 'irreversible';
      const li = document.createElement('li');

      if (irreversible && report.minAlpha < 255) {
        li.className = 'proof-row is-bad';
        li.textContent = t('proof.translucent', { n: index + 1 });
        allSolid = false;
      } else if (irreversible && report.colours === 1) {
        li.className = 'proof-row is-solid';
        li.textContent = t('proof.solid', { n: index + 1 });
      } else {
        li.className = 'proof-row is-lossy';
        li.textContent = t('proof.lossy', { n: index + 1, colours: report.colours });
        allSolid = false;
      }
      list.append(li);
    });

    setStatus(allSolid ? t('proof.allSolid') : t('find.review'), allSolid ? 'ok' : 'warn');
  } catch (error) {
    setStatus(t('err.exportFailed', { message: error?.message ?? String(error) }), 'error');
  } finally {
    setBusy(false);
  }
}

/** The untouched full-resolution pixels, for the proof to compare against. */
async function sourcePixels() {
  const canvas = document.createElement('canvas');
  canvas.width = state.width;
  canvas.height = state.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(state.bitmap, 0, 0);
  return ctx.getImageData(0, 0, state.width, state.height).data;
}

/** Detect faces across every image in the batch, one at a time. */
async function detectAll() {
  for (let i = 0; i < state.images.length; i += 1) {
    setStatus(t('batch.working', { done: i + 1, total: state.images.length }), 'busy');
    await showImage(i);
    await detect();
  }
}

/**
 * Render every image in the batch and save them as one archive.
 *
 * Sequential rather than parallel: each render holds a full-resolution RGBA
 * buffer, and a hundred of those at once is how a tab runs out of memory
 * halfway through and loses the lot.
 */
async function downloadZip() {
  if (!state.images.length) return;
  setBusy(true);
  const format = store.get('exportFormat');
  const mime = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' }[format];
  const quality = format === 'png' ? undefined : store.get('exportQuality') / 100;

  try {
    persistCurrentImage();
    const entries = [];
    let bare = 0;

    for (let i = 0; i < state.images.length; i += 1) {
      setStatus(t('batch.working', { done: i + 1, total: state.images.length }), 'busy');
      await showImage(i);
      if (!state.regions.length) bare += 1;

      const reply = await ask({ type: 'render', regions: state.regions.map(stripForWorker), invert: store.get('invert'), settings: invertSettings() });
      if (reply.ineffective?.length) {
        setStatus(t('err.ineffective', { count: reply.ineffective.length }), 'error');
        return;
      }

      const canvas = canvasForExport(reply);
      const blob = await new Promise((resolve, reject) => {
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('encode failed'))), mime, quality);
      });

      entries.push({
        name: outputName(format),
        bytes: new Uint8Array(await blob.arrayBuffer()),
      });
    }

    const zip = makeZip(entries);
    const blob = new Blob([zip], { type: 'application/zip' });
    download(blob, `redacted-${entries.length}.zip`);
    setStatus(
      `${t('batch.zipped', { count: entries.length, size: formatBytes(blob.size) })}${bare ? ` ${t('batch.skipped', { count: bare })}` : ''}`,
      'ok',
    );
  } catch (error) {
    setStatus(t('err.exportFailed', { message: error?.message ?? String(error) }), 'error');
  } finally {
    setBusy(false);
  }
}

function showTab(name) {
  $$('.tab').forEach((tab) => {
    const on = tab.dataset.tab === name;
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = on ? 0 : -1;
  });
  $$('[data-panel]').forEach((panel) => { panel.hidden = panel.dataset.panel !== name; });
}

function initControls() {
  $('#file').addEventListener('change', (event) => {
    // Every file, not just the first: the input is `multiple`, and dropping
    // forty photos then being handed one back is the kind of silent loss this
    // project tries not to ship.
    for (const file of event.target.files || []) loadFile(file);
    event.target.value = '';           // so the same file can be picked twice
  });

  const zone = $('#dropzone');
  for (const type of ['dragenter', 'dragover']) {
    zone.addEventListener(type, (event) => {
      event.preventDefault();
      zone.classList.add('is-over');
    });
  }
  for (const type of ['dragleave', 'drop']) {
    zone.addEventListener(type, (event) => {
      event.preventDefault();
      zone.classList.remove('is-over');
    });
  }
  zone.addEventListener('drop', (event) => {
    for (const file of event.dataTransfer?.files || []) loadFile(file);
  });

  // Paste is how screenshots arrive, which is half of what this tool is for.
  window.addEventListener('paste', (event) => {
    const item = [...(event.clipboardData?.items || [])].find((i) => i.type.startsWith('image/'));
    const file = item?.getAsFile();
    if (file) loadFile(file);
  });

  $('#detect').addEventListener('click', detect);
  $('#export').addEventListener('click', exportImage);

  $('#clear').addEventListener('click', () => {
    state.regions = [];
    state.selected.clear();
    commit();
    renderAll();
  });

  $$('[data-style]').forEach((button) => {
    button.addEventListener('click', () => {
      const style = button.dataset.style;
      const selected = state.regions.find((r) => r.id === selectedId());
      const key = selected ? (selected.source === 'face' ? 'faceStyle' : 'regionStyle') : 'faceStyle';
      applyStyleChange({ [key]: style, regionStyle: style });
      $$('[data-style]').forEach((b) => b.setAttribute('aria-pressed', String(b === button)));
    });
  });

  $('#strength').addEventListener('input', (event) => {
    applyStyleChange({ strength: Number(event.target.value) / 100 });
  });

  $('#threshold').addEventListener('input', (event) => {
    store.set({ scoreThreshold: Number(event.target.value) / 100 });
    $('#threshold-label').textContent = t('det.thresholdLabel', {
      value: store.get('scoreThreshold').toFixed(2),
    });
  });

  $('#format').addEventListener('change', (event) => {
    store.set({ exportFormat: event.target.value });
    $('#quality-row').hidden = store.get('exportFormat') === 'png';
    renderFormatWarning();
  });

  $('#quality').addEventListener('input', (event) => {
    store.set({ exportQuality: Number(event.target.value) });
    $('#quality-label').textContent = String(store.get('exportQuality'));
  });

  // ---- toolbar ----------------------------------------------------------
  $('#undo').addEventListener('click', () => restore(history.undo()));
  $('#redo').addEventListener('click', () => restore(history.redo()));
  $('#zoom-in').addEventListener('click', () => zoomByStep(1.25));
  $('#zoom-out').addEventListener('click', () => zoomByStep(1 / 1.25));
  $('#zoom-fit').addEventListener('click', fitView);
  $('#close-image').addEventListener('click', closeEditor);

  // ---- palette ----------------------------------------------------------
  $$('.tab').forEach((tab) => {
    tab.addEventListener('click', () => showTab(tab.dataset.tab));
  });

  $$('[data-tool]').forEach((button) => {
    button.addEventListener('click', () => {
      // Switching tool mid-shape abandons it rather than reinterpreting the
      // points under a different tool's rules, which would produce a shape
      // the user never drew.
      cancelPending();
      store.set({ tool: button.dataset.tool });
      syncToolControls();
      renderAll();
    });
  });

  $('#brush-size').addEventListener('input', (event) => {
    store.set({ brushSize: Number(event.target.value) });
    $('#brush-label').textContent = t('shape.brushLabel', { px: store.get('brushSize') });
    if (pending && pending.tool === 'brush') renderOverlay();
  });

  $('#whole-image').addEventListener('click', redactWholeImage);

  $('#compare-toggle').addEventListener('click', () => {
    state.compare.on = !state.compare.on;
    $('#compare-toggle').setAttribute('aria-pressed', String(state.compare.on));
    setStatus(state.compare.on ? `${t('compare.on')} ${t('compare.hint')}` : '', state.compare.on ? 'busy' : '');
    renderAll();
  });

  // Dragging anywhere on the stage moves the divider while comparing.
  $('#stage').addEventListener('pointerdown', (event) => {
    if (!state.compare.on || !state.bitmap) return;
    event.preventDefault();
    $('#stage').setPointerCapture(event.pointerId);
    compareDrag = true;
    moveDivider(event.clientX);
  });
  $('#stage').addEventListener('pointermove', (event) => {
    if (compareDrag) moveDivider(event.clientX);
  });
  for (const type of ['pointerup', 'pointercancel']) {
    $('#stage').addEventListener(type, (event) => {
      if (!compareDrag) return;
      compareDrag = false;
      try { $('#stage').releasePointerCapture(event.pointerId); } catch { /* already gone */ }
    });
  }

  $('#keep-face').addEventListener('click', toggleKeep);
  $('#attack').addEventListener('click', showAttack);
  $('#attack-close').addEventListener('click', () => { $('#attack-panel').hidden = true; });
  $('#attack-panel').addEventListener('click', (event) => {
    if (event.target === $('#attack-panel')) $('#attack-panel').hidden = true;
  });

  $('#duplicate').addEventListener('click', duplicateRegions);
  $('#platform').addEventListener('change', (event) => {
    if (event.target.value) applyPlatform(event.target.value);
  });
  $('#snap-text').addEventListener('click', snapToText);

  $('#invert').addEventListener('change', (event) => {
    store.set({ invert: event.target.checked });
    $('#invert-warn').hidden = !store.get('invert');
    renderAll();
  });

  $('#resize').addEventListener('change', (event) => {
    store.set({ resizeTo: Number(event.target.value) });
  });

  $$('[data-preset]').forEach((button) => {
    button.addEventListener('click', () => applyBlurPreset(button.dataset.preset));
  });

  $('#auto-blur').addEventListener('change', (event) => {
    store.set({ autoBlur: event.target.checked });
  });

  $('#select-all').addEventListener('click', selectAll);
  $('#apply-all').addEventListener('click', applyToAll);
  $('#find-text').addEventListener('click', findText);
  $('#proof').addEventListener('click', runProof);
  $('#batch-detect').addEventListener('click', detectAll);
  $('#batch-zip').addEventListener('click', downloadZip);

  $('#feather').addEventListener('input', (event) => {
    const frac = (Number(event.target.value) / 100) * (MAX_FEATHER_FRAC / 0.35);
    store.set({ feather: Math.min(MAX_FEATHER_FRAC, frac) });
    renderFeatherLabel();
    applyStyleChange({});
  });

  $('#pad').addEventListener('input', (event) => {
    store.set({ pad: Number(event.target.value) / 100 });
    $('#pad-label').textContent = t('redact.padLabel', { percent: Math.round(store.get('pad') * 100) });
    applyPad();
  });

  $('#fill-colour').addEventListener('input', (event) => {
    store.set({ fillColour: event.target.value });
    const rgb = hexToRgb(store.get('fillColour'));
    // Recolour the regions the change is meant to affect: the selection if
    // there is one, otherwise every fill region on the image. Recolouring
    // nothing and only changing the default is the version that looks broken.
    const targets = state.selected.size
      ? state.regions.filter((r) => state.selected.has(r.id))
      : state.regions.filter((r) => r.style === 'fill');
    for (const region of targets) region.color = rgb;
    if (targets.length) commit();
    renderAll();
  });

  $('#find-sensitivity').addEventListener('input', (event) => {
    store.set({ findSensitivity: Number(event.target.value) / 100 });
    $('#find-sensitivity-label').textContent = store.get('findSensitivity').toFixed(2);
  });

  $('#loader-cancel').addEventListener('click', () => {
    // Tearing the worker down is the only honest cancel: the fetch lives
    // inside it, and leaving it running while saying "cancelled" would be a
    // lie of exactly the kind this tool is built to avoid.
    state.worker?.terminate();
    state.worker = null;
    state.detecting = false;
    hideLoader();
    setBusy(false);
    setStatus(t('det.cancelled'), 'warn');
  });

  // ---- canvas -----------------------------------------------------------
  const overlay = $('#overlay');
  overlay.addEventListener('pointerdown', onPointerDown);
  overlay.addEventListener('pointermove', onPointerMove);
  // A polygon is built between clicks, so the line from the last vertex to
  // the pointer has to follow a pointer that is not pressing anything.
  overlay.addEventListener('pointermove', (event) => {
    if (!pending || pending.tool !== 'polygon') return;
    pending.cursor = toImage(event.clientX, event.clientY);
    renderOverlay();
  });
  overlay.addEventListener('pointerup', onPointerUp);
  overlay.addEventListener('pointercancel', onPointerUp);

  // Ctrl/Cmd + wheel zooms about the cursor; a plain wheel is left alone so
  // the PAGE scrolls. Taking every wheel event meant that scrolling with the
  // pointer anywhere over the canvas resized the image instead of moving the
  // page — which reads as the picture randomly jumping when you did not ask
  // it to. Ctrl+wheel is the convention every map and editor already uses,
  // and it is also what a trackpad pinch sends.
  $('#stage').addEventListener('wheel', (event) => {
    if (!state.bitmap) return;
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    const stage = $('#stage').getBoundingClientRect();
    zoomAt(
      state.view.scale * (event.deltaY < 0 ? 1.12 : 1 / 1.12),
      event.clientX - stage.left,
      event.clientY - stage.top,
    );
  }, { passive: false });

  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', (event) => {
    if (event.code === 'Space') spaceHeld = false;
    if (event.key === 'Shift') rotateSnap = false;
  });
  // Losing the window with space down would otherwise leave the canvas stuck
  // in pan mode with no key event coming to clear it.
  window.addEventListener('blur', () => { spaceHeld = false; });

  // The preview buffer is fixed, but the outlines are drawn in buffer space
  // and their on-screen thickness depends on the layout width.
  window.addEventListener('resize', () => {
    if (state.bitmap) renderOverlay();
  });
}

function syncControlsFromStore() {
  $('#strength').value = String(Math.round(store.get('strength') * 100));
  $('#threshold').value = String(Math.round(store.get('scoreThreshold') * 100));
  $('#threshold-label').textContent = t('det.thresholdLabel', {
    value: store.get('scoreThreshold').toFixed(2),
  });
  $('#format').value = store.get('exportFormat');
  $('#quality').value = String(store.get('exportQuality'));
  $('#quality-label').textContent = String(store.get('exportQuality'));
  $('#quality-row').hidden = store.get('exportFormat') === 'png';

  $('#feather').value = String(Math.round((store.get('feather') === null ? 0 : store.get('feather')) * 100));
  $('#pad').value = String(Math.round(store.get('pad') * 100));
  $('#pad-label').textContent = t('redact.padLabel', { percent: Math.round(store.get('pad') * 100) });
  $('#fill-colour').value = store.get('fillColour');
  $('#auto-blur').checked = store.get('autoBlur');
  $('#invert').checked = store.get('invert');
  $('#invert-warn').hidden = !store.get('invert');
  $('#resize').value = String(store.get('resizeTo'));
  syncToolControls();
  $('#find-sensitivity').value = String(Math.round(store.get('findSensitivity') * 100));
  $('#find-sensitivity-label').textContent = store.get('findSensitivity').toFixed(2);

  const active = store.get('faceStyle');
  $$('[data-style]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.style === active)));
  renderStrengthLabel();
}

function init() {
  initChrome();
  initPlatforms();
  initControls();
  syncControlsFromStore();
  setBusy(false);

  applyPreset();
}

/**
 * Deep links from the landing pages.
 *
 * A page that spends its whole length recommending the black bar links here
 * as `../#bar:0.5`, so the editor opens in that style and the advice and the
 * tool cannot disagree. Validated rather than trusted: the hash is
 * user-editable, and `store.set` would silently reject an unknown style
 * anyway, but reading a junk value into the UI state is worth refusing
 * outright.
 */
function applyPreset() {
  const hash = decodeURIComponent(window.location.hash.replace(/^#/, ''));
  if (!hash) return;

  const [style, strength] = hash.split(':');
  const patch = {};
  if (STYLE_SAFETY[style]) {
    patch.faceStyle = style;
    patch.regionStyle = style;
  }
  const value = Number(strength);
  if (Number.isFinite(value) && value >= 0 && value <= 1) patch.strength = value;

  if (Object.keys(patch).length) {
    store.set(patch);
    syncControlsFromStore();
  }
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
