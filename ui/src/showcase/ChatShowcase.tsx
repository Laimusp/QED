/**
 * The chat in the showcase (ui/design/chat.md, T-053).
 * - `?only=chat` — the sheet: every kind of entry and state on static samples.
 * - `?chat=<scenario>` — one session the whole page, as the dock draws it on this screen (ПК: the dock on the whole
 *   screen; a phone width: the phone's dock with its strip): for screenshots at 1440×900, 1280×800, 390×844, 360×780.
 *   Scenarios: work, provider (a provider's profile: the money in the field's row, T-134), question, plan, answered, ended, crashed, needs, permission, permission-edit, empty, loading, wait,
 *   none, local, long, term.
 * A small in-memory data side answers the actions (send, stop, answer, plan, older pages, agents) without a server.
 */
import { useMemo, useRef, useState, type ReactNode } from 'react';
import { chatFileKind, type AgentKind, type AnswerStyle, type ChatAgent, type ChatItem, type ChatPlanItem, type ChatQuestionItem, type ChatToolItem, type ChatUsage, type LimitWindow, type SessionInfo, type SessionPermission, type SessionState } from '@shared/api';
import type { AgentConversation, ChatActions, ChatModel, LocalMessage, ReturnedMessage } from '../chat/types';
import { AgentCall, AgentGroup, AgentsMenu } from '../components/chat/Agents';
import { PlanCard, QuestionCard } from '../components/chat/Cards';
import { ChatMarkdown } from '../components/chat/ChatMarkdown';
import { ChatView, TerminalAskBar, ViewSwitch, type SessionView } from '../components/chat';
import { QuickAnswersContext } from '../components/chat/env';
import { LocalBubble, NoteLine, TextBlock, UserMessage, WorkingLine } from '../components/chat/Messages';
import { deriveQuickQuestionStates } from '../components/chat/quick';
import { ToolGroup, ToolRow } from '../components/chat/Tools';
import { LimitsView } from '../components/Limits';
import { useMedia } from '../components/useMedia';
import * as I from '../icons2';
import { PHONE_QUERY, TOUCH_QUERY } from '../lib/mobile';
import { setState } from '../store';
import { AGENTS, PLAN, PLAN_TEXT, QUESTION, QUESTION_MULTI, QUESTION_SINGLE, SESSION, SLASH_COMMANDS, agentConversation, ago, codexQuickItems, longItems, workItems } from './chatSamples';
import { PROVIDER_PROFILE, PROVIDER_SAMPLES, SAMPLE_USAGE } from './providerSamples';

// names the chat takes from the store: the task's title and Claude Code's models
setState({
  tasks: [
    {
      id: 'T-053',
      title: 'Показывать сессию задачи чатом вместо терминала',
      status: 'doing',
      created: ago(3600),
      updated: ago(60),
      tags: [],
      body: '',
    } as never,
    { id: 'T-049', title: 'Провести анализ, может полностью уйти от оригинального', status: 'done', created: ago(9000), updated: ago(7000), tags: [], body: '' } as never,
  ],
  models: {
    fetched_at: ago(60),
    models: [
      { value: 'default', name: 'Default (recommended)', resolved: 'claude-opus-5-5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { value: 'opus', name: 'Opus 5.5', resolved: 'claude-opus-5-5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { value: 'fable', name: 'Fable 5.1', resolved: 'claude-fable-5-1', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { value: 'sonnet', name: 'Sonnet 5.5', resolved: 'claude-sonnet-5-5', efforts: ['low', 'medium', 'high', 'max'] },
      { value: 'haiku', name: 'Haiku 5.5', resolved: 'claude-haiku-5-5', efforts: [] },
      { value: 'claude-opus-4-8', name: 'Opus 4.8', resolved: 'claude-opus-4-8', efforts: ['low', 'medium', 'high', 'max'] },
    ],
  },
  // model profiles (T-081): the top of the model menu
  profiles: {
    dir: 'C:\\Users\\dev\\.qed\\profiles',
    profiles: [
      { id: 'a1b2c3d4', name: 'Opus 4.8 без ограничений', model: 'claude-opus-4-8', prompt: 'Отвечай прямо.' },
      { id: 'e5f6a7b8', name: 'Рецензент', model: 'opus', prompt: '' },
      // a model of a provider (T-134): the menu says its model and the provider, the field — the money of the session
      PROVIDER_PROFILE,
    ],
  },
  providers: PROVIDER_SAMPLES,
});

const done = (items: ChatItem[]): ChatItem[] =>
  items
    .filter((i) => !(i.kind === 'text' && i.live))
    .map((i) => (i.kind === 'tool' && i.status === 'running' ? ({ ...i, status: 'ok', ms: 38_000, result: ' Test Files  12 passed (12)\n      Tests  215 passed (215)' } as ChatToolItem) : i));

interface Initial {
  state: SessionState;
  /** an ended session: its exit code and the reason it gives */
  exit?: number;
  why?: string;
  items: ChatItem[];
  local?: LocalMessage[];
  agents?: ChatAgent[];
  journal?: ChatModel['journal'];
  more?: boolean;
  task?: string | null;
  /** the permission Claude Code asks (`needs_input`, T-095) */
  permission?: SessionPermission;
  /** the model profile the session runs on (T-081) and the tokens of its conversation (T-134) */
  profile?: string;
  usage?: ChatUsage;
  agent?: AgentKind;
}

/** A permission for a command, as the server makes it (`toolTitle` + `toolDetail` of the call). */
const PERMISSION_BASH: SessionPermission = {
  ask: 'perm-1',
  tool: 'Bash',
  title: 'git diff --stat -- src/ ui/src/ test/ && git status --short --untracked-files=normal',
  detail:
    'Сверить список изменений перед проверкой\n\ngit diff --stat -- src/ ui/src/ test/ && git status --short --untracked-files=normal',
};
/** A permission for a file an agent writes. */
const PERMISSION_EDIT: SessionPermission = {
  ask: 'perm-2',
  tool: 'Write',
  title: '.claude/settings.json',
  detail: '.claude/settings.json\n\n{\n  "permissions": {\n    "allow": ["Bash(npm test)"]\n  }\n}',
  agent: 'Собрать снимки экранов',
};

function scenario(name: string): Initial {
  const work = workItems();
  const finished = [...done(work), { kind: 'text', id: 'x5', at: ago(30), text: 'Все тесты зелёные: 215 из 215. Разбор журнала больше не падает на агенте без `.meta.json`.' } as ChatItem];
  const agentsDone = AGENTS.map((a) => (a.state === 'running' ? { ...a, state: 'done' as const, ended: ago(20), result: 'Собрал 14 экранов: 9 обычных, 5 с диалогами. Лежат в `fixtures/screens/`.' } : a));
  switch (name) {
    case 'question':
      return { state: 'waiting', items: [...finished, QUESTION], agents: agentsDone };
    case 'question-single':
      return { state: 'waiting', items: [...finished, QUESTION_SINGLE], agents: agentsDone };
    case 'question-multi':
      return { state: 'waiting', items: [...finished, QUESTION_MULTI], agents: agentsDone };
    case 'codex-quick':
      return { state: 'running', items: codexQuickItems(), agent: 'codex' };
    case 'plan':
      return { state: 'waiting', items: [...finished, PLAN], agents: agentsDone };
    case 'answered':
      return {
        state: 'waiting',
        agents: agentsDone,
        items: [
          ...finished,
          { ...QUESTION, ask: undefined, answers: { [QUESTION.questions[0].question]: 'Над полем ввода', [QUESTION.questions[1].question]: 'По нажатию', [QUESTION.questions[2].question]: 'Телефон, MacBook' } },
          { ...QUESTION, id: 'q-declined', questions: QUESTION.questions.slice(1, 2), ask: undefined, declined: true },
          { kind: 'plan', id: 'p-rej', at: ago(12), plan: PLAN_TEXT, outcome: 'rejected', feedback: 'Сначала телефон, потом ПК — на телефоне чат нужнее.' } as ChatPlanItem,
          { kind: 'plan', id: 'p-ok', at: ago(10), plan: PLAN_TEXT, outcome: 'approved' } as ChatPlanItem,
          { kind: 'note', id: 'n-int', at: ago(8), note: 'interrupted', text: 'Ты остановил Claude' },
          { kind: 'note', id: 'n-err', at: ago(6), note: 'error', text: 'API Error: 529 Overloaded — серверы Anthropic перегружены, Claude Code повторит запрос сам' },
          { kind: 'user', id: 'u-cmd', at: ago(5), text: '/model opus', command: true },
          { kind: 'note', id: 'n-cmd', at: ago(5), note: 'command', text: 'Set model to Opus 5.5 (claude-opus-5-5)' },
          { kind: 'note', id: 'n-clear', at: ago(4), note: 'clear', text: 'Новый разговор' },
        ],
      };
    case 'ended':
      return { state: 'ended', items: finished, agents: agentsDone };
    case 'crashed':
      return { state: 'crashed', items: [...finished, PLAN], agents: agentsDone, exit: 1, why: 'exit 1' };
    case 'needs':
      return { state: 'needs_input', items: [...finished, { ...QUESTION, ask: undefined }], agents: agentsDone };
    case 'permission':
      return { state: 'needs_input', items: work.filter((i) => !(i.kind === 'text' && i.live)), agents: AGENTS, permission: PERMISSION_BASH };
    case 'permission-edit':
      return { state: 'needs_input', items: work.filter((i) => !(i.kind === 'text' && i.live)), agents: AGENTS, permission: PERMISSION_EDIT };
    case 'empty':
      return { state: 'waiting', items: [], task: null };
    case 'loading':
      return { state: 'starting', items: [], journal: 'loading' };
    case 'wait':
      return { state: 'starting', items: [], journal: 'wait' };
    case 'none':
      return { state: 'waiting', items: [], journal: 'none' };
    case 'local':
      return {
        state: 'waiting',
        items: finished,
        agents: agentsDone,
        local: [
          { id: 'l1', text: 'Теперь сделай то же для телефона и пришли снимок.', at: ago(3) },
          { id: 'l2', text: 'И проверь, что длинный код не раздвигает экран.', at: ago(2), failed: 'нет связи с ПК — проверь, что QED запущен' },
        ],
      };
    case 'long':
      return { state: 'waiting', items: longItems(1500), more: true };
    case 'provider':
      return { state: 'running', items: work, agents: AGENTS, profile: PROVIDER_PROFILE.id, usage: SAMPLE_USAGE };
    default:
      return { state: 'running', items: work, agents: AGENTS };
  }
}

/** The data side of the showcase: the same `ChatModel` / `ChatActions` the app's store gives, kept in memory. */
function useFakeChat(init: Initial): { model: ChatModel; actions: ChatActions; view: SessionView; setView: (v: SessionView) => void } {
  const [items, setItems] = useState<ChatItem[]>(init.items);
  const [local, setLocal] = useState<LocalMessage[]>(init.local ?? []);
  const [agents] = useState<ChatAgent[]>(init.agents ?? []);
  const [state, setSt] = useState<SessionState>(init.state);
  const [permission, setPermission] = useState<SessionPermission | undefined>(init.permission);
  const [more, setMore] = useState(init.more ?? false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [agentChats, setAgentChats] = useState<Record<string, AgentConversation>>({});
  const [view, setView] = useState<SessionView>('chat');
  const [stopping, setStopping] = useState(false);
  const [returned, setReturned] = useState<ReturnedMessage | undefined>(undefined);
  const [profile, setProfile] = useState<string | undefined>(init.profile);
  const [style, setStyle] = useState<AnswerStyle>('sut');
  const older = useRef(0);
  const n = useRef(0);
  const session: SessionInfo = useMemo(
    () => ({
      ...SESSION,
      ...(init.agent && init.agent !== 'claude' ? { agent: init.agent } : {}),
      task: init.task === undefined ? SESSION.task : init.task,
      state,
      updated: ago(state === 'running' ? 47 : 5),
      ...(init.exit !== undefined ? { exit_code: init.exit } : state === 'ended' ? { exit_code: 0, end_reason: 'prompt_input_exit' } : {}),
      ...(init.why ? { end_reason: init.why } : {}),
      ...(permission && state === 'needs_input' ? { permission } : {}),
      ...(profile ? { profile } : {}),
      answer_style: style,
    }),
    [state, init.task, init.exit, init.why, permission, profile, style],
  );

  const echo = (m: LocalMessage) => {
    setTimeout(() => {
      setLocal((l) => l.filter((x) => x.id !== m.id));
      setItems((it) => [
        ...it,
        {
          kind: 'user',
          id: `u-${m.id}`,
          at: new Date().toISOString(),
          text: m.text,
          command: !m.questionReply && m.text.startsWith('/'),
          ...(m.questionReply ? { questionReplies: [m.questionReply] } : {}),
        },
      ]);
      setSt('running');
      setTimeout(() => {
        setItems((it) => [...it, { kind: 'text', id: `r-${m.id}`, at: new Date().toISOString(), text: m.text.startsWith('/') ? 'Принял команду.' : `Принял: «${m.text}». Начинаю с поиска нужного места.` }]);
        setSt('waiting');
      }, 2200);
    }, 700);
  };

  /** Esc while Claude answers: running calls fail, the text stops, a quiet line. */
  const stopped = () =>
    setItems((it) => [
      ...it.map((i) => (i.kind === 'tool' && i.status === 'running' ? { ...i, status: 'error' as const, result: 'остановлено' } : i.kind === 'text' && i.live ? { ...i, live: false } : i)),
      { kind: 'note', id: `stop${++n.current}`, at: new Date().toISOString(), note: 'interrupted', text: 'Ты остановил Claude' },
    ]);

  const actions: ChatActions = {
    // a session on Codex (T-229) changes its model or level between turns: nothing to show here
    codex: async () => true,
    agy: async () => true,
    send: async (text, pictures, files) => {
      const m: LocalMessage = {
        id: `m${++n.current}`,
        text,
        at: new Date().toISOString(),
        ...(pictures?.length ? { images: pictures.length, pictures } : {}),
        ...(files?.length ? { files: files.map((f) => ({ path: '', name: f.name, size: Math.floor((f.data.length * 3) / 4), kind: chatFileKind(f.name) })) } : {}),
      };
      if (/ошибк/i.test(text)) m.failed = 'нет связи с ПК — проверь, что QED запущен';
      setLocal((l) => [...l, m]);
      if (!m.failed) echo(m);
      return true;
    },
    replyQuestion: async (reply) => {
      const m: LocalMessage = { id: `m${++n.current}`, text: reply.answer, at: new Date().toISOString(), questionReply: reply };
      setLocal((l) => [...l, m]);
      echo(m);
      return true;
    },
    stop: () => {
      if (stopping) return;
      setStopping(true);
      setTimeout(() => {
        setStopping(false);
        setSt('waiting');
        // Esc before Claude answered: the message leaves the chat and comes back into the field (T-079)
        const last = items.at(-1);
        if (last?.kind === 'user') {
          setItems((it) => it.filter((i) => i.id !== last.id));
          setReturned({ id: last.id, text: last.text });
          return;
        }
        stopped();
      }, 900);
    },
    takeReturned: (id) => setReturned((r) => (r?.id === id ? undefined : r)),
    // as the server: Claude Code is closed and started again on the same conversation (a few seconds)
    profile: async (id) => {
      setSt('starting');
      await new Promise((r) => setTimeout(r, 1500));
      setProfile(id ?? undefined);
      setSt('waiting');
      return true;
    },
    // as the server: the same restart, in another style of answers (T-223)
    style: async (s) => {
      setSt('starting');
      await new Promise((r) => setTimeout(r, 1500));
      setStyle(s);
      setSt('waiting');
      return true;
    },
    // as the server: Claude Code's rewind takes a second or so; the message and all after it go
    rewind: async (to) => {
      await new Promise((r) => setTimeout(r, 900));
      const msg = items.find((i) => i.id === to);
      if (msg?.kind !== 'user') return null;
      setItems((it) => it.slice(0, it.findIndex((i) => i.id === to)));
      setSt('waiting');
      return { text: msg.text, files: false };
    },
    // as the server: the first read of a folder takes ~0.5 s
    commands: () => new Promise((r) => setTimeout(() => r({ commands: SLASH_COMMANDS, fetched_at: new Date().toISOString() }), 500)),
    answer: async (ask, answers) => {
      setItems((it) => it.map((i) => (i.kind === 'question' && i.ask === ask ? { ...i, ask: undefined, answers } : i)));
      setSt('running');
      return true;
    },
    approvePlan: async (ask) => {
      setItems((it) => it.map((i) => (i.kind === 'plan' && i.ask === ask ? { ...i, ask: undefined, outcome: 'approved' as const } : i)));
      setSt('running');
      return true;
    },
    rejectPlan: async (ask, feedback) => {
      setItems((it) => it.map((i) => (i.kind === 'plan' && i.ask === ask ? { ...i, ask: undefined, outcome: 'rejected' as const, feedback } : i)));
      setSt('running');
      return true;
    },
    answerInTerminal: async (ask) => {
      setItems((it) => it.map((i) => ((i.kind === 'question' || i.kind === 'plan') && i.ask === ask ? { ...i, ask: undefined } : i)));
      setSt('needs_input');
      setView('term');
      return true;
    },
    permit: async (_ask, allow) => {
      await new Promise((r) => setTimeout(r, 400));
      setPermission(undefined);
      setSt('running');
      if (!allow) setItems((it) => it.map((i) => (i.kind === 'tool' && i.status === 'running' ? { ...i, status: 'error' as const, result: 'Denied by PermissionRequest hook' } : i)));
      return true;
    },
    loadOlder: () => {
      setLoadingOlder(true);
      setTimeout(() => {
        const k = ++older.current;
        const page = longItems(40).map((i) => ({ ...i, id: `o${k}-${i.id}` }));
        setItems((it) => [...page, ...it]);
        setLoadingOlder(false);
        if (k >= 3) setMore(false);
      }, 600);
    },
    openAgent: (id) => {
      setAgentChats((c) => ({ ...c, [id]: { items: null, more: false } }));
      setTimeout(() => setAgentChats((c) => ({ ...c, [id]: { items: id === 'a7f3c1' ? agentConversation() : agentConversation().slice(0, 3), more: id === 'b19e44' } })), 450);
    },
    closeAgent: (id) =>
      setAgentChats((c) => {
        const next = { ...c };
        delete next[id];
        return next;
      }),
    retry: (id) => {
      setLocal((l) => l.map((x) => (x.id === id ? { ...x, failed: undefined } : x)));
      const m = local.find((x) => x.id === id);
      if (m) echo({ ...m, failed: undefined });
    },
    discard: (id) => setLocal((l) => l.filter((x) => x.id !== id)),
    openTerminal: () => setView('term'),
    // the showcase has no server: a picture of the chat is the board's own icon, the rest does not open
    fileUrl: (f) => (/\.(png|jpe?g|webp|gif|svg)$/i.test(f) ? '/icon-512.png?v=b57955741aab' : ''),
    userImageUrl: () => '/icon-512.png?v=b57955741aab',
    fileTicket: () => Promise.resolve(null),
    openFile: () => Promise.resolve(true),
    saveFile: () => Promise.resolve({ ok: false, error: 'в витрине файлы не сохраняются' }),
    fileDb: () => Promise.reject(new Error('в витрине баз нет')),
    restart: () => {
      setSt('starting');
      setTimeout(() => setSt('waiting'), 1200);
    },
    closeTab: () => setView('chat'),
  };
  const model: ChatModel = {
    session,
    items,
    local,
    agents,
    more,
    loadingOlder,
    journal: init.journal ?? 'ok',
    model: profile === PROVIDER_PROFILE.id ? PROVIDER_PROFILE.model : 'claude-opus-5-5',
    mode: 'bypassPermissions',
    ...(init.usage ? { usage: init.usage } : {}),
    agentChats,
    canSend: state !== 'ended' && state !== 'crashed' && state !== 'needs_input' && state !== 'starting',
    stopping: stopping && state === 'running',
    ...(returned ? { returned } : {}),
  };
  return { model, actions, view, setView };
}

const L_NOW = Date.now();
const lw = (kind: LimitWindow['kind'], used: number, mins: number): LimitWindow => ({ kind, used, resets_at: new Date(L_NOW + mins * 60_000).toISOString() });

/** The terminal of the same session, as a sample (the showcase has no pty). */
function TermSample() {
  return (
    <div className="term-sample" style={{ height: '100%' }}>
      <span className="g">●</span> Прогоняю все тесты — это около сорока секунд.{'\n'}
      {'\n'}
      <span className="g">●</span> <span className="w">Bash</span>(npm test){'\n'}
      <span className="k">  ⎿  Test Files  12 passed (12){'\n'}       Tests  215 passed (215)</span>
      {'\n\n'}
      <span className="k">────────────────────────────────────────────────────────────────────</span>
      {'\n'}❯ {'\n'}
      <span className="k">────────────────────────────────────────────────────────────────────</span>
      {'\n'}
      <span className="c">  ⏵⏵ bypass permissions on</span>
      <span className="k"> (shift+tab to cycle)</span>
    </div>
  );
}

/** One session the whole page: the dock as it stands on this screen, the chat (or the terminal) in it. */
export function ChatScenario({ name }: { name: string }) {
  const phone = useMedia(PHONE_QUERY);
  const touch = useMedia(TOUCH_QUERY);
  const init = useMemo(() => scenario(name), [name]);
  const { model, actions, view, setView } = useFakeChat(init);
  const pending = model.items.find((i): i is ChatQuestionItem | ChatPlanItem => (i.kind === 'question' || i.kind === 'plan') && !!i.ask);
  const tabs: { id: string; state: SessionState; label: string; title: string }[] = [
    { id: 'T-053', state: model.session.state, label: 'T-053', title: 'Показывать сессию задачи чатом вместо терминала' },
    { id: 'T-054', state: 'running', label: 'T-054', title: 'Убрать замирания сервера до 12 с' },
    { id: 'chat', state: 'waiting', label: 'Чат', title: '21:40' },
  ];
  // `&h=280` — the dock at the bottom of a computer's window at that height (the board would stand above it)
  const h = Number(new URLSearchParams(location.search).get('h')) || 0;
  return (
    <section className={`dock sc-chat-dock${phone ? '' : ' pc'}`} aria-label="Терминалы" style={!phone && h ? { top: 'auto', height: h + 41 } : undefined}>
      <div className="dock-tabs">
        {phone && (
          <button className="btn icon ghost dock-back" title="Назад к доске" aria-label="Назад к доске">
            <I.IcArrowLeft />
          </button>
        )}
        <div className="tabs" role="tablist">
          {tabs.map((t, i) => (
            <div key={t.id} className={`tab${t.id === 'chat' ? ' chat-tab' : ''}${i === 0 ? ' on' : ''}`} role="tab" aria-selected={i === 0}>
              <I.IcState state={t.state} />
              {t.id === 'chat' ? (
                <>
                  <span>Чат</span>
                  <span className="t">{t.title}</span>
                </>
              ) : (
                <>
                  <span className="id">{t.label}</span>
                  <span className="t">{t.title.length > 22 ? `${t.title.slice(0, 21)}…` : t.title}</span>
                </>
              )}
              <button className="x" title="Остановить сессию и закрыть">
                <I.IcClose size={16} />
              </button>
            </div>
          ))}
        </div>
        {phone ? (
          <ViewSwitch view={view} onChange={setView} compact />
        ) : (
          <>
            <div className="tools">
              <button className="btn icon ghost" title="Новый чат без задачи">
                <I.IcPlus />
              </button>
            </div>
            <div className="right">
              <ViewSwitch view={view} onChange={setView} />
              <LimitsView limits={{ windows: [lw('five_hour', 34, 130), lw('seven_day', 12, 4500)], fetched_at: new Date(L_NOW - 20_000).toISOString() }} down={false} now={L_NOW} />
              <button className="btn icon ghost" title="Свернуть">
                <I.IcCollapse />
              </button>
            </div>
          </>
        )}
      </div>
      <div className="dock-body">
        {view === 'chat' ? (
          <ChatView model={model} actions={actions} phone={phone} touch={touch} />
        ) : (
          <>
            <TermSample />
            {pending && <TerminalAskBar kind={pending.kind} onChat={() => setView('chat')} onTerminal={() => void actions.answerInTerminal(pending.ask!)} />}
          </>
        )}

      </div>
    </section>
  );
}

/* ---------- the sheet: every entry and state on static samples ---------------------------------------------------- */

function Frame({ label, w = 720, children }: { label: string; w?: number; children: ReactNode }) {
  return (
    <div className="sc-col">
      <span className="sc-label">{label}</span>
      <div className="sc-chat-frame" style={{ width: w }}>
        <div className="chat-col static">{children}</div>
      </div>
    </div>
  );
}

const T = (over: Partial<ChatToolItem>): ChatToolItem => ({ kind: 'tool', id: Math.random().toString(36).slice(2), at: ago(30), name: 'Bash', title: 'npm test', status: 'ok', ...over });

function Live({ name, h = 620, w = 760 }: { name: string; h?: number; w?: number }) {
  return (
    <div className="sc-chat-live" style={{ width: w, height: h }}>
      <ChatScenarioBody name={name} />
    </div>
  );
}

/** The chat alone in a box of the sheet (no dock around it). */
function ChatScenarioBody({ name }: { name: string }) {
  const init = useMemo(() => scenario(name), [name]);
  const { model, actions } = useFakeChat(init);
  return <ChatView model={model} actions={actions} phone={false} touch={false} />;
}

export function ChatSheet() {
  const work = workItems();
  const codexQuick = codexQuickItems();
  const codexQuickStates = deriveQuickQuestionStates(codexQuick, [], { canSend: true });
  const edit = work.find((i) => i.id === 't8') as ChatToolItem;
  const fail = work.find((i) => i.id === 't10') as ChatToolItem;
  const group = work.filter((i): i is ChatToolItem => ['t3', 't4', 't5', 't6', 't7'].includes(i.id));
  return (
    <>
      <div className="sc-floating">
        <Frame label="сообщение человека, команда, в очереди, локальное, не отправлено">
          <div className="ce user">
            <UserMessage item={{ kind: 'user', id: 'a', at: ago(9), text: 'Давай. Только сначала покажи, как будет выглядеть список агентов на телефоне.' }} />
          </div>
          <div className="ce user" style={{ marginTop: 8 }}>
            <UserMessage item={{ kind: 'user', id: 'b', at: ago(8), text: '/qed-task T-053', command: true }} />
          </div>
          <div className="ce user" style={{ marginTop: 8 }}>
            <UserMessage item={{ kind: 'user', id: 'c', at: ago(7), text: 'И ещё — длинный код не должен раздвигать экран.', queued: true, images: 2 }} />
          </div>
          <div className="ce user" style={{ marginTop: 8 }}>
            <LocalBubble msg={{ id: 'l', text: 'Отправлено с этой доски, эха ещё нет', at: ago(1) }} />
          </div>
          <div className="ce user" style={{ marginTop: 8 }}>
            <LocalBubble msg={{ id: 'f', text: 'Проверь на телефоне', at: ago(1), failed: 'нет связи с ПК — проверь, что QED запущен' }} />
          </div>
        </Frame>
        <Frame label="текст Claude: таблица, код, списки, ссылки">
          <ChatMarkdown text={(work.find((i) => i.id === 'x2') as { text: string }).text} />
          <div style={{ marginTop: 12 }}>
            <ChatMarkdown text={(work.find((i) => i.id === 'x4') as { text: string }).text} />
          </div>
        </Frame>
      </div>
      <div className="sc-floating">
        <Frame label="вызовы: идёт, ок, ошибка, правка, сервер MCP; группа «N действий»">
          <div className="ce tool">
            <ToolRow item={T({ name: 'Bash', title: 'npm test', status: 'running', at: ago(12) })} />
          </div>
          <div className="ce tool">
            <ToolRow item={T({ name: 'Read', title: 'src/server/journal.ts', ms: 100 })} />
          </div>
          <div className="ce tool">
            <ToolRow item={fail} />
          </div>
          <div className="ce tool">
            <ToolRow item={edit} />
          </div>
          <div className="ce tool">
            <ToolRow item={T({ name: 'mcp__antigravity__ask-antigravity', title: 'Ревью вида чата на телефоне', ms: 212_000, result: 'ок' })} />
          </div>
          <div className="ce tool">
            <ToolRow item={T({ name: 'WebFetch', title: 'https://code.claude.com/docs/en/hooks.md', ms: 1800, result: 'ок' })} />
          </div>
          <div className="ce tool" style={{ marginTop: 8 }}>
            <ToolGroup items={group} />
          </div>
          <div className="ce tool">
            <ToolGroup items={[...group.slice(0, 3), T({ name: 'Bash', title: 'npm run typecheck', status: 'running', at: ago(5) })]} />
          </div>
        </Frame>
        <Frame label="открытый вызов: правка «было / стало», ошибка с выводом, группа">
          <div className="ce tool">
            <ToolRow item={edit} defaultOpen />
          </div>
          <div className="ce tool">
            <ToolRow item={fail} defaultOpen />
          </div>
          <div className="ce tool">
            <ToolGroup items={group} defaultOpen />
          </div>
        </Frame>
      </div>
      <div className="sc-floating">
        <Frame label="агенты: работает (в фоне), закончил с итогом, упал">
          <div className="ce agent">
            <AgentCall item={{ kind: 'agent', id: 'q1', agent: 'b19e44', at: ago(200), description: '', type: '', background: true, status: 'ok' }} agent={AGENTS[1]} />
          </div>
          <div className="ce agent" style={{ marginTop: 8 }}>
            <AgentCall item={{ kind: 'agent', id: 'q2', agent: 'a7f3c1', at: ago(2000), description: '', type: '', background: false, status: 'ok' }} agent={AGENTS[0]} defaultOpen />
          </div>
          <div className="ce agent" style={{ marginTop: 8 }}>
            <AgentCall item={{ kind: 'agent', id: 'q3', agent: 'd0aa91', at: ago(2600), description: '', type: '', background: false, status: 'error' }} agent={AGENTS[3]} />
          </div>
          <div className="sc-label" style={{ marginTop: 16 }}>
            запущены друг за другом — одна карточка
          </div>
          <div className="ce agent" style={{ marginTop: 8 }}>
            <AgentGroup
              items={[0, 1, 3].map((i) => ({ kind: 'agent' as const, id: `g${i}`, agent: AGENTS[i].id, at: ago(300), description: '', type: '', background: AGENTS[i].background, status: 'ok' as const }))}
              agents={[AGENTS[0], AGENTS[1], AGENTS[3]]}
            />
          </div>
        </Frame>
        <Frame label="список агентов над полем (кнопка «Агенты · 2 работают»)" w={560}>
          {/* the list opens upwards from the field: its anchor stands at the bottom of the frame */}
          <div className="chat" style={{ position: 'relative', inset: 'auto', height: 520, overflow: 'visible', background: 'transparent' }}>
            <div style={{ position: 'absolute', left: 0, right: 0, bottom: 0, height: 0 }}>
              <AgentsMenu agents={AGENTS} onOpen={() => {}} />
            </div>
          </div>
        </Frame>
      </div>
      <div className="sc-floating">
        <Frame label="вопрос Claude: одиночный (сразу) · множественный · серия с шагами">
          <QuestionCard item={QUESTION_SINGLE} />
          <div style={{ marginTop: 20 }}>
            <QuestionCard item={QUESTION_MULTI} />
          </div>
          <div style={{ marginTop: 20 }}>
            <QuestionCard item={QUESTION} />
          </div>
        </Frame>
        <Frame label="быстрые ответы Codex (отвеченный и активный) · итоги вопросов Claude">
          <QuickAnswersContext.Provider value={codexQuickStates}>
            <TextBlock item={codexQuick[1] as never} />
            <div style={{ marginTop: 14 }}>
              <TextBlock item={codexQuick[4] as never} />
            </div>
          </QuickAnswersContext.Provider>
          <div style={{ marginTop: 20 }}>
            <QuestionCard item={{ ...QUESTION, ask: undefined, answers: { [QUESTION.questions[0].question]: 'Над полем ввода', [QUESTION.questions[1].question]: 'По нажатию', [QUESTION.questions[2].question]: 'Телефон, MacBook' } }} />
          </div>
          <div style={{ marginTop: 16 }}>
            <QuestionCard item={{ ...QUESTION, questions: QUESTION.questions.slice(0, 2), ask: undefined, declined: true }} />
          </div>
          <div style={{ marginTop: 16 }}>
            <QuestionCard item={{ ...QUESTION, questions: QUESTION.questions.slice(0, 1), ask: undefined }} />
          </div>
        </Frame>
      </div>
      <div className="sc-floating">
        <Frame label="план: ждёт (длинный — свёрнут)">
          <PlanCard item={PLAN} />
        </Frame>
        <Frame label="план: утверждён · на доработке · в терминале">
          <PlanCard item={{ ...PLAN, ask: undefined, outcome: 'approved' }} />
          <div style={{ marginTop: 16 }}>
            <PlanCard item={{ ...PLAN, ask: undefined, outcome: 'rejected', feedback: 'Сначала телефон, потом ПК — на телефоне чат нужнее.' }} />
          </div>
          <div style={{ marginTop: 16 }}>
            <PlanCard item={{ ...PLAN, ask: undefined, plan: '1. Сервер читает журнал\n2. Доска рисует ленту' }} />
          </div>
        </Frame>
      </div>
      <div className="sc-floating">
        <Frame label="строки между сообщениями и «Claude работает»">
          <NoteLine item={{ kind: 'note', id: 'n1', at: ago(9), note: 'compact', text: 'Разговор сжат — Claude продолжил с пересказа' }} />
          <div style={{ marginTop: 16 }}>
            <NoteLine item={{ kind: 'note', id: 'n2', at: ago(9), note: 'interrupted', text: 'Ты остановил Claude' }} />
          </div>
          <div style={{ marginTop: 16 }}>
            <NoteLine item={{ kind: 'note', id: 'n3', at: ago(9), note: 'error', text: 'API Error: 529 Overloaded — серверы Anthropic перегружены, Claude Code повторит запрос сам' }} />
          </div>
          <div style={{ marginTop: 16 }}>
            <NoteLine item={{ kind: 'note', id: 'n4', at: ago(9), note: 'command', text: 'Set model to Opus 5.5 (claude-opus-5-5)' }} />
          </div>
          <div style={{ marginTop: 16 }}>
            <NoteLine item={{ kind: 'note', id: 'n5', at: ago(9), note: 'clear', text: 'Новый разговор' }} />
          </div>
          <WorkingLine session={{ ...SESSION, state: 'running', updated: ago(75) }} writing={false} />
          <WorkingLine session={{ ...SESSION, state: 'background', updated: ago(12) }} writing={false} />
        </Frame>
        <Frame label="«Чат | Терминал» и строка над терминалом" w={560}>
          <div className="sc-row">
            <ViewSwitch view="chat" onChange={() => {}} />
            <ViewSwitch view="term" onChange={() => {}} />
            <ViewSwitch view="chat" onChange={() => {}} compact />
            <ViewSwitch view="term" onChange={() => {}} compact />
          </div>
          <div style={{ position: 'relative', height: 132, marginTop: 16, background: 'var(--bg-0)', borderRadius: 12, overflow: 'hidden' }}>
            <TerminalAskBar kind="question" onChat={() => {}} onTerminal={() => {}} />
          </div>
          <div style={{ position: 'relative', height: 132, marginTop: 8, background: 'var(--bg-0)', borderRadius: 12, overflow: 'hidden' }}>
            <TerminalAskBar kind="plan" onChat={() => {}} onTerminal={() => {}} />
          </div>
        </Frame>
      </div>
      <div className="sc-floating">
        <div className="sc-col">
          <span className="sc-label">живой чат: идёт работа (кликается: поле, «Стоп», агенты, вызовы)</span>
          <Live name="work" />
        </div>
        <div className="sc-col">
          <span className="sc-label">пусто · сессия закончилась · нужен ответ в терминале</span>
          <Live name="empty" h={200} w={560} />
          <Live name="ended" h={200} w={560} />
          <Live name="needs" h={200} w={560} />
          <span className="sc-label">сессия на профиле с провайдером: деньги и доля из кэша в строке поля</span>
          <Live name="provider" h={200} w={560} />
        </div>
      </div>
    </>
  );
}
