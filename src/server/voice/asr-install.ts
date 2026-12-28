import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { link, mkdir, mkdtemp, rm, stat, statfs } from 'node:fs/promises';
import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Network } from './network.js';
import { activeProxy } from './network.js';
import { isKnownKind, openTunnel } from './proxy.js';
import { ASR_VERSION, AsrError, type Bridge } from './asr-bridge.js';

export const GIGA = '058bf20a7e3ad2184b25178aa4ec00fcaf6f7622d4563641521d0e98f6b7448b';
const GIGA_FILE = 'GigaAM-Dev-Q8_0.gguf';
const giga = {
  bytes: 255076352, sha256: GIGA,
  url: 'https://huggingface.co/alesha-pro/GigaAM-Dev-GGUF/resolve/102584fc3d286fb9bbfdffdec223141fe8000a2f/' + GIGA_FILE,
};
const EXE = 'qed-asr.exe';
const binary = {
  bytes: 19002880, sha256: 'd015b699d56b2f8ac8e3f3f415e455cf924af97706abd61b807112800568f88b',
  // Public QED ASR release asset, pinned independently of the publisher's account name.
  url: 'https://api.github.com/repositories/1455716648/releases/assets/959792648',
};
const MAX_MODEL = 8 * 1024 ** 3;
type Artifact = typeof giga;
export type Upload = { name: string; stream: IncomingMessage; signal: AbortSignal };

export function asrHome() {
  const base = process.env.QED_ASR_HOME || (process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'QED-ASR'));
  if (!base || !path.isAbsolute(base) || process.platform !== 'win32' || process.arch !== 'x64') {
    throw new AsrError('Для локальной диктовки нужна Windows x64 и видеокарта с Vulkan');
  }
  return base;
}

async function space(dir: string, bytes: number) {
  const disk = await statfs(dir);
  if (disk.bavail * disk.bsize < bytes) throw new AsrError('На диске мало места → освободи место и повтори установку');
}

async function get(url: URL, network: Network, signal: AbortSignal, redirects = 0): Promise<IncomingMessage> {
  if (url.protocol !== 'https:' || url.username || url.password || url.port || redirects > 6) throw new AsrError('Неверный адрес загрузки');
  const proxy = activeProxy(network);
  if (proxy && !isKnownKind(proxy)) throw new AsrError('Проверь вид прокси в настройках сети');
  const socket = proxy ? await openTunnel(proxy, url.hostname, 443, signal) : undefined;
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const headers = url.hostname === 'api.github.com'
      ? { 'User-Agent': 'QED-ASR/' + ASR_VERSION, Accept: 'application/octet-stream' }
      : undefined;
    https.get(url, { agent: false, headers, signal, ...(socket ? { socket, servername: url.hostname } : {}) }, resolve).on('error', reject);
  });
  const code = response.statusCode;
  const to = response.headers.location;
  if (code === 200) return response;
  response.destroy();
  if (code && [301,302,303,307,308].includes(code) && to) return get(new URL(to, url), network, signal, redirects + 1);
  throw new AsrError(`Не удалось скачать комплект (HTTP ${code}) → проверь соединение и повтори`, 502);
}

async function save(stream: IncomingMessage, file: string, bytes: number, signal: AbortSignal, expected?: string) {
  let total = 0;
  const hash = createHash('sha256');
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      total += chunk.length;
      if (total > bytes) return callback(new AsrError('Файл превышает допустимый размер', 413));
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  await pipeline(stream, meter, createWriteStream(file, { flags: 'wx' }), { signal });
  const sha = hash.digest('hex');
  if (total !== bytes || (expected && sha !== expected)) throw new AsrError('Проверка файла не прошла → скачай его заново');
  return sha;
}

async function download(file: string, artifact: Artifact, network: Network, abort?: AbortSignal) {
  const timeout = AbortSignal.timeout(600_000);
  const signal = abort ? AbortSignal.any([abort, timeout]) : timeout;
  try {
    const stream = await get(new URL(artifact.url), network, signal);
    await save(stream, file, artifact.bytes, signal, artifact.sha256);
  } catch (e) {
    if (e instanceof AsrError) throw e;
    throw new AsrError('Не удалось скачать комплект → проверь сеть, прокси и свободное место', 502);
  }
}

export async function verified(file: string, expected: Artifact): Promise<boolean> {
  const info = await stat(file).catch(() => null);
  if (!info) return false;
  const hash = createHash('sha256');
  if (info.isFile() && info.size === expected.bytes) {
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    if (hash.digest('hex') === expected.sha256) return true;
  }
  throw new AsrError('Движок повреждён → переустанови локальную диктовку');
}

/** Publish a complete, verified file once, without ever replacing the winner of a concurrent install. */
export async function executable(network?: Network, signal?: AbortSignal) {
  const dir = path.join(asrHome(), 'bin', ASR_VERSION, binary.sha256);
  const dest = path.join(dir, EXE);
  if (await verified(dest, binary)) return dest;
  if (!network) return null;
  await mkdir(dir, { recursive: true });
  await space(dir, binary.bytes);
  const tmp = await mkdtemp(path.join(dir, '.stage-'));
  try {
    const file = path.join(tmp, EXE);
    await download(file, binary, network, signal);
    try { await link(file, dest); }
    catch (e) { if (!await verified(dest, binary)) throw e; }
    return dest;
  } finally { await rm(tmp, { recursive: true, force: true }); }
}

export function uploadInfo(upload: Upload) {
  let name = '';
  try { name = decodeURIComponent(upload.name); } catch { /* rejected below */ }
  if (!/^[^<>:"/\\|?*\x00-\x1f]{1,140}\.gguf$/iu.test(name) || /^(con|nul|prn|aux|com\d|lpt\d)(\.|$)/i.test(name)) {
    throw new AsrError('Выбери один файл .gguf с коротким именем', 400);
  }
  const bytes = Number(upload.stream.headers['content-length']);
  if (!Number.isSafeInteger(bytes) || bytes < 24 || bytes > MAX_MODEL) throw new AsrError('Нужен непустой GGUF до 8 ГБ', 413);
  return { name, bytes };
}

export async function importModel(bridge: Bridge, device: string | null, network: Network, upload?: Upload) {
  const { name, bytes } = upload ? uploadInfo(upload) : { name: GIGA_FILE, bytes: giga.bytes };
  const home = asrHome();
  await space(home, bytes * 2);
  const tmp = await mkdtemp(path.join(home, '.import-'));
  try {
    const file = path.join(tmp, name);
    const sha = upload ? await save(upload.stream, file, bytes, upload.signal) : GIGA;
    if (!upload) await download(file, giga, network);
    const reply = await bridge.request('import', { path: file, device, expectedSha256: sha }, undefined, upload?.signal);
    if ((reply.model as { id?: string })?.id !== sha) throw new AsrError('Модель не прошла проверку');
    return sha;
  } finally { await rm(tmp, { recursive: true, force: true }); }
}
