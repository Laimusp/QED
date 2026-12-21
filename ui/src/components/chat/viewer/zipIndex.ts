/**
 * What a ZIP archive holds, read from its central directory (T-309): names, sizes packed and unpacked, dates, a
 * password, without unpacking a byte. JSZip refuses a whole archive with one file under a password and hides the sizes
 * it read — this reader lists such an archive too, and the viewer checks a file's size before JSZip unpacks it (a «ZIP
 * bomb» of 1 КБ that unpacks to 10 ГБ never reaches the page's memory).
 *
 * Names: a flag of the entry says UTF-8; an Info-ZIP extra field (0x7075) may carry a UTF-8 name; else the bytes are in
 * the code page of the archiver — cp866 for the Explorer of a Russian Windows, sometimes Windows-1251 — chosen once for
 * the whole archive by which reading looks like Russian words (`pickNameEncoding`).
 */

export type NameEncoding = 'utf-8' | 'ibm866' | 'windows-1251';

export interface ZipEntryInfo {
  /** the path as the archive names it, `/` between folders (a `\` of an old archiver turned into `/`) */
  path: string;
  /** the name exactly as decoded (JSZip keys its files by it) */
  name: string;
  /** a folder's own entry (`отчёт/`) */
  dir: boolean;
  /** unpacked bytes */
  size: number;
  /** packed bytes */
  packed: number;
  /** under a password (bit 0 of the flags) */
  encrypted: boolean;
  /** 0 — stored, 8 — deflate; other methods (bzip2, LZMA…) are not unpacked */
  method: number;
  /** when it was changed: ms since 1970 (local time of the archiver as written, unless an extended stamp says UTC) */
  mtime: number | null;
  /** where its local header starts */
  offset: number;
  /** the name's raw bytes (JSZip gets the same name from them) */
  rawName: Uint8Array;
  /** the name came as UTF-8 (the flag or the extra field), no code page guessed */
  utf8: boolean;
}

export interface ZipIndex {
  entries: ZipEntryInfo[];
  /** the code page the names without UTF-8 were read in */
  encoding: NameEncoding;
}

export class ZipError extends Error {
  constructor(
    readonly kind: 'not-zip' | 'broken',
    message: string,
  ) {
    super(message);
  }
}

const EOCD = 0x06054b50;
const EOCD64_LOCATOR = 0x07064b50;
const EOCD64 = 0x06064b50;
const CENTRAL = 0x02014b50;

/** The table of contents of an archive; throws ZipError — no archive (`not-zip`) or a broken one (`broken`). */
export function readZipIndex(buf: Uint8Array, forced?: NameEncoding): ZipIndex {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const eocd = findEocd(buf, dv);
  if (eocd < 0) {
    const looksZip = buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b;
    throw new ZipError(looksZip ? 'broken' : 'not-zip', looksZip ? 'конец архива не найден: файл обрезан или повреждён' : 'это не ZIP-архив');
  }
  let count = dv.getUint16(eocd + 10, true);
  let cdSize = dv.getUint32(eocd + 12, true);
  let cdOffset = dv.getUint32(eocd + 16, true);
  // ZIP64: the real numbers are in the record the locator before the end points at
  if ((count === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) && eocd >= 20 && dv.getUint32(eocd - 20, true) === EOCD64_LOCATOR) {
    const at = Number(dv.getBigUint64(eocd - 20 + 8, true));
    if (at + 56 <= buf.length && dv.getUint32(at, true) === EOCD64) {
      count = Number(dv.getBigUint64(at + 32, true));
      cdSize = Number(dv.getBigUint64(at + 40, true));
      cdOffset = Number(dv.getBigUint64(at + 48, true));
    }
  }
  // an archive glued after something (a self-extracting .exe): the directory sits `shift` bytes later than it says
  let shift = 0;
  if (cdOffset + cdSize <= buf.length && (cdOffset + 4 > buf.length || dv.getUint32(cdOffset, true) !== CENTRAL)) {
    const guess = eocd - cdSize;
    if (guess >= 0 && dv.getUint32(guess, true) === CENTRAL) shift = guess - cdOffset;
  }
  const raw: Omit<ZipEntryInfo, 'path' | 'name'>[] = [];
  const upaths: (string | null)[] = [];
  let p = cdOffset + shift;
  for (let k = 0; k < count; k++) {
    if (p + 46 > buf.length || dv.getUint32(p, true) !== CENTRAL) {
      if (k === 0) throw new ZipError('broken', 'оглавление архива повреждено');
      break;
    }
    const flags = dv.getUint16(p + 8, true);
    const method = dv.getUint16(p + 10, true);
    const time = dv.getUint16(p + 12, true);
    const date = dv.getUint16(p + 14, true);
    let packed = dv.getUint32(p + 20, true);
    let size = dv.getUint32(p + 24, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    let offset = dv.getUint32(p + 42, true);
    const nameAt = p + 46;
    if (nameAt + nameLen + extraLen > buf.length) break;
    const rawName = buf.slice(nameAt, nameAt + nameLen);
    let mtime = dosTime(date, time);
    let upath: string | null = null;
    // extra fields: ZIP64 sizes, a UTF-8 name, an exact time
    let e = nameAt + nameLen;
    const eEnd = e + extraLen;
    while (e + 4 <= eEnd) {
      const id = dv.getUint16(e, true);
      const len = dv.getUint16(e + 2, true);
      const d = e + 4;
      if (d + len > eEnd) break;
      if (id === 0x0001) {
        let q = d;
        const take = () => {
          const v = q + 8 <= d + len ? Number(dv.getBigUint64(q, true)) : null;
          q += 8;
          return v;
        };
        if (size === 0xffffffff) size = take() ?? size;
        if (packed === 0xffffffff) packed = take() ?? packed;
        if (offset === 0xffffffff) offset = take() ?? offset;
      } else if (id === 0x7075 && len > 5 && buf[d] === 1) {
        if (crc32(rawName) === dv.getUint32(d + 1, true)) upath = utf8(buf.subarray(d + 5, d + len));
      } else if (id === 0x5455 && len >= 5 && buf[d] & 1) {
        mtime = dv.getUint32(d + 1, true) * 1000;
      }
      e = d + len;
    }
    raw.push({
      dir: false,
      size,
      packed,
      encrypted: (flags & 1) === 1,
      method,
      mtime,
      offset: offset + shift,
      rawName,
      utf8: (flags & 0x800) !== 0 || upath !== null,
    });
    upaths.push(upath);
    p = eEnd + commentLen;
  }
  const encoding = forced ?? pickNameEncoding(raw.filter((r) => !r.utf8).map((r) => r.rawName));
  const entries = raw.map((r, k): ZipEntryInfo => {
    const name = upaths[k] ?? (r.utf8 ? utf8(r.rawName) : decodeName(r.rawName, encoding));
    const path = name.replace(/\\/g, '/');
    return { ...r, path, name, dir: path.endsWith('/') };
  });
  return { entries, encoding };
}

/** The end-of-directory record: the last signature in the last 64 КБ + 22 bytes (its comment may be up to 65535). */
function findEocd(buf: Uint8Array, dv: DataView): number {
  const min = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && dv.getUint32(i, true) === EOCD) {
      const commentLen = dv.getUint16(i + 20, true);
      if (i + 22 + commentLen <= buf.length) return i;
    }
  }
  return -1;
}

/** MS-DOS date and time (two seconds a step), as written: local time of the archiver, read as the same wall clock. */
export function dosTime(date: number, time: number): number | null {
  if (date === 0) return null;
  const y = 1980 + (date >> 9);
  const mo = ((date >> 5) & 15) - 1;
  const d = date & 31;
  const h = time >> 11;
  const mi = (time >> 5) & 63;
  const s = (time & 31) * 2;
  if (mo < 0 || mo > 11 || d < 1) return null;
  return new Date(y, mo, d, h, mi, s).getTime();
}

function utf8(b: Uint8Array): string {
  return new TextDecoder('utf-8').decode(b);
}

/** Valid UTF-8 with at least one byte past ASCII (pure ASCII reads the same in every code page). */
function isUtf8(b: Uint8Array): boolean {
  if (b.every((x) => x < 0x80)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(b);
    return true;
  } catch {
    return false;
  }
}

/** A name's bytes in that code page. */
export function decodeName(b: Uint8Array, enc: NameEncoding): string {
  if (enc !== 'utf-8' && isUtf8(b)) return utf8(b); // an archiver that wrote UTF-8 without saying so
  try {
    return new TextDecoder(enc).decode(b);
  } catch {
    return new TextDecoder('windows-1251').decode(b);
  }
}

/**
 * How Russian a text looks: lowercase Cyrillic letters count most, capitals a little (a name in capitals is real);
 * the pseudo-graphics, «®», «¤», «Ў», «Ђ»… a wrong code page draws instead of letters count against it.
 */
export function russianScore(s: string): number {
  let score = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0) as number;
    if ((c >= 0x430 && c <= 0x44f) || c === 0x451) score += 2;
    else if ((c >= 0x410 && c <= 0x42f) || c === 0x401) score += 0.5;
    else if (c < 0x80) continue;
    else if (c === 0xa0 || c === 0xab || c === 0xbb || c === 0x2116 || c === 0x2013 || c === 0x2014) score += 0;
    else score -= 3;
  }
  return score;
}

/**
 * The code page of names written without UTF-8: valid UTF-8 → UTF-8 (a Mac's or a Linux archiver that forgot the
 * flag); else cp866 or Windows-1251, whichever reads the names as Russian words more; a tie — cp866 (the Explorer of
 * Windows writes it).
 */
export function pickNameEncoding(names: readonly Uint8Array[]): NameEncoding {
  const odd = names.filter((b) => b.some((x) => x >= 0x80));
  if (odd.length === 0) return 'ibm866';
  if (odd.every(isUtf8)) return 'utf-8';
  let dos = 0;
  let win = 0;
  for (const b of odd) {
    dos += russianScore(new TextDecoder('ibm866').decode(b));
    win += russianScore(new TextDecoder('windows-1251').decode(b));
  }
  return win > dos ? 'windows-1251' : 'ibm866';
}

let CRC_TABLE: Uint32Array | null = null;

/** CRC-32 of the bytes (as ZIP counts it): checks that a UTF-8 name of the extra field belongs to this name. */
export function crc32(b: Uint8Array): number {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < b.length; i++) crc = CRC_TABLE[(crc ^ b[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
