/**
 * A minimal ZIP writer, for downloading a batch as one file.
 *
 * Store-only — no deflate. That is not laziness: every member of a batch here
 * is a PNG, JPEG or WebP, all three of which are already entropy-coded, and
 * deflating them again buys a fraction of a percent for a compressor this
 * file would otherwise have to contain. Storing also means the archive is
 * produced by concatenation, which keeps the whole thing under a hundred
 * lines and removes any dependency.
 *
 * Writes ZIP64 end-of-archive records when a batch exceeds the 4 GiB or
 * 65,535-entry limits of the original format, because a hundred phone photos
 * can plausibly approach the first of those and a silently truncated archive
 * is worse than a refused one.
 *
 * Pure: takes bytes, returns bytes. No DOM, so it is tested under Node.
 */

/** CRC-32, table built once on first use. */
let CRC_TABLE = null;

function crcTable() {
  if (CRC_TABLE) return CRC_TABLE;
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  CRC_TABLE = table;
  return table;
}

export function crc32(bytes) {
  const table = crcTable();
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) c = table[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * MS-DOS date and time, which is what the format stores.
 *
 * Local time, deliberately: the fields have no timezone, so writing UTC would
 * show every file as created at the wrong hour in the user's own extractor.
 */
function dosDateTime(date) {
  const year = Math.max(1980, date.getFullYear());
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

const utf8 = (s) => new TextEncoder().encode(s);

class ByteWriter {
  constructor() {
    this.parts = [];
    this.length = 0;
  }

  raw(bytes) {
    this.parts.push(bytes);
    this.length += bytes.length;
  }

  u16(v) {
    const b = new Uint8Array(2);
    new DataView(b.buffer).setUint16(0, v, true);
    this.raw(b);
  }

  u32(v) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v >>> 0, true);
    this.raw(b);
  }

  u64(v) {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, BigInt(v), true);
    this.raw(b);
  }

  concat() {
    const out = new Uint8Array(this.length);
    let at = 0;
    for (const part of this.parts) {
      out.set(part, at);
      at += part.length;
    }
    return out;
  }
}

/** Names that would escape the extraction directory, or break an extractor. */
export function safeEntryName(name) {
  const cleaned = String(name)
    .replace(/\\/g, '/')
    .split('/')
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .join('/');
  return cleaned || 'file';
}

/**
 * Build a ZIP from `[{ name, bytes, date }]`.
 *
 * Returns a `Uint8Array`. The caller wraps it in a Blob; this file does not
 * touch any browser type so it can be exercised under Node.
 */
export function makeZip(entries, { now = new Date() } = {}) {
  const out = new ByteWriter();
  const central = [];
  const used = new Set();
  const needsZip64Count = entries.length > 0xffff;

  for (const entry of entries) {
    const bytes = entry.bytes instanceof Uint8Array ? entry.bytes : new Uint8Array(entry.bytes);

    // Duplicate names make an archive whose contents depend on the extractor.
    let name = safeEntryName(entry.name);
    if (used.has(name)) {
      const dot = name.lastIndexOf('.');
      const stem = dot > 0 ? name.slice(0, dot) : name;
      const ext = dot > 0 ? name.slice(dot) : '';
      let n = 2;
      while (used.has(`${stem}-${n}${ext}`)) n += 1;
      name = `${stem}-${n}${ext}`;
    }
    used.add(name);

    const nameBytes = utf8(name);
    const { time, date } = dosDateTime(entry.date instanceof Date ? entry.date : now);
    const crc = crc32(bytes);
    const offset = out.length;
    const big = offset > 0xfffffffe || bytes.length > 0xfffffffe;

    out.u32(0x04034b50);
    out.u16(big ? 45 : 20);
    // Bit 11: the name is UTF-8. Without it a non-ASCII filename is read in
    // the extractor's local codepage and comes out as mojibake.
    out.u16(0x0800);
    out.u16(0); // stored
    out.u16(time);
    out.u16(date);
    out.u32(crc);
    if (big) {
      out.u32(0xffffffff);
      out.u32(0xffffffff);
    } else {
      out.u32(bytes.length);
      out.u32(bytes.length);
    }
    out.u16(nameBytes.length);
    out.u16(big ? 20 : 0);
    out.raw(nameBytes);
    if (big) {
      out.u16(0x0001);
      out.u16(16);
      out.u64(bytes.length);
      out.u64(bytes.length);
    }
    out.raw(bytes);

    central.push({ nameBytes, time, date, crc, size: bytes.length, offset });
  }

  const centralStart = out.length;
  for (const e of central) {
    const bigSize = e.size > 0xfffffffe;
    const bigOffset = e.offset > 0xfffffffe;
    const extra = (bigSize ? 16 : 0) + (bigOffset ? 8 : 0);

    out.u32(0x02014b50);
    out.u16(45);
    out.u16(bigSize || bigOffset ? 45 : 20);
    out.u16(0x0800);
    out.u16(0);
    out.u16(e.time);
    out.u16(e.date);
    out.u32(e.crc);
    out.u32(bigSize ? 0xffffffff : e.size);
    out.u32(bigSize ? 0xffffffff : e.size);
    out.u16(e.nameBytes.length);
    out.u16(extra ? extra + 4 : 0);
    out.u16(0);
    out.u16(0);
    out.u16(0);
    out.u32(0);
    out.u32(bigOffset ? 0xffffffff : e.offset);
    out.raw(e.nameBytes);
    if (extra) {
      out.u16(0x0001);
      out.u16(extra);
      if (bigSize) {
        out.u64(e.size);
        out.u64(e.size);
      }
      if (bigOffset) out.u64(e.offset);
    }
  }

  const centralSize = out.length - centralStart;
  const needsZip64 = needsZip64Count || centralStart > 0xfffffffe || centralSize > 0xfffffffe;

  if (needsZip64) {
    const zip64At = out.length;
    out.u32(0x06064b50);
    out.u64(44);
    out.u16(45);
    out.u16(45);
    out.u32(0);
    out.u32(0);
    out.u64(central.length);
    out.u64(central.length);
    out.u64(centralSize);
    out.u64(centralStart);

    out.u32(0x07064b50);
    out.u32(0);
    out.u64(zip64At);
    out.u32(1);
  }

  out.u32(0x06054b50);
  out.u16(0);
  out.u16(0);
  out.u16(needsZip64Count ? 0xffff : central.length);
  out.u16(needsZip64Count ? 0xffff : central.length);
  out.u32(needsZip64 ? 0xffffffff : centralSize);
  out.u32(needsZip64 ? 0xffffffff : centralStart);
  out.u16(0);

  return out.concat();
}
