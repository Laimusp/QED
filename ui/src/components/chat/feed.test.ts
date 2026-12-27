// The pure parts of the chat view: the feed, groups of calls, agents, times, model names, the edit as lines.
import { describe, expect, it } from 'vitest';
import type { ChatAgent, ChatItem, ChatToolItem, ModelOption, ModelProfile, Provider } from '@shared/api';
import { diffStat, foldUnchanged, lineDiff } from './diff';
import {
  FIRST_ENTRIES,
  MORE_ENTRIES,
  agentCounts,
  agentOf,
  agentRows,
  buildFeed,
  chatBlank,
  chipName,
  duration,
  enterSends,
  firstShown,
  gapBefore,
  isCurrentModel,
  modelName,
  profileSwitchable,
  profileWords,
  revealFrom,
  summarizeTools,
  windowStart,
} from './feed';

const at = '2026-10-24T20:00:00.000Z';
const tool = (id: string, name = 'Read', status: ChatToolItem['status'] = 'ok'): ChatToolItem => ({ kind: 'tool', id, at, name, title: `src/${id}.ts`, status });
const text = (id: string): ChatItem => ({ kind: 'text', id, at, text: 'ответ' });
const user = (id: string): ChatItem => ({ kind: 'user', id, at, text: 'вопрос' });

describe('feed', () => {
  it('three calls in a row fold into one group, one or two stay rows', () => {
    const feed = buildFeed([user('u1'), text('t1'), tool('a'), tool('b'), text('t2'), tool('c'), tool('d'), tool('e', 'Bash'), text('t3')]);
    expect(feed.map((e) => (e.k === 'tools' ? `group:${e.items.length}` : e.id))).toEqual(['u1', 't1', 'a', 'b', 't2', 'group:3', 't3']);
    // the group keeps the id of its first call: it stays the same element while it grows
    expect(feed[5].id).toBe('c');
  });

  it('a turn reads by rhythm: 32 before the person, 16 after, rows close together', () => {
    const feed = buildFeed([user('u1'), text('t1'), tool('a'), tool('b'), user('u2'), user('u3')], [{ id: 'l1', text: 'ещё', at }]);
    expect(feed.map((e) => e.gap)).toEqual([0, 16, 8, 0, 32, 8, 8]);
    expect(gapBefore('text', 'card')).toBe(16);
    expect(gapBefore('text', 'text')).toBe(12);
    expect(gapBefore('text', 'agent')).toBe(12);
    expect(gapBefore('agent', 'tool')).toBe(12);
  });

  it('agents started one after another are one entry; a lone agent stays its own card', () => {
    const agent = (id: string): ChatItem => ({ kind: 'agent', id, at, description: id, type: '', background: false, status: 'ok' });
    const feed = buildFeed([agent('a1'), agent('a2'), agent('a3'), text('t1'), agent('a4'), tool('x')]);
    expect(feed.map((e) => (e.k === 'agents' ? `agents:${e.items.length}` : e.id))).toEqual(['agents:3', 't1', 'a4', 'x']);
    expect(feed[0].id).toBe('a1');
  });

  it('a call that sent files is a row of its own, not folded into a group: its files stay seen (T-221, T-350, T-407)', () => {
    const send: ChatToolItem = { ...tool('s', 'SendUserFile'), files: [{ path: 'C:\\out\\a.png', name: 'a.png', size: 1, kind: 'image' }] };
    const attach: ChatToolItem = { ...tool('at1', 'mcp__qed__attach_file'), files: [{ path: 'C:\\out\\отчёт.txt', name: 'отчёт.txt', size: 1_206_000, kind: 'file' }] };
    const imgGen: ChatToolItem = { ...tool('ig1', 'ImageGeneration'), files: [{ path: 'C:\\Users\\dev\\.codex\\generated_images\\thr-1\\exec-1.png', name: 'exec-1.png', size: 2048, kind: 'image' }] };
    const feed = buildFeed([tool('a'), tool('b'), tool('c'), send, tool('d'), tool('e'), tool('f'), attach, tool('g'), tool('h'), tool('i'), imgGen, text('t1')]);
    expect(feed.map((e) => (e.k === 'tools' ? `group:${e.items.length}` : e.id))).toEqual(['group:3', 's', 'group:3', 'at1', 'group:3', 'ig1', 't1']);
    expect(buildFeed([tool('a'), send, tool('b')]).map((e) => e.id)).toEqual(['a', 's', 'b']);
  });

  it('a text with nothing to read is no entry: the calls around it stay one group (T-069)', () => {
    const blank = (id: string, s: string): ChatItem => ({ kind: 'text', id, at, text: s });
    const feed = buildFeed([text('t1'), tool('a'), tool('b'), blank('x', '<br>'), tool('c'), blank('y', ' \n'), text('t2')]);
    expect(feed.map((e) => (e.k === 'tools' ? `group:${e.items.length}` : e.id))).toEqual(['t1', 'group:3', 't2']);
    expect(feed.map((e) => e.gap)).toEqual([0, 8, 8]);
  });

  it('keeps an async-question text item even when its text body is empty (T-353)', () => {
    const q: ChatItem = { kind: 'text', id: 'q1', at, text: '', questions: [{ index: 0, title: 'Продолжать?', options: ['Да', 'Нет'] }] };
    const feed = buildFeed([tool('a'), q, tool('b')]);
    expect(feed.map((e) => e.id)).toEqual(['a', 'q1', 'b']);
  });

  it('local messages come last, after the conversation', () => {
    const feed = buildFeed([text('t1')], [{ id: 'x', text: 'привет', at }]);
    expect(feed.map((e) => e.k)).toEqual(['item', 'local']);
    expect(feed[1].id).toBe('local:x');
  });

  it('the summary of a group: distinct labels in order, errors, the call in progress', () => {
    const s = summarizeTools([tool('a'), tool('b', 'Grep'), tool('c', 'Read', 'error'), tool('d', 'Bash', 'running'), tool('e', 'WebFetch'), tool('f', 'mcp__codex__codex')]);
    expect(s).toMatchObject({ count: 6, labels: ['Чтение', 'Поиск', 'Команда'], more: true, errors: 1 });
    expect(s.running?.id).toBe('d');
  });
});

const agent = (id: string, over: Partial<ChatAgent> = {}): ChatAgent => ({
  id,
  tool_use: `toolu_${id}`,
  description: id,
  type: 'general-purpose',
  state: 'done',
  started: at,
  background: false,
  steps: 3,
  ...over,
});

describe('agents', () => {
  it('an Agent call finds its agent by id, else by the call that started it', () => {
    const list = [agent('a1'), agent('a2')];
    expect(agentOf({ kind: 'agent', id: 'toolu_a2', at, description: '', type: '', background: false, status: 'ok' }, list)?.id).toBe('a2');
    expect(agentOf({ kind: 'agent', id: 'toolu_x', agent: 'a1', at, description: '', type: '', background: false, status: 'ok' }, list)?.id).toBe('a1');
    expect(agentOf({ kind: 'agent', id: 'toolu_none', at, description: '', type: '', background: false, status: 'running' }, list)).toBeUndefined();
  });

  it('working first (longest on top), needs_input above running, then the latest to end; a nested agent under its parent', () => {
    const rows = agentRows([
      agent('old', { ended: '2026-10-24T20:01:00.000Z' }),
      agent('w2', { state: 'running', started: '2026-10-24T20:05:00.000Z' }),
      agent('new', { ended: '2026-10-24T20:09:00.000Z' }),
      agent('w1', { state: 'running', started: '2026-10-24T20:02:00.000Z' }),
      agent('ask', { state: 'needs_input', started: '2026-10-24T20:08:00.000Z' }),
      agent('kid', { state: 'running', started: '2026-10-24T20:06:00.000Z', parent: 'w2' }),
    ]);
    expect(rows.map((r) => `${r.agent.id}:${r.depth}`)).toEqual(['ask:0', 'w1:0', 'w2:0', 'kid:1', 'new:0', 'old:0']);
    expect(agentCounts([agent('ask', { state: 'needs_input' }), agent('w1', { state: 'running' }), agent('old')])).toEqual({
      needsInput: 1,
      running: 1,
      ended: 1,
    });
  });

  it('a loop of parents still lists everyone once', () => {
    expect(agentRows([agent('a', { parent: 'b' }), agent('b', { parent: 'a' })]).map((r) => r.agent.id).sort()).toEqual(['a', 'b']);
  });
});

describe('words', () => {
  it('durations', () => {
    expect([0, 999, 45_000, 60_000, 130_000, 3_600_000, 3_900_000].map(duration)).toEqual(['0 с', '0 с', '45 с', '1 мин', '2 мин 10 с', '1 ч', '1 ч 5 мин']);
  });

  it('model names: Claude Code own name, else made from the id', () => {
    const models: ModelOption[] = [
      { value: 'default', name: 'Default (recommended)', resolved: 'claude-opus-5-5', efforts: ['low', 'high'] },
      { value: 'opus', name: 'Opus 5.5', resolved: 'claude-opus-5-5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { value: 'claude-haiku-4-5-20251001', name: 'Haiku 4.5', resolved: 'claude-haiku-4-5-20251001', efforts: [] },
    ];
    expect(modelName('claude-opus-5-5', models)).toBe('Opus 5.5');
    expect(modelName('claude-sonnet-5-5', models)).toBe('Sonnet 5.5');
    expect(modelName('claude-haiku-4-5-20251001', undefined)).toBe('Haiku 4.5');
    expect(modelName('gpt-9', undefined)).toBe('gpt-9');
    expect(modelName(undefined, models)).toBe('');
    expect(isCurrentModel(models[1], 'claude-opus-5-5')).toBe(true);
    expect(isCurrentModel(models[0], 'claude-opus-5-5')).toBe(false);
  });

  it('model profiles (T-081): the chip names the profile, the menu says its model and its own instructions; a change waits for Claude', () => {
    const models: ModelOption[] = [
      { value: 'opus', name: 'Opus 5.5', resolved: 'claude-opus-5-5', efforts: [] },
      { value: 'claude-opus-4-8', name: 'Opus 4.8', resolved: 'claude-opus-4-8', efforts: [] },
    ];
    const open: ModelProfile = { id: 'a1b2c3d4', name: 'Opus 4.8 без ограничений', model: 'claude-opus-4-8', prompt: 'Отвечай прямо.' };
    const bare: ModelProfile = { id: 'e5f6a7b8', name: 'Рецензент', model: 'claude-sonnet-4-6', prompt: ' \n' };
    expect(chipName('a1b2c3d4', [open, bare], 'claude-opus-4-8', models)).toBe('Opus 4.8 без ограничений');
    // no profile, or one this board does not know (removed, not read yet): the model as before
    expect(chipName(undefined, [open], 'claude-opus-5-5', models)).toBe('Opus 5.5');
    expect(chipName('gone0000', [open], 'claude-opus-4-8', models)).toBe('Opus 4.8');
    expect(chipName('a1b2c3d4', undefined, 'claude-opus-4-8', models)).toBe('Opus 4.8');
    expect(profileWords(open, models)).toBe('Opus 4.8 · свои инструкции');
    expect(profileWords({ ...open, prompt_mode: 'both' }, models)).toBe('Opus 4.8 · в фоне и в чат');
    expect(profileWords({ ...open, prompt_mode: 'chat' }, models)).toBe('Opus 4.8 · инструкции в чат');
    expect(profileWords({ ...bare, prompt_mode: 'chat' }, models)).toBe('Sonnet 4.6');
    expect(profileWords({ ...bare, layout_switch: true }, models)).toBe('Sonnet 4.6 · смена раскладки');
    expect(profileWords({ ...bare, send_mode: 'file' }, models)).toBe('Sonnet 4.6 · через файл');
    expect(profileWords({ ...open, layout_switch: true, send_mode: 'file' }, models)).toBe('Opus 4.8 · свои инструкции · смена раскладки · через файл');
    expect(profileWords(bare, models)).toBe('Sonnet 4.6');
    expect(profileWords({ ...open, model: 'default' }, models)).toBe('по умолчанию · свои инструкции');
    // a provider's profile (T-134): its model and the provider; the providers not read yet — the model's id alone
    const viaProvider: ModelProfile = { id: 'c9d0e1f2', name: 'DeepSeek', model: 'deepseek/deepseek-v4.1-flash-1017', provider: 'or7k2m9q', level: 'high', prompt: 'x' };
    const or = { id: 'or7k2m9q', name: 'OpenRouter', models: [{ id: 'deepseek/deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash' }] } as unknown as Provider;
    expect(profileWords(viaProvider, models, [or])).toBe('DeepSeek V4.1 Flash · OpenRouter · свои инструкции');
    expect(profileWords({ ...viaProvider, prompt: '' }, models, [or])).toBe('DeepSeek V4.1 Flash · OpenRouter');
    expect(profileWords(viaProvider, models, undefined)).toBe('deepseek/deepseek-v4.1-flash-1017 · свои инструкции');
    expect(['waiting', 'limit'].every((s) => profileSwitchable(s as never))).toBe(true);
    expect(['starting', 'running', 'background', 'needs_input', 'ended', 'crashed'].some((s) => profileSwitchable(s as never))).toBe(false);
    // T-152: a chat without a task while its Claude Code starts — until this board sent it something
    expect(profileSwitchable('starting', true)).toBe(true);
    expect(profileSwitchable('starting', true, true)).toBe(false);
    expect(profileSwitchable('starting', false)).toBe(false);
    expect(profileSwitchable('running', true)).toBe(false);
    // nothing said yet: a plain model goes by a new launch
    expect(chatBlank(null, [], false)).toBe(true);
    expect(chatBlank(null, [{ kind: 'text' }], false)).toBe(true);
    expect(chatBlank(null, [{ kind: 'user' }], false)).toBe(false);
    expect(chatBlank(null, [], true)).toBe(false);
    expect(chatBlank('T-001', [], false)).toBe(false);
  });

  it('Enter sends with a mouse, never on a touch screen or while a word is composed', () => {
    const k = { key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, isComposing: false };
    expect(enterSends(k, false)).toBe(true);
    expect(enterSends({ ...k, shiftKey: true }, false)).toBe(false);
    expect(enterSends({ ...k, ctrlKey: true }, false)).toBe(false);
    expect(enterSends({ ...k, isComposing: true }, false)).toBe(false);
    expect(enterSends(k, true)).toBe(false);
  });
});

describe('edit as lines', () => {
  it('shared lines stay, the changed middle is marked', () => {
    const d = lineDiff('a\nb\nc\nd', 'a\nB\nc\nd\ne');
    expect(d.map((l) => `${l.op}${l.text}`)).toEqual([' a', '-b', '+B', ' c', ' d', '+e']);
    expect(diffStat(d)).toEqual({ add: 2, del: 1 });
  });

  it('a new file is all added; an empty edit is nothing', () => {
    expect(lineDiff('', 'x\ny').map((l) => l.op)).toEqual(['+', '+']);
    expect(lineDiff('', '')).toEqual([]);
  });

  it('long unchanged runs fold, keeping three lines at the edge of a change', () => {
    const before = Array.from({ length: 20 }, (_, i) => `l${i}`);
    const after = [...before];
    after[10] = 'X';
    const rows = foldUnchanged(lineDiff(before.join('\n'), after.join('\n')));
    expect(rows.map((r) => (r.op === '…' ? `…${r.count}` : `${r.op}${r.text}`))).toEqual(['…7', ' l7', ' l8', ' l9', '-l10', '+X', ' l11', ' l12', ' l13', '…6']);
  });

  it('a huge edit does not go quadratic: all removed, then all added', () => {
    const a = Array.from({ length: 600 }, (_, i) => `a${i}`).join('\n');
    const b = Array.from({ length: 600 }, (_, i) => `b${i}`).join('\n');
    const d = lineDiff(a, b);
    expect(d).toHaveLength(1200);
    expect(d[0].op).toBe('-');
    expect(d[600].op).toBe('+');
  });
});

describe('the built part of a feed (T-080): its newest entries first, older ones by steps', () => {
  const feed = (n: number) => buildFeed(Array.from({ length: n }, (_, i) => (i % 2 ? text(`t${i}`) : user(`u${i}`))));

  it('a feed shown anew builds its last FIRST_ENTRIES; a short one — all of it', () => {
    const long = feed(130);
    expect(firstShown(long)).toBe(long[130 - FIRST_ENTRIES].id);
    expect(windowStart(long, firstShown(long), 0)).toBe(130 - FIRST_ENTRIES);
    expect(firstShown(feed(FIRST_ENTRIES))).toBeNull();
    expect(windowStart(feed(5), null, 0)).toBe(0);
  });

  it('new entries at the end keep the start; a step up builds MORE_ENTRIES more, the last one — all', () => {
    const long = feed(130);
    const first = firstShown(long);
    const start = windowStart(long, first, 0);
    expect(windowStart(feed(140), first, FIRST_ENTRIES)).toBe(start);
    expect(revealFrom(long, start)).toBe(long[start - MORE_ENTRIES].id);
    expect(revealFrom(long, MORE_ENTRIES)).toBeNull();
    expect(revealFrom(long, 10)).toBeNull();
  });

  it('the start entry gone from the feed (the oldest items dropped): as many entries stay built; the waiting card is always built', () => {
    const long = feed(130);
    expect(windowStart(long, 'gone', 70)).toBe(60);
    // never fewer than a feed shown anew
    expect(windowStart(long, 'gone', 3)).toBe(130 - FIRST_ENTRIES);
    expect(windowStart(long, long[100].id, 30, long[20].id)).toBe(20);
    expect(windowStart(long, long[100].id, 30, 'no-such')).toBe(100);
  });
});
