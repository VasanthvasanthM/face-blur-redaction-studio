/**
 * Reading the metadata a photo is carrying, so the page can say what it found.
 *
 * ## Why this reads rather than only strips
 *
 * Stripping metadata is almost free: drawing an image to a canvas and
 * re-encoding produces a file with none of it, because the canvas holds
 * pixels and nothing else. If removal were the whole job this file would not
 * exist.
 *
 * The job is *telling the person what was in there*. "Metadata removed" is a
 * claim they have to take on faith. "This photo contains the coordinates
 * 51.5074, -0.1278, taken 14 March 2023 on an iPhone 13 Pro" is a fact they
 * can check, and it is the one that makes someone understand why the feature
 * matters. So the parser exists to produce the report.
 *
 * ## Scope
 *
 * Deliberately small. This reads the tags that carry a privacy consequence —
 * where, when, on what, by whom — and the orientation tag, which is read for
 * a correctness reason rather than a privacy one (see `orientationTransform`).
 * It is not a general EXIF library and does not try to be: every additional
 * tag is more parsing surface against untrusted bytes for no gain to the
 * person reading the report.
 *
 * All offsets are bounds-checked against the buffer. The input is a file the
 * user picked, which is as untrusted as any other input.
 */

/** Tags worth reporting, by IFD and id. */
const TIFF_TAGS = Object.freeze({
  0x010f: 'make',
  0x0110: 'model',
  0x0112: 'orientation',
  0x0131: 'software',
  0x0132: 'dateTime',
  0x013b: 'artist',
  0x8298: 'copyright',
  0x8769: 'exifIfd',
  0x8825: 'gpsIfd',
});

const EXIF_TAGS = Object.freeze({
  0x9003: 'dateTimeOriginal',
  0x9004: 'dateTimeDigitized',
  0xa430: 'ownerName',
  0xa431: 'serialNumber',
  0xc62f: 'bodySerialNumber',
  0x927c: 'makerNote',
  0x9286: 'userComment',
  0xa420: 'imageUniqueId',
});

const GPS_TAGS = Object.freeze({
  0x0000: 'gpsVersion',
  0x0001: 'latRef',
  0x0002: 'lat',
  0x0003: 'lonRef',
  0x0004: 'lon',
  0x0005: 'altRef',
  0x0006: 'alt',
  0x0007: 'gpsTime',
  0x0012: 'datum',
  0x001d: 'gpsDate',
});

/** Bytes per TIFF component type, indexed by type id. 0 = unsupported. */
const TYPE_SIZE = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8];

class Reader {
  constructor(bytes, little) {
    this.b = bytes;
    this.little = little;
  }

  u8(o) {
    if (o < 0 || o >= this.b.length) throw new RangeError('exif: read past end');
    return this.b[o];
  }

  u16(o) {
    if (o < 0 || o + 1 >= this.b.length) throw new RangeError('exif: read past end');
    return this.little ? this.b[o] | (this.b[o + 1] << 8) : (this.b[o] << 8) | this.b[o + 1];
  }

  u32(o) {
    if (o < 0 || o + 3 >= this.b.length) throw new RangeError('exif: read past end');
    return (this.little
      ? this.b[o] | (this.b[o + 1] << 8) | (this.b[o + 2] << 16) | (this.b[o + 3] << 24)
      : (this.b[o] << 24) | (this.b[o + 1] << 16) | (this.b[o + 2] << 8) | this.b[o + 3]) >>> 0;
  }

  ascii(o, n) {
    if (o < 0 || o + n > this.b.length) throw new RangeError('exif: read past end');
    let s = '';
    for (let i = 0; i < n; i += 1) {
      const c = this.b[o + i];
      if (c === 0) break;              // NUL terminates, per the spec
      if (c >= 32 && c < 127) s += String.fromCharCode(c);
    }
    return s.trim();
  }
}

/** One rational: numerator / denominator, guarding the zero denominator. */
function rational(r, o) {
  const n = r.u32(o);
  const d = r.u32(o + 4);
  return d === 0 ? 0 : n / d;
}

/**
 * Read one IFD's entries into `out`, using the supplied tag map.
 *
 * `tiffStart` is the origin all value offsets are relative to — in TIFF, not
 * the file. Getting that wrong is the classic EXIF parsing bug and produces
 * values that look like plausible garbage rather than failing.
 */
function readIfd(r, tiffStart, ifdOffset, tagMap, out) {
  const base = tiffStart + ifdOffset;
  const count = r.u16(base);
  // A corrupt or hostile count would otherwise drive a 65535-iteration walk
  // over arbitrary offsets. The real cap is far lower than this.
  if (count > 512) return;

  for (let i = 0; i < count; i += 1) {
    const entry = base + 2 + i * 12;
    if (entry + 12 > r.b.length) return;

    const tag = r.u16(entry);
    const name = tagMap[tag];
    if (!name) continue;

    const type = r.u16(entry + 2);
    const n = r.u32(entry + 4);
    const size = TYPE_SIZE[type] || 0;
    if (size === 0 || n > 0x10000) continue;

    const bytes = size * n;
    // Values of four bytes or fewer live in the entry itself; longer ones are
    // stored elsewhere and the entry holds a pointer.
    const valueAt = bytes <= 4 ? entry + 8 : tiffStart + r.u32(entry + 8);
    if (valueAt < 0 || valueAt + bytes > r.b.length) continue;

    try {
      if (type === 2) {
        const s = r.ascii(valueAt, n);
        if (s) out[name] = s;
      } else if (type === 3) {
        out[name] = r.u16(valueAt);
      } else if (type === 4) {
        out[name] = r.u32(valueAt);
      } else if (type === 5 || type === 10) {
        out[name] = n === 1
          ? rational(r, valueAt)
          : Array.from({ length: Math.min(n, 3) }, (_, k) => rational(r, valueAt + k * 8));
      } else if (type === 1 || type === 7) {
        // Not decoded — only its presence and size are reported. MakerNote in
        // particular is an undocumented vendor blob that has been found to
        // carry serial numbers and even thumbnails of the original frame.
        out[name] = { binary: true, bytes };
      }
    } catch {
      // One unreadable tag must not abandon the rest of the report.
    }
  }
}

/** Degrees from a [d, m, s] triple and its N/S/E/W reference. */
function toDegrees(dms, ref) {
  if (!Array.isArray(dms) || dms.length < 3) return null;
  const [d, m, s] = dms;
  if (![d, m, s].every((v) => Number.isFinite(v))) return null;
  const sign = ref === 'S' || ref === 'W' ? -1 : 1;
  const value = sign * (d + m / 60 + s / 3600);
  return Number.isFinite(value) ? value : null;
}

/**
 * Locate the Exif APP1 segment in a JPEG and parse it.
 *
 * Walks the marker chain rather than searching for the "Exif\0\0" string,
 * because that string also occurs inside thumbnails and inside MakerNote
 * blobs, and a search would happily parse one of those as the real header.
 */
function parseJpeg(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;

  let o = 2;
  while (o + 4 <= bytes.length) {
    if (bytes[o] !== 0xff) break;
    const marker = bytes[o + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { o += 2; continue; }
    if (marker === 0xda || marker === 0xd9) break;   // start of scan; no more headers

    const length = (bytes[o + 2] << 8) | bytes[o + 3];
    if (length < 2 || o + 2 + length > bytes.length) break;

    if (marker === 0xe1) {
      const seg = o + 4;
      const isExif = bytes[seg] === 0x45 && bytes[seg + 1] === 0x78
        && bytes[seg + 2] === 0x69 && bytes[seg + 3] === 0x66
        && bytes[seg + 4] === 0x00 && bytes[seg + 5] === 0x00;
      if (isExif) return parseTiff(bytes, seg + 6);
    }
    o += 2 + length;
  }
  return null;
}

/** Parse the TIFF structure an Exif segment wraps. */
function parseTiff(bytes, tiffStart) {
  if (tiffStart + 8 > bytes.length) return null;

  const b0 = bytes[tiffStart];
  const b1 = bytes[tiffStart + 1];
  const little = b0 === 0x49 && b1 === 0x49;
  const big = b0 === 0x4d && b1 === 0x4d;
  if (!little && !big) return null;

  const r = new Reader(bytes, little);
  if (r.u16(tiffStart + 2) !== 42) return null;      // the TIFF magic number

  const ifd0 = r.u32(tiffStart + 4);
  if (ifd0 === 0 || tiffStart + ifd0 + 2 > bytes.length) return null;

  const raw = {};
  readIfd(r, tiffStart, ifd0, TIFF_TAGS, raw);
  if (raw.exifIfd) readIfd(r, tiffStart, raw.exifIfd, EXIF_TAGS, raw);
  if (raw.gpsIfd) readIfd(r, tiffStart, raw.gpsIfd, GPS_TAGS, raw);
  return raw;
}

/** PNG: look for the textual chunks that commonly carry camera and GPS data. */
function parsePng(bytes) {
  const SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 8 || !SIG.every((v, i) => bytes[i] === v)) return null;

  const raw = {};
  let o = 8;
  while (o + 8 <= bytes.length) {
    const len = ((bytes[o] << 24) | (bytes[o + 1] << 16) | (bytes[o + 2] << 8) | bytes[o + 3]) >>> 0;
    const type = String.fromCharCode(bytes[o + 4], bytes[o + 5], bytes[o + 6], bytes[o + 7]);
    if (o + 12 + len > bytes.length) break;

    if (type === 'eXIf') {
      const inner = parseTiff(bytes, o + 8);
      if (inner) Object.assign(raw, inner);
    } else if (type === 'tEXt' || type === 'iTXt' || type === 'zTXt') {
      raw.textChunks = (raw.textChunks || 0) + 1;
    }
    if (type === 'IEND') break;
    o += 12 + len;                                    // length + type + data + CRC
  }
  return Object.keys(raw).length ? raw : null;
}

/** WebP: Exif and XMP ride in RIFF chunks of their own. */
function parseWebp(bytes) {
  const tag = (o) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
  if (bytes.length < 16 || tag(0) !== 'RIFF' || tag(8) !== 'WEBP') return null;

  const raw = {};
  let o = 12;
  while (o + 8 <= bytes.length) {
    const type = tag(o);
    const len = (bytes[o + 4] | (bytes[o + 5] << 8) | (bytes[o + 6] << 16) | (bytes[o + 7] << 24)) >>> 0;
    if (o + 8 + len > bytes.length) break;

    if (type === 'EXIF') {
      const inner = parseTiff(bytes, o + 8);
      if (inner) Object.assign(raw, inner);
    } else if (type === 'XMP ') {
      raw.xmp = { binary: true, bytes: len };
    }
    o += 8 + len + (len % 2);                         // RIFF chunks are even-padded
  }
  return Object.keys(raw).length ? raw : null;
}

/**
 * The orientation tag's transform, as a flag pair.
 *
 * Read for correctness, not privacy. A photo whose pixels are stored sideways
 * relies on this tag to be shown upright. Strip the tag and re-encode without
 * baking the rotation in and the picture comes out rotated — a bug the user
 * would reasonably blame on the redaction.
 */
export function orientationTransform(orientation) {
  switch (orientation) {
    case 2: return { rotate: 0, flip: true };
    case 3: return { rotate: 180, flip: false };
    case 4: return { rotate: 180, flip: true };
    case 5: return { rotate: 90, flip: true };
    case 6: return { rotate: 90, flip: false };
    case 7: return { rotate: 270, flip: true };
    case 8: return { rotate: 270, flip: false };
    default: return { rotate: 0, flip: false };
  }
}

/**
 * Parse whatever metadata a file carries.
 *
 * Returns a report, never throws: a photo this tool cannot parse must still
 * be redactable. An unreadable header means the findings list is empty, not
 * that the file is rejected.
 */
export function readMetadata(bytes) {
  let raw = null;
  try {
    raw = parseJpeg(bytes) || parsePng(bytes) || parseWebp(bytes);
  } catch {
    raw = null;
  }
  return buildReport(raw || {});
}

/**
 * Turn raw tags into the findings the UI lists.
 *
 * Each finding carries a `key` the dictionary translates and a `value` that
 * is already a display string, so the renderer does no formatting and no
 * locale-specific number handling leaks in here.
 */
export function buildReport(raw) {
  const findings = [];

  const lat = toDegrees(raw.lat, raw.latRef);
  const lon = toDegrees(raw.lon, raw.lonRef);
  const hasGps = lat !== null && lon !== null && !(lat === 0 && lon === 0);

  if (hasGps) {
    findings.push({
      key: 'exif.gps',
      severity: 'high',
      value: `${lat.toFixed(5)}, ${lon.toFixed(5)}`,
      lat,
      lon,
    });
  }
  if (Number.isFinite(raw.alt) && raw.alt !== 0) {
    findings.push({ key: 'exif.altitude', severity: 'low', value: `${Math.round(raw.alt)} m` });
  }

  const when = raw.dateTimeOriginal || raw.dateTime || raw.dateTimeDigitized;
  if (when) findings.push({ key: 'exif.taken', severity: 'medium', value: when });

  const camera = [raw.make, raw.model].filter(Boolean).join(' ').trim();
  if (camera) findings.push({ key: 'exif.camera', severity: 'medium', value: camera });

  const serial = raw.serialNumber || raw.bodySerialNumber;
  // A camera serial number links every photo a person has ever published to
  // the same body, which is a stronger identifier than the model name.
  if (serial) findings.push({ key: 'exif.serial', severity: 'high', value: String(serial) });

  const who = raw.artist || raw.ownerName || raw.copyright;
  if (who) findings.push({ key: 'exif.owner', severity: 'high', value: String(who) });

  if (raw.software) findings.push({ key: 'exif.software', severity: 'low', value: String(raw.software) });
  if (raw.imageUniqueId) findings.push({ key: 'exif.uniqueId', severity: 'medium', value: String(raw.imageUniqueId) });

  if (raw.makerNote?.binary) {
    findings.push({ key: 'exif.makerNote', severity: 'medium', value: `${raw.makerNote.bytes} B` });
  }
  if (raw.xmp?.binary) {
    findings.push({ key: 'exif.xmp', severity: 'low', value: `${raw.xmp.bytes} B` });
  }
  if (raw.textChunks) {
    findings.push({ key: 'exif.textChunks', severity: 'low', value: String(raw.textChunks) });
  }

  const orientation = Number.isFinite(raw.orientation) ? raw.orientation : 1;

  return {
    findings,
    hasGps,
    lat: hasGps ? lat : null,
    lon: hasGps ? lon : null,
    orientation,
    transform: orientationTransform(orientation),
    // Orientation alone is not a privacy finding, so a photo carrying nothing
    // but that is correctly reported as clean.
    count: findings.length,
    highest: findings.reduce(
      (worst, f) => (RANK[f.severity] > RANK[worst] ? f.severity : worst),
      'none',
    ),
  };
}

const RANK = { none: 0, low: 1, medium: 2, high: 3 };
