import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AwaySession, ChatItem, SessionInfo, Task } from '@shared/api';

vi.mock('../api', () => {
  class ApiError extends Error {
    constructor(
      public readonly status: number,
      message: string,
      public readonly lines: string[] = [],
    ) {
      super(message);
    }
  }
  return {
    ApiError,
    ws: { send: vi.fn(() => true) },
    rest: {
      chat: vi.fn(),
      answer: vi.fn(),
    },
  };
});

import { ApiError, rest } from '../api';
import { getState, resetStore, setState } from '../store';
import { sendMessage, sessionLabel, sessionSendRefusal } from './actions';
import { profileDrafts } from './profileDraft';
import { stashes } from './stash';
import { chatHub, drafts } from './store';
import {
  clearComposerSession,
  decideVoiceAsk,
  deliverVoiceOutOfField,
  getLastSent,
  getShotDrafts,
  handleChatVoiceKeep,
  mergePutBackText,
  setShotDrafts,
  subscribeComposerDraft,
  voiceAskOf,
  type ComposerShot,
  type LastSentEntry,
  type VoiceAskContext,
  type VoiceSendDeps,
} from './voiceSend';

const mockChat = vi.mocked(rest.chat);
const mockAnswer = vi.mocked(rest.answer);

const fakeFile = (name: string): File => ({ name, size: 100, type: 'image/png' }) as unknown as File;
const makeShot = (id: string, name = `${id}.png`): ComposerShot => ({ id, file: fakeFile(name), url: `blob:test/${id}` });

const baseSession = (id: string, over: Partial<SessionInfo> = {}): SessionInfo => ({
  session_id: id,
  task: null,
  state: 'waiting',
  started: '2026-12-22T10:00:00+03:00',
  updated: '2026-12-22T10:00:00+03:00',
  cwd: 'C:/repo',
  cols: 120,
  rows: 30,
  worktree: false,
  chat: true,
  ...over,
});

const awaySession = (id: string, over: Partial<AwaySession> = {}): AwaySession => ({
  ...baseSession(id, { task: 'T-007', cwd: 'C:/other', chat: undefined }),
  repo: 'C:/other',
  repo_name: 'billing',
  title: 'Оплата картой',
  ...over,
});

const taskOf = (id: string, title: string): Task => ({
  id,
  title,
  status: 'doing',
  created: '',
  updated: '',
  parent: null,
  depends_on: [],
  related: [],
  tags: [],
  files: [],
  decisions: [],
  sessions: [],
  linked: true,
  merge: 'none',
  body: '',
  path: '',
});

function pureHarness(init?: {
  draft?: string;
  shots?: ComposerShot[];
  stash?: { text: string; shots: ComposerShot[] };
  chatItems?: ChatItem[] | null;
  refusal?: string | null;
  sendOk?: boolean;
  rejectPlanOk?: boolean;
  answerQuestionOk?: boolean;
  toBase64?: (file: Blob) => Promise<string>;
}) {
  let draft = init?.draft ?? '';
  let shots: ComposerShot[] = [...(init?.shots ?? [])];
  let stash: { text: string; shots: ComposerShot[] } | undefined = init?.stash;
  const userEdited: string[] = [];
  const started: string[] = [];
  const revoked: string[] = [];
  const lastSents: Array<[string, LastSentEntry]> = [];
  const toasts: Array<[string, string]> = [];
  const sentMessages: Array<[string, string, readonly string[]]> = [];
  const rejectedPlans: Array<[string, string, string]> = [];
  const answeredQuestions: Array<[string, string, Record<string, string>]> = [];

  const deps: VoiceSendDeps<ComposerShot> = {
    getDraft: () => draft,
    setDraft: (_sid, t) => {
      draft = t;
    },
    markUserEdited: (sid) => void userEdited.push(sid),
    markStarted: (sid) => void started.push(sid),
    getShots: () => shots,
    setShots: (_sid, next) => {
      shots = next;
    },
    toBase64: init?.toBase64 ?? (async (f) => `b64:${(f as File).name}`),
    revokeUrl: (url) => void revoked.push(url),
    setLastSent: (sid, entry) => void lastSents.push([sid, entry]),
    popStash: () => {
      const top = stash;
      stash = undefined;
      return top;
    },
    peekChat: () => (init?.chatItems === undefined || init.chatItems === null ? undefined : { items: init.chatItems }),
    refusal: () => init?.refusal ?? null,
    who: () => 'T-343 «Голосовой ввод»',
    toast: (level, message) => void toasts.push([level, message]),
    sendMessage: async (sid, text, pics) => {
      sentMessages.push([sid, text, pics]);
      return init?.sendOk ?? true;
    },
    rejectPlan: async (sid, ask, feedback) => {
      rejectedPlans.push([sid, ask, feedback]);
      return init?.rejectPlanOk ?? true;
    },
    answerQuestion: async (sid, ask, answers) => {
      answeredQuestions.push([sid, ask, answers]);
      return init?.answerQuestionOk ?? true;
    },
  };

  return {
    deps,
    get draft() {
      return draft;
    },
    set draft(v: string) {
      draft = v;
    },
    get shots() {
      return shots;
    },
    set shots(v: ComposerShot[]) {
      shots = v;
    },
    get stash() {
      return stash;
    },
    userEdited,
    started,
    revoked,
    lastSents,
    toasts,
    sentMessages,
    rejectedPlans,
    answeredQuestions,
  };
}

describe('T-343: pure helpers (voiceAskOf, decideVoiceAsk, mergePutBackText)', () => {
  it('voiceAskOf finds active question/plan and ignores resolved items and items before /clear', () => {
    const q1: ChatItem = { id: 'q1', at: '', kind: 'question', ask: 'a1', questions: [{ question: 'Что делаем?', header: 'План', options: [], multiSelect: false }] };
    const q2: ChatItem = {
      id: 'q2',
      at: '',
      kind: 'question',
      ask: 'a2',
      questions: [
        { question: 'Шаг 1?', header: '1', options: [], multiSelect: false },
        { question: 'Шаг 2?', header: '2', options: [], multiSelect: false },
      ],
    };
    const p1: ChatItem = { id: 'p1', at: '', kind: 'plan', ask: 'p-ask', plan: '# План' };
    const clear: ChatItem = { id: 'c1', at: '', kind: 'note', note: 'clear', text: 'Новый разговор' };

    expect(voiceAskOf([q1])).toEqual({ kind: 'question', ask: 'a1', questions: ['Что делаем?'] });
    expect(voiceAskOf([q2])).toEqual({ kind: 'question', ask: 'a2', questions: ['Шаг 1?', 'Шаг 2?'] });
    expect(voiceAskOf([p1])).toEqual({ kind: 'plan', ask: 'p-ask' });
    expect(voiceAskOf([{ ...q1, answers: { 'Что делаем?': 'Да' } }])).toBeNull();
    expect(voiceAskOf([{ ...q1, declined: true }])).toBeNull();
    expect(voiceAskOf([{ ...p1, outcome: 'approved' }])).toBeNull();
    expect(voiceAskOf([p1, clear])).toBeNull();
  });

  it('decideVoiceAsk blocks bypassing new/changed asks and multi-step questions, allows matching plan and single question', () => {
    const planA: VoiceAskContext = { kind: 'plan', ask: 'p1' };
    const planB: VoiceAskContext = { kind: 'plan', ask: 'p2' };
    const qSingle: VoiceAskContext = { kind: 'question', ask: 'q1', questions: ['Выбрать вариант?'] };
    const qMulti: VoiceAskContext = { kind: 'question', ask: 'q2', questions: ['Первый?', 'Второй?'] };

    expect(decideVoiceAsk(null, null, true)).toEqual({ mode: 'message' });
    expect(decideVoiceAsk(null, null, false)).toEqual({ mode: 'message' });
    expect(decideVoiceAsk(null, planA, true).mode).toBe('draft');
    expect(decideVoiceAsk(null, qSingle, true).mode).toBe('draft');

    expect(decideVoiceAsk(planA, planA, true)).toEqual({ mode: 'plan', ask: 'p1' });
    expect(decideVoiceAsk(planA, null, false)).toEqual({ mode: 'plan', ask: 'p1' });
    expect(decideVoiceAsk(planA, null, true).mode).toBe('draft');
    expect(decideVoiceAsk(planA, planB, true).mode).toBe('draft');

    expect(decideVoiceAsk(qSingle, qSingle, true)).toEqual({ mode: 'question', ask: 'q1', question: 'Выбрать вариант?' });
    expect(decideVoiceAsk(qMulti, qMulti, true).mode).toBe('draft');
    expect(decideVoiceAsk(qMulti, null, false).mode).toBe('draft');
    expect(decideVoiceAsk(qSingle, null, true).mode).toBe('draft');
  });

  it('mergePutBackText restores failed text without clobbering newer edits or duplicating identical text', () => {
    expect(mergePutBackText('привет', '')).toBe('привет');
    expect(mergePutBackText('привет', '   ')).toBe('привет');
    expect(mergePutBackText('привет', 'привет')).toBe('привет');
    expect(mergePutBackText('привет', 'новое с телефона')).toBe('привет\n\nновое с телефона');
    expect(mergePutBackText('', 'новое')).toBe('новое');
  });
});

describe('T-343: deliverVoiceOutOfField', () => {
  it('then="field" (■ or leaving during recording) only appends to draft and never sends', async () => {
    const s1 = makeShot('s1');
    const h = pureHarness({ draft: 'Начало', shots: [s1], stash: { text: 'отложено', shots: [] } });
    await deliverVoiceOutOfField('sess-1', 'и конец', 'field', null, h.deps);
    expect(h.draft).toBe('Начало и конец');
    expect(h.shots).toEqual([s1]);
    expect(h.sentMessages).toEqual([]);
    expect(h.started).toEqual([]);
    expect(h.stash).toEqual({ text: 'отложено', shots: [] });
    expect(h.userEdited).toEqual(['sess-1']);
  });

  it('then="send" sends draft + voice + shots, marks started, records lastSent, revokes URLs and restores stash', async () => {
    const s1 = makeShot('s1');
    const stashedShot = makeShot('st1');
    const h = pureHarness({
      draft: 'Проверь',
      shots: [s1],
      stash: { text: 'вернулось из Ctrl+S', shots: [stashedShot] },
      chatItems: [],
    });
    await deliverVoiceOutOfField('sess-1', 'вот этот скрин', 'send', null, h.deps);
    expect(h.sentMessages).toEqual([['sess-1', 'Проверь вот этот скрин', ['b64:s1.png']]]);
    expect(h.started).toEqual(['sess-1']);
    expect(h.lastSents).toEqual([['sess-1', { text: 'Проверь вот этот скрин', files: [s1.file] }]]);
    expect(h.revoked).toEqual(['blob:test/s1']);
    expect(h.draft).toBe('вернулось из Ctrl+S');
    expect(h.shots).toEqual([stashedShot]);
    expect(h.toasts).toEqual([]);
  });

  it('does not overwrite newly typed draft when restoring stash after send', async () => {
    const h = pureHarness({ draft: '', stash: { text: 'отложенное', shots: [] }, chatItems: [] });
    h.deps.sendMessage = async () => {
      // Another device wrote a draft while the message was in flight
      h.draft = 'новое сообщение';
      return true;
    };
    await deliverVoiceOutOfField('sess-1', 'быстрая команда', 'send', null, h.deps);
    expect(h.draft).toBe('новое сообщение');
    expect(h.stash).toEqual({ text: 'отложенное', shots: [] });
  });

  it('restores text and pictures without revoking URLs when reading a picture fails', async () => {
    const s1 = makeShot('s1');
    const h = pureHarness({
      draft: 'См. фото',
      shots: [s1],
      chatItems: [],
      toBase64: async () => {
        throw new Error('read failed');
      },
    });
    await deliverVoiceOutOfField('sess-1', 'на экране', 'send', null, h.deps);
    expect(h.sentMessages).toEqual([]);
    expect(h.draft).toBe('См. фото на экране');
    expect(h.shots).toEqual([s1]);
    expect(h.revoked).toEqual([]);
    expect(h.started).toEqual([]);
    expect(h.toasts).toHaveLength(1);
    expect(h.toasts[0][0]).toBe('error');
  });

  it('restores failed send without clobbering edits/shots added while in flight', async () => {
    const s1 = makeShot('s1');
    const sNew = makeShot('sNew');
    const h = pureHarness({ draft: 'Исходное', shots: [s1], chatItems: [], sendOk: false });
    h.deps.sendMessage = async () => {
      h.draft = 'Набрано с телефона';
      h.shots = [sNew];
      return false;
    };
    await deliverVoiceOutOfField('sess-1', 'голосом', 'send', null, h.deps);
    expect(h.draft).toBe('Исходное голосом\n\nНабрано с телефона');
    expect(h.shots).toEqual([s1, sNew]);
    expect(h.revoked).toEqual([]);
    expect(h.started).toEqual([]);
  });

  it('refuses cleanly and preserves draft + shots when session ended or needs_input', async () => {
    const s1 = makeShot('s1');
    const h = pureHarness({
      draft: 'Черновик',
      shots: [s1],
      chatItems: [],
      refusal: 'сессия закончилась — сообщения она не принимает',
    });
    await deliverVoiceOutOfField('sess-1', 'добавка', 'send', null, h.deps);
    expect(h.sentMessages).toEqual([]);
    expect(h.draft).toBe('Черновик добавка');
    expect(h.shots).toEqual([s1]);
    expect(h.toasts).toEqual([['info', 'T-343 «Голосовой ввод»: сессия закончилась — сообщения она не принимает']]);
  });

  it('sends plan feedback when plan ask matches, keeps pictures untouched, and restores text on failure', async () => {
    const s1 = makeShot('s1');
    const planItem: ChatItem = { id: 'p1', at: '', kind: 'plan', ask: 'ask-plan', plan: '# План' };
    const startAsk: VoiceAskContext = { kind: 'plan', ask: 'ask-plan' };

    const ok = pureHarness({ draft: 'Добавь', shots: [s1], chatItems: [planItem], stash: { text: 'потом', shots: [] } });
    await deliverVoiceOutOfField('sess-1', 'тесты', 'send', startAsk, ok.deps);
    expect(ok.rejectedPlans).toEqual([['sess-1', 'ask-plan', 'Добавь тесты']]);
    expect(ok.sentMessages).toEqual([]);
    expect(ok.shots).toEqual([s1]);
    expect(ok.draft).toBe('потом');

    const fail = pureHarness({ draft: 'Убери шаг', shots: [s1], chatItems: [planItem], rejectPlanOk: false });
    await deliverVoiceOutOfField('sess-1', 'третий', 'send', startAsk, fail.deps);
    expect(fail.draft).toBe('Убери шаг третий');
    expect(fail.shots).toEqual([s1]);
  });

  it('answers single-step question with matching ask, but keeps multi-step question and changed ask in draft', async () => {
    const s1 = makeShot('s1');
    const singleItem: ChatItem = {
      id: 'q1',
      at: '',
      kind: 'question',
      ask: 'ask-1',
      questions: [{ question: 'Какой вариант?', header: 'Выбор', options: [], multiSelect: false }],
    };
    const hSingle = pureHarness({ shots: [s1], chatItems: [singleItem] });
    await deliverVoiceOutOfField('sess-1', 'первый вариант', 'send', { kind: 'question', ask: 'ask-1', questions: ['Какой вариант?'] }, hSingle.deps);
    expect(hSingle.answeredQuestions).toEqual([['sess-1', 'ask-1', { 'Какой вариант?': 'первый вариант' }]]);
    expect(hSingle.sentMessages).toEqual([]);
    expect(hSingle.shots).toEqual([s1]);

    const multiItem: ChatItem = {
      id: 'q2',
      at: '',
      kind: 'question',
      ask: 'ask-2',
      questions: [
        { question: 'Шаг 1?', header: '1', options: [], multiSelect: false },
        { question: 'Шаг 2?', header: '2', options: [], multiSelect: false },
      ],
    };
    const hMulti = pureHarness({ draft: 'Ответ', shots: [s1], chatItems: [multiItem] });
    await deliverVoiceOutOfField('sess-1', 'голосом', 'send', { kind: 'question', ask: 'ask-2', questions: ['Шаг 1?', 'Шаг 2?'] }, hMulti.deps);
    expect(hMulti.sentMessages).toEqual([]);
    expect(hMulti.answeredQuestions).toEqual([]);
    expect(hMulti.draft).toBe('Ответ голосом');
    expect(hMulti.shots).toEqual([s1]);
    expect(hMulti.toasts[0][0]).toBe('info');

    // A question appeared after ↑ was pressed on a normal message
    const hAppeared = pureHarness({ draft: '', shots: [s1], chatItems: [singleItem] });
    await deliverVoiceOutOfField('sess-1', 'обычное сообщение', 'send', null, hAppeared.deps);
    expect(hAppeared.sentMessages).toEqual([]);
    expect(hAppeared.answeredQuestions).toEqual([]);
    expect(hAppeared.draft).toBe('обычное сообщение');
    expect(hAppeared.shots).toEqual([s1]);
    expect(hAppeared.toasts[0][0]).toBe('info');

    // Plan was already approved before recognition ended
    const hResolved = pureHarness({ draft: '', shots: [s1], chatItems: [{ id: 'p1', at: '', kind: 'plan', plan: '#', outcome: 'approved' }] });
    await deliverVoiceOutOfField('sess-1', 'поправь план', 'send', { kind: 'plan', ask: 'ask-plan' }, hResolved.deps);
    expect(hResolved.sentMessages).toEqual([]);
    expect(hResolved.rejectedPlans).toEqual([]);
    expect(hResolved.draft).toBe('поправь план');
    expect(hResolved.toasts[0][0]).toBe('info');
  });
});

describe('T-343: board-wired background voice delivery (away sessions, parked chats, open-chat failure rollback)', () => {
  beforeEach(() => {
    resetStore();
    mockChat.mockReset();
    mockAnswer.mockReset();
    chatHub.want([]);
  });

  afterEach(() => {
    for (const id of ['s-away', 's-open', 's-parked', 's-perm', 's-dead']) {
      drafts.forget(id);
      clearComposerSession(id);
      chatHub.drop(id);
    }
    chatHub.want([]);
  });

  it('sends voice message to a live session in another project (s.away) and names that project in notices', async () => {
    // Current open project has a task with the SAME id T-007 — away label must use away.title, not current project's task
    setState({
      loaded: true,
      tasks: [taskOf('T-007', 'Чужая задача открытого проекта')],
      sessions: [],
      away: [awaySession('s-away')],
    });
    expect(sessionSendRefusal('s-away')).toBeNull();
    expect(sessionLabel('s-away')).toBe('billing · T-007 «Оплата картой»');

    const shot = makeShot('away-shot');
    drafts.edit('s-away', 'Посмотри');
    setShotDrafts('s-away', [shot]);
    stashes.push('s-away', { text: 'отложенный черновик', shots: [] });
    mockChat.mockResolvedValueOnce(undefined);

    await handleChatVoiceKeep('s-away', 'лог сервера', 'send', {
      startAsk: null,
      startLabel: 'T-007 «Оплата картой»',
      toBase64: async () => 'ZmFrZQ==',
    });

    expect(mockChat).toHaveBeenCalledWith('s-away', { text: 'Посмотри лог сервера', images: ['ZmFrZQ=='] });
    expect(getLastSent('s-away')).toEqual({ text: 'Посмотри лог сервера', files: [shot.file] });
    expect(drafts.text('s-away')).toBe('отложенный черновик');
    expect(getShotDrafts('s-away')).toEqual([]);
    // ProfileDrafts marked the session started
    expect(
      profileDrafts.reconcile({
        sessionId: 's-away',
        emptyChat: true,
        startedChat: false,
        profileId: 'p1',
        profile: { id: 'p1', prompt: 'Инструкции', prompt_mode: 'chat' },
        profilesLoaded: true,
        draftsReady: true,
        hasRemoteDraft: false,
        currentText: '',
      }),
    ).toEqual({ kind: 'none' });
  });

  it('on open-chat HTTP failure (desktop tab switch), drops optimistic local message, toasts, and restores draft + shots', async () => {
    setState({
      loaded: true,
      tasks: [taskOf('T-343', 'Отправлять голосовое')],
      sessions: [baseSession('s-open', { task: 'T-343' })],
      dock: { ...getState().dock, tabs: ['s-open'], active: 's-other' },
    });
    chatHub.want(['s-open']);
    chatHub.receive({
      type: 'chat',
      snapshot: { session: 's-open', seq: 1, items: [], agents: [], more: false, journal: 'ok' },
    });

    const shot = makeShot('open-shot');
    drafts.edit('s-open', 'Начало');
    setShotDrafts('s-open', [shot]);
    const synced = vi.fn();
    const off = subscribeComposerDraft('s-open', synced);
    mockChat.mockRejectedValueOnce(new ApiError(500, 'сервер занят'));

    await handleChatVoiceKeep('s-open', 'голосом', 'send', {
      startAsk: null,
      startLabel: 'T-343 «Отправлять голосовое»',
      toBase64: async () => 'ZmFrZQ==',
    });
    off();

    expect(chatHub.get('s-open')?.local).toEqual([]);
    expect(drafts.text('s-open')).toBe('Начало голосом');
    expect(getShotDrafts('s-open')).toEqual([shot]);
    expect(getState().toasts.at(-1)).toMatchObject({
      level: 'error',
      message: expect.stringContaining('сообщение не отправлено: сервер занят'),
    });
    expect(synced).toHaveBeenCalled();
  });

  it('respects a parked chat’s multi-step question on phone instead of sending a normal message', async () => {
    setState({
      loaded: true,
      sessions: [baseSession('s-parked')],
    });
    chatHub.want(['s-parked']);
    chatHub.receive({
      type: 'chat',
      snapshot: {
        session: 's-parked',
        seq: 2,
        items: [
          {
            id: 'q1',
            at: '',
            kind: 'question',
            ask: 'ask-multi',
            questions: [
              { question: 'Первый?', header: '1', options: [], multiSelect: false },
              { question: 'Второй?', header: '2', options: [], multiSelect: false },
            ],
          },
        ],
        agents: [],
        more: false,
        journal: 'ok',
      },
    });
    // Phone switched to another chat or folded the dock → s-parked leaves `chats` and moves to `parked`
    chatHub.want([]);
    expect(chatHub.get('s-parked')).toBeUndefined();
    expect(chatHub.peek('s-parked')).toBeDefined();

    const shot = makeShot('parked-shot');
    setShotDrafts('s-parked', [shot]);

    await handleChatVoiceKeep('s-parked', 'ответ на первый', 'send', {
      startAsk: { kind: 'question', ask: 'ask-multi', questions: ['Первый?', 'Второй?'] },
      startLabel: 'чат без задачи',
      toBase64: async () => 'ZmFrZQ==',
    });

    expect(mockChat).not.toHaveBeenCalled();
    expect(mockAnswer).not.toHaveBeenCalled();
    expect(drafts.text('s-parked')).toBe('ответ на первый');
    expect(getShotDrafts('s-parked')).toEqual([shot]);
    expect(getState().toasts.at(-1)).toMatchObject({ level: 'info' });
  });

  it('reports permission prompt vs terminal window clearly for needs_input and falls back to startLabel when session vanished', async () => {
    setState({
      loaded: true,
      sessions: [baseSession('s-perm', { state: 'needs_input', permission: { ask: 'p1', tool: 'Bash', title: 'git push' } })],
    });
    expect(sessionSendRefusal('s-perm')).toContain('просит разрешения');

    // Session vanished after switching projects
    await handleChatVoiceKeep('s-dead', 'поздно', 'send', {
      startAsk: null,
      startLabel: 'T-099 «Ушедшая задача»',
      toBase64: async () => '',
    });
    expect(drafts.text('s-dead')).toBe('поздно');
    expect(getState().toasts.at(-1)).toEqual(
      expect.objectContaining({ level: 'info', message: 'T-099 «Ушедшая задача»: сессии больше нет' }),
    );
  });

  it('direct sendMessage works for live away sessions too', async () => {
    setState({
      loaded: true,
      sessions: [],
      away: [awaySession('s-away')],
    });
    mockChat.mockResolvedValueOnce(undefined);
    expect(await sendMessage('s-away', '  привет  ')).toBe(true);
    expect(mockChat).toHaveBeenCalledWith('s-away', { text: 'привет' });
  });

  it('T-405: background voice delivery encodes mixed images and non-image files separately and restores both on failure', async () => {
    setState({
      loaded: true,
      sessions: [baseSession('s-mix')],
    });
    const imgShot: ComposerShot = { id: 'img1', file: { name: 'a.png', size: 10, type: 'image/png' } as unknown as File, url: 'blob:img1', kind: 'image' };
    const docShot: ComposerShot = { id: 'doc1', file: { name: 'report.html', size: 20, type: 'text/html' } as unknown as File, url: 'blob:doc1', kind: 'file' };
    setShotDrafts('s-mix', [imgShot, docShot]);

    mockChat.mockResolvedValueOnce(undefined);
    await handleChatVoiceKeep('s-mix', 'проверь оба', 'send', {
      startAsk: null,
      startLabel: 'чат',
      toBase64: async (f) => `b64:${(f as File).name}`,
    });
    expect(mockChat).toHaveBeenCalledWith('s-mix', {
      text: 'проверь оба',
      images: ['b64:a.png'],
      files: [{ name: 'report.html', mime: 'text/html', data: 'b64:report.html' }],
    });
    expect(getLastSent('s-mix')?.shots?.map((s) => [s.file.name, s.kind])).toEqual([
      ['a.png', 'image'],
      ['report.html', 'file'],
    ]);

    // Failure puts both shots back and reports 'error' outcome (T-422)
    setShotDrafts('s-mix', [imgShot, docShot]);
    mockChat.mockRejectedValueOnce(new ApiError(500, 'fail'));
    const errOutcome = await handleChatVoiceKeep('s-mix', 'повтор', 'send', {
      startAsk: null,
      startLabel: 'чат',
      toBase64: async (f) => `b64:${(f as File).name}`,
    });
    expect(errOutcome).toBe('error');
    expect(getShotDrafts('s-mix')).toEqual([imgShot, docShot]);

    const draftOutcome = await handleChatVoiceKeep('s-mix', 'в черновик', 'field', {
      startAsk: null,
      startLabel: 'чат',
      toBase64: async (f) => `b64:${(f as File).name}`,
    });
    expect(draftOutcome).toBe('draft');
    clearComposerSession('s-mix');
  });
});
