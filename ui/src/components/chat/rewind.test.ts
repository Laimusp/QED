import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ChatItem } from '@shared/api';
import type { ChatActions } from '../../chat/types';
import { ChatEnvContext, type ChatEnv } from './env';
import type { FeedEntry } from './feed';
import { EscPair, REWIND_ESC_MS, canRewindTo, commandsAfter, currentConversation, filesAfter, isClaudeItem, rewindEntryItem, rewindMenuHint, rewindOpen, rewindQuote, rewindRows } from './rewind';
import { RewindPoint } from './RewindPoint';

const items: ChatItem[] = [
  { kind: 'user', id: 'u1', at: '', text: 'раз' },
  { kind: 'text', id: 't1', at: '', text: 'Раз' },
  { kind: 'user', id: 'u2', at: '', text: '/model opus', command: true },
  { kind: 'tool', id: 'c1', at: '', name: 'Read', title: 'a.ts', status: 'ok' },
  { kind: 'user', id: 'u3', at: '', text: 'поправь' },
  { kind: 'tool', id: 'c2', at: '', name: 'Edit', title: 'a.ts', status: 'ok', diff: { path: 'a.ts', removed: 'a', added: 'b' } },
  { kind: 'user', id: 'u4', at: '', text: 'ещё', queued: true },
];

describe('the rewind of the chat (T-078)', () => {
  it('the rows: the person’s messages and commands, not those queued', () => {
    expect(rewindRows(items).map((i) => i.id)).toEqual(['u1', 'u2', 'u3']);
  });

  it('files changed after a message: an edit after it counts, one before it or a failed one does not', () => {
    expect(filesAfter(items, 'u1')).toBe(true);
    expect(filesAfter(items, 'u3')).toBe(true);
    expect(filesAfter(items, 'c2')).toBe(false);
    const failed: ChatItem[] = [items[0], { kind: 'tool', id: 'c3', at: '', name: 'Write', title: 'b.ts', status: 'error' }];
    expect(filesAfter(failed, 'u1')).toBe(false);
    expect(filesAfter(items, 'нет')).toBe(false);
  });

  it('commands after a message (T-233): what they changed no rewind brings back', () => {
    const ran: ChatItem[] = [...items, { kind: 'tool', id: 'b1', at: '', name: 'Bash', title: 'npm test', status: 'ok' }];
    expect(commandsAfter(items, 'u1')).toBe(false);
    expect(commandsAfter(ran, 'u3')).toBe(true);
    expect(commandsAfter(ran, 'b1')).toBe(false);
    expect(commandsAfter(ran, 'нет')).toBe(false);
  });

  it('a double Esc: the second press within 800 ms, once per pair; a slow one or a clock set back starts anew', () => {
    const p = new EscPair();
    expect(p.press(1_000)).toBe(false);
    expect(p.press(1_000 + REWIND_ESC_MS - 1)).toBe(true);
    expect(p.press(1_900)).toBe(false);
    expect(p.press(1_900 + REWIND_ESC_MS)).toBe(false);
    expect(p.press(500)).toBe(false);
    p.reset();
    expect(p.press(600)).toBe(false);
    expect(p.press(700)).toBe(true);
  });
});

describe('the rewind to any item, by the right button (T-212)', () => {
  it('to the person’s message and Claude’s items; not to a note, a text still printed, a queued message', () => {
    expect(items.filter(canRewindTo).map((i) => i.id)).toEqual(['u1', 't1', 'u2', 'c1', 'u3', 'c2']);
    expect(canRewindTo({ kind: 'text', id: 'l', at: '', text: 'пишу', live: true })).toBe(false);
    expect(canRewindTo({ kind: 'note', id: 'n', at: '', note: 'info', text: 'Остановлено' })).toBe(false);
    expect(canRewindTo({ kind: 'agent', id: 'a', at: '', description: 'Найти', type: '', background: false, status: 'ok' })).toBe(true);
    expect(isClaudeItem(items[1])).toBe(true);
    expect(isClaudeItem(items[0])).toBe(false);
  });

  it('what the confirmation quotes: the text, the call, the agent’s task, the question, the plan (naming the agent)', () => {
    expect(rewindQuote(items[1])).toBe('Раз');
    expect(rewindQuote({ kind: 'text', id: 'm', at: '', text: 'Правлю **кэш** в `src/cache.ts`' })).toBe('Правлю кэш в src/cache.ts');
    expect(rewindQuote(items[3])).toBe('Чтение: a.ts');
    expect(rewindQuote({ kind: 'agent', id: 'a', at: '', description: 'Найти баг', type: '', background: false, status: 'ok' })).toBe('Агент: Найти баг');
    expect(rewindQuote({ kind: 'plan', id: 'p', at: '', plan: '## План' })).toBe('План Claude');
    expect(rewindQuote({ kind: 'plan', id: 'p', at: '', plan: '## План' }, 'Codex')).toBe('План Codex');
    expect(rewindQuote({ kind: 'plan', id: 'p', at: '', plan: '## План' }, 'Antigravity')).toBe('План Antigravity');
    expect(rewindQuote({ kind: 'question', id: 'q', at: '', questions: [] }, 'Codex')).toBe('Вопрос Codex');
    expect(rewindQuote({ kind: 'question', id: 'q', at: '', questions: [{ question: 'Какой порт?', header: '', options: [], multiSelect: false }] }, 'Codex')).toBe('Какой порт?');
  });

  it('opens while Claude waits for the person only', () => {
    const idle = { state: 'waiting', canSend: true, pending: false, stopping: false };
    expect(rewindOpen(idle)).toBe(true);
    expect(rewindOpen({ ...idle, state: 'background' })).toBe(true);
    for (const state of ['running', 'starting', 'needs_input', 'ended', 'crashed']) expect(rewindOpen({ ...idle, state }), state).toBe(false);
    expect(rewindOpen({ ...idle, canSend: false })).toBe(false);
    expect(rewindOpen({ ...idle, pending: true })).toBe(false);
    expect(rewindOpen({ ...idle, stopping: true })).toBe(false);
  });
});

describe('the rewind points of turns-only vs item-level agents (T-229, T-326)', () => {
  it("turns-only mode restricts to the person's messages; item-level mode allows agent items too", () => {
    expect(canRewindTo({ kind: 'user', id: 'u', at: '', text: 'привет' }, { turns: true })).toBe(true);
    expect(canRewindTo({ kind: 'user', id: 'q', at: '', text: 'в очереди', queued: true }, { turns: true })).toBe(false);
    expect(canRewindTo({ kind: 'text', id: 't', at: '', text: 'ответ' }, { turns: true })).toBe(false);
    expect(canRewindTo({ kind: 'tool', id: 'c', at: '', name: 'Bash', title: 'ls', status: 'ok' }, { turns: true })).toBe(false);
    expect(canRewindTo({ kind: 'text', id: 't', at: '', text: 'ответ' }, { turns: false })).toBe(true);
    expect(canRewindTo({ kind: 'tool', id: 'c', at: '', name: 'Bash', title: 'ls', status: 'ok' }, { turns: false })).toBe(true);
    expect(canRewindTo({ kind: 'text', id: 't', at: '', text: 'ответ' })).toBe(true);
  });

  it('V12: sibling rows of one multi-file edit (<baseId>:<n>) do not trigger false filesAfter; later edits still do', () => {
    const multi: ChatItem[] = [
      { kind: 'user', id: 'u1', at: '', text: 'edit' },
      { kind: 'tool', id: 'fc1:0', at: '', name: 'Edit', title: 'a.ts', status: 'ok', diff: { path: 'a.ts', removed: '1', added: '2' } },
      { kind: 'tool', id: 'fc1:1', at: '', name: 'Edit', title: 'b.ts', status: 'ok', diff: { path: 'b.ts', removed: '3', added: '4' } },
    ];
    expect(filesAfter(multi, 'u1')).toBe(true);
    expect(filesAfter(multi, 'fc1:0')).toBe(false);
    expect(filesAfter(multi, 'fc1:1')).toBe(false);
    const withMore: ChatItem[] = [...multi, { kind: 'tool', id: 'fc2', at: '', name: 'Write', title: 'c.ts', status: 'ok' }];
    expect(filesAfter(withMore, 'fc1:0')).toBe(true);
    expect(filesAfter(withMore, 'fc1:1')).toBe(true);
  });

  it('M1: rewindRows and canRewindTo(item, { items }) restrict to the current conversation after the latest clear note', () => {
    const withClear: ChatItem[] = [
      { kind: 'user', id: 'old-u', at: '', text: 'старый чат' },
      { kind: 'text', id: 'old-t', at: '', text: 'старый ответ' },
      { kind: 'note', id: 'clear:new', at: '', note: 'clear', text: 'Новый разговор' },
      { kind: 'user', id: 'new-u', at: '', text: 'новый чат' },
      { kind: 'text', id: 'new-t', at: '', text: 'новый ответ' },
    ];
    expect(rewindRows(withClear).map((i) => i.id)).toEqual(['new-u']);
    expect(canRewindTo(withClear[0], { items: withClear })).toBe(false);
    expect(canRewindTo(withClear[1], { items: withClear })).toBe(false);
    expect(canRewindTo(withClear[3], { items: withClear })).toBe(true);
    expect(canRewindTo(withClear[4], { items: withClear })).toBe(true);
  });

  it('UI2: currentConversation excludes unresolved questions/plans left before the latest clear note', () => {
    const withOldAsk: ChatItem[] = [
      { kind: 'user', id: 'old-u', at: '', text: 'старый' },
      { kind: 'question', id: 'old-q', at: '', questions: [{ question: 'Завис?', header: 'Q', options: [], multiSelect: false }], ask: 'old-ask' },
      { kind: 'note', id: 'clear:2', at: '', note: 'clear', text: 'Новый разговор' },
      { kind: 'user', id: 'new-u', at: '', text: 'новый' },
    ];
    expect(currentConversation(withOldAsk).map((i) => i.id)).toEqual(['new-u']);
    expect(currentConversation(withOldAsk).some((i) => i.kind === 'question' && !!i.ask)).toBe(false);
  });
});

describe('touch double-tap rewind menu and entry resolution (T-355)', () => {
  const noop = () => {};
  const renderPoint = (agent: ChatEnv['agent'], item: ChatItem, opts: { touch?: boolean; can?: boolean } = {}) =>
    renderToStaticMarkup(
      createElement(
        ChatEnvContext.Provider,
        { value: { actions: {} as ChatActions, refs: () => null, phone: !!opts.touch, touch: !!opts.touch, openAgent: noop, agent } },
        createElement(RewindPoint, {
          at: { x: 180, y: 300, item, el: null, touch: opts.touch },
          can: opts.can ?? true,
          onPick: noop,
          onClose: noop,
        }),
      ),
    );

  it('rewindEntryItem resolves single entries, grouped tool/agent rows, and skips local or ineligible items', () => {
    const t1: ChatItem = { kind: 'tool', id: 'c1', at: '', name: 'Read', title: 'a.ts', status: 'ok' };
    const t2: ChatItem = { kind: 'tool', id: 'c2', at: '', name: 'Edit', title: 'b.ts', status: 'ok' };
    const group: FeedEntry = { k: 'tools', id: 'tools:c1', gap: 4, items: [t1, t2] };
    const local: FeedEntry = { k: 'local', id: 'l1', gap: 4, msg: { id: 'l1', at: '', text: 'идёт' } };

    expect(rewindEntryItem({ k: 'item', id: 'u1', gap: 0, item: items[0] }, undefined, { items })?.id).toBe('u1');
    expect(rewindEntryItem({ k: 'item', id: 't1', gap: 4, item: items[1] }, undefined, { items })?.id).toBe('t1');
    expect(rewindEntryItem({ k: 'item', id: 'u4', gap: 4, item: items[6] }, undefined, { items })).toBeNull();
    expect(rewindEntryItem(local, undefined, { items })).toBeNull();
    expect(rewindEntryItem(group, 'c1', { items: [t1, t2] })?.id).toBe('c1');
    expect(rewindEntryItem(group, undefined, { items: [t1, t2] })?.id).toBe('c2');
    expect(rewindEntryItem(group, 'c1', { turns: true, items: [t1, t2] })).toBeNull();
  });

  it('rewindMenuHint switches from Esc Esc on desktop to double-tap on touch', () => {
    expect(rewindMenuHint(false)).toBe('Выбрать сообщение — оно и всё после него уйдут; Esc Esc в пустом поле');
    expect(rewindMenuHint(true)).toBe('Выбрать сообщение — оно и всё после него уйдут; к любому — двойное касание');
  });

  it('RewindPoint renders a menu-shield before the menu on touch and names the active agent for all three agents', () => {
    const desktopHtml = renderPoint('claude', items[1], { touch: false });
    expect(desktopHtml).not.toContain('menu-shield');
    expect(desktopHtml).toContain('Откатить сюда');

    const touchClaude = renderPoint('claude', items[1], { touch: true });
    expect(touchClaude.indexOf('menu-shield')).toBeGreaterThan(-1);
    expect(touchClaude.indexOf('menu-shield')).toBeLessThan(touchClaude.indexOf('menu sm ctx-menu'));
    expect(touchClaude).toContain('Откатить сюда');
    expect(touchClaude).toContain('из памяти Claude');

    const touchCodexUser = renderPoint('codex', items[0], { touch: true });
    expect(touchCodexUser).toContain('menu-shield');
    expect(touchCodexUser).toContain('Откатить до этого сообщения');

    const touchAgyBusy = renderPoint('antigravity', items[1], { touch: true, can: false });
    expect(touchAgyBusy).toContain('menu-shield');
    expect(touchAgyBusy).toContain('disabled=""');
    expect(touchAgyBusy).toContain('когда Antigravity закончит ход или получит ответ');
  });
});
