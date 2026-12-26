import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ValidationFailure } from '../cli.js';
import { addTask, isolateHome, makeRepo, writeFile } from '../core/testkit.js';
import { commit, worktreeAdd } from '../shared/git.js';
import { setTaskStatus } from '../shared/store.js';
import { reviewCommand } from './review-cli.js';

let restore: () => void;
beforeAll(() => {
  restore = isolateHome();
});
afterAll(() => restore());

describe('reviewCommand CLI (T-395)', () => {
  let server: http.Server | null = null;
  afterEach(async () => {
    vi.restoreAllMocks();
    if (server) {
      await new Promise<void>((r) => server!.close(() => r()));
      server = null;
    }
  });

  it('--brief writes the blind review brief to --out without needing the board server', async () => {
    const main = makeRepo();
    writeFile(main, 'src/app.ts', 'export const a = 1;\n');
    commit(main, 'base');
    const id = addTask(main, 'Проверить CLI ревью').id;
    commit(main, 'card');
    setTaskStatus(main, id, 'doing');
    const wt = path.join(main, '.qed', 'wt', id);
    worktreeAdd(main, wt, `qed/${id}`);
    writeFile(wt, 'src/app.ts', 'export const a = 99;\n');

    const outFile = path.join(main, 'brief.md');
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((m) => logs.push(String(m)));

    await reviewCommand(id, { repo: main, brief: true, out: outFile, json: true });
    const parsed = JSON.parse(logs[0]);
    expect(parsed).toMatchObject({ ok: true, task: id, kind: 'task', out: outFile });
    const text = fs.readFileSync(outFile, 'utf8');
    expect(text).toContain('export const a = 99;');
    expect(text).toContain('только чтение');
  });

  it('rejects bad task id and unknown --agents before making any HTTP call', async () => {
    const main = makeRepo();
    await expect(reviewCommand('bad', { repo: main })).rejects.toBeInstanceOf(ValidationFailure);
    await expect(reviewCommand('T-001', { repo: main, port: '1', agents: 'codex,gpt' })).rejects.toBeInstanceOf(ValidationFailure);
  });

  it('dispatches POST (start/queue with --agents) and DELETE (--stop) to the board server', async () => {
    const main = makeRepo();
    const calls: Array<{ method: string; url: string; body: unknown }> = [];
    let nextRes: { status: number; body: unknown } = { status: 202, body: { state: 'queued', agents: ['codex', 'claude'] } };

    server = http.createServer((req, res) => {
      let data = '';
      req.on('data', (d) => (data += d));
      req.on('end', () => {
        calls.push({ method: req.method ?? '', url: req.url ?? '', body: data ? JSON.parse(data) : null });
        res.writeHead(nextRes.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(nextRes.body));
      });
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
    const port = String((server.address() as AddressInfo).port);

    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((m) => logs.push(String(m)));

    await reviewCommand('T-007', { repo: main, port, agents: 'codex, claude' });
    expect(calls[0]).toEqual({
      method: 'POST',
      url: '/api/tasks/T-007/review',
      body: { repo: main, agents: ['codex', 'claude'] },
    });
    expect(logs[0]).toContain('поставлено в очередь');
    expect(logs[0]).toContain('Codex, Claude');

    nextRes = { status: 200, body: { ok: true } };
    await reviewCommand('T-007', { repo: main, port, stop: true });
    expect(calls[1]).toEqual({ method: 'DELETE', url: '/api/tasks/T-007/review', body: null });
    expect(logs[1]).toContain('остановлено');
  });
});
