import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatItem } from '../../shared/api.js';
import { ChatRefusal } from '../chat/asks.js';
import { fakeLs, type FakeLs } from './fakels-testkit.js';
import { AgyLs, type AgyStep } from './ls.js';
import { agyTurnOf, cutStep, cutTarget, rewindAgy, stepText, type AgyRewindSession } from './rewind.js';

const U = 'UNIFIED_DIFF_LINE_TYPE_UNCHANGED';
const D = 'UNIFIED_DIFF_LINE_TYPE_DELETE';
const I = 'UNIFIED_DIFF_LINE_TYPE_INSERT';
const CONV = '0b3a6d2e-1111-4222-8333-944455556666';

const user = (text: string, extra?: string): AgyStep => {
  const items = extra ? [{ text: extra }, { text }] : [{ text }];
  return { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items, userResponse: items.map((i) => i.text).join('') } };
};
const answer: AgyStep = { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE' };
const row = (id: string, text: string, extra: Partial<ChatItem> = {}): ChatItem => ({ kind: 'user', id, at: '2026-11-22T10:00:00.000Z', text, ...extra }) as ChatItem;

describe('the step of a message of the chat (T-254)', () => {
  it("QED's context taken out; QED's own prompts take no place; the same words twice — by their order", () => {
    const steps = [
      user('hello'),
      answer,
      user('<qed-context>QED: продолжай работу</qed-context>'),
      answer,
      user('fix it', '<qed-context>правила стиля</qed-context>\n'),
      answer,
      user('hello'),
      answer,
    ];
    expect(stepText(steps[4])).toBe('fix it');
    const items = [row('u:1', 'hello'), { kind: 'text', id: 't:1', at: '', text: 'hi' } as ChatItem, row('u:5', 'fix it'), row('ru:7', 'hello')];
    expect(cutStep(steps, items, 'u:1')).toBe(0);
    expect(cutStep(steps, items, 'u:5')).toBe(4);
    expect(cutStep(steps, items, 'ru:7')).toBe(6);
    expect(cutStep(steps, items, 't:1')).toBeNull();
    // the message is no more in the conversation (cut by agy's own terminal)
    expect(cutStep(steps.slice(0, 4), items, 'u:5')).toBeNull();
  });

  it('only the conversation after the last «Новый разговор»; a queued message is no place; spaces do not matter', () => {
    const steps = [user('one  two\n'), answer];
    const items = [row('u:0', 'old'), { kind: 'note', id: 'clear:x', at: '', note: 'clear', text: 'Новый разговор' } as ChatItem, row('u:2', 'one two'), row('u:3', 'later', { queued: true } as Partial<ChatItem>)];
    expect(cutStep(steps, items, 'u:2')).toBe(0);
    expect(cutStep(steps, items, 'u:0')).toBeNull();
    expect(cutStep(steps, items, 'u:3')).toBeNull();
  });

  it('T-290: picture-only message skips earlier hidden QED context-only prompts', () => {
    const steps: AgyStep[] = [
      user('hello'),
      answer,
      user('<qed-context>QED: продолжай работу</qed-context>'),
      answer,
      { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text: '<qed-context>стиль</qed-context>' }], media: [{ mimeType: 'image/png' }] } },
      answer,
    ];
    const items = [row('u:1', 'hello'), row('u:5', '', { images: 1 } as Partial<ChatItem>)];
    expect(cutStep(steps, items, 'u:5')).toBe(4);
  });

  it('every message of the person is a turn of its own; anything else (including queued user and agent items) — none', () => {
    const items: ChatItem[] = [
      row('u:1', 'a'),
      row('u:2', 'queued', { queued: true } as Partial<ChatItem>),
      { kind: 'text', id: 't:1', at: '', text: 'b' },
      { kind: 'tool', id: 'c1', at: '', name: 'Bash', title: 'ls', status: 'ok' },
      { kind: 'agent', id: 'a1', at: '', description: 'sub', type: 'research', background: true, status: 'ok', agent: 'a1' },
      { kind: 'question', id: 'q1', at: '', questions: [{ question: 'Pick?', header: '', options: [], multiSelect: false }] },
      { kind: 'plan', id: 'p1', at: '', plan: 'step 1' },
      { kind: 'note', id: 'n1', at: '', note: 'info', text: 'info' },
    ];
    expect(agyTurnOf(items, 'u:1')).toBe('u:1');
    for (const id of ['u:2', 't:1', 'c1', 'a1', 'q1', 'p1', 'n1']) expect(agyTurnOf(items, id)).toBeNull();
  });

  it('T-326: matches every rewindable item kind (text, Thinking, tools, multi-file edit, agent, question, plan, TodoWrite)', () => {
    const planner = (o: { response?: string; modifiedResponse?: string; thinking?: string; toolCalls?: Array<{ id: string; name: string }> }): AgyStep => ({
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_DONE',
      plannerResponse: o,
    });
    const toolStep = (type: string, id: string, name: string, extra: Partial<AgyStep> = {}): AgyStep => ({
      type,
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { toolCall: { id, name } },
      ...extra,
    });
    const steps: AgyStep[] = [
      user('start'), // 0
      planner({ thinking: 'First thought\n\nSecond paragraph', response: 'Intro', toolCalls: [{ id: 'c_read', name: 'read_file' }, { id: 'c_edit', name: 'edit_file' }] }), // 1
      toolStep('CORTEX_STEP_TYPE_VIEW_FILE', 'c_read', 'read_file'), // 2
      toolStep('CORTEX_STEP_TYPE_CODE_ACTION', 'c_edit', 'edit_file'), // 3
      planner({ response: 'Spawning helper', toolCalls: [{ id: 'c_sub', name: 'invoke_subagent' }, { id: 'c_plan', name: 'update_steps' }] }), // 4
      toolStep('CORTEX_STEP_TYPE_INVOKE_SUBAGENT', 'c_sub', 'invoke_subagent'), // 5
      toolStep('CORTEX_STEP_TYPE_GENERIC', 'c_plan', 'update_steps'), // 6
      planner({ thinking: 'Need user choice', toolCalls: [{ id: 'c_ask', name: 'ask_question' }] }), // 7
      toolStep('CORTEX_STEP_TYPE_ASK_QUESTION', 'c_ask', 'ask_question', { askQuestion: { questions: [{ question: 'Pick?', writeInResponse: 'Blue' }] } }), // 8
      planner({ modifiedResponse: 'Picked Blue', response: 'raw Blue' }), // 9
      user('second'), // 10
      planner({ response: 'Intro' }), // 11 (same text as step 1 in another turn)
    ];
    const items: ChatItem[] = [
      row('u:1', 'start'),
      { kind: 'tool', id: 'th:2', at: '', name: 'Thinking', title: 'First thought', status: 'ok', detail: 'First thought\n\nSecond paragraph' },
      { kind: 'text', id: 't:3', at: '', text: 'Intro' },
      { kind: 'tool', id: 'c_read', at: '', name: 'Read', title: 'a.txt', status: 'ok' },
      { kind: 'tool', id: 'c_edit:0', at: '', name: 'Edit', title: 'a.txt', status: 'ok' },
      { kind: 'tool', id: 'c_edit:1', at: '', name: 'Edit', title: 'b.txt', status: 'ok' },
      { kind: 'text', id: 't:6', at: '', text: 'Spawning helper' },
      { kind: 'agent', id: 'c_sub', at: '', description: 'Check', type: 'research', background: true, status: 'ok', agent: 'c_sub' },
      { kind: 'tool', id: 'plan:conv1', at: '', name: 'TodoWrite', title: '1 из 2', status: 'ok', detail: '[x] a' },
      { kind: 'tool', id: 'th:9', at: '', name: 'Thinking', title: 'Need user choice', status: 'ok', detail: 'Need user choice' },
      { kind: 'question', id: 'c_ask', at: '', questions: [{ question: 'Pick?', header: '', options: [], multiSelect: false }], answers: { 'Pick?': 'Blue' } },
      // User typed answer absorbed by ASK_QUESTION (no USER_INPUT step in steps[]): must not shift later user matching!
      row('u:absorbed', 'Blue'),
      { kind: 'text', id: 't:11', at: '', text: 'Picked Blue' },
      { kind: 'text', id: 't:live', at: '', text: 'Picked Blue', live: true },
      row('u:12', 'second'),
      { kind: 'text', id: 't:13', at: '', text: 'Intro' },
      { kind: 'note', id: 'n:1', at: '', note: 'info', text: 'note' },
    ];

    expect(cutTarget(steps, items, 'u:1')).toEqual({ step: 0, keepLast: -1, filesFrom: 0 });
    expect(cutTarget(steps, items, 'th:2')).toEqual({ step: 1, keepLast: 1, filesFrom: 2 });
    expect(cutTarget(steps, items, 't:3')).toEqual({ step: 1, keepLast: 1, filesFrom: 2 });
    expect(cutTarget(steps, items, 'c_read')).toEqual({ step: 2, keepLast: 2, filesFrom: 3 });
    expect(cutTarget(steps, items, 'c_edit:0')).toEqual({ step: 3, keepLast: 3, filesFrom: 4 });
    expect(cutTarget(steps, items, 'c_edit:1')).toEqual({ step: 3, keepLast: 3, filesFrom: 4 });
    expect(cutTarget(steps, items, 't:6')).toEqual({ step: 4, keepLast: 4, filesFrom: 5 });
    expect(cutTarget(steps, items, 'c_sub')).toEqual({ step: 5, keepLast: 5, filesFrom: 6 });
    expect(cutTarget(steps, items, 'plan:conv1')).toEqual({ step: 6, keepLast: 6, filesFrom: 7 });
    expect(cutTarget(steps, items, 'th:9')).toEqual({ step: 7, keepLast: 7, filesFrom: 8 });
    expect(cutTarget(steps, items, 'c_ask')).toEqual({ step: 8, keepLast: 8, filesFrom: 9 });
    expect(cutTarget(steps, items, 't:11')).toEqual({ step: 9, keepLast: 9, filesFrom: 10 });
    expect(cutTarget(steps, items, 'u:12')).toEqual({ step: 10, keepLast: 9, filesFrom: 10 });
    // Identical text in another turn matches step 11, not step 1
    expect(cutTarget(steps, items, 't:13')).toEqual({ step: 11, keepLast: 11, filesFrom: 12 });
    // Non-rewindable items return null
    expect(cutTarget(steps, items, 't:live')).toBeNull();
    expect(cutTarget(steps, items, 'n:1')).toBeNull();
    expect(cutTarget(steps, items, 'u:absorbed')).toBeNull();
  });

  it('T-326: handles repeated texts across hidden QED turns, clipped long thinking, replay-merged texts, and ChatPlanItem', () => {
    const longThought = `${'A'.repeat(3500)}\nmiddle-hidden-part\n${'Z'.repeat(1200)}`;
    const clippedThought = `${longThought.slice(0, 2997)}\n…\n${longThought.slice(-1000)}`;
    const steps: AgyStep[] = [
      user('go'), // 0
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { thinking: longThought, response: 'OK' } }, // 1
      user('<qed-context>QED: продолжай работу</qed-context>'), // 2 (hidden)
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'OK' } }, // 3 (same text in same visible turn!)
      { type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE', status: 'CORTEX_STEP_STATUS_DONE' }, // 4
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'Subagent finished.' } }, // 5
      { type: 'CORTEX_STEP_TYPE_PLAN', status: 'CORTEX_STEP_STATUS_DONE' }, // 6
    ];
    const liveItems: ChatItem[] = [
      row('u:1', 'go'),
      { kind: 'tool', id: 'th:1', at: '', name: 'Thinking', title: 'AAAA', status: 'ok', detail: clippedThought },
      { kind: 'text', id: 't:1', at: '', text: 'OK' },
      { kind: 'text', id: 't:2', at: '', text: 'OK' },
      { kind: 'text', id: 't:3', at: '', text: 'Subagent finished.' },
      { kind: 'plan', id: 'p:1', at: '', plan: 'My plan' },
    ];
    expect(cutTarget(steps, liveItems, 'th:1')).toEqual({ step: 1, keepLast: 1, filesFrom: 2 });
    expect(cutTarget(steps, liveItems, 't:1')).toEqual({ step: 1, keepLast: 1, filesFrom: 2 });
    expect(cutTarget(steps, liveItems, 't:2')).toEqual({ step: 3, keepLast: 3, filesFrom: 4 });
    expect(cutTarget(steps, liveItems, 't:3')).toEqual({ step: 5, keepLast: 5, filesFrom: 6 });
    expect(cutTarget(steps, liveItems, 'p:1')).toEqual({ step: 6, keepLast: 6, filesFrom: 7 });

    // After session/load replay, consecutive PLANNER_RESPONSE texts without a tool between them merge into one text item
    const replayedItems: ChatItem[] = [
      row('u:1', 'go'),
      { kind: 'tool', id: 'th:1', at: '', name: 'Thinking', title: 'AAAA', status: 'ok', detail: clippedThought },
      { kind: 'text', id: 't:merged', at: '', text: 'OK\n\nOK\n\nSubagent finished.' },
    ];
    expect(cutTarget(steps, replayedItems, 't:merged')).toEqual({ step: 5, keepLast: 5, filesFrom: 6 });
  });

  it('T-326 (В1): ordinary user message after ask_question and an assistant reply is not treated as an absorbed answer', () => {
    const steps: AgyStep[] = [
      user('start'), // 0
      { type: 'CORTEX_STEP_TYPE_ASK_QUESTION', status: 'CORTEX_STEP_STATUS_DONE', metadata: { toolCall: { id: 'q1', name: 'ask_question' } }, askQuestion: { questions: [{ question: 'Color?', writeInResponse: 'Blue' }] } }, // 1
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'reply' } }, // 2
      user('Blue'), // 3
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'again' } }, // 4
      user('Blue'), // 5
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'end' } }, // 6
    ];
    const items: ChatItem[] = [
      row('u:0', 'start'),
      { kind: 'question', id: 'q1', at: '', questions: [{ question: 'Color?', header: '', options: [], multiSelect: false }], answers: { 'Color?': 'Blue' } },
      { kind: 'text', id: 't:2', at: '', text: 'reply' },
      row('u:3', 'Blue'),
      { kind: 'text', id: 't:4', at: '', text: 'again' },
      row('u:5', 'Blue'),
      { kind: 'text', id: 't:6', at: '', text: 'end' },
    ];
    expect(cutTarget(steps, items, 'u:3')).toEqual({ step: 3, keepLast: 2, filesFrom: 3 });
    expect(cutTarget(steps, items, 'u:5')).toEqual({ step: 5, keepLast: 4, filesFrom: 5 });
    expect(cutTarget(steps, items, 't:4')).toEqual({ step: 4, keepLast: 4, filesFrom: 5 });
  });

  it('T-326 (В3): matches direct-concatenated planner chunks, >4000-char identical prefixes, and modifiedResponse/response combinations', () => {
    const p4001 = 'x'.repeat(4001);
    const steps: AgyStep[] = [
      user('one'), // 0
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'A' } }, // 1
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'B' } }, // 2
      user('two'), // 3
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: p4001 } }, // 4
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'tail-end' } }, // 5
      user('three'), // 6
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { modifiedResponse: 'mod1', response: 'raw1' } }, // 7
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { modifiedResponse: 'mod2', response: 'raw2' } }, // 8
    ];
    const items: ChatItem[] = [
      row('u:0', 'one'),
      { kind: 'text', id: 't:ab', at: '', text: 'AB' },
      row('u:3', 'two'),
      { kind: 'text', id: 't:long', at: '', text: `${p4001}tail-end` },
      row('u:6', 'three'),
      { kind: 'text', id: 't:mix', at: '', text: 'raw1mod2' },
    ];
    expect(cutTarget(steps, items, 't:ab')).toEqual({ step: 2, keepLast: 2, filesFrom: 3 });
    // Must NOT stop at step 4 just because the first 4000 characters match!
    expect(cutTarget(steps, items, 't:long')).toEqual({ step: 5, keepLast: 5, filesFrom: 6 });
    expect(cutTarget(steps, items, 't:mix')).toEqual({ step: 8, keepLast: 8, filesFrom: 9 });
  });

  it('T-326 (К1): refuses 24-char prefix collisions and unanchored user turns', () => {
    const steps: AgyStep[] = [
      user('hi'), // 0
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'xxxxxxxxxxxxxxxxxxxxxxxx NEW answer' } }, // 1
    ];
    const items: ChatItem[] = [
      row('u:0', 'hi'),
      { kind: 'text', id: 't:old', at: '', text: 'xxxxxxxxxxxxxxxxxxxxxxxx old answer' },
    ];
    expect(cutTarget(steps, items, 't:old')).toBeNull();

    // Unanchored enclosing user turn must not match an identical text from a different turn
    const divergedSteps: AgyStep[] = [
      user('new prompt'),
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'OK' } },
    ];
    const staleItems: ChatItem[] = [
      row('u:old', 'old prompt'),
      { kind: 'text', id: 't:ok', at: '', text: 'OK' },
    ];
    expect(cutTarget(divergedSteps, staleItems, 't:ok')).toBeNull();
  });

  it('T-326 (В3): chronological span alignment maps merged + single identical text and Thinking rows to their exact steps', () => {
    const planner = (o: { response?: string; thinking?: string }): AgyStep => ({
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_DONE',
      plannerResponse: o,
    });
    // Exact В3 text scenario: [0: USER go, 1: PLANNER A, 2: PLANNER B, 3: PLANNER thinking='think', response='AB']
    // Chat rows: [go, AB (first, merged from steps 1+2), Thinking (step 3), AB (second, step 3)]
    const textSteps: AgyStep[] = [
      user('go'),
      planner({ response: 'A' }),
      planner({ response: 'B' }),
      planner({ thinking: 'think', response: 'AB' }),
    ];
    const textItems: ChatItem[] = [
      row('u:0', 'go'),
      { kind: 'text', id: 't:1', at: '', text: 'AB' },
      { kind: 'tool', id: 'th:3', at: '', name: 'Thinking', title: 'think', status: 'ok', detail: 'think' },
      { kind: 'text', id: 't:3', at: '', text: 'AB' },
    ];
    expect(cutTarget(textSteps, textItems, 't:1')).toEqual({ step: 2, keepLast: 2, filesFrom: 3 });
    expect(cutTarget(textSteps, textItems, 't:3')).toEqual({ step: 3, keepLast: 3, filesFrom: 4 });

    // Analogous Thinking scenario: [0: USER go, 1: T1, 2: T2, 3: T1\n\nT2]
    const thinkSteps: AgyStep[] = [
      user('go'),
      planner({ thinking: 'T1' }),
      planner({ thinking: 'T2' }),
      planner({ thinking: 'T1\n\nT2' }),
    ];
    const thinkItems: ChatItem[] = [
      row('u:0', 'go'),
      { kind: 'tool', id: 'th:1', at: '', name: 'Thinking', title: 'T1', status: 'ok', detail: 'T1\n\nT2' },
      { kind: 'tool', id: 'th:3', at: '', name: 'Thinking', title: 'T1', status: 'ok', detail: 'T1\n\nT2' },
    ];
    expect(cutTarget(thinkSteps, thinkItems, 'th:1')).toEqual({ step: 2, keepLast: 2, filesFrom: 3 });
    expect(cutTarget(thinkSteps, thinkItems, 'th:3')).toEqual({ step: 3, keepLast: 3, filesFrom: 4 });
  });

  it('T-326 (М3): legacy single-slot plan:<sessionId> with repeating plan across Edit resolves to the latest plan step, not the earlier one', () => {
    const planStep = (id: string, title: string): AgyStep => ({
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { toolCall: { id, name: 'update_steps', argumentsJson: JSON.stringify({ steps: [{ title, status: 'pending' }] }) } },
    });
    const steps: AgyStep[] = [
      user('go'), // 0
      planStep('p1', 'Step A'), // 1
      { type: 'CORTEX_STEP_TYPE_CODE_ACTION', status: 'CORTEX_STEP_STATUS_DONE', metadata: { toolCall: { id: 'e1', name: 'edit_file' } } }, // 2
      planStep('p2', 'Step A'), // 3
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'done' } }, // 4
    ];
    const items: ChatItem[] = [
      row('u:0', 'go'),
      { kind: 'tool', id: 'plan:conv1', at: '', name: 'TodoWrite', title: '0 из 1', status: 'ok', detail: '[ ] Step A' },
      { kind: 'tool', id: 'e1', at: '', name: 'Edit', title: 'a.txt', status: 'ok' },
      { kind: 'text', id: 't:4', at: '', text: 'done' },
    ];
    expect(cutTarget(steps, items, 'plan:conv1')).toEqual({ step: 3, keepLast: 3, filesFrom: 4 });
  });
});

describe('the rewind of a session on Antigravity (T-254)', () => {
  let dir: string;
  let ls: FakeLs;
  const TOKEN = 'tok';
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-agyrewind-'));
    ls = await fakeLs(TOKEN);
  });
  afterEach(async () => {
    await ls.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const uri = (name: string) => pathToFileURL(path.join(dir, name)).href;
  const edit = (id: string, name: string, before: string[], after: string[]): AgyStep => ({
    type: 'CORTEX_STEP_TYPE_CODE_ACTION',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: { toolCall: { id, name: 'edit_file' } },
    codeAction: {
      actionSpec: { command: { isEdit: true, file: { absoluteUri: uri(name) } } },
      actionResult: {
        edit: {
          absoluteUri: uri(name),
          diff: { endLine: Math.max(before.length, after.length) + 1, unifiedDiff: { lines: [...before.map((t) => ({ text: t, type: D })), ...after.map((t) => ({ text: t, type: I })), { type: U }] } },
        },
      },
    },
  });

  /** A live session on agy as the rewind sees it; what it did — in `did`. */
  function session(items: ChatItem[], o: { busy?: boolean; reloadFails?: boolean } = {}) {
    const did: string[] = [];
    const notes: string[] = [];
    const s: AgyRewindSession = {
      id: 's1',
      conversation: CONV,
      cwd: dir,
      busy: () => !!o.busy,
      agyPid: () => 4242,
      items: () => items,
      async reloadAround<T>(fn: () => Promise<T>): Promise<T> {
        did.push('close');
        try {
          return await fn();
        } finally {
          did.push('load');
          if (o.reloadFails) throw new Error('load failed');
        }
      },
      note: (t) => notes.push(t),
      log: (l) => did.push(`log: ${l}`),
    };
    return { s, did, notes };
  }
  const find = async () => new AgyLs(ls.port, TOKEN);

  it('to before the second message: agy keeps the steps before it, its edits after it go back byte for byte, the session let the conversation go around the cut', async () => {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'two\r\n');
    ls.steps.set(CONV, [user('first'), edit('e1', 'a.txt', ['zero\r'], ['one\r']), answer, user('second'), edit('e2', 'a.txt', ['one\r'], ['two\r']), answer]);
    const { s, did, notes } = session([row('u:1', 'first'), row('u:4', 'second')]);
    const r = await rewindAgy(s, 'u:4', true, find);
    expect(r).toEqual({ files: true, kept: [] });
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('one\r\n');
    expect(ls.steps.get(CONV)!.length).toBe(3);
    expect(ls.calls.find((c) => c.method === 'RevertToCascadeStep')?.body).toEqual({ cascadeId: CONV, stepIndex: 2, conversationOnly: true });
    expect(did).toEqual(['close', 'load']);
    expect(notes).toEqual([]);
  });

  it('to the first message: the conversation empty; without files — the files as they are', async () => {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\r\n');
    ls.steps.set(CONV, [user('first'), edit('e1', 'a.txt', ['zero\r'], ['one\r']), answer]);
    const { s } = session([row('u:1', 'first')]);
    expect(await rewindAgy(s, 'u:1', false, find)).toEqual({ files: false, kept: [] });
    expect(ls.steps.get(CONV)).toEqual([]);
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('one\r\n');
  });

  it('a file the person changed after agy stays and the chat says so with a line that stays', async () => {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\r\nmine\r\n');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'y\n');
    ls.steps.set(CONV, [user('first'), answer, user('second'), edit('e1', 'a.txt', ['zero\r'], ['one\r']), edit('e2', 'b.txt', ['x'], ['y']), answer]);
    const { s, notes } = session([row('u:1', 'first'), row('u:3', 'second')]);
    const r = await rewindAgy(s, 'u:3', true, find);
    expect(r).toEqual({ files: true, kept: ['a.txt'] });
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('one\r\nmine\r\n');
    expect(fs.readFileSync(path.join(dir, 'b.txt'), 'utf8')).toBe('x\n');
    expect(notes).toEqual(['Файл a.txt не вернулся: его меняли после правки Antigravity — остался как есть']);
  });

  it('agy did not cut (an error, or yes and nothing cut): the files go back as they were, the conversation as it was', async () => {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\r\n');
    const steps = [user('first'), answer, user('second'), edit('e1', 'a.txt', ['zero\r'], ['one\r']), answer];
    ls.steps.set(CONV, steps);
    const items = [row('u:1', 'first'), row('u:3', 'second')];
    ls.failRevert = 500;
    const a = session(items);
    await expect(rewindAgy(a.s, 'u:3', true, find)).rejects.toThrow('откат не прошёл: сервер Antigravity ответил 500: revert failed; разговор не тронут, файлы как были');
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('one\r\n');
    expect(a.did).toEqual(['close', 'load']);
    ls.ignoreRevert = true;
    await expect(rewindAgy(session(items).s, 'u:3', true, find)).rejects.toThrow('Antigravity не урезал разговор');
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('one\r\n');
    expect(ls.steps.get(CONV)!.length).toBe(5);
  });

  it('the conversation cut and agy did not take it up again (К4): files stay with the cut conversation, stale rows are invalidated, and 409 is thrown', async () => {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\r\n');
    ls.steps.set(CONV, [user('first'), answer, user('second'), edit('e1', 'a.txt', ['zero\r'], ['one\r']), answer]);
    const { s, did } = session([row('u:1', 'first'), row('u:3', 'second')], { reloadFails: true });
    const invalidated: string[] = [];
    s.invalidateAfterRewind = (msg) => {
      invalidated.push(msg);
    };
    await expect(rewindAgy(s, 'u:3', true, find)).rejects.toThrow(/разговор урезан и файлы возвращены, но Antigravity не загрузил его снова: load failed/);
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('zero\r\n');
    expect(invalidated).toHaveLength(1);
    expect(did.at(-1)).toMatch(/разговор урезан и файлы возвращены, но Antigravity не загрузил его снова: load failed/);
  });

  it('not while agy works; a message not in its conversation; its server not found — nothing is touched', async () => {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\r\n');
    ls.steps.set(CONV, [user('first'), answer, user('second'), edit('e1', 'a.txt', ['zero\r'], ['one\r'])]);
    const items = [row('u:1', 'first'), row('u:3', 'second')];
    const busy = session(items, { busy: true });
    await expect(rewindAgy(busy.s, 'u:3', true, find)).rejects.toBeInstanceOf(ChatRefusal);
    await expect(rewindAgy(busy.s, 'u:3', true, find)).rejects.toThrow('Antigravity работает');
    await expect(rewindAgy(session([row('u:9', 'never sent')]).s, 'u:9', true, find)).rejects.toThrow('это сообщение не нашлось в разговоре Antigravity');
    const lost = async () => {
      throw new Error('сервер Antigravity не найден');
    };
    await expect(rewindAgy(session(items).s, 'u:3', true, lost)).rejects.toThrow('откат не прошёл: сервер Antigravity не найден; разговор не тронут');
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('one\r\n');
    expect(ls.calls.some((c) => c.method === 'RevertToCascadeStep')).toBe(false);
  });

  it('T-290: reclaims conversation from terminal/reloading before reading agyPid and retries if a terminal event crosses on the wire', async () => {
    ls.steps.set(CONV, [user('first'), answer, user('second'), answer]);
    let pid = 1001;
    let inTerm = true;
    const seenPids: number[] = [];
    const { s, did } = session([row('u:1', 'first'), row('u:3', 'second')]);
    s.agyPid = () => pid;
    s.inTerminal = () => inTerm;
    s.ensureChat = async () => {
      did.push('ensureChat');
      inTerm = false;
      pid = 2002;
    };
    const r = await rewindAgy(s, 'u:3', false, async (p) => {
      seenPids.push(p);
      return new AgyLs(ls.port, TOKEN);
    });
    expect(r).toEqual({ files: false, kept: [] });
    expect(seenPids).toEqual([2002]);
    expect(did).toEqual(['ensureChat', 'close', 'load']);
    expect(ls.steps.get(CONV)!.length).toBe(2);

    // Mid-flight race: terminal-open crosses while `find` runs against old pid (throws) -> ensureChat + retry on new pid.
    ls.steps.set(CONV, [user('first'), answer, user('second'), answer]);
    let raced = false;
    pid = 2002;
    inTerm = false;
    seenPids.length = 0;
    s.ensureChat = async () => {
      if (inTerm) {
        inTerm = false;
        pid = 3003;
      }
    };
    await rewindAgy(s, 'u:3', false, async (p) => {
      seenPids.push(p);
      if (!raced) {
        raced = true;
        inTerm = true;
        throw new Error('old pid exited');
      }
      return new AgyLs(ls.port, TOKEN);
    });
    expect(seenPids).toEqual([2002, 3003]);
    expect(ls.steps.get(CONV)!.length).toBe(2);
  });

  it('T-326: mid-turn rewind keeps edits up to the chosen step, undoes strictly later edits, and preserves manual edits with a note', async () => {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'two\r\n');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'b-after\r\nmanual\r\n');
    fs.writeFileSync(path.join(dir, 'c.txt'), 'c-after\r\n');
    ls.steps.set(CONV, [
      user('turn1'), // 0
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'ALPHA' } }, // 1
      user('turn2'), // 2
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { thinking: 'Step 1 think', toolCalls: [{ id: 'e1', name: 'edit_file' }] } }, // 3
      edit('e1', 'a.txt', ['zero\r'], ['one\r']), // 4
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'MIDDLE', toolCalls: [{ id: 'e2', name: 'edit_file' }, { id: 'e3', name: 'edit_file' }, { id: 'e4', name: 'edit_file' }] } }, // 5
      edit('e2', 'a.txt', ['one\r'], ['two\r']), // 6
      edit('e3', 'b.txt', ['b-before\r'], ['b-after\r']), // 7
      edit('e4', 'c.txt', ['c-before\r'], ['c-after\r']), // 8
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'GAMMA' } }, // 9
    ]);
    const items: ChatItem[] = [
      row('u:0', 'turn1'),
      { kind: 'text', id: 't:1', at: '', text: 'ALPHA' },
      row('u:2', 'turn2'),
      { kind: 'tool', id: 'th:3', at: '', name: 'Thinking', title: 'Step 1 think', status: 'ok', detail: 'Step 1 think' },
      { kind: 'tool', id: 'e1', at: '', name: 'Edit', title: 'a.txt', status: 'ok' },
      { kind: 'text', id: 't:5', at: '', text: 'MIDDLE' },
      { kind: 'tool', id: 'e2', at: '', name: 'Edit', title: 'a.txt', status: 'ok' },
      { kind: 'tool', id: 'e3', at: '', name: 'Edit', title: 'b.txt', status: 'ok' },
      { kind: 'tool', id: 'e4', at: '', name: 'Edit', title: 'c.txt', status: 'ok' },
      { kind: 'text', id: 't:9', at: '', text: 'GAMMA' },
    ];
    // Rewind to 'MIDDLE' text (step 5): keeps e1 ('one\r\n'), undoes e2 ('two'->'one') and e4 ('c-after'->'c-before'), keeps manual b.txt with note
    const { s, notes } = session(items);
    const r1 = await rewindAgy(s, 't:5', true, find);
    expect(r1).toEqual({ files: true, kept: ['b.txt'] });
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('one\r\n');
    expect(fs.readFileSync(path.join(dir, 'b.txt'), 'utf8')).toBe('b-after\r\nmanual\r\n');
    expect(fs.readFileSync(path.join(dir, 'c.txt'), 'utf8')).toBe('c-before\r\n');
    expect(ls.calls.at(-1)).toEqual({ method: 'GetCascadeTrajectory', body: { cascadeId: CONV } });
    expect(ls.calls.filter((c) => c.method === 'RevertToCascadeStep').at(-1)?.body).toEqual({ cascadeId: CONV, stepIndex: 5, conversationOnly: true });
    expect(ls.steps.get(CONV)!.length).toBe(6);
    expect(notes).toEqual(['Файл b.txt не вернулся: его меняли после правки Antigravity — остался как есть']);

    // Consecutive rewind to Thinking (step 3): now undoes e1 ('one\r\n' -> 'zero\r\n') too!
    const keptItems = items.slice(0, 6);
    const s2 = session(keptItems);
    const r2 = await rewindAgy(s2.s, 'th:3', true, find);
    expect(r2).toEqual({ files: true, kept: [] });
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('zero\r\n');
    expect(ls.steps.get(CONV)!.length).toBe(4);

    // Consecutive rewind to first user message (stepIndex: -1)
    const s3 = session(keptItems.slice(0, 4));
    expect(await rewindAgy(s3.s, 'u:0', false, find)).toEqual({ files: false, kept: [] });
    expect(ls.steps.get(CONV)).toEqual([]);
  });

  it('T-326: rewind across /compact CHECKPOINT drops the checkpoint and undoes edits made before and after compaction', async () => {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'post-compact\r\n');
    ls.steps.set(CONV, [
      user('delta'), // 0
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'DELTA-ACK' } }, // 1
      user('omega'), // 2
      edit('e1', 'a.txt', ['orig\r'], ['pre-compact\r']), // 3
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'OMEGA-ACK' } }, // 4
      user('/compact'), // 5
      { type: 'CORTEX_STEP_TYPE_CHECKPOINT', status: 'CORTEX_STEP_STATUS_DONE', checkpoint: { includedStepIndexEnd: 6, sessionSummary: '<summary>DELTA and OMEGA</summary>' } }, // 6
      user('after compact'), // 7
      edit('e2', 'a.txt', ['pre-compact\r'], ['post-compact\r']), // 8
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'AFTER' } }, // 9
    ]);
    const items: ChatItem[] = [
      row('u:0', 'delta'),
      { kind: 'text', id: 't:1', at: '', text: 'DELTA-ACK' },
      row('u:2', 'omega'),
      { kind: 'tool', id: 'e1', at: '', name: 'Edit', title: 'a.txt', status: 'ok' },
      { kind: 'text', id: 't:4', at: '', text: 'OMEGA-ACK' },
      row('u:5', '/compact', { command: true } as Partial<ChatItem>),
      row('u:7', 'after compact'),
      { kind: 'tool', id: 'e2', at: '', name: 'Edit', title: 'a.txt', status: 'ok' },
      { kind: 'text', id: 't:9', at: '', text: 'AFTER' },
    ];
    const { s, did } = session(items);
    const r = await rewindAgy(s, 't:1', true, find);
    expect(r).toEqual({ files: true, kept: [] });
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('orig\r\n');
    expect(ls.steps.get(CONV)!.length).toBe(2);
    expect(ls.steps.get(CONV)!.some((st) => st.type === 'CORTEX_STEP_TYPE_CHECKPOINT')).toBe(false);
    expect(did.some((l) => l.includes('убран рубеж сжатия'))).toBe(true);
  });

  it('T-326 + T-290: survives synthetic text/Thinking id change during ensureChat() terminal return via pre-handoff snapshot', async () => {
    ls.steps.set(CONV, [
      user('first'), // 0
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'Reply from TUI' } }, // 1
      user('second'), // 2
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'Later' } }, // 3
    ]);
    let curItems: ChatItem[] = [
      row('u:0', 'first'),
      { kind: 'text', id: 'terminal:10', at: '', text: 'Reply from TUI' },
      row('u:2', 'second'),
      { kind: 'text', id: 'terminal:20', at: '', text: 'Later' },
    ];
    const { s } = session(curItems);
    s.items = () => curItems;
    // Simulate ensureChat() replaying history with freshly assigned synthetic ids
    s.ensureChat = async () => {
      curItems = [
        row('u:0', 'first'),
        { kind: 'text', id: 't:99', at: '', text: 'Reply from TUI' },
        row('u:2', 'second'),
        { kind: 'text', id: 't:105', at: '', text: 'Later' },
      ];
    };
    const r = await rewindAgy(s, 'terminal:10', false, find);
    expect(r).toEqual({ files: false, kept: [] });
    expect(ls.steps.get(CONV)!.length).toBe(2);
    expect(ls.calls.filter((c) => c.method === 'RevertToCascadeStep').at(-1)?.body).toEqual({ cascadeId: CONV, stepIndex: 1, conversationOnly: true });
  });

  it('T-326 (К1): refuses rewind to a vanished answer replaced in terminal with a shared 24-char prefix without touching files', async () => {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'new-edit\r\n');
    ls.steps.set(CONV, [
      user('hi'), // 0
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'xxxxxxxxxxxxxxxxxxxxxxxx NEW answer' } }, // 1
      edit('e_new', 'a.txt', ['orig\r'], ['new-edit\r']), // 2
    ]);
    let curItems: ChatItem[] = [
      row('u:0', 'hi'),
      { kind: 'text', id: 't:old', at: '', text: 'xxxxxxxxxxxxxxxxxxxxxxxx old answer' },
    ];
    const { s } = session(curItems);
    s.items = () => curItems;
    s.ensureChat = async () => {
      curItems = [
        row('u:0', 'hi'),
        { kind: 'text', id: 't:new', at: '', text: 'xxxxxxxxxxxxxxxxxxxxxxxx NEW answer' },
        { kind: 'tool', id: 'e_new', at: '', name: 'Edit', title: 'a.txt', status: 'ok' },
      ];
    };
    await expect(rewindAgy(s, 't:old', true, find)).rejects.toThrow('это сообщение не нашлось в разговоре Antigravity');
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('new-edit\r\n');
    expect(ls.calls.some((c) => c.method === 'RevertToCascadeStep')).toBe(false);
  });

  it('T-326 (К2): rewinding to a second update_steps plan keeps edits made between the first and second plan (both chronological and legacy plan ids)', async () => {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'v2\r\n');
    const planStep = (id: string, stepsArg: Array<{ title: string; status: string }>): AgyStep => ({
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { toolCall: { id, name: 'update_steps', argumentsJson: JSON.stringify({ steps: stepsArg }) } },
    });
    const traj: AgyStep[] = [
      user('work'), // 0
      planStep('p1', [{ title: 'Edit a', status: 'in_progress' }]), // 1
      edit('e1', 'a.txt', ['v1\r'], ['v2\r']), // 2
      planStep('p2', [{ title: 'Edit a', status: 'done' }, { title: 'Verify', status: 'in_progress' }]), // 3
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'next' } }, // 4
    ];
    // 1. Chronological plan ids emitted by updated chat.ts
    ls.steps.set(CONV, [...traj]);
    const chronoItems: ChatItem[] = [
      row('u:0', 'work'),
      { kind: 'tool', id: 'plan:10', at: '', name: 'TodoWrite', title: 'Edit a', status: 'ok', detail: '[~] Edit a' },
      { kind: 'tool', id: 'e1', at: '', name: 'Edit', title: 'a.txt', status: 'ok' },
      { kind: 'tool', id: 'plan:20', at: '', name: 'TodoWrite', title: 'Verify', status: 'ok', detail: '[x] Edit a\n[~] Verify' },
      { kind: 'text', id: 't:4', at: '', text: 'next' },
    ];
    const r1 = await rewindAgy(session(chronoItems).s, 'plan:20', true, find);
    expect(r1).toEqual({ files: false, kept: [] });
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('v2\r\n');
    expect(ls.steps.get(CONV)!.length).toBe(4);

    // 2. Legacy single-slot `plan:<sid>` kept at position 1 before Edit while holding the second plan's detail
    ls.steps.set(CONV, [...traj]);
    const legacyItems: ChatItem[] = [
      row('u:0', 'work'),
      { kind: 'tool', id: 'plan:conv1', at: '', name: 'TodoWrite', title: 'Verify', status: 'ok', detail: '[x] Edit a\n[~] Verify' },
      { kind: 'tool', id: 'e1', at: '', name: 'Edit', title: 'a.txt', status: 'ok' },
      { kind: 'text', id: 't:4', at: '', text: 'next' },
    ];
    const r2 = await rewindAgy(session(legacyItems).s, 'plan:conv1', true, find);
    expect(r2).toEqual({ files: false, kept: [] });
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('v2\r\n');
    expect(ls.steps.get(CONV)!.length).toBe(4);
  });

  it('T-326 (К4 + compaction): fails honestly and restores files when post-revert ls.steps() fails or a dropped CHECKPOINT remains', async () => {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'after\r\n');
    const baseSteps: AgyStep[] = [
      user('one'), // 0
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'r1' } }, // 1
      user('/compact'), // 2
      { type: 'CORTEX_STEP_TYPE_CHECKPOINT', status: 'CORTEX_STEP_STATUS_DONE', checkpoint: { sessionSummary: 'sum' } }, // 3
      user('two'), // 4
      edit('e1', 'a.txt', ['before\r'], ['after\r']), // 5
    ];
    const items: ChatItem[] = [
      row('u:0', 'one'),
      { kind: 'text', id: 't:1', at: '', text: 'r1' },
      row('u:2', '/compact'),
      row('u:4', 'two'),
      { kind: 'tool', id: 'e1', at: '', name: 'Edit', title: 'a.txt', status: 'ok' },
    ];

    // Variant A: revert returns 200 (without cutting), and post-revert verification ls.steps() throws on every retry
    ls.steps.set(CONV, [...baseSteps]);
    ls.ignoreRevert = true;
    const s1 = session(items);
    let stepCalls = 0;
    const flakyFind = async () => {
      const client = new AgyLs(ls.port, TOKEN);
      const origSteps = client.steps.bind(client);
      client.steps = async (id: string) => {
        stepCalls++;
        if (stepCalls > 1) throw new Error('connection reset');
        return origSteps(id);
      };
      return client;
    };
    await expect(rewindAgy(s1.s, 't:1', true, flakyFind)).rejects.toThrow(/откат не подтверждён.*connection reset/);
    expect(stepCalls).toBe(4); // 1 initial read + 3 verification retries
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('after\r\n'); // files restored as they were!
    expect(s1.did.some((l) => l.includes('убран рубеж сжатия'))).toBe(false);

    // Compaction CHECKPOINT check: revert trims length but leaves a CHECKPOINT step behind -> rejected & files restored
    ls.steps.set(CONV, [...baseSteps]);
    const s2 = session(items);
    const badCompactFind = async () => {
      const client = new AgyLs(ls.port, TOKEN);
      client.revert = async () => {
        ls.steps.set(CONV, [
          user('one'),
          { type: 'CORTEX_STEP_TYPE_CHECKPOINT', status: 'CORTEX_STEP_STATUS_DONE', checkpoint: { sessionSummary: 'leaked' } },
        ]);
      };
      return client;
    };
    await expect(rewindAgy(s2.s, 't:1', true, badCompactFind)).rejects.toThrow(/не убрал рубеж сжатия/);
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('after\r\n');
  });

  it('T-326 (В5): refuses rewind while an interactive question is open without touching files', async () => {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'after\r\n');
    ls.steps.set(CONV, [user('one'), edit('e1', 'a.txt', ['before\r'], ['after\r'])]);
    const items: ChatItem[] = [
      row('u:0', 'one'),
      { kind: 'tool', id: 'e1', at: '', name: 'Edit', title: 'a.txt', status: 'ok' },
      { kind: 'question', id: 'q1', at: '', questions: [{ question: 'Pick?', header: '', options: [], multiSelect: false }], ask: 'agy-ask:q1' },
    ];
    await expect(rewindAgy(session(items).s, 'u:0', true, find)).rejects.toThrow(/ждёт ответ на вопрос/);
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('after\r\n');
  });

  it('T-326 (К3): file edited concurrently between planRestore and writeRestore is skipped, added to kept + keptNote, and sets files=false when none written', async () => {
    const fileA = path.join(dir, 'a.txt');
    fs.writeFileSync(fileA, 'one\r\n');
    ls.steps.set(CONV, [user('first'), answer, user('second'), edit('e1', 'a.txt', ['zero\r'], ['one\r']), answer]);
    const items = [row('u:1', 'first'), row('u:3', 'second')];
    const { s, notes } = session(items);
    // Simulate a human edit landing on disk right after `planRestore` (checked via `s.busy()` before `writeRestore`).
    let busyCalls = 0;
    s.busy = () => {
      busyCalls++;
      if (busyCalls === 3) fs.writeFileSync(fileA, 'human concurrent edit\r\n');
      return false;
    };
    const r = await rewindAgy(s, 'u:3', true, find);
    expect(r).toEqual({ files: false, kept: ['a.txt'] });
    expect(fs.readFileSync(fileA, 'utf8')).toBe('human concurrent edit\r\n');
    expect(notes).toEqual(['Файл a.txt не вернулся: его меняли после правки Antigravity — остался как есть']);
  });

  it('T-326 (К3): file edited concurrently during failed ls.revert is preserved by undo() and reported in refusal + log', async () => {
    const fileA = path.join(dir, 'a.txt');
    const fileB = path.join(dir, 'b.txt');
    fs.writeFileSync(fileA, 'one\r\n');
    fs.writeFileSync(fileB, 'two\n');
    ls.steps.set(CONV, [
      user('first'),
      answer,
      user('second'),
      edit('e1', 'a.txt', ['zero\r'], ['one\r']),
      edit('e2', 'b.txt', ['init'], ['two']),
      answer,
    ]);
    const { s, did } = session([row('u:1', 'first'), row('u:3', 'second')]);
    const failingFind = async () => {
      const client = new AgyLs(ls.port, TOKEN);
      client.revert = async () => {
        // Person edits a.txt while ls.revert is in flight, then revert fails.
        fs.writeFileSync(fileA, 'human edit during revert\r\n');
        throw new Error('сервер Antigravity ответил 500: revert failed');
      };
      return client;
    };
    let err: unknown;
    try {
      await rewindAgy(s, 'u:3', true, failingFind);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ChatRefusal);
    const msg = (err as ChatRefusal).message;
    expect(msg).toContain('файл a.txt изменили вручную — оставлен как есть');
    expect(msg).not.toContain('файлы как были');
    // Human edit on a.txt stays untouched; untouched b.txt rolls back to 'two\n'
    expect(fs.readFileSync(fileA, 'utf8')).toBe('human edit during revert\r\n');
    expect(fs.readFileSync(fileB, 'utf8')).toBe('two\n');
    expect(did.some((l) => l.includes('не перезаписаны изменённые файлы: a.txt'))).toBe(true);
  });

  it('T-326 (К5): rewindAgy never deletes or overwrites a file that has an unreadable edit later in the dropped range', async () => {
    const fileX = path.join(dir, 'x.txt');
    fs.writeFileSync(fileX, 'created-and-edited');
    const createX: AgyStep = {
      type: 'CORTEX_STEP_TYPE_CODE_ACTION',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { toolCall: { id: 'w1', name: 'write_file' } },
      codeAction: {
        actionSpec: { createFile: { path: { absoluteUri: uri('x.txt') } } },
        actionResult: { edit: { createFile: true, absoluteUri: uri('x.txt'), diff: { unifiedDiff: { lines: [{ text: 'created-and-edited', type: I }] } } } },
      },
    };
    const unreadableX: AgyStep = {
      type: 'CORTEX_STEP_TYPE_CODE_ACTION',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { toolCall: { id: 'e2', name: 'edit_file' } },
      codeAction: {
        actionSpec: { command: { isEdit: true, file: { absoluteUri: uri('x.txt') } } },
        actionResult: { edit: { absoluteUri: uri('x.txt'), diff: { startLine: 2, unifiedDiff: { lines: [{ text: 'old', type: D }, { text: 'new', type: I }] } } } },
      },
    };
    ls.steps.set(CONV, [user('go'), createX, unreadableX, answer]);
    const { s, notes } = session([row('u:0', 'go')]);
    const r = await rewindAgy(s, 'u:0', true, find);
    expect(r).toEqual({ files: false, kept: ['x.txt'] });
    expect(fs.existsSync(fileX)).toBe(true);
    expect(fs.readFileSync(fileX, 'utf8')).toBe('created-and-edited');
    expect(notes).toEqual(['Файл x.txt не вернулся: его меняли после правки Antigravity — остался как есть']);
  });

  it('T-326 (К1): refuses rewind when terminal replaced branch before ensureChat, even if the same itemId or text appears at a different prefix', async () => {
    const fileX = path.join(dir, 'x.txt');
    fs.writeFileSync(fileX, 'written in terminal\n');
    const createX: AgyStep = {
      type: 'CORTEX_STEP_TYPE_CODE_ACTION',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { toolCall: { id: 'w1', name: 'write_file' } },
      codeAction: {
        actionSpec: { createFile: { path: { absoluteUri: uri('x.txt') } } },
        actionResult: { edit: { createFile: true, absoluteUri: uri('x.txt'), diff: { unifiedDiff: { lines: [{ text: 'written in terminal', type: I }, { type: I }] } } } },
      },
    };
    // Terminal replaced [first, first reply, repeat] with [repeat, different, Write x.txt]
    ls.steps.set(CONV, [
      user('repeat'),
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'different' } },
      createX,
    ]);

    for (const reusedId of ['ru:20', 'u:6']) {
      let current: ChatItem[] = [
        row('u:1', 'first'),
        { kind: 'text', id: 't:2', at: '', text: 'first reply' },
        row('u:6', 'repeat'),
      ];
      const base = session(current);
      base.s.items = () => current;
      base.s.ensureChat = async () => {
        current = [
          row(reusedId, 'repeat'),
          { kind: 'text', id: 't:21', at: '', text: 'different' },
          { kind: 'tool', id: 'w1', at: '', name: 'Write', title: 'x.txt', status: 'ok' },
        ];
      };
      const callsBefore = ls.calls.filter((c) => c.method === 'RevertToCascadeStep').length;
      await expect(rewindAgy(base.s, 'u:6', true, find)).rejects.toThrow(/это сообщение не нашлось в разговоре Antigravity/);
      expect(ls.calls.filter((c) => c.method === 'RevertToCascadeStep')).toHaveLength(callsBefore);
      expect(fs.existsSync(fileX)).toBe(true);
      expect(fs.readFileSync(fileX, 'utf8')).toBe('written in terminal\n');
    }
  });

  it('T-326 (К4): recovers cleanly when RevertToCascadeStep cuts trajectory on LS but its HTTP response is lost', async () => {
    const fileA = path.join(dir, 'a.txt');
    fs.writeFileSync(fileA, 'after\r\n');
    ls.steps.set(CONV, [
      user('first'),
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'reply-1' } },
      user('second'),
      edit('e1', 'a.txt', ['before\r'], ['after\r']),
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'reply-2' } },
    ]);
    const items: ChatItem[] = [row('u:0', 'first'), { kind: 'text', id: 't:1', at: '', text: 'reply-1' }, row('u:2', 'second')];
    const { s, did } = session(items);
    const lostResponseFind = async () => {
      const client = new AgyLs(ls.port, TOKEN);
      const origRevert = client.revert.bind(client);
      client.revert = async (id: string, last: number) => {
        await origRevert(id, last); // cut actually happened on LS
        throw new Error('socket hang up'); // HTTP response lost
      };
      return client;
    };
    const r = await rewindAgy(s, 'u:2', true, lostResponseFind);
    expect(r).toEqual({ files: true, kept: [] });
    expect(fs.readFileSync(fileA, 'utf8')).toBe('before\r\n');
    expect(ls.steps.get(CONV)).toHaveLength(2);
    expect(did.some((l) => l.includes('ответ RevertToCascadeStep потерялся') && l.includes('подтверждён по траектории'))).toBe(true);

    // 0-step noop rewind where ls.revert throws must NOT falsely confirm
    const noopSteps = [user('only'), { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'stay' } }];
    ls.steps.set(CONV, [...noopSteps]);
    const noopSession = session([row('u:0', 'only'), { kind: 'text', id: 't:1', at: '', text: 'stay' }]);
    const failNoopFind = async () => {
      const client = new AgyLs(ls.port, TOKEN);
      client.revert = async () => {
        throw new Error('500 internal');
      };
      return client;
    };
    await expect(rewindAgy(noopSession.s, 't:1', false, failNoopFind)).rejects.toThrow(/500 internal.*разговор не тронут/);
  });

  it('T-326 (В9): rejects empty, mutated, or checkpoint-altered post-revert trajectories and rolls back files without claiming untouched conversation', async () => {
    const fileA = path.join(dir, 'a.txt');
    const cp = (end: number, summary: string): AgyStep => ({
      type: 'CORTEX_STEP_TYPE_CHECKPOINT',
      status: 'CORTEX_STEP_STATUS_DONE',
      checkpoint: { includedStepIndexEnd: end, sessionSummary: summary },
    });
    const baseSteps: AgyStep[] = [
      user('go'),
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'ok' } },
      cp(1, 'early summary'),
      user('next'),
      edit('e1', 'a.txt', ['before\r'], ['after\r']),
    ];
    const items: ChatItem[] = [
      row('u:0', 'go'),
      { kind: 'text', id: 't:1', at: '', text: 'ok' },
      row('u:3', 'next'),
    ];

    const badPostStates: Array<{ label: string; after: AgyStep[]; pattern: RegExp }> = [
      { label: 'empty instead of 2 steps', after: [], pattern: /0 шагов вместо 2/ },
      {
        label: 'same length but mutated planner step',
        after: [user('go'), { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'private' } }],
        pattern: /не совпала с ожидаемой/,
      },
      {
        label: 'same length but altered checkpoint in kept prefix',
        after: [
          user('go'),
          { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'ok' } },
          cp(9, 'mutated summary'),
        ],
        pattern: /не совпала с ожидаемой/,
      },
    ];

    for (const tc of badPostStates) {
      fs.writeFileSync(fileA, 'after\r\n');
      ls.steps.set(CONV, [...baseSteps]);
      const targetId = tc.label.includes('checkpoint') ? 'u:3' : 't:1';
      const { s } = session(items);
      const corruptFind = async () => {
        const client = new AgyLs(ls.port, TOKEN);
        client.revert = async () => {
          ls.steps.set(CONV, tc.after);
        };
        return client;
      };
      let err: unknown;
      try {
        await rewindAgy(s, targetId, true, corruptFind);
      } catch (e) {
        err = e;
      }
      expect(err, tc.label).toBeInstanceOf(ChatRefusal);
      const msg = (err as ChatRefusal).message;
      expect(msg, tc.label).toMatch(tc.pattern);
      expect(msg, tc.label).toContain('откат не подтверждён');
      expect(msg, tc.label).not.toContain('разговор не тронут');
      expect(fs.readFileSync(fileA, 'utf8'), tc.label).toBe('after\r\n');
    }
  });

  it('T-326 (В11): open question card before «Новый разговор» (note: clear) does not block rewind in the new conversation', async () => {
    ls.steps.set(CONV, [user('fresh turn'), answer]);
    const items: ChatItem[] = [
      row('u:old', 'old turn'),
      { kind: 'question', id: 'q-old', at: '', questions: [{ question: 'Old?', header: '', options: [], multiSelect: false }], ask: 'agy-ask:q-old' },
      { kind: 'note', id: 'clear:new', at: '', note: 'clear', text: 'Новый разговор' },
      row('u:new', 'fresh turn'),
    ];
    const { s } = session(items);
    const r = await rewindAgy(s, 'u:new', false, find);
    expect(r).toEqual({ files: false, kept: [] });
    expect(ls.steps.get(CONV)).toEqual([]);
  });

  it('T-326 (М3): rewinding to legacy single-slot plan:<sessionId> with repeating plan across Edit keeps Edit untouched', async () => {
    const fileA = path.join(dir, 'a.txt');
    fs.writeFileSync(fileA, 'v2\r\n');
    const planStep = (id: string): AgyStep => ({
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { toolCall: { id, name: 'update_steps', argumentsJson: JSON.stringify({ steps: [{ title: 'Step A', status: 'pending' }] }) } },
    });
    ls.steps.set(CONV, [
      user('go'), // 0
      planStep('p1'), // 1
      edit('e1', 'a.txt', ['v1\r'], ['v2\r']), // 2
      planStep('p2'), // 3
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'done' } }, // 4
    ]);
    const items: ChatItem[] = [
      row('u:0', 'go'),
      { kind: 'tool', id: 'plan:conv1', at: '', name: 'TodoWrite', title: '0 из 1', status: 'ok', detail: '[ ] Step A' },
      { kind: 'tool', id: 'e1', at: '', name: 'Edit', title: 'a.txt', status: 'ok' },
      { kind: 'text', id: 't:4', at: '', text: 'done' },
    ];
    const { s } = session(items);
    const r = await rewindAgy(s, 'plan:conv1', true, find);
    expect(r).toEqual({ files: false, kept: [] });
    expect(ls.steps.get(CONV)).toHaveLength(4); // steps 0..3 kept
    expect(fs.readFileSync(fileA, 'utf8')).toBe('v2\r\n'); // Edit at step 2 stays!
  });

  it('T-326 Round 3 (К1): refuses rewind when terminal kept identical user texts but replaced assistant reply between first and repeat', async () => {
    const fileX = path.join(dir, 'x.txt');
    fs.writeFileSync(fileX, 'written in new branch\n');
    const createX: AgyStep = {
      type: 'CORTEX_STEP_TYPE_CODE_ACTION',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { toolCall: { id: 'w1', name: 'write_file' } },
      codeAction: {
        actionSpec: { createFile: { path: { absoluteUri: uri('x.txt') } } },
        actionResult: { edit: { createFile: true, absoluteUri: uri('x.txt'), diff: { unifiedDiff: { lines: [{ text: 'written in new branch', type: I }, { type: I }] } } } },
      },
    };
    ls.steps.set(CONV, [
      user('first'),
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'different first reply' } },
      user('repeat'),
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'different' } },
      createX,
    ]);

    for (const repeatIdAfter of ['ru:20', 'u:6']) {
      let current: ChatItem[] = [
        row('u:1', 'first'),
        { kind: 'text', id: 't:2', at: '', text: 'first reply' },
        row('u:6', 'repeat'),
        { kind: 'text', id: 't:7', at: '', text: 'ok' },
      ];
      const base = session(current);
      base.s.items = () => current;
      base.s.ensureChat = async () => {
        current = [
          row('u:1', 'first'),
          { kind: 'text', id: 't:11', at: '', text: 'different first reply' },
          row(repeatIdAfter, 'repeat'),
          { kind: 'text', id: 't:13', at: '', text: 'different' },
          { kind: 'tool', id: 'w1', at: '', name: 'Write', title: 'x.txt', status: 'ok' },
        ];
      };
      const callsBefore = ls.calls.filter((c) => c.method === 'RevertToCascadeStep').length;
      await expect(rewindAgy(base.s, 'u:6', true, find)).rejects.toThrow(/это сообщение не нашлось в разговоре Antigravity/);
      expect(ls.calls.filter((c) => c.method === 'RevertToCascadeStep')).toHaveLength(callsBefore);
      expect(fs.existsSync(fileX)).toBe(true);
      expect(fs.readFileSync(fileX, 'utf8')).toBe('written in new branch\n');
    }
  });

  it('T-326 Round 3 (В17): ENOSPC during restored.undo() is reported as disk rollback error, never as manual file edit', async () => {
    const fileA = path.join(dir, 'a.txt');
    const fileB = path.join(dir, 'b.txt');
    fs.writeFileSync(fileA, 'one\r\n');
    fs.writeFileSync(fileB, 'two\n');
    ls.steps.set(CONV, [
      user('first'),
      answer,
      user('second'),
      edit('e1', 'a.txt', ['zero\r'], ['one\r']),
      edit('e2', 'b.txt', ['init'], ['two']),
      answer,
    ]);
    const { s, did } = session([row('u:1', 'first'), row('u:3', 'second')]);
    const origWriteFile = fs.promises.writeFile.bind(fs.promises);
    let failUndoB = false;
    const spy = vi.spyOn(fs.promises, 'writeFile').mockImplementation(((file: Parameters<typeof fs.promises.writeFile>[0], data: Parameters<typeof fs.promises.writeFile>[1], opts?: Parameters<typeof fs.promises.writeFile>[2]) => {
      if (failUndoB && typeof file === 'string' && path.basename(file).startsWith('b.txt.qed-undo-')) {
        return Promise.reject(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }));
      }
      return origWriteFile(file, data, opts);
    }) as typeof fs.promises.writeFile);

    const failingFind = async () => {
      const client = new AgyLs(ls.port, TOKEN);
      client.revert = async () => {
        // Flip ENOSPC on right before restored.undo() runs, and also edit a.txt manually to verify clean separation of both causes.
        fs.writeFileSync(fileA, 'manual edit on a\r\n');
        failUndoB = true;
        throw new Error('сервер Antigravity ответил 500: revert failed');
      };
      return client;
    };

    let err: unknown;
    try {
      await rewindAgy(s, 'u:3', true, failingFind);
    } catch (e) {
      err = e;
    } finally {
      spy.mockRestore();
    }
    expect(err).toBeInstanceOf(ChatRefusal);
    const msg = (err as ChatRefusal).message;
    // a.txt was manually edited; b.txt failed with ENOSPC (must NOT say b.txt was edited manually!)
    expect(msg).toContain('файл a.txt изменили вручную — оставлен как есть');
    expect(msg).toContain('файл b.txt не удалось вернуть обратно (ENOSPC: no space left on device)');
    expect(msg).not.toContain('b.txt изменили вручную');
    expect(msg).not.toContain('файлы a.txt, b.txt изменили вручную');
    expect(did.some((l) => l.includes('при отмене отката не удалось вернуть файлы: b.txt (ENOSPC'))).toBe(true);
    expect(fs.readFileSync(fileA, 'utf8')).toBe('manual edit on a\r\n');
  });
});
