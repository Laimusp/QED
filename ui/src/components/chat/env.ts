/**
 * What every part of the chat reaches without props: the actions (a stable object — the feed's memoized items do not
 * re-render when the data side builds new ones), the numbers in Claude's text as links, the screen; the session's
 * state; the answer being made to Claude's question or plan.
 */
import { createContext, useContext } from 'react';
import type { AgentKind, ChatPlanItem, ChatQuestionItem, SessionState } from '@shared/api';
import type { ChatActions } from '../../chat/types';
import { agentProgram, agentWho } from '../../lib/agent';
import type { RefResolver } from '../Markdown';
import { emptyDraft, type AskDraft } from './ask';
import type { QuickQuestionState } from './quick';

export interface ChatEnv {
  actions: ChatActions;
  refs: RefResolver;
  /** session owning this chat feed (used to reopen a file viewer across a chunk-miss board reload, T-437) */
  sessionId?: string;
  /** the phone layout: the chat takes the screen */
  phone: boolean;
  /** a finger: no hover, Enter makes a new line, targets of 40–44 */
  touch: boolean;
  /** the layer with an agent's conversation */
  openAgent(id: string): void;
  /** opens or switches to another top-level QED chat/task session (e.g. from an incoming peer message, T-429) */
  openSession?: (sessionId: string, taskId?: string) => void;
  /** opens the session's model picker directly (e.g. from an unavailable-model refusal, T-363) */
  openModelPicker?: () => void;
  /** the program the session runs on (T-229): the words name it — «Codex пишет», «Сообщение для Codex» */
  agent: AgentKind;
}

const noop = () => {};
const nothing = () => Promise.resolve(false);

export const ChatEnvContext = createContext<ChatEnv>({
  actions: {
    send: nothing,
    replyQuestion: nothing,
    stop: noop,
    takeReturned: noop,
    commands: () => Promise.resolve({ commands: [], fetched_at: null }),
    rewind: () => Promise.resolve(null),
    profile: nothing,
    style: nothing,
    codex: nothing,
    agy: nothing,
    answer: nothing,
    approvePlan: nothing,
    rejectPlan: nothing,
    answerInTerminal: nothing,
    permit: nothing,
    loadOlder: noop,
    openAgent: noop,
    closeAgent: noop,
    retry: noop,
    discard: noop,
    openTerminal: noop,
    fileUrl: () => '',
    userImageUrl: () => '',
    fileTicket: () => Promise.resolve(null),
    openFile: nothing,
    saveFile: () => Promise.resolve({ ok: false, error: 'нет сервера' }),
    fileDb: () => Promise.reject(new Error('нет сервера')),
    restart: noop,
    closeTab: noop,
  },
  refs: () => null,
  phone: false,
  touch: false,
  openAgent: noop,
  agent: 'claude',
});

export const useChatEnv = (): ChatEnv => useContext(ChatEnvContext);
/** Who answers in this chat, as a sentence names it (T-229): «Claude», «Codex». */
export const useAgentWho = (): string => agentWho(useContext(ChatEnvContext).agent);
/** The program of this chat's session (T-229): «Claude Code», «Codex». */
export const useAgentProgram = (): string => agentProgram(useContext(ChatEnvContext).agent);

/**
 * The session's state, apart from the env: it changes on every turn, and only the few parts that read it re-render
 * (a card open in the terminal leaves «Открыть терминал» to the field's line; a session over — its questions unanswered).
 */
export const SessionStateContext = createContext<SessionState | null>(null);
export const useSessionState = (): SessionState | null => useContext(SessionStateContext);

/** Claude's question or plan the hook holds for this board's answer: the newest one of the session. */
export type PendingAsk = { kind: 'question'; ask: string; item: ChatQuestionItem } | { kind: 'plan'; ask: string; item: ChatPlanItem };

/**
 * The answer being made while a question or the plan waits: the card shows the options and the steps, the main field
 * takes own words (a question) or what to change (the plan) — one draft for both.
 */
export interface AskEnv {
  pending: PendingAsk | null;
  draft: AskDraft;
  setDraft(update: (d: AskDraft) => AskDraft): void;
  /** an answer is on its way: the card's buttons and the field wait */
  busy: boolean;
  /** sends an answer: busy until it settles; the promise as given */
  run(p: Promise<boolean>): Promise<boolean>;
  /** the main field gets the focus: «Доработать», own words of a question */
  focusField(): void;
  /** the main field holds words: the card's buttons take them (a question's answer, what to change in the plan) */
  words: boolean;
  /** sends the main field's words as Enter does */
  sendField(): void;
}

export const AskContext = createContext<AskEnv>({
  pending: null,
  draft: emptyDraft(''),
  setDraft: noop,
  busy: false,
  run: (p) => p,
  focusField: noop,
  words: false,
  sendField: noop,
});
export const useAsk = (): AskEnv => useContext(AskContext);

/** Derived states of Codex non-blocking quick questions (T-353); subscribed only by text items that carry `questions`. */
export const QuickAnswersContext = createContext<ReadonlyMap<string, QuickQuestionState>>(new Map());
export const useQuickAnswers = (): ReadonlyMap<string, QuickQuestionState> => useContext(QuickAnswersContext);
