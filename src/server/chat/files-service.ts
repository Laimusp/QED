/**
 * Chat file/attachment security context, serving, editing, desktop open, image retrieval,
 * SQLite browsing, and paste recovery on rewind (T-206, T-221, T-309, T-329, T-350, T-405, T-406, T-407).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CHAT_DB_ROWS_MAX,
  CHAT_PASTE_BYTES_MAX,
  agentOf,
  chatFileEditable,
  type ChatFile,
  type ChatFileDbResponse,
  type ChatFileSaveResponse,
  type ChatItem,
  type DraftPaste,
} from '../../shared/api.js';
import { agyMainHome } from '../../shared/agypaths.js';
import { qedHome } from '../../shared/settings.js';
import type { AccountManager } from '../accounts/service.js';
import { agyHostDir, readHostSpec as readAgyHostSpec } from '../agy/launch.js';
import { codexHostDir } from '../codex/session.js';
import { HttpError } from '../http-error.js';
import type { SessionRegistry } from '../state.js';
import type { SubagentManager } from '../subagent.js';
import {
  MCP_ATTACH_FILE_TOOL,
  codexGeneratedImageDirs,
  isAllowedUserUploadPath,
  isCodexGeneratedImageExt,
  verifyServingPath,
  type AttachSecurityContext,
  type AttachmentStore,
} from './attachments.js';
import { messageFilesRoot, type MessageOriginals } from './delivery.js';
import { fileType, namedFileEntries, openInProgram, saveFileBytes } from './files.js';
import type { ChatHub } from './hub.js';
import type { ChatImages } from './images.js';
import { PASTES_SUBDIR, pasteFilesRoot, pasteFilesSessionDir, safePasteSessionName } from './pastes.js';
import { readDb } from './sqlite.js';
import type { UserImageBytes } from './types.js';
import { chatUploadsRoot, chatUploadsSessionDir } from './uploads.js';

export interface ChatFilesServiceHost {
  settingsFile: string;
  looseRoot: string;
  sessions: SessionRegistry;
  accounts: AccountManager;
  chat: ChatHub;
  images: ChatImages;
  originals: MessageOriginals;
  attachments: AttachmentStore;
  subagents: SubagentManager;
  log: (line: string) => void;
  openChat: (id: string) => string | null;
}

export class ChatFilesService {
  constructor(private readonly host: ChatFilesServiceHost) {}

  /** Upload directories belonging strictly to `owner` (own cwd, loose chats root if moved, fallback tmpdir, T-405). */
  private userUploadDirsFor(owner: string): string[] {
    const info = this.host.sessions.get(owner) ?? this.host.subagents.historicalSession(owner);
    const cwd = info?.cwd ?? '';
    const dirs: string[] = [];
    if (cwd) dirs.push(chatUploadsSessionDir(cwd, owner));
    dirs.push(chatUploadsSessionDir(this.host.looseRoot, owner));
    dirs.push(chatUploadsSessionDir('', owner));
    return dirs;
  }

  /** Per-session directories allowed strictly when serving user-attached paste files of `owner` (T-406). */
  private userPasteDirsFor(owner: string, storedRealPath?: string): string[] {
    const info = this.host.sessions.get(owner) ?? this.host.subagents.historicalSession(owner);
    const dirs: string[] = [pasteFilesSessionDir('', owner)];
    if (info?.cwd) dirs.push(pasteFilesSessionDir(info.cwd, owner));
    dirs.push(pasteFilesSessionDir(this.host.looseRoot, owner));
    // Handle a loose chat moved to a project (or vice versa): allow the recorded session paste folder only if its leaf matches `owner`.
    if (storedRealPath) {
      const folder = path.dirname(storedRealPath);
      const parent = path.dirname(folder);
      if (path.basename(folder) === safePasteSessionName(owner) && path.basename(parent) === PASTES_SUBDIR) {
        dirs.push(folder);
      }
    }
    return dirs;
  }

  /** Best-effort recovery of pasted TXT attachments when rewinding a user message whose files still exist on disk (T-406). */
  recoverRewindPastes(owner: string, items: readonly ChatItem[], itemIds: readonly string[]): DraftPaste[] {
    if (!this.host.originals) return [];
    const out: DraftPaste[] = [];
    const seenTokens = new Set<string>();
    for (const id of itemIds) {
      const files = this.host.originals.filesForItem(owner, items, id);
      if (!files?.length) continue;
      for (const f of files) {
        if (!f.token || seenTokens.has(f.token)) continue;
        const check = verifyServingPath(
          f.path,
          this.attachSecurityContext(owner, { extraAllowedUserUploadDirs: this.userPasteDirsFor(owner, f.realPath) }),
          f.realPath,
        );
        if (!check.ok) continue;
        try {
          const st = fs.statSync(check.realPath);
          if (!st.isFile() || st.size > CHAT_PASTE_BYTES_MAX) continue;
          const content = fs.readFileSync(check.realPath, 'utf8');
          if (!content) continue;
          const m = /\[Файл\s+(\d+)\]/i.exec(f.token);
          const index = m ? Number(m[1]) : out.length + 1;
          seenTokens.add(f.token);
          out.push({ id: `rewind:${out.length + 1}`, index, token: f.token, name: f.name, text: content });
        } catch {
          /* skip unreadable file */
        }
      }
    }
    return out;
  }

  /** Security context for validating or serving chat attachments for session `id` (T-350, T-405, T-406, T-407). */
  attachSecurityContext(
    id: string,
    opts?: { allowUserUploads?: boolean; extraAllowedUserUploadDirs?: readonly string[]; allowCodexGeneratedImages?: boolean },
  ): AttachSecurityContext {
    const owner = this.host.sessions.resolve(id);
    const info = this.host.sessions.get(owner) ?? this.host.subagents.historicalSession(owner);
    const cwd = info?.cwd ?? '';
    const extraBlockedDirs: string[] = [
      this.host.images.rootDir,
      codexHostDir(),
      agyHostDir(),
      messageFilesRoot(''),
      chatUploadsRoot(''),
      chatUploadsRoot(this.host.looseRoot),
      pasteFilesRoot(''),
      pasteFilesRoot(this.host.looseRoot),
    ];
    if (cwd) {
      extraBlockedDirs.push(messageFilesRoot(cwd));
      extraBlockedDirs.push(chatUploadsRoot(cwd));
      extraBlockedDirs.push(pasteFilesRoot(cwd));
    }
    const allowedScratchDirs: string[] = [];
    if (info && agentOf(info) === 'antigravity' && info.agy_session) {
      const serverHome = readAgyHostSpec(owner)?.server?.home;
      if (serverHome) {
        allowedScratchDirs.push(path.join(serverHome, '.gemini', 'antigravity-cli', 'brain', info.agy_session, 'scratch'));
      }
      allowedScratchDirs.push(path.join(agyMainHome(), '.gemini', 'antigravity-cli', 'brain', info.agy_session, 'scratch'));
    }
    const allowedUserUploadDirs = [
      ...(opts?.allowUserUploads ? this.userUploadDirsFor(owner) : []),
      ...(opts?.extraAllowedUserUploadDirs ?? []),
    ];
    const allowedCodexGeneratedImageDirs =
      opts?.allowCodexGeneratedImages && info && agentOf(info) === 'codex'
        ? codexGeneratedImageDirs(os.homedir(), { ...process.env, ...this.host.accounts.envForSync('codex', info.account_id) })
        : [];
    return {
      cwd,
      settingsFile: this.host.settingsFile,
      qedHomeDir: qedHome(),
      extraBlockedDirs,
      ...(allowedScratchDirs.length ? { allowedScratchDirs } : {}),
      ...(allowedUserUploadDirs.length ? { allowedUserUploadDirs } : {}),
      ...(allowedCodexGeneratedImageDirs.length ? { allowedCodexGeneratedImageDirs } : {}),
    };
  }

  /**
   * `GET /api/sessions/:id/file?path=[&item=]` (T-206, T-221, T-350, T-405, T-406, T-407): a file the chat named,
   * uploaded or pasted by the user in their message, explicitly attached via `SendUserFile` / `mcp__qed__attach_file`,
   * generated by a confirmed Codex `ImageGeneration` step under `<codexHome>/generated_images/`, or surfaced from an
   * allowed finished child subagent result — no other path is reachable from here. Re-verifies symlink, TOCTOU and
   * service-path protections on every request.
   */
  async chatFile(id: string, file: string, itemId?: string, opts?: { requireExists?: boolean }): Promise<ChatFile> {
    if (!file) throw new HttpError(400, { error: 'какой файл — нужен ?path=' });
    const owner = this.host.openChat(id);
    if (!owner) throw new HttpError(404, { error: 'сессия не найдена — возможно, уже закрыта' });
    await this.host.chat.whenReady(owner);
    const hits = namedFileEntries(this.host.chat.composedItems(owner), file, itemId);
    if (!hits.length) throw new HttpError(404, { error: 'этого файла в чате нет' });

    const info = this.host.sessions.get(owner) ?? this.host.subagents.historicalSession(owner);
    let missingHit: ChatFile | null = null;
    for (const hit of hits) {
      let expectedRealPath: string | undefined;
      let secOwner = owner;
      let secOpts: { allowUserUploads?: boolean; extraAllowedUserUploadDirs?: readonly string[]; allowCodexGeneratedImages?: boolean } | undefined;
      if (hit.item.kind === 'user') {
        const stored = this.host.originals.findUserFile(owner, hit.file.path);
        if (stored) {
          expectedRealPath = stored.realPath;
          secOpts = { extraAllowedUserUploadDirs: this.userPasteDirsFor(owner, stored.realPath) };
        } else if (isAllowedUserUploadPath(hit.file.path, this.userUploadDirsFor(owner))) {
          secOpts = { allowUserUploads: true };
        } else {
          continue;
        }
      } else if (hit.item.kind === 'tool' && hit.item.name === MCP_ATTACH_FILE_TOOL) {
        if (hit.item.status !== 'ok') continue;
        const grant = this.host.attachments.findGrantForFile(owner, hit.file.path, hit.item.id);
        if (!grant) continue;
        expectedRealPath = grant.file.realPath;
      } else if (hit.item.kind === 'tool' && hit.item.name === 'ImageGeneration') {
        if (hit.item.status !== 'ok' || hit.file.kind !== 'image' || !isCodexGeneratedImageExt(hit.file.path)) continue;
        if (info && agentOf(info) === 'codex') {
          secOpts = { allowCodexGeneratedImages: true };
        }
      } else if (hit.item.kind === 'agent') {
        if (!hit.item.agent || hit.item.status !== 'ok') continue;
        const access = this.host.subagents.canParentAccessChildFile(owner, hit.item.agent, hit.file.path);
        if (!access.allowed) continue;
        expectedRealPath = access.expectedRealPath;
        secOwner = hit.item.agent;
      }

      const check = verifyServingPath(hit.file.path, this.attachSecurityContext(secOwner, secOpts), expectedRealPath);
      if (check.ok) return hit.file;
      if (check.kind === 'missing' && !missingHit) missingHit = hit.file;
    }

    if (missingHit) {
      if (opts?.requireExists) throw new HttpError(404, { error: 'файла уже нет на диске' });
      return missingHit;
    }
    throw new HttpError(404, { error: 'этого файла в чате нет' });
  }

  /**
   * `GET /api/sessions/:id/image?item=&index=` (T-329): a picture attached by the person to a chat message of the
   * session — served from the journal (Claude Code, Antigravity), localImage (Codex), or recently saved upload files
   * (queued/held messages). 400 — bad query; 404 — no such session or picture.
   */
  async chatImage(id: string, item: string, index: number): Promise<UserImageBytes> {
    if (!item) throw new HttpError(400, { error: 'какое сообщение — нужен ?item=' });
    if (!Number.isInteger(index) || index < 0 || index >= 64) throw new HttpError(400, { error: 'номер картинки — целое число от 0' });
    const owner = this.host.openChat(id);
    if (!owner) throw new HttpError(404, { error: 'сессия не найдена — возможно, уже закрыта' });
    await this.host.chat.whenReady(owner);
    const img = await this.host.chat.userImage(owner, item, index);
    if (!img) throw new HttpError(404, { error: 'этой картинки в чате нет' });
    return img;
  }

  /**
   * `POST /api/sessions/:id/file/open` (ChatFileOpenRequest, T-206): a document or media file of the chat opens in its
   * program on this PC (the device's refusal is the HTTP layer's). 400 — another kind; 404 — as `chatFile`, or the file
   * is gone from the disk; 409 — it cannot be started (why).
   */
  async openChatFile(id: string, body: Record<string, unknown>): Promise<void> {
    const item = typeof body.item === 'string' && body.item ? body.item : undefined;
    const f = await this.chatFile(id, typeof body.path === 'string' ? body.path : '', item);
    if (!['table', 'doc', 'video', 'audio'].includes(f.kind) || fileType(f.path)?.kind !== f.kind) {
      throw new HttpError(400, { error: 'в программе ПК открываются только таблицы, документы, видео и звук' });
    }
    if (!fs.existsSync(f.path)) throw new HttpError(404, { error: 'файла уже нет на диске' });
    const why = openInProgram(f.path);
    if (why) throw new HttpError(409, { error: why });
    this.host.log(`открыл файл чата программой ПК: ${f.path}`);
  }

  /**
   * `PUT /api/sessions/:id/file?path=` (T-309): the board saves a file of the chat it edited — a text, a csv, the cells
   * of a workbook — the PC board and the devices alike. 400 — not a kind the board edits; 404 — as `chatFile`, or the
   * file is gone; 409 — changed on the disk since the board read it, or a program holds it; 428 — no `If-Match`.
   */
  async saveChatFile(id: string, file: string, bytes: Buffer, ifMatch: string | undefined, itemId?: string): Promise<ChatFileSaveResponse> {
    const f = await this.chatFile(id, file, itemId);
    if (!chatFileEditable(f.path)) throw new HttpError(400, { error: 'этот файл в чате не правится — открой его в программе' });
    const r = await saveFileBytes(f.path, bytes, ifMatch);
    if (!r.ok) throw new HttpError(r.status, { error: r.error, ...(r.code ? { code: r.code } : {}) });
    this.host.log(`сохранил файл чата: ${f.path} (${r.size} Б)`);
    return { etag: r.etag, size: r.size };
  }

  /**
   * `GET|POST /api/sessions/:id/file/db` (T-309): a SQLite base of the chat — its tables and a page of rows of one
   * (`table`), or the rows of the person's query (`sql`), read in a process of its own (sqlite.ts); `signal` — the asker
   * went away, the read is stopped. 400 — not a base, a wrong or too long query (why); 404 — as `chatFile`.
   */
  async chatFileDb(
    id: string,
    file: string,
    ask: { table?: string; offset?: number; limit?: number; sql?: string },
    signal?: AbortSignal,
    itemId?: string,
  ): Promise<ChatFileDbResponse> {
    const f = await this.chatFile(id, file, itemId);
    const r = await readDb(
      ask.sql !== undefined
        ? { mode: 'query', file: f.path, sql: ask.sql }
        : { mode: 'table', file: f.path, table: ask.table, offset: ask.offset ?? 0, limit: ask.limit ?? CHAT_DB_ROWS_MAX },
      undefined,
      signal,
    );
    if (!r.ok) throw new HttpError(400, { error: r.error });
    return r.data;
  }
}
