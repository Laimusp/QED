import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChatItem, ChatOp, ChatUserItem, DrivenAgent, SessionInfo } from '../../shared/api.js';
import { initCachedTestRepo } from '../../../test/helpers/repo.js';
import { promptKey } from '../../shared/prompt.js';
import { formatCodexQuestionReply } from '../../shared/quick-reply.js';
import type { AgentDriver } from '../agent/driver.js';
import { App } from '../app.js';
import { createProfile } from '../profiles.js';
import type { PtyManager } from '../pty.js';
import { FakeJournal, FakePty, noRunner } from '../chat-testkit.js';
import { ChatHub } from './hub.js';
import { PASTE_END, PASTE_START } from './input.js';
import {
  ChatMessageFiles,
  MESSAGE_FILE_KEEP_MS,
  MessageOriginals,
  fileReferencePrompt,
  isChatCommand,
  messageFilesRoot,
  ruToEnLayout,
} from './delivery.js';
import type { JournalChatOptions } from './types.js';

const dirs: string[] = [];
function tmpDir(prefix = 'qed-delivery-'): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('ruToEnLayout: Russian letters → English QWERTY layout (T-328)', () => {
  it('translates the example and all 33 lowercase + 33 uppercase Russian letters', () => {
    expect(ruToEnLayout('привет')).toBe('ghbdtn');
    expect(ruToEnLayout('Привет')).toBe('Ghbdtn');
    expect(ruToEnLayout('йцукенгшщзхъфывапролджэячсмитьбюё')).toBe("qwertyuiop[]asdfghjkl;'zxcvbnm,.`");
    expect(ruToEnLayout('ЙЦУКЕНГШЩЗХЪФЫВАПРОЛДЖЭЯЧСМИТЬБЮЁ')).toBe('QWERTYUIOP{}ASDFGHJKL:"ZXCVBNM<>~');
  });

  it('leaves digits, Latin letters, inline commands, punctuation, whitespace and symbols untouched', () => {
    const sample = 'Проверь /model opus, API v2.5 (123 + 456 = 579)! "OK" — нет? 100%; @user #tag $10\nСтрока 2: C:\\work\\a.ts';
    const expected = 'Ghjdthm /model opus, API v2.5 (123 + 456 = 579)! "OK" — ytn? 100%; @user #tag $10\nCnhjrf 2: C:\\work\\a.ts';
    expect(ruToEnLayout(sample)).toBe(expected);
    expect(ruToEnLayout('0123456789 .,!?;:-_()[]{}<>/\\|~`@#$%^&*+=')).toBe('0123456789 .,!?;:-_()[]{}<>/\\|~`@#$%^&*+=');
    expect(ruToEnLayout('Hello world 42')).toBe('Hello world 42');
    expect(ruToEnLayout('')).toBe('');
  });
});

describe('isChatCommand', () => {
  it('detects slash and bang commands while letting normal messages and Unix paths through', () => {
    expect(isChatCommand('/compact')).toBe(true);
    expect(isChatCommand('  /compact сохрани контекст')).toBe(true);
    expect(isChatCommand('/model opus')).toBe(true);
    expect(isChatCommand('/clear')).toBe(true);
    expect(isChatCommand('/qed-task T-328')).toBe(true);
    expect(isChatCommand('/plugin:skill arg')).toBe(true);
    expect(isChatCommand('!git status')).toBe(true);
    expect(isChatCommand('! ls -la')).toBe(true);
    expect(isChatCommand('/src/app.ts посмотри')).toBe(false);
    expect(isChatCommand('Привет, запусти /compact')).toBe(false);
    expect(isChatCommand('   ')).toBe(false);
  });
});

describe('ChatMessageFiles: temporary file inside project service dir (T-328)', () => {
  it('saves UTF-8 message inside <cwd>/.qed/sessions/messages with .gitignore * invisible to git', async () => {
    const repo = tmpDir('qed-git-msg-');
    initCachedTestRepo(repo);
    // Notice: root .gitignore does NOT even list .qed/sessions/ — the folder's own .gitignore must still keep git clean
    const files = new ChatMessageFiles();
    const saved = await files.save(repo, 'sess-123', 'ghbdtn, vbh!\n123');
    expect(saved.startsWith(path.resolve(repo))).toBe(true);
    expect(fs.readFileSync(saved, 'utf8')).toBe('ghbdtn, vbh!\n123');
    expect(fs.readFileSync(path.join(messageFilesRoot(repo), '.gitignore'), 'utf8')).toBe('*\n');

    const status = execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8', windowsHide: true });
    expect(status.trim()).toBe('');

    // prompt wraps path in backticks so neither ` C:\` nor ` /` occurs
    const prompt = fileReferencePrompt(saved);
    expect(prompt).toContain(`\`${saved}\``);
    expect(prompt).not.toMatch(/ [A-Za-z]:\\/);
    expect(prompt).not.toMatch(/ \//);

    // rollback removes the file
    await files.remove(saved);
    expect(fs.existsSync(saved)).toBe(false);
  });

  it('prunes files older than MESSAGE_FILE_KEEP_MS without touching .gitignore', async () => {
    const repo = tmpDir('qed-prune-msg-');
    let clock = 1_700_000_000_000;
    const files = new ChatMessageFiles(() => clock);
    const oldFile = await files.save(repo, 's1', 'old');
    const oldTime = new Date(clock - MESSAGE_FILE_KEEP_MS - 10_000);
    fs.utimesSync(oldFile, oldTime, oldTime);

    clock += 2 * 3_600_000;
    const freshFile = await files.save(repo, 's2', 'fresh');
    expect(fs.existsSync(oldFile)).toBe(false);
    expect(fs.existsSync(freshFile)).toBe(true);
    expect(fs.existsSync(path.join(messageFilesRoot(repo), '.gitignore'))).toBe(true);
  });
});

describe('MessageOriginals: sidecar persistence and 1-to-1 resolution (T-328)', () => {
  it('persists originals across restarts and resolves transformed items accurately', () => {
    const board = tmpDir('qed-orig-');
    const store1 = new MessageOriginals(board);
    const rec = store1.record('s1', 'ghbdtn 123', 'привет 123', '2026-12-19T10:00:00.000Z');
    expect(fs.existsSync(store1.fileOf('s1'))).toBe(true);

    // Simulate server restart / page reload with a brand-new instance reading from disk
    const store2 = new MessageOriginals(board);
    const items: ChatItem[] = [
      { kind: 'user', id: 'u1', at: '2026-12-19T10:00:01.000Z', text: 'ghbdtn 123' },
      { kind: 'text', id: 'a1', at: '2026-12-19T10:00:02.000Z', text: 'ответ' },
    ];
    expect(store2.resolveItems('s1', items).get('u1')).toBe('привет 123');
    expect(store2.resolveRawText('s1', 'ghbdtn 123')).toBe('привет 123');

    // Rollback drop removes the record from memory and disk
    store2.drop('s1', rec.id);
    expect(fs.existsSync(store2.fileOf('s1'))).toBe(false);
    expect(new MessageOriginals(board).resolveItems('s1', items).size).toBe(0);
  });

  it('matches closest timestamps 1-to-1 when plain messages or rewound sends share the same sentKey', () => {
    const board = tmpDir('qed-orig-dp-');
    const store = new MessageOriginals(board);
    // Plain profile typed "ghbdtn" at 10:00:00; 10s later layout profile typed "привет" -> "ghbdtn"
    store.record('s1', 'ghbdtn', 'привет', '2026-12-19T10:00:10.000Z');
    const items: ChatItem[] = [
      { kind: 'user', id: 'u-plain', at: '2026-12-19T10:00:00.000Z', text: 'ghbdtn' },
      { kind: 'user', id: 'u-layout', at: '2026-12-19T10:00:10.500Z', text: 'ghbdtn' },
    ];
    const map = store.resolveItems('s1', items);
    expect(map.has('u-plain')).toBe(false);
    expect(map.get('u-layout')).toBe('привет');

    // Rewind orphaned an earlier record; a later send with a different original (invisible char / spacing) matches the closer record
    const store2 = new MessageOriginals(board);
    store2.record('s2', 'ghbdtn', 'привет 1', '2026-12-19T10:00:00.000Z');
    store2.record('s2', 'ghbdtn', 'привет 2', '2026-12-19T10:00:30.000Z');
    const afterRewind: ChatItem[] = [{ kind: 'user', id: 'u-new', at: '2026-12-19T10:00:30.200Z', text: 'ghbdtn' }];
    expect(store2.resolveItems('s2', afterRewind).get('u-new')).toBe('привет 2');
  });
});

describe('ChatHub display projection with MessageOriginals (T-328)', () => {
  it('shows original text in chat-ops, snapshot, older and displayUserText while emitting raw text on user event', async () => {
    const board = tmpDir('qed-hub-orig-');
    const originals = new MessageOriginals(board);
    originals.record('s1', 'ghbdtn', 'привет', '2026-12-19T10:00:00.000Z');
    let journal!: FakeJournal;
    const hub = new ChatHub({
      createJournal: (o) => (journal = new FakeJournal(o)),
      resolveUserItems: (s, items) => originals.resolveItems(s, items),
    });
    const deliveredTexts: string[] = [];
    const emittedOps: ChatOp[][] = [];
    hub.on('user', (_s, text) => deliveredTexts.push(text));
    hub.on('ops', (_s, _seq, json) => emittedOps.push((JSON.parse(json) as { ops: ChatOp[] }).ops));

    hub.open('s1', { cwd: board, file: 'f.jsonl', follow: true, pty: true });
    await hub.whenReady('s1');

    // Queued item then replaced by real journal user item
    journal.push([{ op: 'put', item: { kind: 'user', id: 'q1', at: '2026-12-19T10:00:00.500Z', text: 'ghbdtn', queued: true } }]);
    expect(emittedOps.at(-1)?.[0]).toMatchObject({ op: 'put', item: { id: 'q1', text: 'привет', queued: true } });
    // Raw text goes to `user` event so ChatInput.delivered confirms what was pasted into Claude Code
    expect(deliveredTexts).toEqual(['ghbdtn']);

    // Replace queued with real item
    journal.list = journal.list.filter((i) => i.id !== 'q1');
    journal.push([{ op: 'put', item: { kind: 'user', id: 'u1', at: '2026-12-19T10:00:01.000Z', text: 'ghbdtn' }, replace: 'q1' }]);
    expect(emittedOps.at(-1)?.[0]).toMatchObject({ op: 'put', item: { id: 'u1', text: 'привет' }, replace: 'q1' });
    expect(hub.snapshot('s1')?.items.find((i) => i.id === 'u1')).toMatchObject({ text: 'привет' });
    expect(hub.displayUserText('s1', 'u1', 'ghbdtn')).toBe('привет');
    // Internal journal items stay raw for rewind matching
    expect((hub.items('s1').find((i) => i.id === 'u1') as ChatUserItem).text).toBe('ghbdtn');
    // UI echo reconciliation key matches the original text the user typed (no duplicate message in feed)
    expect(promptKey((hub.snapshot('s1')?.items.find((i) => i.id === 'u1') as ChatUserItem).text)).toBe(promptKey('привет'));
  });
});

/** Minimal stub driven driver (Codex or Antigravity) capturing sent texts & feeding FakeJournal. */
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

describe('App.sendChat end-to-end across Claude Code, Codex and Antigravity (T-328)', () => {
  it('Claude Code: applies layout_switch, send_mode=file, both together, preserves commands & plain profiles, restores original on reload', async () => {
    const repo = tmpDir('qed-app-claude-');
    initCachedTestRepo(repo);
    const home = tmpDir('qed-home-claude-');
    const settingsFile = path.join(home, 'settings.json');
    const pPlain = createProfile({ name: 'Обычный', model: 'opus', prompt: '' }, settingsFile);
    const pLayout = createProfile({ name: 'Раскладка', model: 'opus', prompt: '', layout_switch: true }, settingsFile);
    const pFile = createProfile({ name: 'Файл', model: 'opus', prompt: '', send_mode: 'file' }, settingsFile);
    const pBoth = createProfile({ name: 'Оба', model: 'opus', prompt: '', layout_switch: true, send_mode: 'file' }, settingsFile);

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
      const info: SessionInfo = {
        session_id: sid,
        task: null,
        state: 'waiting',
        started: new Date().toISOString(),
        updated: new Date().toISOString(),
        cwd: repo,
        cols: 120,
        rows: 30,
        profile: pLayout.id,
      };
      pty.spawn({ id: sid, file: 'fake', args: [], cwd: repo, env: {}, cols: 120, rows: 30 });
      app.sessions.register(info, repo);
      app.startChat(info);
      await app.chat.whenReady(sid);
      const j = journals.get(sid)!;

      // 1. layout_switch only (same path for manual and voice input)
      await app.sendChat(sid, { text: 'Привет, мир! 123' });
      const pasted1 = pasteOf(pty.writes, sid).at(-1)!;
      expect(pasted1).toBe('Ghbdtn, vbh! 123');
      expect(app.input.busy(sid)).toBe(true);
      j.push([{ op: 'put', item: { kind: 'user', id: 'u1', at: new Date().toISOString(), text: pasted1 } }]);
      await new Promise((r) => setImmediate(r));
      // ChatHub emitted raw text on 'user' event → ChatInput confirmed delivery without a duplicate Enter
      expect(app.input.busy(sid)).toBe(false);
      expect(app.chat.snapshot(sid)?.items.find((i) => i.id === 'u1')).toMatchObject({ text: 'Привет, мир! 123' });

      // 2. slash command is untouched even when layout_switch + send_mode=file are enabled
      info.profile = pBoth.id;
      await app.sendChat(sid, { text: '/compact сохрани детали' });
      expect(pasteOf(pty.writes, sid).at(-1)).toBe('/compact сохрани детали');

      // 3. layout_switch + send_mode=file together: file holds layout-translated text, agent receives file reference, feed shows original Russian
      await app.sendChat(sid, { text: 'Сделай проверку 42!' });
      const pasted3 = pasteOf(pty.writes, sid).at(-1)!;
      const m3 = /`([^`]+)`/.exec(pasted3);
      expect(m3).not.toBeNull();
      const file3 = m3![1]!;
      expect(file3.startsWith(path.resolve(repo))).toBe(true);
      expect(fs.readFileSync(file3, 'utf8')).toBe('Cltkfq ghjdthre 42!');
      j.push([{ op: 'put', item: { kind: 'user', id: 'u3', at: new Date().toISOString(), text: pasted3 } }]);
      expect(app.chat.snapshot(sid)?.items.find((i) => i.id === 'u3')).toMatchObject({ text: 'Сделай проверку 42!' });

      // 4. send_mode=file alone: file holds original Russian text, agent gets file link, feed shows original Russian
      info.profile = pFile.id;
      await app.sendChat(sid, { text: 'Только через файл' });
      const pasted4 = pasteOf(pty.writes, sid).at(-1)!;
      const file4 = /`([^`]+)`/.exec(pasted4)![1]!;
      expect(fs.readFileSync(file4, 'utf8')).toBe('Только через файл');
      j.push([{ op: 'put', item: { kind: 'user', id: 'u4', at: new Date().toISOString(), text: pasted4 } }]);
      expect(app.chat.snapshot(sid)?.items.find((i) => i.id === 'u4')).toMatchObject({ text: 'Только через файл' });

      // 5. plain profile: untouched
      info.profile = pPlain.id;
      await app.sendChat(sid, { text: 'Обычный режим' });
      expect(pasteOf(pty.writes, sid).at(-1)).toBe('Обычный режим');

      // 6. git working tree stays clean
      const gitStatus = execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8', windowsHide: true });
      expect(gitStatus.trim()).toBe('');

      // 7. Page reload / fresh App instance reading the same journal & sidecar originals shows original Russian texts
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
        expect(snap.items.filter((i) => i.kind === 'user').map((i) => i.text)).toEqual([
          'Привет, мир! 123',
          'Сделай проверку 42!',
          'Только через файл',
        ]);
      } finally {
        await app2.shutdown();
      }
    } finally {
      await app.shutdown();
    }
  });

  it('Codex & Antigravity: apply layout_switch and send_mode=file, show originals in feed and rewind, rollback on failed delivery', async () => {
    const repo = tmpDir('qed-app-driven-');
    initCachedTestRepo(repo);
    const home = tmpDir('qed-home-driven-');
    const settingsFile = path.join(home, 'settings.json');
    const pCodex = createProfile({ name: 'Codex оба', agent: 'codex', model: 'gpt-5.3-codex', prompt: '', layout_switch: true, send_mode: 'file' }, settingsFile);
    const pAgy = createProfile({ name: 'Agy оба', agent: 'antigravity', model: 'gemini-4-neon', prompt: '', layout_switch: true, send_mode: 'file' }, settingsFile);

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

      // Codex session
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
        profile: pCodex.id,
      };
      pty.spawn({ id: codexId, file: 'fake', args: [], cwd: repo, env: {}, cols: 120, rows: 30 });
      codexStub.sessions.add(codexId);
      app.sessions.register(codexInfo, repo);
      app.startChat(codexInfo);
      await app.chat.whenReady(codexId);

      await app.sendChat(codexId, { text: 'Привет Кодекс 99!' });
      expect(codexStub.sent).toHaveLength(1);
      const codexFile = /`([^`]+)`/.exec(codexStub.sent[0]!.text)![1]!;
      expect(fs.readFileSync(codexFile, 'utf8')).toBe('Ghbdtn Rjltrc 99!');
      expect(app.chat.snapshot(codexId)?.items[0]).toMatchObject({ kind: 'user', text: 'Привет Кодекс 99!' });
      // Rewind returns original Russian text back to composer
      const rw = await app.rewindChat(codexId, { to: 'codex-u-1' });
      expect(rw.text).toBe('Привет Кодекс 99!');

      // Native Codex quick-answer XML reply MUST bypass both layout_switch and send_mode=file (T-353)
      const nativeReply = formatCodexQuestionReply([
        { itemId: 'msg-async-1', index: 0, question: 'Включить лог?', answer: 'Да, включить' },
      ]);
      await app.sendChat(codexId, { text: nativeReply });
      expect(codexStub.sent).toHaveLength(2);
      expect(codexStub.sent[1]!.text).toBe(nativeReply);

      // Antigravity session (queued driver)
      const agyId = '33333333-3333-4333-8333-333333333333';
      const agyInfo: SessionInfo = {
        session_id: agyId,
        task: null,
        agent: 'antigravity',
        state: 'waiting',
        started: new Date().toISOString(),
        updated: new Date().toISOString(),
        cwd: repo,
        cols: 120,
        rows: 30,
        profile: pAgy.id,
      };
      pty.spawn({ id: agyId, file: 'fake', args: [], cwd: repo, env: {}, cols: 120, rows: 30 });
      agyStub.sessions.add(agyId);
      app.sessions.register(agyInfo, repo);
      app.startChat(agyInfo);
      await app.chat.whenReady(agyId);

      await app.sendChat(agyId, { text: 'Привет Антигравити 7!' });
      expect(agyStub.sent).toHaveLength(1);
      const agyFile = /`([^`]+)`/.exec(agyStub.sent[0]!.text)![1]!;
      expect(fs.readFileSync(agyFile, 'utf8')).toBe('Ghbdtn Fynbuhfdbnb 7!');
      expect(app.chat.snapshot(agyId)?.items[0]).toMatchObject({ kind: 'user', text: 'Привет Антигравити 7!' });

      // Failed delivery rolls back both the temporary file and the original record
      const failingAgy = makeDrivenDriver('antigravity', { queuesInput: true, failSend: true });
      const failId = '44444444-4444-4444-8444-444444444444';
      app.agents.register(failingAgy.driver);
      const failInfo: SessionInfo = { ...agyInfo, session_id: failId };
      pty.spawn({ id: failId, file: 'fake', args: [], cwd: repo, env: {}, cols: 120, rows: 30 });
      failingAgy.sessions.add(failId);
      app.sessions.register(failInfo, repo);
      await expect(app.sendChat(failId, { text: 'Не дойдёт' })).rejects.toThrow('send failed');
      expect(app.originals.list(failId)).toHaveLength(0);
      const failFolder = path.join(messageFilesRoot(repo), failId);
      expect(fs.existsSync(failFolder) ? fs.readdirSync(failFolder) : []).toEqual([]);
    } finally {
      await app.shutdown();
    }
  });
});
