/**
 * Bytes of a text file ↔ its text (T-309): the encoding (UTF-8, else Windows-1251 of old Russian files), the BOM and the
 * line ends as they were — a save writes the file back the way it was written.
 */

/** A text of the file as it was written: UTF-8 (a BOM kept apart), else Windows-1251 (old Russian files); null — not a text. */
export interface DecodedText {
  text: string;
  encoding: 'utf-8' | 'windows-1251';
  bom: boolean;
  /** most line ends are `\r\n`: a new line of an edit gets them */
  crlf: boolean;
  /**
   * The file's lines (without their ends) and the end of each one but the last, when its ends are of more than one kind
   * (`\r\n` and `\n` mixed): the lines an edit did not touch keep their own end (encodeText). Undefined — all ends alike.
   */
  mixed?: { lines: string[]; ends: string[] };
}

/**
 * Bytes → text, or null when they are no text (a zero byte in the first 8 КБ, as git decides). `partial` — the bytes are
 * the start of a larger file: a letter cut at their end is dropped (a whole file with a bad last byte is no UTF-8 — it
 * is read as Windows-1251 and not edited, never saved without its last letter).
 */
export function decodeText(buf: ArrayBuffer | Uint8Array, opts: { partial?: boolean } = {}): DecodedText | null {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const head = b.subarray(0, Math.min(b.length, 8192));
  if (head.includes(0)) return null;
  const bom = b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf;
  const body = bom ? b.subarray(3) : b;
  let text: string;
  let encoding: DecodedText['encoding'] = 'utf-8';
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    // a cut multi-byte letter at the end of a partial read is no reason for another encoding
    try {
      if (!opts.partial) throw new Error('whole');
      text = new TextDecoder('utf-8', { fatal: true }).decode(body.subarray(0, lastWholeUtf8(body)));
    } catch {
      text = new TextDecoder('windows-1251').decode(body);
      encoding = 'windows-1251';
    }
  }
  const crlfs = text.match(/\r\n/g)?.length ?? 0;
  const lfs = (text.match(/\n/g)?.length ?? 0) - crlfs;
  const crs = (text.match(/\r/g)?.length ?? 0) - crlfs;
  const crlf = crlfs > lfs + crs;
  const kinds = (crlfs > 0 ? 1 : 0) + (lfs > 0 ? 1 : 0) + (crs > 0 ? 1 : 0);
  if (kinds < 2) return { text, encoding, bom, crlf };
  const ends = text.match(/\r\n|\n|\r/g) ?? [];
  return { text, encoding, bom, crlf, mixed: { lines: text.split(/\r\n|\n|\r/), ends } };
}

/** The length of `b` without a UTF-8 letter cut at its end. */
function lastWholeUtf8(b: Uint8Array): number {
  let i = b.length;
  for (let k = 0; k < 4 && i > 0; k++) {
    const c = b[i - 1];
    if ((c & 0xc0) !== 0x80) {
      // a lead byte: the letter it starts needs n bytes
      const need = c >= 0xf0 ? 4 : c >= 0xe0 ? 3 : c >= 0xc0 ? 2 : 1;
      return b.length - (i - 1) >= need ? b.length : i - 1;
    }
    i--;
  }
  return b.length;
}

/**
 * A text back to the bytes of its file: its BOM and line ends as they were, UTF-8. Ends of one kind — every line gets it;
 * mixed — the lines before the first change and after the last keep their own, the changed ones get the file's most
 * common (an unchanged text gives back its very bytes).
 */
export function encodeText(text: string, how: Pick<DecodedText, 'bom' | 'crlf' | 'mixed'>): Uint8Array {
  const nl = how.crlf ? '\r\n' : '\n';
  const lines = text.split(/\r\n|\n|\r/);
  let joined: string;
  if (!how.mixed) joined = lines.join(nl);
  else {
    const { lines: was, ends } = how.mixed;
    let head = 0;
    while (head < lines.length && head < was.length && lines[head] === was[head]) head++;
    let tail = 0;
    while (tail < lines.length - head && tail < was.length - head && lines[lines.length - 1 - tail] === was[was.length - 1 - tail]) tail++;
    const shift = lines.length - was.length;
    const parts: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      parts.push(lines[i]);
      if (i === lines.length - 1) break;
      // the end after line i: its own one before the change and after it, the common one inside
      const own = i < head ? i : i >= lines.length - 1 - tail ? i - shift : -1;
      parts.push(own >= 0 && own < ends.length ? ends[own] : nl);
    }
    joined = parts.join('');
  }
  const body = new TextEncoder().encode(joined);
  if (!how.bom) return body;
  const out = new Uint8Array(body.length + 3);
  out.set([0xef, 0xbb, 0xbf]);
  out.set(body, 3);
  return out;
}
