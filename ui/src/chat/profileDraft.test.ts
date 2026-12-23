import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ModelProfile, SessionInfo } from '@shared/api';
import { ProfileForm } from '../components/ProfilesSettings';
import {
  ProfileDrafts,
  chatPromptOf,
  isEmptyChatForProfileDraft,
  isStartedChatForProfileDraft,
  type EmptyChatCheck,
  type ProfileDraftInput,
} from './profileDraft';

const session = (patch: Partial<SessionInfo> = {}): EmptyChatCheck['session'] => ({
  task: null,
  parent_session: undefined,
  state: 'waiting',
  end_reason: undefined,
  last_message: undefined,
  last_ask: undefined,
  ...patch,
});

const emptyCheck = (patch: Partial<EmptyChatCheck> = {}): EmptyChatCheck => ({
  session: session(),
  journal: 'wait',
  more: false,
  items: [],
  localCount: 0,
  inLayer: false,
  ...patch,
});

const PROF_BG: ModelProfile = { id: 'p-bg', name: 'Фон', model: 'opus', prompt: 'Фоновая инструкция' };
const PROF_CHAT: ModelProfile = { id: 'p-chat', name: 'Чат', model: 'opus', prompt: '  Инструкция в чат\u200b\n', prompt_mode: 'chat' };
const PROF_BOTH: ModelProfile = { id: 'p-both', name: 'Оба', model: 'opus', prompt: 'Инструкция в оба канала', prompt_mode: 'both' };
const PROF_EMPTY: ModelProfile = { id: 'p-empty', name: 'Пустой', model: 'opus', prompt: '  \n ', prompt_mode: 'chat' };

const input = (patch: Partial<ProfileDraftInput> = {}): ProfileDraftInput => ({
  sessionId: 's1',
  emptyChat: true,
  startedChat: false,
  profileId: null,
  profile: null,
  profilesLoaded: true,
  draftsReady: true,
  hasRemoteDraft: false,
  currentText: '',
  ...patch,
});

describe('isEmptyChatForProfileDraft / isStartedChatForProfileDraft (T-321)', () => {
  it('treats a fresh chat without messages (starting, waiting, limit, idle-asleep) as empty', () => {
    expect(isEmptyChatForProfileDraft(emptyCheck())).toBe(true);
    expect(isEmptyChatForProfileDraft(emptyCheck({ session: session({ state: 'starting' }) }))).toBe(true);
    expect(isEmptyChatForProfileDraft(emptyCheck({ session: session({ state: 'limit' }) }))).toBe(true);
    expect(isEmptyChatForProfileDraft(emptyCheck({ session: session({ state: 'ended', end_reason: 'idle' }) }))).toBe(true);
    expect(isEmptyChatForProfileDraft(emptyCheck({ journal: 'ok', items: [] }))).toBe(true);
    expect(isStartedChatForProfileDraft(emptyCheck())).toBe(false);
  });

  it('waits while journal is loading without marking the chat as started', () => {
    const loading = emptyCheck({ journal: 'loading', session: session({ state: 'starting' }) });
    expect(isEmptyChatForProfileDraft(loading)).toBe(false);
    expect(isStartedChatForProfileDraft(loading)).toBe(false);
  });

  it('marks tasks, subagents, resumed chats, running chats and chats with items/local sends as started', () => {
    for (const c of [
      emptyCheck({ session: session({ task: 'T-321' }) }),
      emptyCheck({ session: session({ parent_session: 'parent-1' }) }),
      emptyCheck({ inLayer: true }),
      emptyCheck({ session: session({ last_message: 'Привет' }) }),
      emptyCheck({ session: session({ last_ask: 'Вопрос' }) }),
      emptyCheck({ session: session({ state: 'running' }) }),
      emptyCheck({ session: session({ state: 'background' }) }),
      emptyCheck({ localCount: 1 }),
      emptyCheck({ journal: 'ok', items: [{ kind: 'user' }] }),
      emptyCheck({ journal: 'ok', more: true }),
    ]) {
      expect(isEmptyChatForProfileDraft(c)).toBe(false);
      expect(isStartedChatForProfileDraft(c)).toBe(true);
    }
  });

  it('chatPromptOf returns exact raw text only for chat/both modes with non-blank prompt', () => {
    expect(chatPromptOf(PROF_BG)).toBeNull();
    expect(chatPromptOf(PROF_EMPTY)).toBeNull();
    expect(chatPromptOf(PROF_CHAT)).toBe(PROF_CHAT.prompt);
    expect(chatPromptOf(PROF_BOTH)).toBe(PROF_BOTH.prompt);
  });
});

describe('ProfileDrafts state machine (T-321)', () => {
  it('pre-fills a new empty chat opened with a chat/both default profile (exact text, no trimming) and clears when switched to plain model', () => {
    const d = new ProfileDrafts();
    // Wait while profiles or DraftSync snapshot are still loading
    expect(d.reconcile(input({ profileId: PROF_CHAT.id, profile: null, profilesLoaded: false }))).toEqual({ kind: 'none' });
    expect(d.reconcile(input({ profileId: PROF_CHAT.id, profile: PROF_CHAT, draftsReady: false }))).toEqual({ kind: 'none' });

    // Once ready, inserts exact instructions
    expect(d.reconcile(input({ profileId: PROF_CHAT.id, profile: PROF_CHAT }))).toEqual({ kind: 'set', text: PROF_CHAT.prompt });
    // Re-reconciling on the same profile is a no-op
    expect(d.reconcile(input({ profileId: PROF_CHAT.id, profile: PROF_CHAT, currentText: PROF_CHAT.prompt }))).toEqual({ kind: 'none' });
    // Switching to another chat-enabled profile replaces unedited instructions
    expect(d.reconcile(input({ profileId: PROF_BOTH.id, profile: PROF_BOTH, currentText: PROF_CHAT.prompt }))).toEqual({
      kind: 'set',
      text: PROF_BOTH.prompt,
    });
    // Switching to background-only profile clears unedited instructions
    expect(d.reconcile(input({ profileId: PROF_BG.id, profile: PROF_BG, currentText: PROF_BOTH.prompt }))).toEqual({ kind: 'set', text: '' });
    // Picking chat profile again on empty field fills again
    expect(d.reconcile(input({ profileId: PROF_CHAT.id, profile: PROF_CHAT, currentText: '' }))).toEqual({ kind: 'set', text: PROF_CHAT.prompt });
    // Switching to plain model clears unedited instructions
    expect(d.reconcile(input({ profileId: null, profile: null, currentText: PROF_CHAT.prompt }))).toEqual({ kind: 'set', text: '' });
  });

  it('preserves user edits when switching away or to another profile, and never re-inserts manually deleted text on tab return', () => {
    const d = new ProfileDrafts();
    expect(d.reconcile(input({ profileId: PROF_CHAT.id, profile: PROF_CHAT }))).toEqual({ kind: 'set', text: PROF_CHAT.prompt });

    // User edits the auto-filled instructions
    d.userEdited('s1');
    const edited = `${PROF_CHAT.prompt}\nСделай обзор`;
    // Switching to plain model keeps user's edited text
    expect(d.reconcile(input({ profileId: null, profile: null, currentText: edited }))).toEqual({ kind: 'none' });
    // Switching to another chat profile does not overwrite user's text
    expect(d.reconcile(input({ profileId: PROF_BOTH.id, profile: PROF_BOTH, currentText: edited }))).toEqual({ kind: 'none' });

    // On a fresh session: user deletes auto-filled text manually and switches tabs (re-mounts on same profile)
    const d2 = new ProfileDrafts();
    expect(d2.reconcile(input({ sessionId: 's2', profileId: PROF_CHAT.id, profile: PROF_CHAT }))).toEqual({ kind: 'set', text: PROF_CHAT.prompt });
    d2.userEdited('s2');
    expect(d2.reconcile(input({ sessionId: 's2', profileId: PROF_CHAT.id, profile: PROF_CHAT, currentText: '' }))).toEqual({ kind: 'none' });
    // Explicitly picking a different chat profile on an empty field fills the new one
    expect(d2.reconcile(input({ sessionId: 's2', profileId: PROF_BOTH.id, profile: PROF_BOTH, currentText: '' }))).toEqual({
      kind: 'set',
      text: PROF_BOTH.prompt,
    });
  });

  it('never overwrites text typed manually before picking a profile', () => {
    const d = new ProfileDrafts();
    expect(d.reconcile(input({ profileId: null, profile: null, currentText: '' }))).toEqual({ kind: 'none' });
    d.userEdited('s1');
    expect(d.reconcile(input({ profileId: PROF_CHAT.id, profile: PROF_CHAT, currentText: 'Мой вопрос' }))).toEqual({ kind: 'none' });
    expect(d.reconcile(input({ profileId: null, profile: null, currentText: 'Мой вопрос' }))).toEqual({ kind: 'none' });
  });

  it('never touches an already-started chat or a session opened with an initial prompt', () => {
    const d = new ProfileDrafts();
    expect(d.reconcile(input({ emptyChat: false, startedChat: true, profileId: PROF_CHAT.id, profile: PROF_CHAT }))).toEqual({ kind: 'none' });
    // Even if later rewound to empty items, started flag sticks
    expect(d.reconcile(input({ emptyChat: true, startedChat: false, profileId: PROF_BOTH.id, profile: PROF_BOTH }))).toEqual({ kind: 'none' });

    const d2 = new ProfileDrafts();
    d2.markStarted('s2');
    expect(d2.reconcile(input({ sessionId: 's2', profileId: PROF_CHAT.id, profile: PROF_CHAT }))).toEqual({ kind: 'none' });
  });

  it('respects DraftSync across devices: never clobbers remote edits or explicit clears, and adopts synced auto-fill', () => {
    // 1. Another device edited the draft before this board opened
    const d1 = new ProfileDrafts();
    expect(
      d1.reconcile(input({ profileId: PROF_CHAT.id, profile: PROF_CHAT, hasRemoteDraft: true, currentText: 'Правлено с телефона' })),
    ).toEqual({ kind: 'none' });
    expect(d1.reconcile(input({ profileId: null, profile: null, hasRemoteDraft: true, currentText: 'Правлено с телефона' }))).toEqual({ kind: 'none' });

    // 2. Another device explicitly cleared the pre-filled draft to '' (server holds '')
    const d2 = new ProfileDrafts();
    expect(d2.reconcile(input({ profileId: PROF_CHAT.id, profile: PROF_CHAT, hasRemoteDraft: true, currentText: '' }))).toEqual({ kind: 'none' });

    // 3. Another device pre-filled the exact instructions -> this board adopts without duplicate edit and clears on switch away
    const d3 = new ProfileDrafts();
    expect(
      d3.reconcile(input({ profileId: PROF_CHAT.id, profile: PROF_CHAT, hasRemoteDraft: true, currentText: PROF_CHAT.prompt })),
    ).toEqual({ kind: 'none' });
    expect(d3.reconcile(input({ profileId: null, profile: null, hasRemoteDraft: true, currentText: PROF_CHAT.prompt }))).toEqual({
      kind: 'set',
      text: '',
    });

    // 4. Live remote edit while viewing empty chat prevents clearing on profile switch
    const d4 = new ProfileDrafts();
    expect(d4.reconcile(input({ profileId: PROF_CHAT.id, profile: PROF_CHAT }))).toEqual({ kind: 'set', text: PROF_CHAT.prompt });
    d4.remoteDraft('s1', `${PROF_CHAT.prompt} + с телефона`, PROF_CHAT.prompt);
    expect(d4.reconcile(input({ profileId: null, profile: null, currentText: `${PROF_CHAT.prompt} + с телефона` }))).toEqual({ kind: 'none' });

    // 5. Remote draft of next profile arrives slightly before session.profile update -> adopted as auto-fill
    const d5 = new ProfileDrafts();
    expect(d5.reconcile(input({ profileId: null, profile: null }))).toEqual({ kind: 'none' });
    d5.remoteDraft('s1', PROF_CHAT.prompt, null);
    expect(d5.reconcile(input({ profileId: PROF_CHAT.id, profile: PROF_CHAT, currentText: PROF_CHAT.prompt }))).toEqual({ kind: 'none' });
    expect(d5.reconcile(input({ profileId: null, profile: null, currentText: PROF_CHAT.prompt }))).toEqual({ kind: 'set', text: '' });
  });

  it('updates or clears untouched instructions when the profile itself is edited in Settings, and cleans up on forget()', () => {
    const d = new ProfileDrafts();
    expect(d.reconcile(input({ profileId: PROF_CHAT.id, profile: PROF_CHAT }))).toEqual({ kind: 'set', text: PROF_CHAT.prompt });
    const updated = { ...PROF_CHAT, prompt: 'Обновлённая инструкция' };
    expect(d.reconcile(input({ profileId: PROF_CHAT.id, profile: updated, currentText: PROF_CHAT.prompt }))).toEqual({
      kind: 'set',
      text: 'Обновлённая инструкция',
    });
    const toBg = { ...updated, prompt_mode: 'background' as const };
    expect(d.reconcile(input({ profileId: PROF_CHAT.id, profile: toBg, currentText: 'Обновлённая инструкция' }))).toEqual({
      kind: 'set',
      text: '',
    });

    // Forget resets all tracking for the session
    d.markStarted('s1');
    d.forget('s1');
    expect(d.reconcile(input({ profileId: PROF_BOTH.id, profile: PROF_BOTH }))).toEqual({ kind: 'set', text: PROF_BOTH.prompt });
  });
});

describe('ProfileForm mode selector (T-321, T-328)', () => {
  it('renders the 3-mode instruction switch and independent layout/send switches defaulting to off/text', () => {
    const markup = renderToStaticMarkup(
      createElement(ProfileForm, {
        draft: { id: null, name: 'Аудит', choice: { provider: null, model: 'opus' }, level: null, prompt: 'Инструкции', prompt_mode: 'background', layout_switch: false, send_mode: 'text' },
        models: [{ value: 'opus', name: 'Opus 5.5', resolved: 'claude-opus-5-5', efforts: ['low', 'high'] }],
        providers: [],
        codexModels: [],
        agyModels: [],
        dir: '',
        onDone: () => {},
      }),
    );
    expect(markup).toContain('Передача инструкций');
    expect(markup).toMatch(/aria-checked="true"[^>]*>В фоне</);
    expect(markup).toMatch(/aria-checked="false"[^>]*>В фоне и в чат</);
    expect(markup).toMatch(/aria-checked="false"[^>]*>Только в чат</);
    expect(markup).toContain('Смена раскладки');
    expect(markup).toMatch(/role="switch" aria-checked="false" aria-label="Смена раскладки профиля" data-state="off"/);
    expect(markup).toContain('Отправка сообщений');
    expect(markup).toMatch(/aria-checked="true"[^>]*>Текстом</);
    expect(markup).toMatch(/aria-checked="false"[^>]*>Через файл</);
    expect(markup).not.toContain('>Удалить<');
    expect(markup.toLowerCase()).not.toContain('промпт');

    const chatSelected = renderToStaticMarkup(
      createElement(ProfileForm, {
        draft: { id: 'a1b2c3d4', name: 'Чат', choice: { agent: 'codex', provider: null, model: 'gpt-5.3-codex' }, level: null, prompt: 'Инструкции', prompt_mode: 'chat', layout_switch: true, send_mode: 'file' },
        models: [],
        providers: [],
        codexModels: [],
        agyModels: [],
        dir: '',
        onDone: () => {},
      }),
    );
    expect(chatSelected).toMatch(/aria-checked="true"[^>]*>Только в чат</);
    expect(chatSelected).toMatch(/aria-checked="false"[^>]*>В фоне</);
    expect(chatSelected).toMatch(/role="switch" aria-checked="true" aria-label="Смена раскладки профиля" data-state="on"/);
    expect(chatSelected).toMatch(/aria-checked="true"[^>]*>Через файл</);
    expect(chatSelected).toMatch(/aria-checked="false"[^>]*>Текстом</);
    expect(chatSelected).toContain('>Удалить<');
  });
});
