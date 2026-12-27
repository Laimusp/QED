import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CHAT_PASTES_MAX,
  CHAT_PASTE_BYTES_MAX,
  DRAFT_PASTES_CHARS_MAX,
  type ChatUserItem,
  type DrivenAgent,
  type SessionInfo,
} from '../../shared/api.js';
import { initCachedTestRepo } from '../../../test/helpers/repo.js';
import type { AgentDriver } from '../agent/driver.js';
import { App } from '../app.js';
import { createProfile } from '../profiles.js';
import { writeSettings } from '../settings.js';
import type { PtyManager } from '../pty.js';
import { FakeJournal, FakePty, noRunner } from '../chat-testkit.js';
import { PASTE_END, PASTE_START } from './input.js';
import { messageFilesRoot, ruToEnLayout } from './delivery.js';
import {
  ChatPasteFiles,
  PASTE_FILE_KEEP_MS,
  decodeDraftPastes,
  decodePastes,
  expandPastePlaceholders,
  pasteFilesRoot,
  sanitizePasteDisplayName,
} from './pastes.js';
import type { JournalChatOptions } from './types.js';

const dirs: string[] = [];
function tmpDir(prefix = 'qed-pastes-'): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeDrivenDriver(agent: DrivenAgent, opts: { queuesInput?: boolean; failSend?: boolean } = {}) {
  const sent: Array<{ id: string; text: string; images: readonly string[] }> = [];
  const journals = new Map<string, FakeJournal>();
  const sessions = new Set<string>();
  const driver: AgentDriver = {
    agent,
    spawn: async () => true,
    conversation: () => 'conv-1',
    chatFile: (id) => `${agent}:${id}`,
    chatFor: (o: JournalChatOptions) => {
      if (!o.file.startsWith(`${agent}:`)) return null;
      const sid = o.file.slice(agent.length + 1);
      const j = new FakeJournal(o);
      journals.set(sid, j);
      return j;
    },
    has: (id) => sessions.has(id),
    ready: (id) => sessions.has(id),
    ...(opts.queuesInput ? { queuesInput: (id: string) => sessions.has(id) } : {}),
    port: () => null,
    busy: () => false,
    send: async (id, text, images) => {
      if (opts.failSend) throw new Error('send failed');
      sent.push({ id, text, images });
      const j = journals.get(id);
      if (j) {
        const idx = j.list.length + 1;
        j.push([{ op: 'put', item: { kind: 'user', id: `${agent}-u-${idx}`, at: new Date().toISOString(), text } }]);
      }
    },
    interrupt: async () => {},
    answer: () => false,
    toTerminal: () => false,
    turnOf: (_id, itemId) => itemId,
    rewind: async (id, itemId) => {
      const j = journals.get(id);
      if (j) {
        const at = j.list.findIndex((i) => i.id === itemId);
        if (at >= 0) j.list = j.list.slice(0, at);
      }
      return { files: false, kept: [] };
    },
    restyle: async () => {},
    commands: async () => ({ commands: [] }),
    hook: async () => {},
    adopt: () => {},
    prepareClose: () => {},
    ended: () => {},
    dispose: () => {},
  };
  return { driver, sent, journals, sessions };
}

function pasteOf(writes: Array<{ id: string; data: string }>, id: string): string[] {
  return writes
    .filter((w) => w.id === id && w.data.startsWith(PASTE_START) && w.data.endsWith(PASTE_END))
    .map((w) => w.data.slice(PASTE_START.length, -PASTE_END.length));
}

describe('paste validation, sanitization and single-pass expansion (T-406)', () => {
  it('sanitizes filenames safely and always preserves .txt extension', () => {
    expect(sanitizePasteDisplayName('файл-1.txt', 1)).toBe('файл-1.txt');
    expect(sanitizePasteDisplayName('..\\..\\con.txt', 2)).toBe('_con.txt');
    expect(sanitizePasteDisplayName('лог:сессии', 3)).toBe('лог_сессии.txt');
    expect(sanitizePasteDisplayName('   ', 4)).toBe('файл-4.txt');
    expect(sanitizePasteDisplayName('a'.repeat(120) + '.txt', 5).length).toBeLessThanOrEqual(80);
    expect(sanitizePasteDisplayName('a'.repeat(120) + '.txt', 5).endsWith('.txt')).toBe(true);
  });

  it('validates ChatSendRequest.pastes and WS draft pastes strictly', () => {
    expect(decodePastes(undefined)).toEqual([]);
    expect(decodePastes([{ token: '[Файл 1]', name: 'файл-1.txt', text: 'привет' }])).toEqual([
      { token: '[Файл 1]', name: 'файл-1.txt', text: 'привет' },
    ]);
    expect(() => decodePastes('nope')).toThrow(/нужен список/);
    expect(() => decodePastes(Array.from({ length: CHAT_PASTES_MAX + 1 }, (_, i) => ({ token: `[Файл ${i + 1}]`, name: `файл-${i + 1}.txt`, text: 'x' })))).toThrow(/больше/);
    expect(() => decodePastes([{ token: '[Файл 1]', name: 'a.txt', text: 'x' }, { token: '[Файл 1]', name: 'b.txt', text: 'y' }])).toThrow(/повторяется/);
    expect(() => decodePastes([{ token: '[Файл 1]', name: 'a.txt', text: '' }])).toThrow(/пустой/);
    expect(() => decodePastes([{ token: '[Файл 1]', name: 'a.txt', text: 'a'.repeat(CHAT_PASTE_BYTES_MAX + 1) }])).toThrow(/больше/);

    expect(decodeDraftPastes(undefined)).toEqual([]);
    expect(decodeDraftPastes([{ id: 'p1', index: 1, token: '[Файл 1]', name: 'файл-1.txt', text: 'тест' }])).toEqual([
      { id: 'p1', index: 1, token: '[Файл 1]', name: 'файл-1.txt', text: 'тест' },
    ]);
    expect(decodeDraftPastes('bad')).toBeTypeOf('string');
    expect(decodeDraftPastes([{ id: 'p1', index: 0, token: '[Файл 1]', name: 'файл-1.txt', text: 'x' }])).toBeTypeOf('string');
    expect(decodeDraftPastes([{ id: 'p1', index: 1, token: '[Файл 1]', name: 'файл-1.txt', text: 'x'.repeat(DRAFT_PASTES_CHARS_MAX + 1) }])).toBeTypeOf('string');
  });

  it('expands placeholders in a single pass without re-expanding nested tokens or touching file paths with layout_switch', () => {
    const map = new Map<string, string>([
      ['[Файл 1]', 'Содержит ссылку [Файл 2] внутри'],
      ['[Файл 2]', 'ВТОРОЙ'],
    ]);
    expect(expandPastePlaceholders('Смотри [Файл 1] и [Файл 2].', map)).toBe(
      'Смотри Содержит ссылку [Файл 2] внутри и ВТОРОЙ.',
    );

    const pathMap = new Map<string, string>([
      ['[Файл 1]', '`C:\\Проекты\\тест\\.qed\\sessions\\pastes\\s1\\paste-1.txt`'],
    ]);
    expect(expandPastePlaceholders('Проверь [Файл 1] пожалуйста', pathMap, ruToEnLayout)).toBe(
      'Ghjdthm `C:\\Проекты\\тест\\.qed\\sessions\\pastes\\s1\\paste-1.txt` gj;fkeqcnf',
    );
  });
});

describe('ChatPasteFiles storage, gitignore, layout copy and pruning (T-406)', () => {
  it('writes UTF-8 TXT files inside <cwd>/.qed/sessions/pastes with .gitignore * invisible to git and prunes old files', async () => {
    const repo = tmpDir('qed-git-paste-');
    initCachedTestRepo(repo);
    let clock = 1_700_000_000_000;
    const store = new ChatPasteFiles(() => clock);

    const saved = await store.save(
      repo,
      'sess-abc',
      [{ token: '[Файл 1]', name: 'файл-1.txt', text: 'Привет, длинный текст!' }],
      { layoutSwitch: true },
    );
    expect(saved).toHaveLength(1);
    const first = saved[0]!;
    expect(first.viewerFile.path.startsWith(path.resolve(repo))).toBe(true);
    expect(first.viewerFile.name).toBe('файл-1.txt');
    expect(first.viewerFile.kind).toBe('file');
    expect(fs.readFileSync(first.viewerFile.path, 'utf8')).toBe('Привет, длинный текст!');
    // Separate -en.txt copy for agent while viewer keeps Cyrillic original
    expect(first.agentPath).not.toBe(first.viewerFile.path);
    expect(fs.readFileSync(first.agentPath, 'utf8')).toBe('Ghbdtn, lkbyysq ntrcn!');
    expect(fs.readFileSync(path.join(pasteFilesRoot(repo), '.gitignore'), 'utf8')).toBe('*\n');

    const status = execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8', windowsHide: true });
    expect(status.trim()).toBe('');

    // Age files past PASTE_FILE_KEEP_MS and trigger lazy prune on next save
    const oldTime = new Date(clock - PASTE_FILE_KEEP_MS - 10_000);
    for (const p of first.writtenPaths) fs.utimesSync(p, oldTime, oldTime);
    clock += 2 * 3_600_000;
    const fresh = await store.save(repo, 'sess-abc', [{ token: '[Файл 1]', name: 'файл-1.txt', text: 'fresh' }]);
    expect(fs.existsSync(first.viewerFile.path)).toBe(false);
    expect(fs.existsSync(first.agentPath)).toBe(false);
    expect(fs.existsSync(fresh[0]!.viewerFile.path)).toBe(true);
    expect(fs.existsSync(path.join(pasteFilesRoot(repo), '.gitignore'))).toBe(true);

    // Rollback remove
    await store.remove(fresh[0]!.writtenPaths);
    expect(fs.existsSync(fresh[0]!.viewerFile.path)).toBe(false);
  });
});

describe('App end-to-end long-paste delivery, viewer security and rewind across all 3 harnesses (T-406)', () => {
  it('Claude Code: delivers file path or inline text, keeps compact [Файл 1] + card in feed across reload, enforces chatFile security', async () => {
    const repo = tmpDir('qed-paste-claude-');
    initCachedTestRepo(repo);
    const home = tmpDir('qed-home-paste-claude-');
    const settingsFile = path.join(home, 'settings.json');
    const pBoth = createProfile({ name: 'Раскладка+файл', model: 'opus', prompt: '', layout_switch: true, send_mode: 'file' }, settingsFile);

    const pty = new FakePty();
    const journals = new Map<string, FakeJournal>();
    const app = new App({
      root: repo,
      runner: noRunner,
      pty: pty as unknown as PtyManager,
      recentFile: path.join(home, 'recent.json'),
      settingsFile,
      watch: false,
      imageDir: path.join(home, 'images'),
      createJournal: (o) => {
        const j = new FakeJournal(o);
        journals.set(path.basename(o.file, '.jsonl'), j);
        return j;
      },
    });
    try {
      const sid = '11111111-1111-4111-8111-111111111111';
      const otherSid = '99999999-9999-4999-8999-999999999999';
      const info: SessionInfo = {
        session_id: sid,
        task: null,
        state: 'waiting',
        started: new Date().toISOString(),
        updated: new Date().toISOString(),
        cwd: repo,
        cols: 120,
        rows: 30,
      };
      pty.spawn({ id: sid, file: 'fake', args: [], cwd: repo, env: {}, cols: 120, rows: 30 });
      app.sessions.register(info, repo);
      app.startChat(info);
      await app.chat.whenReady(sid);
      const j = journals.get(sid)!;

      // 1. Default `'file'` mode: agent receives backtick-wrapped TXT path at placeholder position; feed shows `[Файл 1]` + card
      const body1 = 'Длинный лог ошибки\nСтрока 2\n' + 'x'.repeat(1200);
      await app.sendChat(sid, {
        text: 'Посмотри [Файл 1] пожалуйста',
        pastes: [{ token: '[Файл 1]', name: 'файл-1.txt', text: body1 }],
      });
      const pasted1 = pasteOf(pty.writes, sid).at(-1)!;
      const m1 = /^Посмотри `([^`]+)` пожалуйста$/.exec(pasted1);
      expect(m1).not.toBeNull();
      const savedPath1 = m1![1]!;
      expect(savedPath1.startsWith(path.resolve(repo))).toBe(true);
      expect(fs.readFileSync(savedPath1, 'utf8')).toBe(body1);

      j.push([{ op: 'put', item: { kind: 'user', id: 'u1', at: new Date().toISOString(), text: pasted1 } }]);
      await new Promise((r) => setImmediate(r));
      const shown1 = app.chat.snapshot(sid)?.items.find((i) => i.id === 'u1') as ChatUserItem;
      expect(shown1.text).toBe('Посмотри [Файл 1] пожалуйста');
      expect(shown1.files).toHaveLength(1);
      expect(shown1.files![0]).toMatchObject({ path: savedPath1, name: 'файл-1.txt', kind: 'file' });

      // chatFile serves the pasted TXT for the owner session + item
      const served = await app.chatFile(sid, savedPath1, 'u1');
      expect(served).not.toBeNull();
      expect(fs.readFileSync(served!.path, 'utf8')).toBe(body1);

      // Security: foreign session cannot read `sid`'s paste file
      const otherInfo: SessionInfo = { ...info, session_id: otherSid };
      app.sessions.register(otherInfo, repo);
      app.startChat(otherInfo);
      await app.chat.whenReady(otherSid);
      await expect(app.chatFile(otherSid, savedPath1)).rejects.toMatchObject({ status: 404 });

      // Security: arbitrary file inside `.qed/sessions/` (e.g. session JSON) is rejected
      const secretSessionFile = path.join(repo, '.qed', 'sessions', 'secret.json');
      fs.mkdirSync(path.dirname(secretSessionFile), { recursive: true });
      fs.writeFileSync(secretSessionFile, '{"secret":true}');
      await expect(app.chatFile(sid, secretSessionFile)).rejects.toMatchObject({ status: 404 });
      fs.rmSync(secretSessionFile, { force: true });

      // Security: wrong item id cannot fetch another item's paste file
      await expect(app.chatFile(sid, savedPath1, 'u-other')).rejects.toMatchObject({ status: 404 });

      // 2. `'inline'` mode: agent receives full pasted text at placeholder position, feed still stays compact with clickable TXT card
      writeSettings({ long_paste_mode: 'inline' }, settingsFile);
      const body2 = 'Встроенный текст ' + 'б'.repeat(1100);
      await app.sendChat(sid, {
        text: 'Начало [Файл 1] конец',
        pastes: [{ token: '[Файл 1]', name: 'файл-1.txt', text: body2 }],
      });
      const pasted2 = pasteOf(pty.writes, sid).at(-1)!;
      expect(pasted2).toBe(`Начало ${body2} конец`);
      j.push([{ op: 'put', item: { kind: 'user', id: 'u2', at: new Date().toISOString(), text: pasted2 } }]);
      const shown2 = app.chat.snapshot(sid)?.items.find((i) => i.id === 'u2') as ChatUserItem;
      expect(shown2.text).toBe('Начало [Файл 1] конец');
      expect(shown2.files).toHaveLength(1);
      expect(fs.readFileSync(shown2.files![0]!.path, 'utf8')).toBe(body2);

      // 3. Combined with profile `layout_switch: true` + `send_mode: 'file'` (T-328)
      writeSettings({ long_paste_mode: 'file' }, settingsFile);
      info.profile = pBoth.id;
      const body3 = 'Текст вложения по-русски';
      await app.sendChat(sid, {
        text: 'Разбери [Файл 1]',
        pastes: [{ token: '[Файл 1]', name: 'файл-1.txt', text: body3 }],
      });
      const pasted3 = pasteOf(pty.writes, sid).at(-1)!;
      const msgFile = /`([^`]+)`/.exec(pasted3)![1]!;
      expect(msgFile.startsWith(messageFilesRoot(repo))).toBe(true);
      const msgContent = fs.readFileSync(msgFile, 'utf8');
      // Outer message text has layout switched, inner path points to `-en.txt` copy with layout-switched paste body
      const innerPath = /`([^`]+)`/.exec(msgContent)![1]!;
      expect(msgContent.startsWith(`${ruToEnLayout('Разбери ')}\``)).toBe(true);
      expect(fs.readFileSync(innerPath, 'utf8')).toBe(ruToEnLayout(body3));
      j.push([{ op: 'put', item: { kind: 'user', id: 'u3', at: new Date().toISOString(), text: pasted3 } }]);
      const shown3 = app.chat.snapshot(sid)?.items.find((i) => i.id === 'u3') as ChatUserItem;
      expect(shown3.text).toBe('Разбери [Файл 1]');
      // Viewer card still points to the readable Cyrillic original file!
      expect(fs.readFileSync(shown3.files![0]!.path, 'utf8')).toBe(body3);

      // Git working tree remains clean
      const gitStatus = execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8', windowsHide: true });
      expect(gitStatus.trim()).toBe('');

      // 4. Reload / fresh App instance restores compact text + files from MessageOriginals sidecar
      const app2 = new App({
        root: repo,
        runner: noRunner,
        pty: new FakePty() as unknown as PtyManager,
        recentFile: path.join(home, 'recent.json'),
        settingsFile,
        watch: false,
        imageDir: path.join(home, 'images'),
        createJournal: (o) => {
          const copy = new FakeJournal(o);
          copy.list = [...j.list];
          return copy;
        },
      });
      try {
        app2.sessions.register({ ...info, state: 'ended' }, repo);
        app2.openChat(sid);
        await app2.chat.whenReady(sid);
        const snap = app2.chat.snapshot(sid)!;
        const users = snap.items.filter((i): i is ChatUserItem => i.kind === 'user');
        expect(users.map((u) => u.text)).toEqual([
          'Посмотри [Файл 1] пожалуйста',
          'Начало [Файл 1] конец',
          'Разбери [Файл 1]',
        ]);
        expect(users.every((u) => u.files?.length === 1)).toBe(true);
      } finally {
        await app2.shutdown();
      }
    } finally {
      await app.shutdown();
    }
  });

  it('Codex & Antigravity: delivers file/inline modes, recovers pastes on rewind, rolls back files on delivery failure', async () => {
    const repo = tmpDir('qed-paste-driven-');
    initCachedTestRepo(repo);
    const home = tmpDir('qed-home-paste-driven-');
    const settingsFile = path.join(home, 'settings.json');
    const pty = new FakePty();
    const app = new App({
      root: repo,
      runner: noRunner,
      pty: pty as unknown as PtyManager,
      recentFile: path.join(home, 'recent.json'),
      settingsFile,
      watch: false,
      imageDir: path.join(home, 'images'),
    });
    try {
      const codexStub = makeDrivenDriver('codex');
      const agyStub = makeDrivenDriver('antigravity', { queuesInput: true });
      app.agents.register(codexStub.driver);
      app.agents.register(agyStub.driver);

      // Codex session — file mode + rewind recovery
      const codexId = '22222222-2222-4222-8222-222222222222';
      const codexInfo: SessionInfo = {
        session_id: codexId,
        task: null,
        agent: 'codex',
        state: 'waiting',
        started: new Date().toISOString(),
        updated: new Date().toISOString(),
        cwd: repo,
        cols: 120,
        rows: 30,
      };
      pty.spawn({ id: codexId, file: 'fake', args: [], cwd: repo, env: {}, cols: 120, rows: 30 });
      codexStub.sessions.add(codexId);
      app.sessions.register(codexInfo, repo);
      app.startChat(codexInfo);
      await app.chat.whenReady(codexId);

      const codexBody = 'Трассировка Codex\n' + 'k'.repeat(1100);
      await app.sendChat(codexId, {
        text: 'Разбери [Файл 1] тут',
        pastes: [{ token: '[Файл 1]', name: 'файл-1.txt', text: codexBody }],
      });
      expect(codexStub.sent).toHaveLength(1);
      const codexPath = /`([^`]+)`/.exec(codexStub.sent[0]!.text)![1]!;
      expect(fs.readFileSync(codexPath, 'utf8')).toBe(codexBody);
      const codexItem = app.chat.snapshot(codexId)?.items[0] as ChatUserItem;
      expect(codexItem.text).toBe('Разбери [Файл 1] тут');
      expect(codexItem.files?.[0]?.path).toBe(codexPath);

      // Rewind returns compact text AND pastes with original body so composer restores placeholder + card
      const rw = await app.rewindChat(codexId, { to: 'codex-u-1' });
      expect(rw.text).toBe('Разбери [Файл 1] тут');
      expect(rw.pastes).toHaveLength(1);
      expect(rw.pastes![0]).toMatchObject({ index: 1, token: '[Файл 1]', name: 'файл-1.txt', text: codexBody });

      // Antigravity session — inline mode + file mode
      const agyId = '33333333-3333-4333-8333-333333333333';
      const agyInfo: SessionInfo = { ...codexInfo, session_id: agyId, agent: 'antigravity' };
      pty.spawn({ id: agyId, file: 'fake', args: [], cwd: repo, env: {}, cols: 120, rows: 30 });
      agyStub.sessions.add(agyId);
      app.sessions.register(agyInfo, repo);
      app.startChat(agyInfo);
      await app.chat.whenReady(agyId);

      const agyBody = 'Содержимое для Agy ' + 'z'.repeat(1200);
      await app.sendChat(agyId, {
        text: 'Глянь [Файл 1]',
        pastes: [{ token: '[Файл 1]', name: 'файл-1.txt', text: agyBody }],
        paste_mode: 'inline',
      });
      expect(agyStub.sent).toHaveLength(1);
      expect(agyStub.sent[0]!.text).toBe(`Глянь ${agyBody}`);
      const agyItem = app.chat.snapshot(agyId)?.items[0] as ChatUserItem;
      expect(agyItem.text).toBe('Глянь [Файл 1]');
      expect(agyItem.files).toHaveLength(1);

      // Failed delivery rolls back saved TXT files and original record cleanly
      const failingAgy = makeDrivenDriver('antigravity', { queuesInput: true, failSend: true });
      const failId = '44444444-4444-4444-8444-444444444444';
      app.agents.register(failingAgy.driver);
      const failInfo: SessionInfo = { ...agyInfo, session_id: failId };
      pty.spawn({ id: failId, file: 'fake', args: [], cwd: repo, env: {}, cols: 120, rows: 30 });
      failingAgy.sessions.add(failId);
      app.sessions.register(failInfo, repo);
      await expect(
        app.sendChat(failId, {
          text: 'Отвалится [Файл 1]',
          pastes: [{ token: '[Файл 1]', name: 'файл-1.txt', text: 'откат '.repeat(250) }],
        }),
      ).rejects.toThrow('send failed');
      expect(app.originals.list(failId)).toHaveLength(0);
      const failFolder = path.join(pasteFilesRoot(repo), failId);
      expect(fs.existsSync(failFolder) ? fs.readdirSync(failFolder) : []).toEqual([]);
    } finally {
      await app.shutdown();
    }
  });
});
