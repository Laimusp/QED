/**
 * The rewind in the chat of a session on Antigravity (T-254, T-326): to any person message or agent item, no restart,
 * «Откатить и вернуть файлы» when agy edited files after the chosen message or agent item (its edits come as `Edit` /
 * `Write` rows), the line about commands when it ran some; the words name Antigravity. By `AGENT_CAPS`, not by name.
 */
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AGENT_CAPS, type ChatItem } from '@shared/api';
import type { ChatActions } from './chat/types';
import { ChatEnvContext, type ChatEnv } from './components/chat/env';
import { RewindMenu } from './components/chat/RewindMenu';
import { canRewindTo } from './components/chat/rewind';

const noop = () => undefined;
const html = (el: ReactElement) => renderToStaticMarkup(el);
const env = (agent: ChatEnv['agent'], el: ReactElement) =>
  createElement(ChatEnvContext.Provider, { value: { actions: {} as ChatActions, refs: () => null, phone: false, touch: false, openAgent: noop, agent } }, el);

const items: ChatItem[] = [
  { kind: 'user', id: 'u1', at: '2026-11-22T09:00:00Z', text: 'поправь тесты' } as ChatItem,
  { kind: 'text', id: 'x0', at: '2026-11-22T09:00:02Z', text: 'Смотрю файл.' } as ChatItem,
  { kind: 'tool', id: 't1', at: '2026-11-22T09:00:05Z', name: 'Edit', title: 'src/a.ts', status: 'ok', diff: { path: 'src/a.ts', removed: 'a', added: 'b' } } as ChatItem,
  { kind: 'text', id: 'x1', at: '2026-11-22T09:00:07Z', text: 'Поправил.' } as ChatItem,
];

describe('the rewind of a session on Antigravity (T-254, T-326)', () => {
  it('both person messages and agent items are rewind points across Claude, Codex and Antigravity', () => {
    for (const agent of ['claude', 'codex', 'antigravity'] as const) {
      expect(AGENT_CAPS[agent].rewind).toBe('items');
      const turns = AGENT_CAPS[agent].rewind === 'turns';
      expect(items.filter((i) => canRewindTo(i, { turns })).map((i) => i.id)).toEqual(['u1', 'x0', 't1', 'x1']);
    }
  });

  it('brings back its edits and names Antigravity; no restart; commands — the line; no edits — no «вернуть файлы»', () => {
    const props = { items, start: items[0], available: true, onClose: noop, onDone: noop };
    const h = html(env('antigravity', createElement(RewindMenu, props)));
    expect(h).toContain('Откатить и вернуть файлы');
    expect(h).toContain('из памяти Antigravity');
    expect(h).toContain('Файлы, которые Antigravity правил после этого сообщения');
    expect(h).not.toContain('перезапустится');
    expect(h).not.toContain('командами');
    const ran: ChatItem[] = [...items, { kind: 'tool', id: 't2', at: '2026-11-22T09:00:09Z', name: 'Bash', title: 'npm test', status: 'ok' } as ChatItem];
    expect(html(env('antigravity', createElement(RewindMenu, { ...props, items: ran })))).toContain('Вернуть файлы — только правки Antigravity; что менялось командами, останется как есть.');
    const none = html(env('antigravity', createElement(RewindMenu, { ...props, items: [items[0], ran[4]] })));
    expect(none).not.toContain('вернуть файлы');
  });

  it('agent item rewind: Antigravity and Codex offer file restore when edits follow; Claude does not; restart line follows rewind_restarts', () => {
    // Rewind to x0 (before Edit t1): diffs-based agents (Antigravity, Codex) show «Откатить и вернуть файлы»; Claude does not
    const midProps = { items, start: items[1], available: true, onClose: noop, onDone: noop };
    const agyMid = html(env('antigravity', createElement(RewindMenu, midProps)));
    expect(agyMid).toContain('Откатить и вернуть файлы');
    expect(agyMid).toContain('Файлы, которые Antigravity правил после этого места, станут такими, какими были в тот момент');
    expect(agyMid).not.toContain('Файлы останутся как есть.');
    expect(agyMid).not.toContain('перезапустится');

    const codexMid = html(env('codex', createElement(RewindMenu, midProps)));
    expect(codexMid).toContain('Откатить и вернуть файлы');
    expect(codexMid).toContain('При откате в середину хода Codex ненадолго перезапустится; фоновая работа остановится.');

    const claudeMid = html(env('claude', createElement(RewindMenu, midProps)));
    expect(claudeMid).not.toContain('Откатить и вернуть файлы');
    expect(claudeMid).toContain('Файлы останутся как есть.');
    expect(claudeMid).toContain('Claude Code перезапустится');

    // Rewind to x1 (after all edits): no file restore button, says «Файлы останутся как есть.»
    const endProps = { items, start: items[3], available: true, onClose: noop, onDone: noop };
    const agyEnd = html(env('antigravity', createElement(RewindMenu, endProps)));
    expect(agyEnd).not.toContain('Откатить и вернуть файлы');
    expect(agyEnd).toContain('Файлы останутся как есть.');
    expect(agyEnd).not.toContain('перезапустится');

    // V12: multi-file edit_file (<callId>:0, <callId>:1) does not show false «Откатить и вернуть файлы» for sibling row
    const multi: ChatItem[] = [
      items[0],
      { kind: 'tool', id: 'call-1:0', at: '2026-11-22T09:00:05Z', name: 'Edit', title: 'a.ts', status: 'ok', diff: { path: 'a.ts', removed: '1', added: '2' } } as ChatItem,
      { kind: 'tool', id: 'call-1:1', at: '2026-11-22T09:00:05Z', name: 'Edit', title: 'b.ts', status: 'ok', diff: { path: 'b.ts', removed: '3', added: '4' } } as ChatItem,
    ];
    const agyMulti = html(env('antigravity', createElement(RewindMenu, { items: multi, start: multi[1], available: true, onClose: noop, onDone: noop })));
    expect(agyMulti).not.toContain('Откатить и вернуть файлы');
    expect(agyMulti).toContain('Файлы останутся как есть.');
  });
});
