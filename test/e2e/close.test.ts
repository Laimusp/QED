import { expect, it, vi } from 'vitest';
import { ValidationFailure } from '../../src/cli.js';
import { closeRequest, readClose } from '../../src/core/close-request.js';
import { start } from '../../src/core/fsm.js';
import { addTask, isolateHome, makeRepo, runCli } from '../../src/core/testkit.js';
import { listTasks, readTask } from '../../src/shared/store.js';
import { MergeQueue, type MergeQueueHost } from '../../src/server/mergequeue.js';

it('the board persists a press before contacting a session and retries that request after restart', async () => {
  const restore = isolateHome();
  let clock = Date.now();
  const time = vi.spyOn(Date, 'now').mockImplementation(() => clock);
  try {
    const root = makeRepo();
    const id = addTask(root, 'Сохранение').id;
    start(root, id);
    let session: string | null = null;
    const prompts: string[] = [];
    const host: MergeQueueHost = {
      runner: { async run(args) {
        const cmd = await runCli(args);
        return { code: cmd.error ? cmd.error instanceof ValidationFailure ? 1 : 2 : 0, stdout: cmd.stdout, stderr: cmd.stderr };
      } },
      projects: () => [root], tasks: () => listTasks(root), task: (_, task) => readTask(root, task),
      taskCwd: () => root, merging: (_, _ids, fn) => fn(),
      liveSession: () => session, hasSession: () => !!session,
      async openSession(_root, task, prompt) {
        expect(readClose(root, task)?.delivery?.token).toBeTruthy();
        prompts.push(prompt);
        if (prompts.length === 1) throw Error('сессия временно недоступна');
        session = 'session-2';
        return { status: 201, session: { session_id: session } };
      },
      type: async (_, prompt) => { prompts.push(prompt); },
      projectRef: (_, ref) => ref, toast() {}, log() {}, broadcastTask() {}, release: async () => {},
    };
    const first = new MergeQueue(host);
    expect(await first.requestClose(root, id, ['--skip-release'])).toContain('жду сессию');
    const gen = readClose(root, id)!.generation;
    first.stop();
    const again = new MergeQueue(host);
    await again.requestClose(root, id);
    await again.tick();
    expect(prompts).toHaveLength(1);
    clock += 6_000;
    await again.tick();
    expect(prompts).toHaveLength(2);
    expect(prompts.every((p) => p.startsWith('/qed-done ' + id + ' --request-token '))).toBe(true);
    expect(prompts[0]).not.toBe(prompts[1]);
    await again.requestClose(root, id);
    await new MergeQueue(host).tick();
    expect(prompts).toHaveLength(2);
    expect(readClose(root, id)).toMatchObject({ generation: gen, release: 'skip' });
    const stale = prompts[0].split(' ').at(-1);
    expect(closeRequest(root, id, { begin: true, requestToken: stale }).action).toBe('idle');
    expect(closeRequest(root, id, { begin: true, requestToken: prompts[1].split(' ').at(-1), session: session! }).action).toBe('session');
    expect(readTask(root, id).status).toBe('doing');
    again.stop();
  } finally { time.mockRestore(); restore(); }
});
