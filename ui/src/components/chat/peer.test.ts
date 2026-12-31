import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ChatUserItem } from '@shared/api';
import { ChatEnvContext, type ChatEnv } from './env';
import { UserMessage, parseIncomingPeerContent } from './Messages';
import { rewindQuote } from './rewind';

function makeEnv(over: Partial<ChatEnv> = {}): ChatEnv {
  return {
    actions: {
      send: vi.fn(),
      replyQuestion: vi.fn(),
      stop: vi.fn(),
      takeReturned: vi.fn(),
      commands: vi.fn(),
      rewind: vi.fn(),
      profile: vi.fn(),
      style: vi.fn(),
      codex: vi.fn(),
      agy: vi.fn(),
      answer: vi.fn(),
      approvePlan: vi.fn(),
      rejectPlan: vi.fn(),
      answerInTerminal: vi.fn(),
      permit: vi.fn(),
      loadOlder: vi.fn(),
      openAgent: vi.fn(),
      closeAgent: vi.fn(),
      retry: vi.fn(),
      discard: vi.fn(),
      openTerminal: vi.fn(),
      fileUrl: () => '/file',
      userImageUrl: () => '/img',
      fileTicket: vi.fn(),
      openFile: vi.fn(),
      saveFile: vi.fn(),
      fileDb: vi.fn(),
      restart: vi.fn(),
      closeTab: vi.fn(),
    },
    refs: (id) =>
      id === 'T-429'
        ? { title: 'Связать чаты — в работе', onOpen: vi.fn() }
        : null,
    phone: false,
    touch: false,
    openAgent: vi.fn(),
    openModelPicker: vi.fn(),
    openSession: vi.fn(),
    agent: 'antigravity',
    ...over,
  };
}

describe('Peer chat message rendering — Variant 1 «Блок слева» (T-429)', () => {
  it('renders a verified incoming job message in .incoming.block with header, mode, and «Открыть чат» button', () => {
    const item: ChatUserItem = {
      kind: 'user',
      id: 'u:10',
      at: '2026-12-31T04:30:00+03:00',
      text: 'Исправь замечание ревью в модуле маршрутизации.',
      peer: {
        id: 'peer-1',
        from_session: '11111111-1111-4111-8111-111111111111',
        from_label: 'чата «Ночной диспетчер»',
        intent: 'message',
        wake_on_finish: true,
        hop: 1,
      },
    };
    const html = renderToStaticMarkup(
      createElement(ChatEnvContext.Provider, { value: makeEnv() }, createElement(UserMessage, { item })),
    );
    expect(html).toContain('<article class="incoming block" data-event="job" data-peer-intent="message"');
    expect(html).toContain('<header class="meta"');
    expect(html).toContain('<span class="who">От чата «Ночной диспетчер»</span>');
    expect(html).toContain('<span class="mode">ждёт итог</span>');
    expect(html).toContain('class="open"');
    expect(html).toContain('Открыть<span class="word"> чат</span>');
    expect(html).toContain('Исправь замечание ревью в модуле маршрутизации.');
    expect(html).not.toContain('class="event-title"');
    expect(html).not.toContain('class="fold"');
  });

  it('shows «без ответа» mode for fire-and-forget peer messages', () => {
    const item: ChatUserItem = {
      kind: 'user',
      id: 'u:10b',
      at: '2026-12-31T04:31:00+03:00',
      text: 'Итог ревью. Все тесты зелёные, замечаний нет.',
      peer: {
        id: 'peer-1b',
        from_session: '11111111-1111-4111-8111-111111111112',
        from_label: 'задачи T-425 «Восстановление сессий»',
        from_task: 'T-425',
        intent: 'message',
        wake_on_finish: false,
        hop: 1,
      },
    };
    const html = renderToStaticMarkup(
      createElement(ChatEnvContext.Provider, { value: makeEnv() }, createElement(UserMessage, { item })),
    );
    expect(html).toContain('data-event="done"');
    expect(html).toContain('<span class="mode">без ответа</span>');
    expect(html).toContain('<span class="event-title">Итог ревью. </span>Все тесты зелёные, замечаний нет.');
  });

  it('marks signed close_task peer messages with data-event="done", green .event-title and Russian mode', () => {
    const item: ChatUserItem = {
      kind: 'user',
      id: 'u:11',
      at: '2026-12-31T04:35:00+03:00',
      text: '/qed-done T-430\nЗакрываем после чистого ревью.',
      peer: {
        id: 'peer-2',
        from_session: '22222222-2222-4222-8222-222222222222',
        from_label: 'чата «Ночной диспетчер»',
        intent: 'close_task',
        wake_on_finish: true,
        hop: 2,
      },
    };
    const html = renderToStaticMarkup(
      createElement(ChatEnvContext.Provider, { value: makeEnv() }, createElement(UserMessage, { item })),
    );
    expect(html).toContain('data-event="done"');
    expect(html).toContain('data-peer-intent="close_task"');
    expect(html).toContain('<span class="mode">закрытие задачи</span>');
    expect(html).toContain('<span class="event-title">Закрытие задачи. </span>');
    expect(rewindQuote(item)).toBe('От чата «Ночной диспетчер»: /qed-done T-430\nЗакрываем после чистого ревью.');
  });

  it('marks stop-cock messages with data-event="stop" and folds long multi-paragraph bodies into .detail + .fold', () => {
    const text = [
      'Стоп-кран. На ревью нашли ошибку при переключении чатов, тест упал, цепочка на паузе.',
      'Чтобы повторить ошибку, введи текст в первом чате и сразу открой второй — черновик попадёт в соседний чат.',
      'Задачу оставил открытой. Жду решения, можно ли исправить ошибку и повторить ревью.',
    ].join('\n\n');
    const peer = {
      id: 'peer-3',
      from_session: '33333333-3333-4333-8333-333333333333',
      from_label: 'задачи T-426 «Сохранение черновиков»',
      from_task: 'T-426',
      intent: 'message' as const,
      wake_on_finish: true,
      hop: 2,
    };
    const parsed = parseIncomingPeerContent(text, peer);
    expect(parsed.event).toBe('stop');
    expect(parsed.eventTitle).toBe('Стоп-кран. ');
    expect(parsed.more).toHaveLength(2);

    const item: ChatUserItem = {
      kind: 'user',
      id: 'u:13',
      at: '2026-12-31T04:40:00+03:00',
      text,
      peer,
    };
    const html = renderToStaticMarkup(
      createElement(ChatEnvContext.Provider, { value: makeEnv() }, createElement(UserMessage, { item })),
    );
    expect(html).toContain('data-event="stop"');
    expect(html).toContain('<span class="event-title">Стоп-кран. </span>');
    expect(html).toContain('class="detail"');
    expect(html).toContain('hidden=""');
    expect(html).toContain('class="fold"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('Показать всё');
  });

  it('keeps ordinary user messages rendered without .incoming.block or .cu.peer', () => {
    const item: ChatUserItem = {
      kind: 'user',
      id: 'u:12',
      at: '2026-12-31T04:36:00+03:00',
      text: 'Привет от человека',
    };
    const html = renderToStaticMarkup(
      createElement(ChatEnvContext.Provider, { value: makeEnv() }, createElement(UserMessage, { item })),
    );
    expect(html).toContain('class="cu"');
    expect(html).not.toContain('incoming block');
    expect(html).not.toContain('cu peer');
    expect(rewindQuote(item)).toBe('Привет от человека');
  });

  it('defines approved Variant 1 design tokens and styles in tokens.css and chat.css', () => {
    const stylesDir = path.resolve(import.meta.dirname, '..', '..', 'styles');
    const tokens = fs.readFileSync(path.join(stylesDir, 'tokens.css'), 'utf8');
    const chatCss = fs.readFileSync(path.join(stylesDir, 'chat.css'), 'utf8');
    expect(tokens).toMatch(/--bg-incoming:\s*#23282c\b/i);
    expect(tokens).toMatch(/--fg-incoming:\s*#a9c5db\b/i);
    expect(tokens).toMatch(/--fg-incoming-muted:\s*#adb3b8\b/i);
    expect(chatCss).toContain('.incoming.block');
    expect(chatCss).toContain("data-event='done'");
    expect(chatCss).toContain("data-event='stop'");
    expect(chatCss).toContain('var(--bg-incoming)');
    expect(chatCss).toContain('var(--fg-incoming)');
  });
});
