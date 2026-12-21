import { describe, expect, it } from 'vitest';
import { groupNumber, pageWords } from './dbview';
import { decodeText, encodeText } from './textcodec';
import { DOC_STEPS, anchoredScroll, clampView, fitScale, fitView, isZoomed, maxScale, panView, stepZoom, toggleViewAt, wheelFactor, zoomViewAt } from './zoom';

const img = { w: 2000, h: 1000 };
const stage = { w: 1000, h: 800 };

describe('a picture on the stage (T-309)', () => {
  it('fitted: the whole picture, centred; a small one never blown up', () => {
    expect(fitScale(img, stage)).toBe(0.5);
    expect(fitView(img, stage)).toEqual({ s: 0.5, x: 0, y: 150 });
    expect(fitScale({ w: 100, h: 50 }, stage)).toBe(1);
    expect(fitView({ w: 100, h: 50 }, stage)).toEqual({ s: 1, x: 450, y: 375 });
    expect(maxScale(0.5)).toBe(4);
    expect(maxScale(1)).toBe(8);
  });

  it('zoomed around a point: that spot of the picture stays under it', () => {
    const v = fitView(img, stage);
    const z = zoomViewAt(v, 2, 250, 400, img, stage);
    // the spot (250, 400) was the picture's pixel (500, 500); at scale 2 it is still at (250, 400)
    expect(z.s).toBe(2);
    expect((250 - z.x) / z.s).toBeCloseTo(500);
    expect((400 - z.y) / z.s).toBeCloseTo(500);
    expect(isZoomed(z, img, stage)).toBe(true);
  });

  it('never past fit…max, never off the stage: no empty band beside a zoomed picture', () => {
    const v = fitView(img, stage);
    expect(zoomViewAt(v, 0.01, 0, 0, img, stage)).toEqual(fitView(img, stage));
    expect(zoomViewAt(v, 100, 500, 400, img, stage).s).toBe(4);
    const z = zoomViewAt(v, 2, 500, 400, img, stage);
    // panned far right: the left edge of the picture stops at the stage's left edge
    expect(panView(z, 10_000, 0, img, stage).x).toBe(0);
    expect(panView(z, -10_000, 0, img, stage).x).toBe(stage.w - img.w * 2);
    // narrower than the stage along an axis — centred along it
    expect(clampView({ s: 0.25, x: -50, y: 9 }, img, stage)).toEqual({ s: 0.25, x: 250, y: 275 });
  });

  it('a double tap: in to its own pixels (a large picture) and back to the fitted one', () => {
    const v = fitView(img, stage);
    const z = toggleViewAt(v, 500, 400, img, stage);
    expect(z.s).toBe(1);
    expect(toggleViewAt(z, 500, 400, img, stage)).toEqual(fitView(img, stage));
    // a small picture that fits already: 2.5 × of it
    const small = { w: 400, h: 300 };
    expect(toggleViewAt(fitView(small, stage), 500, 400, small, stage).s).toBe(2.5);
  });

  it('the wheel: a notch of a mouse zooms in by ~22 %, out by the same; a touchpad pinch is finer per unit', () => {
    expect(wheelFactor(-100, 0, false)).toBeCloseTo(Math.exp(0.2));
    expect(wheelFactor(100, 0, false) * wheelFactor(-100, 0, false)).toBeCloseTo(1);
    expect(wheelFactor(-3, 1, false)).toBeCloseTo(Math.exp(48 * 0.002));
    expect(wheelFactor(-10, 0, true)).toBeCloseTo(Math.exp(0.1));
    // Ctrl + a mouse notch: the same step as without Ctrl, not a pinch's
    expect(wheelFactor(-100, 0, true)).toBeCloseTo(Math.exp(0.2));
    expect(wheelFactor(-3, 1, true)).toBeCloseTo(Math.exp(48 * 0.002));
    // a runaway delta is capped
    expect(wheelFactor(-100_000, 0, false)).toBeCloseTo(Math.exp(0.5));
  });
});

describe('a document zoomed (T-309)', () => {
  it('«+» and «−» go by the steps of a browser, from any zoom', () => {
    expect(stepZoom(1, 1)).toBe(1.1);
    expect(stepZoom(1, -1)).toBe(0.9);
    expect(stepZoom(1.17, 1)).toBe(1.25);
    expect(stepZoom(1.17, -1)).toBe(1.1);
    expect(stepZoom(DOC_STEPS[DOC_STEPS.length - 1], 1)).toBe(5);
    expect(stepZoom(DOC_STEPS[0], -1)).toBe(0.25);
  });

  it('the scroll after a new zoom keeps the point under the finger', () => {
    expect(anchoredScroll({ left: 100, top: 200 }, 50, 50, 2)).toEqual({ left: 250, top: 450 });
    expect(anchoredScroll({ left: 0, top: 0 }, 300, 300, 0.5)).toEqual({ left: 0, top: 0 });
  });
});

describe('a text file read and written back (T-309)', () => {
  const bytes = (s: string) => new TextEncoder().encode(s);
  it('UTF-8 with its BOM and CRLF line ends — back byte for byte', () => {
    const src = new Uint8Array([0xef, 0xbb, 0xbf, ...bytes('а\r\nб\r\n')]);
    const d = decodeText(src)!;
    expect(d).toEqual({ text: 'а\r\nб\r\n', encoding: 'utf-8', bom: true, crlf: true });
    expect([...encodeText('а\nб\n', d)]).toEqual([...src]);
    expect(new TextDecoder().decode(encodeText('x\ny', { bom: false, crlf: false }))).toBe('x\ny');
  });

  it('a zero byte — no text; not UTF-8 — Windows-1251; a letter cut at the end of a partial read — still UTF-8', () => {
    expect(decodeText(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01]))).toBeNull();
    expect(decodeText(new Uint8Array([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]))).toMatchObject({ text: 'Привет', encoding: 'windows-1251' });
    const cut = bytes('привет').subarray(0, 11);
    expect(decodeText(cut, { partial: true })).toMatchObject({ text: 'приве', encoding: 'utf-8' });
  });

  it('a whole file with a bad last byte loses no letter: read as Windows-1251, not as UTF-8 without it', () => {
    // all ASCII but the last «Я» of Windows-1251 (0xDF — a lead byte of UTF-8 cut short)
    const src = new Uint8Array([...bytes('name;city\nIvan;'), 0xdf]);
    expect(decodeText(src)).toMatchObject({ text: 'name;city\nIvan;Я', encoding: 'windows-1251' });
  });

  it('mixed line ends: untouched lines keep their own, a new one gets the common; no change — the very bytes', () => {
    const src = bytes('a\r\nb\nc\r\nd\r\ne');
    const d = decodeText(src)!;
    expect(d.crlf).toBe(true);
    expect(d.mixed).toEqual({ lines: ['a', 'b', 'c', 'd', 'e'], ends: ['\r\n', '\n', '\r\n', '\r\n'] });
    const lf = (s: string) => s.replace(/\r\n/g, '\n');
    expect(new TextDecoder().decode(encodeText(lf(d.text), d))).toBe('a\r\nb\nc\r\nd\r\ne');
    // «c» changed, a line added after it: b's LF and d's CRLF stay
    expect(new TextDecoder().decode(encodeText('a\nb\nC\nnew\nd\ne', d))).toBe('a\r\nb\nC\r\nnew\r\nd\r\ne');
    // the first line removed
    expect(new TextDecoder().decode(encodeText('b\nc\nd\ne', d))).toBe('b\nc\r\nd\r\ne');
  });
});

describe('the words of the base viewer (T-309)', () => {
  it('numbers by thousands, the page of a table, a query', () => {
    expect([groupNumber(7), groupNumber(1234), groupNumber(1234567)]).toEqual(['7', '1 234', '1 234 567']);
    expect(pageWords({ table: 't', offset: 500, total: 1234, rows: new Array(500).fill([]) }, 2000)).toBe('Строки 501–1 000 из 1 234');
    expect(pageWords({ table: 't', offset: 0, total: 0, rows: [] }, 2000)).toBe('В таблице нет строк');
    expect(pageWords({ table: null, offset: 0, total: 3, rows: new Array(3).fill([]) }, 2000)).toBe('3 строки');
    expect(pageWords({ table: null, offset: 0, total: 1, rows: [[]] }, 2000)).toBe('1 строка');
    expect(pageWords({ table: null, offset: 0, total: 2001, rows: new Array(2000).fill([]) }, 2000)).toBe('первые 2 000 строк из больше 2 000');
  });
});

describe('zoom inside an html page (T-309)', () => {
  it('the snippet goes first into <head>, else after the doctype, else at the start; the page itself untouched', async () => {
    const { PAGE_ZOOM_SNIPPET: Z, withPageZoom } = await import('./pagezoom');
    expect(withPageZoom('<!DOCTYPE html><html><head lang="ru"><title>x</title></head><body>b</body></html>')).toBe(`<!DOCTYPE html><html><head lang="ru">${Z}<title>x</title></head><body>b</body></html>`);
    expect(withPageZoom('<!doctype html>\n<p>hi')).toBe(`<!doctype html>${Z}\n<p>hi`);
    expect(withPageZoom('<p>hi</p>')).toBe(`${Z}<p>hi</p>`);
    // <header> is no <head>
    expect(withPageZoom('<header>h</header>')).toBe(`${Z}<header>h</header>`);
  });
});
