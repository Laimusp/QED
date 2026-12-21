/**
 * T-208: a full state to a device goes compressed — ~1.9 MB of JSON through a mobile network and the VPS after each
 * switch of project on the phone.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import zlib from 'node:zlib';
import { JSON_PACK_MIN_BYTES, sendPackedJson } from './http.js';

describe('sendPackedJson (T-208)', () => {
  const big = { tasks: Array.from({ length: 400 }, (_, i) => ({ id: `T-${i}`, body: 'Тело карточки с ответом Claude. '.repeat(20) })) };
  const small = { ok: true };
  let server: http.Server;
  let port = 0;
  beforeAll(async () => {
    server = http.createServer((req, res) => void sendPackedJson(req, res, 200, req.url === '/big' ? big : small));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  const get = (p: string, accept?: string) =>
    new Promise<{ headers: http.IncomingHttpHeaders; raw: Buffer }>((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path: p, headers: accept ? { 'accept-encoding': accept } : {} }, (res) => {
        const parts: Buffer[] = [];
        res.on('data', (b: Buffer) => parts.push(b));
        res.on('end', () => resolve({ headers: res.headers, raw: Buffer.concat(parts) }));
      });
      req.on('error', reject);
    });

  it('by Accept-Encoding: brotli, else gzip, else as it is; a small answer as it is; the same JSON after unpacking', async () => {
    const text = JSON.stringify(big);
    expect(Buffer.byteLength(text)).toBeGreaterThan(JSON_PACK_MIN_BYTES);
    const br = await get('/big', 'gzip, deflate, br, zstd');
    expect(br.headers['content-encoding']).toBe('br');
    expect(br.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(br.headers.vary).toBe('Accept-Encoding');
    expect(Number(br.headers['content-length'])).toBe(br.raw.length);
    expect(br.raw.length).toBeLessThan(Buffer.byteLength(text) / 10);
    expect(zlib.brotliDecompressSync(br.raw).toString('utf8')).toBe(text);
    const gz = await get('/big', 'br;q=0, gzip');
    expect(gz.headers['content-encoding']).toBe('gzip');
    expect(zlib.gunzipSync(gz.raw).toString('utf8')).toBe(text);
    const plain = await get('/big');
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.raw.toString('utf8')).toBe(text);
    const tiny = await get('/small', 'br');
    expect(tiny.headers['content-encoding']).toBeUndefined();
    expect(JSON.parse(tiny.raw.toString('utf8'))).toEqual(small);
  });
});
