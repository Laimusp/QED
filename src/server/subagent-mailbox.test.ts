import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { claimsDone, inputOriginOf, isSystemWakePayload } from '../shared/schema.js';
import {
  MAILBOX_ENVELOPE_MAX_CHARS,
  MAILBOX_SUMMARY_MAX_CHARS,
  SubagentMailbox,
  compactEventSummary,
  formatMailboxWakeEnvelope,
  isWakeEligibleEvent,
} from './subagent-mailbox.js';

const dirs: string[] = [];

function tempSettingsFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-mailbox-'));
  dirs.push(dir);
  return path.join(dir, 'settings.json');
}

afterEach(() => {
  for (const d of dirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('SubagentMailbox (T-391)', () => {
  it('assigns strictly monotonic seq, deduplicates by idempotencyKey, and persists queued -> delivering -> delivered', () => {
    const sf = tempSettingsFile();
    const mb = new SubagentMailbox(sf);

    const a = mb.enqueue({
      idempotencyKey: 'child-1:t1:completed',
      parentId: 'parent-1',
      childId: 'child-1',
      waveId: 'w-1',
      kind: 'completed',
      childDesc: 'Анализ модуля A',
      childAgent: 'codex',
      childModel: 'GPT-6.3-Astra',
      fullText: 'Найдены 2 точки входа.',
      wakePolicy: 'barrier',
    });
    expect(a.deduplicated).toBe(false);
    expect(a.event.seq).toBe(1);
    expect(a.event.state).toBe('queued');

    // Duplicate idempotencyKey does not increment seq or append a second copy
    const dup = mb.enqueue({
      idempotencyKey: 'child-1:t1:completed',
      parentId: 'parent-1',
      childId: 'child-1',
      waveId: 'w-1',
      kind: 'completed',
      childDesc: 'Анализ модуля A',
      childAgent: 'codex',
      fullText: 'Повтор',
      wakePolicy: 'barrier',
    });
    expect(dup.deduplicated).toBe(true);
    expect(dup.event.id).toBe(a.event.id);
    expect(dup.event.seq).toBe(1);

    const b = mb.enqueue({
      idempotencyKey: 'child-2:t1:completed',
      parentId: 'parent-1',
      childId: 'child-2',
      waveId: 'w-1',
      kind: 'completed',
      childDesc: 'Анализ модуля B',
      childAgent: 'antigravity',
      fullText: 'Модуль B чистый.',
      wakePolicy: 'barrier',
    });
    expect(b.event.seq).toBe(2);

    const delivering = mb.markDelivering('parent-1', [a.event.id, b.event.id]);
    expect(delivering.map((e) => e.state)).toEqual(['delivering', 'delivering']);
    expect(delivering.map((e) => e.attempts)).toEqual([1, 1]);
    expect(mb.hasDelivering('parent-1')).toBe(true);

    // Reload from disk to verify atomic persistence
    const reloaded = new SubagentMailbox(sf);
    expect(reloaded.list('parent-1').map((e) => [e.seq, e.state])).toEqual([
      [1, 'delivering'],
      [2, 'delivering'],
    ]);

    expect(reloaded.markDelivered('parent-1', [a.event.id, b.event.id])).toBe(2);
    expect(reloaded.hasPendingWake('parent-1')).toBe(false);
    expect(reloaded.list('parent-1', 'delivered')).toHaveLength(2);
  });

  it('never swallows disk write errors and rolls back in-memory state on failure', () => {
    const sf = tempSettingsFile();
    let shouldFail = false;
    const errors: string[] = [];
    const mb = new SubagentMailbox(sf, {
      writeAtomic: (file, content) => {
        if (shouldFail) throw new Error('ENOSPC: disk full');
        fs.writeFileSync(file, content, 'utf8');
      },
      log: (l) => errors.push(l),
    });

    const first = mb.enqueue({
      idempotencyKey: 'c1:t1:completed',
      parentId: 'p1',
      childId: 'c1',
      kind: 'completed',
      childDesc: 'Первый',
      childAgent: 'codex',
      fullText: 'ok',
    });
    expect(first.event.seq).toBe(1);

    shouldFail = true;
    expect(() =>
      mb.enqueue({
        idempotencyKey: 'c2:t1:completed',
        parentId: 'p1',
        childId: 'c2',
        kind: 'completed',
        childDesc: 'Второй',
        childAgent: 'codex',
        fullText: 'fail',
      }),
    ).toThrow(/ENOSPC/);
    // Memory rolled back cleanly: seq 2 was not leaked
    expect(mb.list('p1')).toHaveLength(1);
    expect(errors.some((l) => l.includes('ENOSPC'))).toBe(true);

    shouldFail = false;
    const second = mb.enqueue({
      idempotencyKey: 'c2:t1:completed',
      parentId: 'p1',
      childId: 'c2',
      kind: 'completed',
      childDesc: 'Второй',
      childAgent: 'codex',
      fullText: 'retry ok',
    });
    expect(second.event.seq).toBe(2);
  });

  it('enforces barrier, each, manual, and immediate urgent question/blocker over barrier', () => {
    const sf = tempSettingsFile();
    const mb = new SubagentMailbox(sf);

    // Barrier wave w-1 with one completed child while sibling is still running
    mb.enqueue({
      idempotencyKey: 'c1:t1:completed',
      parentId: 'p1',
      childId: 'c1',
      waveId: 'w-1',
      kind: 'completed',
      childDesc: 'Барьерный 1',
      childAgent: 'codex',
      fullText: 'часть 1',
      wakePolicy: 'barrier',
    });
    // Manual child never wakes automatically
    mb.enqueue({
      idempotencyKey: 'c-manual:t1:completed',
      parentId: 'p1',
      childId: 'c-manual',
      kind: 'completed',
      childDesc: 'Ручной',
      childAgent: 'codex',
      fullText: 'ручной итог',
      wakePolicy: 'manual',
    });
    // Human needs_input never wakes parent LLM
    mb.enqueue({
      idempotencyKey: 'c-perm:t1:needs_input',
      parentId: 'p1',
      childId: 'c-perm',
      kind: 'needs_input',
      childDesc: 'Запрос прав',
      childAgent: 'codex',
      fullText: '',
      needsInput: { who: 'Codex', what: 'Bash', where: 'плашка' },
      wakePolicy: 'each',
    });

    const activeWaves = new Set(['w-1']);
    expect(mb.readyToDeliver('p1', activeWaves).events).toHaveLength(0);

    // Urgent question bypasses active barrier w-1 immediately
    const q = mb.enqueue({
      idempotencyKey: 'c2:q1',
      parentId: 'p1',
      childId: 'c2',
      waveId: 'w-1',
      kind: 'question',
      childDesc: 'Барьерный 2',
      childAgent: 'antigravity',
      fullText: 'Какой порт использовать?',
      waitReply: true,
      wakePolicy: 'barrier',
    });
    expect(q.event.urgent).toBe(true);
    const urgentReady = mb.readyToDeliver('p1', activeWaves);
    expect(urgentReady.hasUrgent).toBe(true);
    expect(urgentReady.events.map((e) => e.id)).toEqual([q.event.id]);

    // Once wave w-1 clears, barrier event becomes ready too (still excluding manual & needs_input)
    mb.markDelivered('p1', [q.event.id]);
    const barrierReady = mb.readyToDeliver('p1', new Set());
    expect(barrierReady.hasUrgent).toBe(false);
    expect(barrierReady.events.map((e) => e.childId)).toEqual(['c1']);
    expect(isWakeEligibleEvent({ kind: 'needs_input', wakePolicy: 'each', urgent: false })).toBe(false);
  });

  it('recovers stuck delivering events to queued after restart', () => {
    const sf = tempSettingsFile();
    const mb1 = new SubagentMailbox(sf);
    const ev = mb1.enqueue({
      idempotencyKey: 'c1:t1:completed',
      parentId: 'parent-restart',
      childId: 'c1',
      kind: 'completed',
      childDesc: 'Ребёнок до рестарта',
      childAgent: 'codex',
      fullText: 'результат пережил рестарт',
      wakePolicy: 'each',
    });
    mb1.markDelivering('parent-restart', [ev.event.id]);

    const mb2 = new SubagentMailbox(sf);
    const parents = mb2.recoverAll();
    expect(parents).toEqual(['parent-restart']);
    const list = mb2.list('parent-restart');
    expect(list[0].state).toBe('queued');
    expect(list[0].lastError).toMatch(/перезапуск/i);
  });

  it('compacts long results and formats wake envelopes recognized by isSystemWakePayload without DONE markers', () => {
    const huge = 'A'.repeat(MAILBOX_SUMMARY_MAX_CHARS + 1200) + 'TAIL_MARKER';
    const compact = compactEventSummary(huge);
    expect(compact.truncated).toBe(true);
    expect(compact.fullChars).toBe(huge.length);
    expect(compact.summary.length).toBeLessThanOrEqual(MAILBOX_SUMMARY_MAX_CHARS + 64);
    expect(compact.summary).toContain('TAIL_MARKER');

    const sf = tempSettingsFile();
    const mb = new SubagentMailbox(sf);
    const ev = mb.enqueue({
      idempotencyKey: 'c-big:t1:completed',
      parentId: 'p-fmt',
      childId: 'c-big',
      kind: 'completed',
      childDesc: 'Большой отчёт',
      childAgent: 'codex',
      fullText: huge,
      files: [{ name: 'report.html', path: 'C:/tmp/report.html' }],
      wakePolicy: 'each',
    }).event;

    const env = formatMailboxWakeEnvelope([ev], 0);
    expect(env).toContain('read_agent(session_id="c-big")');
    expect(env).toContain('report.html');
    expect(isSystemWakePayload({ prompt: env })).toBe(true);
    expect(isSystemWakePayload({ prompt: `<qed-context>\n${env}\n</qed-context>` })).toBe(true);
    expect(inputOriginOf({ prompt: env })).toBe('system_wake');
    expect(claimsDone(env)).toBe(false);
  });

  it('P0-7: refuses to overwrite corrupt or unreadable mailbox file instead of caching empty state', () => {
    const sf = tempSettingsFile();
    const dir = path.join(path.dirname(sf), 'subagents');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'mailbox-p-corrupt.json');
    const badJson = '{"v":1,"parentId":"p-corrupt","events":[BROKEN';
    fs.writeFileSync(file, badJson, 'utf8');

    const mb = new SubagentMailbox(sf);
    // Read-only query fails safely without caching empty state
    expect(mb.hasPendingWake('p-corrupt')).toBe(false);
    // Mutating call throws instead of overwriting the corrupt file
    expect(() =>
      mb.enqueue({
        idempotencyKey: 'c1:t1:completed',
        parentId: 'p-corrupt',
        childId: 'c1',
        kind: 'completed',
        childDesc: 'C1',
        childAgent: 'codex',
        fullText: 'hello',
      }),
    ).toThrow(/повреждён JSON/i);
    // Original file on disk must remain untouched
    expect(fs.readFileSync(file, 'utf8')).toBe(badJson);
    // recoverAll skips corrupt file without destroying it
    expect(mb.recoverAll()).toEqual([]);
    expect(fs.readFileSync(file, 'utf8')).toBe(badJson);
  });

  it('P1-4 / P1-18 / P1-20 / P1-21: deduplicates readyToDeliver, caps envelope size & chatty updates, retains deliveredKeys, and scopes markChildDelivered', () => {
    const sf = tempSettingsFile();
    const mb = new SubagentMailbox(sf);

    // P1-21: chatty child updates capped to 3 queued updates per child
    for (let i = 1; i <= 10; i++) {
      mb.enqueue({
        idempotencyKey: `c-chatty:u${i}`,
        parentId: 'p-cap',
        childId: 'c-chatty',
        turnGen: 1,
        kind: 'update',
        childDesc: 'Болтливый агент',
        childAgent: 'codex',
        fullText: `Промежуточный шаг ${i}: ${'x'.repeat(800)}`,
        wakePolicy: 'barrier',
      });
    }
    const updates = mb.list('p-cap').filter((e) => e.kind === 'update');
    expect(updates).toHaveLength(3);
    expect(updates.at(-1)?.summary).toContain('Промежуточный шаг 10');

    // P1-4: urgent update + normal completion never duplicates event ids in readyToDeliver
    const urgentUpdate = mb.enqueue({
      idempotencyKey: 'c-chatty:urgent-upd',
      parentId: 'p-cap',
      childId: 'c-chatty',
      turnGen: 1,
      kind: 'update',
      childDesc: 'Болтливый агент',
      childAgent: 'codex',
      fullText: 'Срочный апдейт',
      wakePolicy: 'barrier',
      urgent: true,
    }).event;
    const ready = mb.readyToDeliver('p-cap', new Set());
    const ids = ready.events.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain(urgentUpdate.id);

    // P1-18: total wake envelope strictly stays within MAILBOX_ENVELOPE_MAX_CHARS even with 25 large events
    const bigEvents = Array.from({ length: 25 }, (_, i) =>
      mb.enqueue({
        idempotencyKey: `c-big-${i}:t1:completed`,
        parentId: 'p-budget',
        childId: `c-big-${i}`,
        turnGen: 1,
        kind: 'completed',
        childDesc: `Агент ${i}`,
        childAgent: 'antigravity',
        fullText: `Результат #${i} ` + 'Я'.repeat(1800),
        files: Array.from({ length: 15 }, (_, f) => ({ name: `f${f}.txt`, path: `C:/tmp/f${f}.txt` })),
        wakePolicy: 'each',
      }).event,
    );
    const env = formatMailboxWakeEnvelope(bigEvents, 0);
    expect(env.length).toBeLessThanOrEqual(MAILBOX_ENVELOPE_MAX_CHARS);
    expect(env).toContain('read_agent');

    // P1-2: markChildDelivered respects turnGen and does not stomp delivering events by default
    const gen1 = mb.enqueue({
      idempotencyKey: 'c-gen:t1:completed',
      parentId: 'p-gen',
      childId: 'c-gen',
      turnGen: 1,
      kind: 'completed',
      childDesc: 'Gen1',
      childAgent: 'codex',
      fullText: 'first',
      wakePolicy: 'each',
    }).event;
    const gen2 = mb.enqueue({
      idempotencyKey: 'c-gen:t2:completed',
      parentId: 'p-gen',
      childId: 'c-gen',
      turnGen: 2,
      kind: 'completed',
      childDesc: 'Gen2',
      childAgent: 'codex',
      fullText: 'second',
      wakePolicy: 'each',
    }).event;
    mb.markDelivering('p-gen', [gen1.id]);
    // Acknowledging turnGen 1 must NOT touch delivering gen1 OR queued gen2
    expect(mb.markChildDelivered('p-gen', 'c-gen', { turnGen: 1 })).toBe(0);
    expect(mb.list('p-gen').find((e) => e.id === gen1.id)?.state).toBe('delivering');
    expect(mb.list('p-gen').find((e) => e.id === gen2.id)?.state).toBe('queued');
    // Acknowledging turnGen 2 marks only gen2
    expect(mb.markChildDelivered('p-gen', 'c-gen', { turnGen: 2 })).toBe(1);
    expect(mb.list('p-gen').find((e) => e.id === gen2.id)?.state).toBe('delivered');
    // P0-2: markExhausted unblocks hasPendingWake while clearExhausted restores it
    mb.markExhausted('p-gen', [gen1.id], 'network down');
    expect(mb.hasPendingWake('p-gen')).toBe(false);
    expect(mb.clearExhausted('p-gen')).toBe(1);
    expect(mb.hasPendingWake('p-gen')).toBe(true);

    // P1-20: deliveredKeys survive MAX_DELIVERED_HISTORY trim (125 delivered events -> key #1 still deduplicated)
    for (let i = 0; i < 130; i++) {
      const r = mb.enqueue({
        idempotencyKey: `hist:k${i}`,
        parentId: 'p-hist',
        childId: 'c-hist',
        kind: 'completed',
        childDesc: 'Hist',
        childAgent: 'codex',
        fullText: `ok ${i}`,
        wakePolicy: 'each',
      });
      mb.markDelivered('p-hist', [r.event.id], { turnId: `turn-${i}`, threadId: 'thr-hist' });
    }
    expect(mb.hasEventForKey('p-hist', 'hist:k0')).toBe(true);
    const replay = mb.enqueue({
      idempotencyKey: 'hist:k0',
      parentId: 'p-hist',
      childId: 'c-hist',
      kind: 'completed',
      childDesc: 'Hist',
      childAgent: 'codex',
      fullText: 'duplicate',
      wakePolicy: 'each',
    });
    expect(replay.deduplicated).toBe(true);
  });
});
