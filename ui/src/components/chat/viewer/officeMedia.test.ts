import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { officeCheck } from './officeDocx';
import { UNSAFE_ELEMENTS, base64, eachLimited, imagePlan, linkAction, sniffImage, svgDataUrl, unpackRefusal } from './officeMedia';

const b = (...x: number[]) => Uint8Array.from(x);
const enc = (s: string) => new TextEncoder().encode(s);
const MB = 1024 * 1024;

describe('ссылки документа в доске', () => {
  it('наружу — только http, https и почта', () => {
    expect(linkAction('https://example.org/a?b#c')).toEqual({ kind: 'external', href: 'https://example.org/a?b#c' });
    expect(linkAction('HTTP://Example.org')).toEqual({ kind: 'external', href: 'HTTP://Example.org' });
    expect(linkAction('mailto:a@b.ru')).toEqual({ kind: 'external', href: 'mailto:a@b.ru' });
    expect(linkAction('  https://x.ru  ')).toEqual({ kind: 'external', href: 'https://x.ru' });
  });

  it('скрипт, данные, файлы, относительный путь и пустой адрес — не ссылка', () => {
    for (const bad of [
      'javascript:alert(1)',
      'JaVaScRiPt:alert(1)',
      'java\tscript:alert(1)',
      'java\nscript:alert(1)',
      '\u0001javascript:alert(1)',
      ' vbscript:msgbox(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///C:/Windows/win.ini',
      'blob:http://127.0.0.1/x',
      'https:evil.example',
      'http:/evil.example',
      '//evil.example/x',
      'api/sessions',
      '/api/state',
      '',
      '#',
      null,
      undefined,
    ])
      expect(linkAction(bad), String(bad)).toEqual({ kind: 'drop' });
  });

  it('закладка документа — переход внутри', () => {
    expect(linkAction('#_Toc123')).toEqual({ kind: 'anchor', id: '_Toc123' });
    expect(linkAction('#%D0%98%D1%82%D0%BE%D0%B3')).toEqual({ kind: 'anchor', id: 'Итог' });
    expect(linkAction('#%E0%A4%A')).toEqual({ kind: 'anchor', id: '%E0%A4%A' });
  });

  it('из страницы документа убираются рамки, объекты и скрипты', () => {
    for (const t of ['iframe', 'object', 'embed', 'script', 'base', 'frame']) expect(UNSAFE_ELEMENTS.split(', ')).toContain(t);
  });
});

describe('картинки файла — под типом по их байтам', () => {
  it('растр узнаётся по началу', () => {
    expect(sniffImage(b(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0))).toBe('image/png');
    expect(sniffImage(b(0xff, 0xd8, 0xff, 0xe0))).toBe('image/jpeg');
    expect(sniffImage(enc('GIF89a'))).toBe('image/gif');
    expect(sniffImage(enc('RIFF\u0000\u0000\u0000\u0000WEBPVP8 '))).toBe('image/webp');
    expect(sniffImage(b(0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66))).toBe('image/avif');
    expect(sniffImage(enc('BM' + '\u0000'.repeat(20)))).toBe('image/bmp');
  });

  it('SVG — data:, HTML под видом картинки и EMF — не картинка', () => {
    const svg = enc('\uFEFF<?xml version="1.0"?>\n<!-- x -->\n<!DOCTYPE svg>\n<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    expect(sniffImage(svg)).toBe('image/svg+xml');
    expect(imagePlan(svg)).toEqual({ kind: 'data' });
    expect(svgDataUrl(enc('<svg/>'))).toBe('data:image/svg+xml;base64,PHN2Zy8+');
    expect(imagePlan(enc('<html><script>alert(1)</script></html>'))).toEqual({ kind: 'blob', type: 'application/octet-stream' });
    expect(imagePlan(b(1, 0, 0, 0, 0x6c, 0, 0, 0))).toEqual({ kind: 'blob', type: 'application/octet-stream' });
    expect(imagePlan(b(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))).toEqual({ kind: 'blob', type: 'image/png' });
  });

  it('base64 длинных байтов — кусками, как btoa', () => {
    const big = new Uint8Array(100_000).map((_, i) => i % 251);
    const back = atob(base64(big));
    expect(back.length).toBe(big.length);
    expect(Uint8Array.from(back, (ch) => ch.charCodeAt(0))).toEqual(big);
    expect(base64(enc('Man'))).toBe('TWFu');
  });
});

describe('бомба в документе: распакованный размер по оглавлению', () => {
  it('предел — 300 МБ всего и 150 МБ одна часть', () => {
    expect(unpackRefusal([100 * MB, 100 * MB, 100 * MB], 'word')).toBeNull();
    expect(unpackRefusal([100 * MB, 100 * MB, 101 * MB], 'word')).toBe('документ распаковывается больше чем в 300 МБ — открой его в программе');
    expect(unpackRefusal([151 * MB], 'slides')).toBe('презентация распаковывается больше чем в 300 МБ — открой её в программе');
    expect(unpackRefusal([], 'word')).toBeNull();
  });

  it('проверка файла читает оглавление, ничего не распаковывая', async () => {
    const zip = new JSZip();
    zip.file('word/document.xml', '<w:document/>');
    const ok = await zip.generateAsync({ type: 'uint8array' });
    expect(officeCheck(ok, 'word')).toBeNull();
    // the same archive with its file saying it unpacks to 200 МБ (the last central record's size field patched; the
    // first is the folder «word/»)
    const bomb = ok.slice();
    const dv = new DataView(bomb.buffer);
    let cd = -1;
    for (let i = bomb.length - 22; i >= 0 && cd < 0; i--) if (dv.getUint32(i, true) === 0x02014b50) cd = i;
    expect(cd).toBeGreaterThan(0);
    dv.setUint32(cd + 24, 200 * MB, true);
    expect(officeCheck(bomb, 'word')).toMatch(/300 МБ/);
    expect(officeCheck(ok.subarray(0, ok.length - 10), 'slides')).toBe('файл повреждён: презентация не читается');
    expect(officeCheck(b(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1), 'word')).toMatch(/старый формат Word/);
  });

  it('картинки презентации — не больше четырёх сразу', async () => {
    let now = 0;
    let peak = 0;
    const done: number[] = [];
    await eachLimited([1, 2, 3, 4, 5, 6, 7, 8, 9], 4, async (n) => {
      now++;
      peak = Math.max(peak, now);
      await new Promise((r) => setTimeout(r, 5));
      done.push(n);
      now--;
    });
    expect(peak).toBe(4);
    expect(done.sort((a, c) => a - c)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    await eachLimited([], 4, async () => {
      throw new Error('never');
    });
  });
});
