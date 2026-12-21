import { describe, expect, it } from 'vitest';
import { backgroundLabel } from '../../shared/labels.js';
import { awaitedWork, backgroundEntries, stopAsk, stopState } from '../../shared/schema.js';
import { AgyBackground } from './background.js';

describe('AgyBackground (T-262)', () => {
  it('tracks an active run_command until completed/failed and produces shell background_tasks', () => {
    const bg = new AgyBackground();
    const start = bg.onUpdate({
      toolCallId: 'call_1',
      name: 'run_command',
      kind: 'execute',
      status: 'in_progress',
      args: { CommandLine: 'python transcribe_parallel.py', WaitMsBeforeAsync: 10000, toolSummary: 'Transcribe audio' },
    });
    expect(start).toEqual({ tracked: true, ended: false, wasAwaited: false });
    expect(bg.hasAwaited()).toBe(true);
    const payload = { last_assistant_message: 'Расшифровываю запись на видеокарте.', background_tasks: bg.entries() };
    expect(stopState(payload)).toBe('background');
    expect(awaitedWork(payload)).toEqual(['shell']);
    expect(backgroundLabel(awaitedWork(payload))).toBe('ждёт фоновую команду');
    expect(backgroundEntries(payload)).toMatchObject([
      { id: 'call_1', type: 'shell', status: 'running', command: 'python transcribe_parallel.py', description: 'Transcribe audio', kind: 'shell' },
    ]);

    const done = bg.onUpdate({ toolCallId: 'call_1', name: 'run_command', status: 'completed' });
    expect(done).toEqual({ tracked: true, ended: true, wasAwaited: true });
    expect(bg.entries()).toEqual([]);
    expect(bg.hasAwaited()).toBe(false);
    expect(stopState({ last_assistant_message: 'Таймкод: 02:14.', background_tasks: bg.entries() })).toBe('waiting');
  });

  it('treats IsDaemon run_command and open-ended dev servers as left-running, not awaited', () => {
    const bg = new AgyBackground();
    bg.onUpdate({
      toolCallId: 'call_daemon',
      name: 'run_command',
      kind: 'execute',
      status: 'in_progress',
      args: { CommandLine: 'node custom-server.js', IsDaemon: true, toolSummary: 'Local server' },
    });
    bg.onUpdate({
      toolCallId: 'call_vite',
      name: 'run_command',
      kind: 'execute',
      status: 'in_progress',
      args: { CommandLine: 'npm run dev', WaitMsBeforeAsync: 500 },
    });
    expect(bg.hasAwaited()).toBe(false);
    const payload = { last_assistant_message: 'Серверы подняты.\nТебе: проверь.', background_tasks: bg.entries() };
    expect(stopState(payload)).toBe('waiting');
    expect(awaitedWork(payload)).toEqual([]);
    expect(stopAsk(payload)).toBe('Тебе: проверь.');
    expect(bg.onUpdate({ toolCallId: 'call_daemon', status: 'completed' })).toEqual({ tracked: true, ended: true, wasAwaited: false });
  });

  it('T-271: a subagent whose spawn ends at once with nothing in it (agy 1.5.14) stays awaited until its files tell its end', () => {
    const args = { Prompt: 'Выполни dir\nи ответь', Role: 'File Lister', TypeName: 'self' };
    const bg = new AgyBackground({ followAgents: true });
    bg.onUpdate({ toolCallId: 'call_1', name: 'invoke_subagent', status: 'in_progress', args }, 1_000);
    expect(bg.onUpdate({ toolCallId: 'call_1', name: 'invoke_subagent', status: 'completed', args }, 1_019)).toEqual({ tracked: true, ended: false, wasAwaited: false });
    expect(bg.entries()).toEqual([{ id: 'call_1', type: 'subagent', status: 'running', description: 'Выполни dir' }]);
    expect(bg.spawned()).toEqual([{ id: 'call_1', atMs: 1_000 }]);
    expect(bg.hasAwaited()).toBe(true);
    // a later update of the same call does not end it either
    expect(bg.onUpdate({ toolCallId: 'call_1', status: 'completed' }).ended).toBe(false);
    expect(bg.agentsEnded(['other'])).toEqual({ tracked: false, ended: false, wasAwaited: false });
    expect(bg.agentsEnded(['call_1'])).toEqual({ tracked: true, ended: true, wasAwaited: true });
    expect(bg.entries()).toEqual([]);
    // a spawn whose call brings the answer back, or fails: ends with it
    bg.onUpdate({ toolCallId: 'call_2', name: 'invoke_subagent', status: 'in_progress', args });
    expect(bg.onUpdate({ toolCallId: 'call_2', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'нашёл' } }] }).ended).toBe(true);
    bg.onUpdate({ toolCallId: 'call_3', name: 'invoke_subagent', status: 'in_progress', args });
    expect(bg.onUpdate({ toolCallId: 'call_3', status: 'failed' }).ended).toBe(true);
    // not followed (no files of agy): the spawn's end is the end, as before
    const plain = new AgyBackground();
    plain.onUpdate({ toolCallId: 'call_4', name: 'invoke_subagent', status: 'in_progress', args });
    expect(plain.onUpdate({ toolCallId: 'call_4', status: 'completed' }).ended).toBe(true);
    expect(plain.spawned()).toEqual([]);
  });

  it('tracks subagents, schedules (one-shot vs daemon cron) and workflows with the right QED labels', () => {
    const bg = new AgyBackground();
    bg.onUpdate({ toolCallId: 'sub_1', name: 'invoke_subagent', status: 'in_progress', args: { Prompt: 'Найди все тесты\nи проверь' } });
    expect(backgroundLabel(awaitedWork({ background_tasks: bg.entries() }))).toBe('ждёт субагентов');

    bg.clear();
    bg.onUpdate({ toolCallId: 'tm_1', name: 'schedule', status: 'in_progress', args: { DurationSeconds: 120, Prompt: 'Проверь сборку' } });
    expect(backgroundLabel(awaitedWork({ background_tasks: bg.entries() }))).toBe('ждёт таймер');
    bg.onUpdate({ toolCallId: 'tm_1', status: 'completed' });

    bg.onUpdate({ toolCallId: 'cron_d', name: 'schedule', status: 'in_progress', args: { CronExpression: '*/5 * * * *', IsDaemon: true, Prompt: 'Стоячий крон' } });
    expect(bg.hasAwaited()).toBe(false);
    expect(stopState({ background_tasks: bg.entries() })).toBe('waiting');

    bg.clear();
    bg.onUpdate({ toolCallId: 'wf_1', name: 'run_workflow', status: 'in_progress', args: { Description: 'Прогон по модулям' } });
    expect(backgroundLabel(awaitedWork({ background_tasks: bg.entries() }))).toBe('ждёт субагентов');
  });

  it('ignores non-background tools including pending ask_question and completed replay calls', () => {
    const bg = new AgyBackground();
    expect(bg.onUpdate({ toolCallId: 'ask_1', name: 'ask_question', status: 'pending', kind: 'other' })).toEqual({ tracked: false, ended: false, wasAwaited: false });
    expect(bg.onUpdate({ toolCallId: 'rd_1', name: 'read_file', status: 'in_progress', kind: 'read' })).toEqual({ tracked: false, ended: false, wasAwaited: false });
    expect(bg.onUpdate({ toolCallId: 'old_1', name: 'run_command', status: 'completed', kind: 'execute' })).toEqual({ tracked: true, ended: false, wasAwaited: false });
    expect(bg.size).toBe(0);
    expect(bg.hasAwaited()).toBe(false);
  });

  it('keeps an open question visible without calling while background work runs (T-209/T-132)', () => {
    const bg = new AgyBackground();
    bg.onUpdate({ toolCallId: 'call_bg', name: 'run_command', status: 'in_progress', args: { CommandLine: 'npm test' } });
    const closing = {
      last_assistant_message: 'Тесты идут.\nТебе: закрыть задачу — кнопка «Готово» на карточке или фраза «закрой задачу».',
      background_tasks: bg.entries(),
    };
    expect(stopState(closing)).toBe('background');
    expect(stopAsk(closing)).toBeUndefined();
    const realAsk = { last_assistant_message: 'Тесты идут.\nТебе: выкладывать после прогона?', background_tasks: bg.entries() };
    expect(stopState(realAsk)).toBe('background');
    expect(stopAsk(realAsk)).toBe('Тебе: выкладывать после прогона?');
  });

  it('T-337: cancelling a single step (cancelled/canceled) removes only that entry and preserves live sibling commands', () => {
    const bg = new AgyBackground();
    bg.onUpdate({ toolCallId: 'cmd_1', name: 'run_command', kind: 'execute', status: 'in_progress', args: { CommandLine: 'node job1.js' } });
    bg.onUpdate({ toolCallId: 'cmd_2', name: 'run_command', kind: 'execute', status: 'in_progress', args: { CommandLine: 'node job2.js' } });
    bg.onUpdate({ toolCallId: 'cmd_3', name: 'run_command', kind: 'execute', status: 'in_progress', args: { CommandLine: 'node job3.js' } });
    expect(bg.size).toBe(3);

    expect(bg.onUpdate({ toolCallId: 'cmd_1', name: 'run_command', status: 'cancelled' })).toEqual({ tracked: true, ended: true, wasAwaited: true });
    expect(bg.entries().map((e) => e.id)).toEqual(['cmd_2', 'cmd_3']);
    expect(bg.hasAwaited()).toBe(true);

    expect(bg.onUpdate({ toolCallId: 'cmd_2', name: 'run_command', status: 'canceled' })).toEqual({ tracked: true, ended: true, wasAwaited: true });
    expect(bg.entries().map((e) => e.id)).toEqual(['cmd_3']);
    expect(bg.hasAwaited()).toBe(true);

    expect(bg.onUpdate({ toolCallId: 'cmd_3', name: 'run_command', status: 'completed' })).toEqual({ tracked: true, ended: true, wasAwaited: true });
    expect(bg.entries()).toEqual([]);
    expect(bg.hasAwaited()).toBe(false);
  });
});
