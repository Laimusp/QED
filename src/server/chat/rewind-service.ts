/**
 * Chat rewind orchestration across Claude Code (terminal keys, compaction-boundary journal cut,
 * `--rewind-files`, relaunch) and driven agents (Codex & Antigravity item/turn rewind and file undo)
 * (T-078, T-210, T-212, T-229, T-233, T-254, T-326, T-406).
 */
import fs from 'node:fs';
import { agentOf, capsOf, isDrivenAgent, type ChatItem, type ChatRewindResponse, type DraftPaste } from '../../shared/api.js';
import { AGENT_LABEL } from '../../shared/labels.js';
import type { AgentRegistry } from '../agent/driver.js';
import { HttpError } from '../http-error.js';
import type { PtyBackend } from '../pty.js';
import { scrubEnv } from '../sessions.js';
import type { SessionRegistry } from '../state.js';
import { ChatRefusal } from './asks.js';
import type { ChatHub } from './hub.js';
import { SEND_NOT_LIVE, type ChatInput } from './input.js';
import { compactionAfter, planCut } from './journalcut.js';
import {
  REWIND_BUSY,
  REWIND_FILES_CLAUDE,
  REWIND_GONE,
  REWIND_NOT_HERE,
  REWIND_RUNNING,
  REWIND_STARTING,
  rewindFiles,
  rewindInTerminal,
  rewindTarget,
} from './rewind.js';
import { rewindMark, writeRewindMark } from './rewindmark.js';

export interface RewindDrivenHost {
  sessions: Pick<SessionRegistry, 'get'>;
  chat: Pick<ChatHub, 'items' | 'readNow'> & Partial<Pick<ChatHub, 'displayUserText'>>;
  agents: Pick<AgentRegistry, 'of'>;
  log: (line: string) => void;
  chatInputBlock: (id: string, allowWhenNeedsInput?: boolean) => string | null;
  recoverRewindPastes?: (owner: string, items: readonly ChatItem[], itemIds: readonly string[]) => DraftPaste[];
}

export interface ChatRewindServiceHost extends RewindDrivenHost {
  sessions: SessionRegistry;
  pty: PtyBackend;
  chat: ChatHub;
  input: ChatInput;
  agents: AgentRegistry;
  cancelChatClose: (id: string) => void;
  restarting: (id: string) => boolean;
  recoverRewindPastes: (owner: string, items: readonly ChatItem[], itemIds: readonly string[]) => DraftPaste[];
  relaunch: (owner: string, prepare: (conv: string, signal: AbortSignal) => Promise<void>, what: string) => Promise<void>;
}

/**
 * The rewind of a session of a driven agent (T-229 Codex, T-249 Antigravity, T-326): to before the person's message
 * `to` (returns its text into the field), or — when `AGENT_CAPS.rewind === 'items'` — to any rewindable item of the
 * agent (returns `text: ''`). `files` (T-233, T-254, T-326) reverts the agent's own edits strictly after `to`, by
 * their diffs; files changed since stay and a chat note names them.
 */
export async function rewindDrivenSession(
  host: RewindDrivenHost,
  owner: string,
  to: string,
  files: boolean,
): Promise<ChatRewindResponse> {
  const refused = host.chatInputBlock(owner);
  if (refused) throw new HttpError(409, { error: refused });
  const info = host.sessions.get(owner);
  const caps = capsOf(info);
  const name = AGENT_LABEL[agentOf(info)];
  const items = host.chat.items(owner);
  // UI2: restrict pending-question checks and target lookup to the current conversation (strictly after latest `clear`).
  let clearAt = -1;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind === 'note' && it.note === 'clear') {
      clearAt = i;
      break;
    }
  }
  const conv = clearAt >= 0 ? items.slice(clearAt + 1) : items;
  if (conv.some((i) => (i.kind === 'question' && !!i.ask && !i.answers && !i.declined) || (i.kind === 'plan' && !!i.ask && !i.outcome))) {
    throw new HttpError(409, { error: `${name} ждёт ответ на вопрос → ответь или отмени вопрос, потом откатывай` });
  }
  const item = conv.find((i) => i.id === to);
  if (!item) throw new HttpError(409, { error: REWIND_GONE });
  if (caps.rewind === 'turns' && item.kind !== 'user') throw new HttpError(409, { error: `у ${name} откат — только к сообщению человека → выбери своё сообщение` });
  if (item.kind === 'note' || (item.kind === 'text' && item.live) || (item.kind === 'user' && item.queued)) {
    throw new HttpError(409, { error: `это место в разговоре ${name} нельзя откатить → выбери сообщение или шаг ответа` });
  }
  const d = host.agents.of(info);
  if (!d?.has(owner)) throw new HttpError(409, { error: SEND_NOT_LIVE });
  let text = '';
  let backPastes: DraftPaste[] = [];
  if (item.kind === 'user') {
    // when whole turns go together, `turnOf` groups the turn's messages so nothing typed is lost; item-level steer
    // messages return their own id from `turnOf` so earlier surviving messages are never merged in
    const turn = d.turnOf(owner, to);
    const gone = turn ? conv.filter((i): i is typeof item => i.kind === 'user' && d.turnOf(owner, i.id) === turn) : [item];
    text =
      gone
        .map((i) => host.chat.displayUserText?.(owner, i.id, i.text) ?? i.text)
        .filter(Boolean)
        .join('\n\n') || (host.chat.displayUserText?.(owner, item.id, item.text) ?? item.text);
    backPastes = host.recoverRewindPastes?.(owner, items, gone.map((i) => i.id)) ?? [];
  }
  let back = false;
  let warning: string | undefined;
  try {
    const r = await d.rewind(owner, to, files);
    back = r.files;
    warning = r.warning;
    if (r.kept.length) host.log(`чат: при откате не вернулись файлы, их меняли после ${name}: ${r.kept.join(', ')}`);
  } catch (e) {
    throw e instanceof ChatRefusal ? new HttpError(e.status, { error: e.message }) : e;
  }
  host.log(`чат: разговор ${name} откачен${item.kind === 'user' ? ' до сообщения человека' : ` до ответа ${name}`}${back ? ', файлы возвращены' : ''}`);
  // Sync the chat channel before replying so boards drop the rewound rows before text returns to the composer.
  await host.chat.readNow(owner);
  return { text, files: back, ...(backPastes.length ? { pastes: backPastes } : {}), ...(warning ? { warning } : {}) };
}

export class ChatRewindService {
  constructor(private readonly host: ChatRewindServiceHost) {}

  /**
   * `POST /api/sessions/:id/rewind` (ChatRewindRequest, T-078, T-210, T-212): the conversation rewound to item `to` — to
   * before the person's message (it and all after it go, its text is the answer: the field takes it), or to an item of
   * Claude's (it stays with its step, all after it goes). The person's message — by Claude Code's keys in its terminal
   * (~1 s), the rewind's line written into the journal after them (T-210); keys that did not go, and an item of Claude's,
   * — by a new start of Claude Code on the conversation cut in its journal (a few seconds, T-212). Either way the cut
   * stays after any later start, and the chat drops the same items on every board (chat/rewind.ts). `files` — the files
   * Claude changed go back to before the person's message too. In the session's queue of messages: those sent meanwhile
   * go after it.
   */
  async rewindChat(id: string, body: Record<string, unknown>): Promise<ChatRewindResponse> {
    const owner = this.host.sessions.resolve(id);
    if (!this.host.sessions.get(owner)) throw new HttpError(404, { error: 'сессия не найдена — возможно, уже закрыта' });
    this.host.cancelChatClose(owner);
    const to = typeof body.to === 'string' ? body.to.trim() : '';
    if (!to || to.length > 200) throw new HttpError(400, { error: 'откат: не указано сообщение (поле to)' });
    if (body.files !== undefined && typeof body.files !== 'boolean') throw new HttpError(400, { error: 'откат: files — да или нет' });
    const files = body.files === true;
    if (isDrivenAgent(this.host.sessions.get(owner)?.agent)) return this.rewindDriven(owner, to, files);
    const block = (): string | null => {
      const refused = this.host.chatInputBlock(owner);
      if (refused) return refused;
      const state = this.host.sessions.get(owner)?.state;
      if (state === 'running') return REWIND_RUNNING;
      if (state === 'starting') return REWIND_STARTING;
      return null;
    };
    const refused = block() ?? (this.host.input.busy(owner) || this.host.restarting(owner) ? REWIND_BUSY : null);
    if (refused) throw new HttpError(409, { error: refused });
    const point = await this.host.chat.cutPoint(owner, to);
    if (!point) throw new HttpError(409, { error: this.host.chat.items(owner).some((i) => i.id === to) ? REWIND_NOT_HERE : REWIND_GONE });
    if (files && !point.person) throw new HttpError(400, { error: `откат: ${REWIND_FILES_CLAUDE}` });
    const backText = point.person ? (this.host.chat.displayUserText?.(owner, to, point.person.text) ?? point.person.text) : '';
    const backPastes = point.person ? this.host.recoverRewindPastes(owner, this.host.chat.items(owner), [to]) : [];
    const file = this.host.chat.transcriptOf(owner);
    if (!file) throw new HttpError(409, { error: REWIND_GONE });
    const mark = rewindMark(file, point.cut, point.leaf);
    const info = this.host.sessions.get(owner)!;
    let filesBack = false;
    let how = 'start' as 'keys' | 'start';
    await this.host.input.exclusive(owner, async () => {
      const again = block();
      if (again) throw new HttpError(409, { error: again });
      // the person's message: Claude Code's own rewind by keys first — no new start; not past a compaction: the Claude
      // Code running holds nothing before it, its list does not reach there (chat/journalcut.ts)
      const target = point.person && !(await compactionAfter(file, point.leaf)) ? rewindTarget(this.host.chat.items(owner), to) : undefined;
      if (target) {
        const out = await rewindInTerminal(
          { write: (data) => this.host.pty.write(owner, data), screen: () => this.host.pty.screen(owner), check: block },
          target,
          files,
        );
        if (out.ok) {
          how = 'keys';
          filesBack = out.code;
          // nothing of it reaches the journal: the rewind's line keeps it for any later `--resume` (T-210)
          await writeRewindMark(file, mark).catch((e: unknown) => this.host.log(`чат: откат не записан в журнал ${file}: ${(e as Error)?.message ?? e}`));
          return;
        }
        const now = block();
        if (now) throw new HttpError(409, { error: now });
        this.host.log(`чат: откат клавишами не прошёл — ${out.why}; откатываю новым запуском Claude Code`);
      }
      await this.host.relaunch(
        owner,
        async (conv, signal) => {
          const assertActive = () => {
            if (signal.aborted) throw new HttpError(409, { error: 'сессия закрыта — откат отменён' });
          };
          const person = files ? point.person : undefined;
          const backFiles = async () => {
            if (!person) return;
            assertActive();
            const r = await rewindFiles({ cwd: info.cwd, conv, message: person.line, env: scrubEnv(process.env), signal });
            assertActive();
            if (!r.ok) throw new HttpError(409, { error: `файлы не вернулись: ${r.why} → откати без файлов; разговор не тронут` });
            filesBack = true;
          };
          assertActive();
          // past a compaction the mark alone names a line `--resume` does not load: the journal is cut (chat/journalcut.ts)
          const cut = await planCut(file, { leaf: point.leaf, ...(person && { files: person.line }) }).catch((e: unknown) => {
            throw new HttpError(500, { error: `журнал разговора не прочитан: ${(e as Error)?.message ?? e} → разговор не тронут, попробуй ещё раз` });
          });
          assertActive();
          if (!cut) {
            await backFiles();
            assertActive();
            const prevSize = await fs.promises.stat(file).then(
              (s) => s.size,
              () => -1,
            );
            await writeRewindMark(file, mark).catch((e: unknown) => {
              throw new HttpError(500, { error: `журнал разговора не дописан: ${(e as Error)?.message ?? e} → разговор не тронут, попробуй ещё раз` });
            });
            if (signal.aborted) {
              if (prevSize >= 0) await fs.promises.truncate(file, prevSize).catch(() => undefined);
              assertActive();
            }
            return;
          }
          try {
            assertActive();
            // `--rewind-files` takes only a message of the conversation Claude Code loads: the journal through it first
            if (person) await cut.write(person.line);
            await backFiles();
            assertActive();
            await cut.write(point.leaf, mark);
            assertActive();
          } catch (e) {
            await cut.restore().catch((r: unknown) => this.host.log(`чат: журнал ${file} не возвращён как был (прежний — ${cut.backup}): ${(r as Error)?.message ?? r}`));
            throw e instanceof HttpError ? e : new HttpError(500, { error: `журнал разговора не срезан: ${(e as Error)?.message ?? e} → разговор не тронут, попробуй ещё раз` });
          }
          this.host.log(`чат: журнал срезан по точку отката — после неё было сжатие разговора; прежний журнал — ${cut.backup}`);
        },
        'разговор не откатился',
      );
    }).catch((e: unknown) => {
      this.host.log(`чат: откат разговора не прошёл — ${(e as Error)?.message ?? e}`);
      throw e;
    });
    // the line of the rewind reaches the chat now: the boards drop the items before the answer comes
    await this.host.chat.readNow(owner);
    this.host.log(`чат: разговор откачен${point.person ? ' до сообщения человека' : ' до ответа Claude'}${how === 'keys' ? ' клавишами' : ' новым запуском'}${filesBack ? ', файлы возвращены' : ''}`);
    return { text: backText, files: filesBack, ...(backPastes.length ? { pastes: backPastes } : {}) };
  }

  rewindDriven(owner: string, to: string, files: boolean): Promise<ChatRewindResponse> {
    return rewindDrivenSession(this.host, owner, to, files);
  }
}
