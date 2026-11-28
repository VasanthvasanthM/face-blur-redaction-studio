/**
 * Device-local settings.
 *
 * Images are deliberately *not* stored, and neither are the regions drawn on
 * them. Pixels would blow the roughly 5 MB `localStorage` quota on the first
 * photo; the boxes would be worse than useless, because a saved record of
 * "the area of this picture that had to be hidden" is itself sensitive, and
 * keeping it on disk after the tab closes would contradict the one promise
 * this tool makes. Only the knobs are remembered.
 *
 * Every field is validated on read: a corrupted, stale or hand-edited record
 * can only degrade to defaults, never poison the UI.
 */

import { STYLES, SHAPES, DEFAULT_STYLE, DEFAULT_FEATHER, MAX_FEATHER_FRAC } from './redact.js';

/**
 * The storage key.
 *
 * `theme.js` reads this same key synchronously in `<head>`, before the module
 * graph exists, to avoid a white flash for dark-mode visitors. The two are
 * coupled by this string and nothing else — and a mismatch is silent, because
 * reading a key that was never written is simply `null` and the stored theme
 * just never restores. `npm run check` extracts the literal from both files
 * and asserts they are identical.
 */
const STORAGE_KEY = 'fbrs.state.v1';
const SCHEMA_VERSION = 1;
const WRITE_DEBOUNCE_MS = 400;

export const EXPORT_FORMATS = Object.freeze(['png', 'jpeg', 'webp']);

/** The drawing tools, and the shape each one produces. */
export const TOOLS = Object.freeze(['rect', 'ellipse', 'lasso', 'polygon', 'brush']);

export const SHAPE_FOR_TOOL = Object.freeze({
  rect: 'rect',
  ellipse: 'ellipse',
  lasso: 'polygon',
  polygon: 'polygon',
  brush: 'stroke',
});

export const DEFAULTS = Object.freeze({
  schema: SCHEMA_VERSION,
  theme: 'system', // 'system' | 'light' | 'dark'
  lang: '', // '' = follow the URL subfolder

  /** Style applied to automatically detected faces. */
  faceStyle: DEFAULT_STYLE.face,
  /** Style applied to a box the user draws by hand. */
  regionStyle: DEFAULT_STYLE.region,

  faceShape: 'ellipse',
  regionShape: 'rect',

  /**
   * The drawing tool, which is not the same thing as the shape.
   *
   * 'lasso' and 'polygon' both produce a 'polygon' region — one by dragging a
   * freehand outline, one by clicking corners — and 'brush' produces a
   * 'stroke'. Keeping the tool separate from the shape it yields is what lets
   * the two polygon tools feel completely different while the engine below
   * sees one kind of geometry.
   */
  tool: 'rect',

  /** Brush radius in image pixels. */
  brushSize: 24,

  /** 0..1, fed to `blurRadius` and `blocksAcross`. */
  strength: 0.5,

  /**
   * Edge softness, as a fraction of the shorter side. `null` means "follow
   * the style default", which is what makes a bar hard and a blur soft
   * without the user having to know that is the right answer.
   */
  feather: null,

  /** Extra margin on every region, as a fraction of its own size. */
  pad: 0,

  /** Redact everything EXCEPT the regions. */
  invert: false,

  /** Longest edge on save, or 0 for full size. */
  resizeTo: 0,

  /** Run face detection the moment a photo is opened. */
  autoBlur: false,

  /** Text-finder sensitivity, 0.5..2.5. */
  findSensitivity: 1,

  /**
   * The colour a "solid fill" region is filled with, as #rrggbb.
   *
   * Exposed because the right answer is contextual rather than aesthetic: a
   * black bar on a white form reads as a redaction, while white reads as a
   * blank the reader is meant to fill in. Both destroy the pixels equally —
   * the choice is about what the result communicates, not about safety.
   */
  fillColour: '#000000',

  /**
   * Detector confidence floor.
   *
   * Exposed rather than fixed because the right value is genuinely
   * subject-dependent: a group photo wants it lowered to reach the back row,
   * a scanned document wants it raised so that a face printed *on* the page
   * is not mistaken for a person who needs protecting.
   */
  scoreThreshold: 0.6,

  /** Export */
  exportFormat: 'png',
  exportQuality: 92, // JPEG and WebP only; PNG is lossless

  /**
   * Whether the visitor has accepted the detector download.
   *
   * Remembered so the consent prompt appears once rather than on every visit.
   * The weights themselves live in the Cache API, not here.
   */
  detectorAccepted: false,

  /** Whether the metadata report panel starts expanded. */
  showMetadata: true,
});

/** '#rrggbb' -> [r, g, b], which is what redact.js takes. */
export function hexToRgb(hex) {
  const m = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/.exec(String(hex));
  return m ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)] : [0, 0, 0];
}

const isFinite01 = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;

/**
 * Coerce an arbitrary parsed record into a valid state.
 *
 * Written as an allowlist over `DEFAULTS` rather than a merge, so a key that
 * is not recognised cannot survive a schema change and reappear as live
 * state later.
 */
function normalize(raw) {
  const next = { ...DEFAULTS };
  if (!raw || typeof raw !== 'object') return next;

  if (['system', 'light', 'dark'].includes(raw.theme)) next.theme = raw.theme;
  if (typeof raw.lang === 'string' && /^[a-z]{2}$/.test(raw.lang)) next.lang = raw.lang;

  if (STYLES.includes(raw.faceStyle)) next.faceStyle = raw.faceStyle;
  if (STYLES.includes(raw.regionStyle)) next.regionStyle = raw.regionStyle;
  if (TOOLS.includes(raw.tool)) next.tool = raw.tool;
  if (typeof raw.brushSize === 'number' && raw.brushSize >= 4 && raw.brushSize <= 120) {
    next.brushSize = Math.round(raw.brushSize);
  }
  if (SHAPES.includes(raw.faceShape)) next.faceShape = raw.faceShape;
  if (SHAPES.includes(raw.regionShape)) next.regionShape = raw.regionShape;

  if (isFinite01(raw.strength)) next.strength = raw.strength;
  // null is meaningful here — it is "follow the style", not "unset".
  if (raw.feather === null) next.feather = null;
  else if (typeof raw.feather === 'number' && raw.feather >= 0 && raw.feather <= MAX_FEATHER_FRAC) next.feather = raw.feather;
  if (typeof raw.pad === 'number' && raw.pad >= 0 && raw.pad <= 0.6) next.pad = raw.pad;
  if (typeof raw.findSensitivity === 'number' && raw.findSensitivity >= 0.5 && raw.findSensitivity <= 2.5) next.findSensitivity = raw.findSensitivity;
  if (typeof raw.fillColour === 'string' && /^#[0-9a-fA-F]{6}$/.test(raw.fillColour)) next.fillColour = raw.fillColour;
  // Not 0..1: a threshold of zero would return thousands of boxes and a
  // threshold of one would return none, and neither is a state worth
  // restoring someone into.
  if (typeof raw.scoreThreshold === 'number' && raw.scoreThreshold >= 0.2 && raw.scoreThreshold <= 0.95) {
    next.scoreThreshold = raw.scoreThreshold;
  }

  if (EXPORT_FORMATS.includes(raw.exportFormat)) next.exportFormat = raw.exportFormat;
  if (typeof raw.exportQuality === 'number' && raw.exportQuality >= 40 && raw.exportQuality <= 100) {
    next.exportQuality = Math.round(raw.exportQuality);
  }

  if (typeof raw.invert === 'boolean') next.invert = raw.invert;
  if ([0, 720, 1080, 1600, 2048].includes(raw.resizeTo)) next.resizeTo = raw.resizeTo;
  if (typeof raw.autoBlur === 'boolean') next.autoBlur = raw.autoBlur;
  if (typeof raw.detectorAccepted === 'boolean') next.detectorAccepted = raw.detectorAccepted;
  if (typeof raw.showMetadata === 'boolean') next.showMetadata = raw.showMetadata;

  return next;
}

/**
 * The backing store, or null.
 *
 * Probed rather than assumed: in a private window, or with site data blocked,
 * `localStorage` exists as a property but throws on access. A tool whose
 * whole audience is privacy-minded will meet that configuration often, so it
 * has to degrade to in-memory settings rather than fail to start.
 */
function probeBackend() {
  try {
    const probe = '__fbrs_probe__';
    window.localStorage.setItem(probe, '1');
    window.localStorage.removeItem(probe);
    return window.localStorage;
  } catch {
    return null;
  }
}

class Store {
  constructor() {
    this.backend = typeof window === 'undefined' ? null : probeBackend();
    this.state = normalize(this.read());
    this.listeners = new Set();
    this.timer = null;
  }

  read() {
    if (!this.backend) return null;
    let raw;
    try {
      raw = this.backend.getItem(STORAGE_KEY);
    } catch {
      return null;
    }
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  get(key) {
    return this.state[key];
  }

  snapshot() {
    return { ...this.state };
  }

  /**
   * The feather to give a new region of this style.
   *
   * `null` in the stored state means "whatever this style should have",
   * which keeps a black bar hard-edged and a blur soft without the user
   * having to discover that those are different answers. Once they move the
   * slider the stored number wins for every style, because at that point
   * they have expressed a preference and overriding it would be rude.
   */
  featherFor(style) {
    return this.state.feather === null ? (DEFAULT_FEATHER[style] ?? 0) : this.state.feather;
  }

  /** The subset `redact.js` needs for a face region. */
  faceRegion(box) {
    return {
      box,
      style: this.state.faceStyle,
      shape: this.state.faceShape,
      strength: this.state.strength,
      feather: this.featherFor(this.state.faceStyle),
      color: hexToRgb(this.state.fillColour),
      source: 'face',
    };
  }

  /** The subset `redact.js` needs for a hand-drawn region. */
  manualRegion(box) {
    return {
      box,
      style: this.state.regionStyle,
      shape: this.state.regionShape,
      strength: this.state.strength,
      feather: this.featherFor(this.state.regionStyle),
      color: hexToRgb(this.state.fillColour),
      source: 'manual',
    };
  }

  set(patch) {
    const merged = normalize({ ...this.state, ...patch });
    const changed = Object.keys(merged).some((key) => merged[key] !== this.state[key]);
    if (!changed) return;
    this.state = merged;
    for (const fn of this.listeners) fn(this.state);
    this.schedule();
  }

  resetSettings() {
    const { theme, lang, detectorAccepted } = this.state;
    this.state = normalize({ ...DEFAULTS, theme, lang, detectorAccepted });
    for (const fn of this.listeners) fn(this.state);
    this.schedule();
  }

  reset() {
    this.state = { ...DEFAULTS };
    for (const fn of this.listeners) fn(this.state);
    try {
      this.backend?.removeItem(STORAGE_KEY);
    } catch {
      /* Nothing to clear. */
    }
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Coalesce the writes a dragged slider would otherwise produce. */
  schedule() {
    if (!this.backend) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), WRITE_DEBOUNCE_MS);
  }

  flush() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.backend) return;
    try {
      this.backend.setItem(STORAGE_KEY, JSON.stringify(this.state));
    } catch {
      /* Quota or a blocked store: settings stay in memory for this session. */
    }
  }

  /**
   * True when settings survive a reload, so the UI can say so honestly.
   *
   * Named to match what `chrome.js` reads. A getter whose name drifts from
   * its single caller fails the way everything else in this file's
   * neighbourhood fails — silently, as `undefined`, rendering the "not
   * saved" branch to every visitor whose storage works perfectly well.
   */
  get persistent() {
    return Boolean(this.backend);
  }
}

export const store = new Store();
export { STORAGE_KEY };
