/** The chat of a session for the view (T-053): its `ChatModel` and `ChatActions`, re-rendered as the chat changes. */
import { useMemo, useSyncExternalStore } from 'react';
import { sessionById, useStore } from '../store';
import { chatActions } from './actions';
import { chatHub, chatModel, pendingAsk, type ChatSupport, type PendingAsk, type SessionChat } from './store';
import type { ChatActions, ChatModel } from './types';

const noChat = (): undefined => undefined;

function useSessionChat(sessionId: string | null): SessionChat | undefined {
  const get = sessionId ? () => chatHub.get(sessionId) : noChat;
  return useSyncExternalStore(chatHub.subscribe, get, get);
}

/**
 * The chat of `sessionId` as the view draws it; null — no such session on the board. A tab's chat is open from the
 * moment the tab is (chat/store.ts `startChats`): before its snapshot the model says `journal: 'loading'`.
 */
export function useChat(sessionId: string | null): { model: ChatModel; actions: ChatActions } | null {
  const session = useStore((s) => (sessionId ? sessionById(s, sessionId) : undefined));
  const chat = useSessionChat(sessionId);
  const model = useMemo(() => (session ? chatModel(chat, session) : null), [chat, session]);
  return useMemo(() => (model && sessionId ? { model, actions: chatActions(sessionId) } : null), [model, sessionId]);
}

/** The newest question or plan of the session the hook holds for the board's answer; null — none. */
export function usePendingAsk(sessionId: string | null): PendingAsk | null {
  return pendingAsk(useSessionChat(sessionId));
}

/** Whether the server knows the chat: `no` — the dock shows terminals. */
export function useChatSupport(): ChatSupport {
  return useSyncExternalStore(chatHub.subscribe, chatHub.support, chatHub.support);
}
