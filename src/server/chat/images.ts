/**
 * Pictures of a message from the chat (T-064, SPEC §«Сессии, обработчики, живое состояние» «Чат»): the board sends their bytes (ChatSendRequest.images), the
 * server keeps each as a file and pastes its absolute path into Claude Code's input after the text (input.ts). Checked
 * live on 2.1.310 in T-064: a paste that is the absolute path of a png, jpg/jpeg, gif or webp (several — space between)
 * Claude Code reads at once as the picture itself, puts `[Image #N]` into the input and writes the picture into the
 * journal (base64, made smaller). It also writes a line of its own for Claude with the file's path
 * («[Image: source: C:\…\a.png]»), and Claude may open the file later: files stay IMAGE_KEEP_MS, older ones go when
 * new pictures come (at most once in PRUNE_EVERY_MS).
 *
 * The kind of a picture is told by its first bytes, not by the board's word: the extension Claude Code checks comes
 * from them. Files of one session lie in a folder of their own; writing and clearing go one after another, so the
 * clearing never takes away the folder a message is being written into.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CHAT_IMAGES_BYTES_MAX, CHAT_IMAGES_MAX } from '../../shared/api.js';
import { ChatRefusal } from './asks.js';

/** How long a picture's file is kept. */
export const IMAGE_KEEP_MS = 7 * 86_400_000;
/** Old files are looked for at most this often. */
export const PRUNE_EVERY_MS = 3_600_000;

/** Where the pictures lie by default: a folder of the system's temporary one (outside any project — git sees none). */
export function defaultImageDir(): string {
  return path.join(os.tmpdir(), 'qed-images');
}

export type ImageExt = 'png' | 'jpg' | 'gif' | 'webp';

/** Content-Type of each supported picture kind (`imageExt`). */
export const IMAGE_MIME: Readonly<Record<ImageExt, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

/** The kind of a picture by its first bytes: the file's extension; null — none Claude Code takes. */
export function imageExt(b: Buffer): ImageExt | null {
  if (b.length >= 8 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a) return 'png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.length >= 6 && /^GIF8[79]a$/.test(b.toString('latin1', 0, 6))) return 'gif';
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

/** Validated raster picture bytes and safe MIME by first bytes; null — not png/jpeg/gif/webp. */
export function imagePayload(bytes: Buffer): { bytes: Buffer; mime: string } | null {
  const ext = imageExt(bytes);
  return ext ? { bytes, mime: IMAGE_MIME[ext] } : null;
}

const MB = 1024 * 1024;

/**
 * `images` of a request body → the pictures' bytes, in order; absent — none. Not a list of base64 strings, more than
 * CHAT_IMAGES_MAX, more than CHAT_IMAGES_BYTES_MAX together, not a png, jpeg, gif or webp → ChatRefusal 400; `fix` —
 * what to do about too many (a message of the chat goes in parts, a new task keeps fewer).
 */
export function decodeImages(v: unknown, fix = 'отправь их частями'): Buffer[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new ChatRefusal(400, 'картинки: нужен список строк base64 (поле images)');
  if (v.length > CHAT_IMAGES_MAX) throw new ChatRefusal(400, `картинок больше ${CHAT_IMAGES_MAX} — ${fix}`);
  let total = 0;
  return (v as string[]).map((s, i) => {
    const b = Buffer.from(s, 'base64');
    total += b.length;
    if (total > CHAT_IMAGES_BYTES_MAX) throw new ChatRefusal(400, `картинки вместе больше ${CHAT_IMAGES_BYTES_MAX / MB} МБ — ${fix}`);
    if (!imageExt(b)) throw new ChatRefusal(400, `картинка ${i + 1}: это не png, jpeg, gif или webp`);
    return b;
  });
}

/** A folder name of a session id: letters, digits, `-` and `_` only. */
function folderOf(session: string): string {
  return session.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128) || '_';
}

/** The files of the chat's pictures. */
export class ChatImages {
  /** writing and clearing, one after another */
  private chain: Promise<unknown> = Promise.resolve();
  private prunedAt = -Infinity;

  constructor(
    private readonly dir: string = defaultImageDir(),
    private readonly now: () => number = Date.now,
    private readonly log: (line: string) => void = () => {},
  ) {}

  get rootDir(): string {
    return this.dir;
  }

  /** Writes the pictures of a message of `session`: their absolute paths, in order. Rejects when the disk refuses. */
  save(session: string, images: readonly Buffer[]): Promise<string[]> {
    if (!images.length) return Promise.resolve([]);
    const run = this.chain.then(() => this.write(session, images));
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async write(session: string, images: readonly Buffer[]): Promise<string[]> {
    if (this.now() - this.prunedAt >= PRUNE_EVERY_MS) {
      this.prunedAt = this.now();
      await this.prune();
    }
    const folder = path.join(this.dir, folderOf(session));
    await fs.mkdir(folder, { recursive: true });
    const stamp = new Date(this.now()).toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
    const tag = randomBytes(3).toString('hex');
    const files: string[] = [];
    for (const [i, b] of images.entries()) {
      const file = path.join(folder, `${stamp}-${tag}-${i + 1}.${imageExt(b) ?? 'png'}`);
      await fs.writeFile(file, b);
      files.push(file);
    }
    return files;
  }

  /** Files older than IMAGE_KEEP_MS go, and folders left empty; whatever fails stays for the next time. */
  private async prune(): Promise<void> {
    const edge = this.now() - IMAGE_KEEP_MS;
    let gone = 0;
    for (const d of await fs.readdir(this.dir, { withFileTypes: true }).catch(() => [])) {
      if (!d.isDirectory()) continue;
      const folder = path.join(this.dir, d.name);
      const names = await fs.readdir(folder).catch(() => null);
      if (!names) continue;
      let left = names.length;
      for (const name of names) {
        const file = path.join(folder, name);
        const st = await fs.stat(file).catch(() => null);
        if (!st || !st.isFile() || st.mtimeMs >= edge) continue;
        if (await fs.rm(file, { force: true }).then(() => true, () => false)) {
          left--;
          gone++;
        }
      }
      if (left === 0) await fs.rmdir(folder).catch(() => undefined);
    }
    if (gone) this.log(`чат: убраны картинки старше ${IMAGE_KEEP_MS / 86_400_000} дней — ${gone}`);
  }
}

export {
  ATTACHED_FILES_CLOSE,
  ATTACHED_FILES_OPEN,
  ChatUploads,
  UPLOAD_KEEP_MS,
  UPLOAD_NAME_MAX,
  UPLOAD_PRUNE_EVERY_MS,
  UPLOADS_SUBDIR,
  appendAttachedFiles,
  chatUploadsRoot,
  chatUploadsSessionDir,
  decodeUploadFiles,
  extractAttachedFiles,
  hasAttachedFiles,
  sanitizeUploadName,
  stripAttachedFiles,
  type DecodedUploadFile,
} from './uploads.js';
