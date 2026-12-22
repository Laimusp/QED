/**
 * Text encoding & decoding tests for the chat file viewer (T-350):
 * UTF-8, UTF-8 BOM, Windows-1251, UTF-16 LE/BE BOM (with partial cutoffs), empty 0-byte TXT, ~1.15 MB TXT,
 * binary NUL rejection, and CSV UTF-16 round-trip.
 */
import { describe, expect, it } from 'vitest';
import { encodeCsv } from './sheetcsv';
import { decodeText, encodeText } from './textcodec';

function utf16Bytes(text: string, le: boolean, bom = true): Uint8Array {
  const offset = bom ? 2 : 0;
  const out = new Uint8Array(offset + text.length * 2);
  if (bom) out.set(le ? [0xff, 0xfe] : [0xfe, 0xff]);
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    out[offset + i * 2] = le ? c & 0xff : (c >> 8) & 0xff;
    out[offset + i * 2 + 1] = le ? (c >> 8) & 0xff : c & 0xff;
  }
  return out;
}

describe('decodeText / encodeText (T-309, T-350)', () => {
  it('decodes empty 0-byte TXT, UTF-8, UTF-8 BOM, and ~1.15 MB UTF-8 TXT without corruption', () => {
    expect(decodeText(new Uint8Array(0))).toEqual({ text: '', encoding: 'utf-8', bom: false, crlf: false });

    const sample = 'Привет, мир!\r\nВторая строка с пробелами.\r\n';
    const utf8 = new TextEncoder().encode(sample);
    const dec = decodeText(utf8)!;
    expect(dec).toMatchObject({ text: sample, encoding: 'utf-8', bom: false, crlf: true });
    expect(encodeText(dec.text, dec)).toEqual(utf8);

    const bomBytes = new Uint8Array(utf8.length + 3);
    bomBytes.set([0xef, 0xbb, 0xbf]);
    bomBytes.set(utf8, 3);
    const decBom = decodeText(bomBytes)!;
    expect(decBom).toMatchObject({ text: sample, encoding: 'utf-8', bom: true, crlf: true });
    expect(encodeText(decBom.text, decBom)).toEqual(bomBytes);

    // ~1.15 MB UTF-8 TXT
    const line = 'Вымышленная строка отчёта 1234567890 — проверка большого TXT.\n';
    const bigText = line.repeat(Math.ceil(1_206_000 / new TextEncoder().encode(line).length));
    const bigBytes = new TextEncoder().encode(bigText);
    expect(bigBytes.byteLength).toBeGreaterThan(1_150_000);
    const decBig = decodeText(bigBytes)!;
    expect(decBig.encoding).toBe('utf-8');
    expect(decBig.text).toBe(bigText);
  });

  it('decodes Windows-1251, UTF-16 LE BOM, UTF-16 BE BOM and handles partial UTF-16 reads', () => {
    // Windows-1251 «Привет»
    const cp1251 = new Uint8Array([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]);
    expect(decodeText(cp1251)).toMatchObject({ text: 'Привет', encoding: 'windows-1251', bom: false });

    const text = 'Отчёт UTF-16\r\nСтрока 2';
    const le = utf16Bytes(text, true, true);
    expect(decodeText(le)).toMatchObject({ text, encoding: 'utf-16le', bom: true, crlf: true });

    const be = utf16Bytes(text, false, true);
    expect(decodeText(be)).toMatchObject({ text, encoding: 'utf-16be', bom: true, crlf: true });

    // Partial read cut on an odd byte drops the incomplete byte instead of failing
    const cutOdd = le.subarray(0, le.length - 1);
    expect(decodeText(cutOdd, { partial: true })?.text).toBe(text.slice(0, -1));
    expect(decodeText(cutOdd, { partial: false })).toBeNull();

    // Binary file with NUL bytes (and UTF-32 LE BOM FF FE 00 00) rejected as non-text
    expect(decodeText(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))).toBeNull();
    expect(decodeText(new Uint8Array([0xff, 0xfe, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00]))).toBeNull();
    expect(decodeText(new Uint8Array([0xff, 0xfe, 0x41, 0x00, 0x00, 0x00]))).toBeNull();

    // CSV UTF-16 round-trip
    const csvLe = encodeCsv('a;b\r\n1;2', { encoding: 'utf-16le', bom: true });
    expect(decodeText(csvLe)).toMatchObject({ text: 'a;b\r\n1;2', encoding: 'utf-16le', bom: true });
    const csvBe = encodeCsv('a;b\n1;2', { encoding: 'utf-16be', bom: true });
    expect(decodeText(csvBe)).toMatchObject({ text: 'a;b\n1;2', encoding: 'utf-16be', bom: true });
  });
});
