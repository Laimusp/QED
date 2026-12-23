import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatAgent } from '../shared/api.js';
import { SubagentStore, type PersistedSubagent } from './subagent-store.js';

const dirs: string[] = [];
const tempDir = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-subagent-store-'));
  dirs.push(d);
  return d;
};

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const makeAgent = (id: string, patch: Partial<ChatAgent> = {}): ChatAgent => ({
  id,
  session_id: id,
  program: 'codex',
  model: 'gpt-5.3-codex',
  tool_use: '',
  description: 'Проверить API',
  type: '',
  state: 'running',
  started: '2026-12-07T05:00:00.000Z',
  background: false,
  steps: 2,
  ...patch,
});

describe('SubagentStore (T-306)', () => {
  it('evicts old finished plaques before active children when the history is full', () => {
    const dir = tempDir();
    const settings = path.join(dir, 'settings.json');
    const rec = (agent: ChatAgent) => ({ parent: 'root', cwd: dir, updated: agent.started, agent });
    const children = [
      rec(makeAgent('busy')),
      { ...rec(makeAgent('asking', { state: 'needs_input' })), read_only: true },
      ...Array.from({ length: 198 }, (_, i) => rec(makeAgent('old-' + i, { state: 'done' }))),
    ];
    fs.mkdirSync(path.join(dir, 'subagents'));
    fs.writeFileSync(path.join(dir, 'subagents', 'root.json'), JSON.stringify({ v: 1, parent: 'root', children }));
    new SubagentStore(settings).upsert(rec(makeAgent('new')));
    const store = new SubagentStore(settings);
    expect(store.listForParent('root')).toHaveLength(200);
    expect(store.getChild('busy')?.agent.state).toBe('running');
    expect(store.getChild('asking')?.read_only).toBe(true);
    expect(store.getChild('old-0')).toBeNull();
  });

  it('persists parent -> child metadata across store instances, patches tool_use, preserves thread/session ids, and falls back when index.json is missing', () => {
    const dir = tempDir();
    const settingsFile = path.join(dir, 'settings.json');
    const parentId = '11111111-1111-4111-8111-111111111111';
    const childId = '22222222-2222-4222-8222-222222222222';

    const store1 = new SubagentStore(settingsFile);
    const rec: PersistedSubagent = {
      parent: parentId,
      agent: makeAgent(childId),
      cwd: 'C:\\repo',
      codex_thread: 'thr-abc',
      codex_model: 'gpt-5.3-codex',
      updated: '2026-12-07T05:00:01.000Z',
    };
    store1.upsert(rec);
    store1.patchToolUse(parentId, childId, 'toolu_abc');

    // Subsequent upsert without tool_use or codex_thread must preserve previously saved ones
    store1.upsert({
      parent: parentId,
      agent: makeAgent(childId, { state: 'done', ended: '2026-12-07T05:01:00.000Z', result: 'Чисто.' }),
      cwd: 'C:\\repo',
      updated: '2026-12-07T05:01:00.000Z',
    });

    // Fresh instance simulates server restart
    const store2 = new SubagentStore(settingsFile);
    expect(store2.listForParent(parentId)).toEqual([
      expect.objectContaining({
        parent: parentId,
        codex_thread: 'thr-abc',
        agent: expect.objectContaining({ id: childId, tool_use: 'toolu_abc', state: 'done', result: 'Чисто.' }),
      }),
    ]);
    expect(store2.getChild(childId)).toMatchObject({ parent: parentId, codex_thread: 'thr-abc' });

    // Remove index.json and verify fallback scan recovers and rebuilds index
    const indexPath = path.join(dir, 'subagents', 'index.json');
    fs.rmSync(indexPath, { force: true });
    const store3 = new SubagentStore(settingsFile);
    expect(store3.getChild(childId)).toMatchObject({ parent: parentId, agent: expect.objectContaining({ tool_use: 'toolu_abc' }) });
    expect(fs.existsSync(indexPath)).toBe(true);

    // T-307: multiple tool_uses (e.g. initial call + resumed call) persist cleanly across restarts
    store3.patchToolUse(parentId, childId, 'toolu_resume_2');
    const store4 = new SubagentStore(settingsFile);
    expect(store4.getChild(childId)).toMatchObject({
      parent: parentId,
      tool_uses: ['toolu_abc', 'toolu_resume_2'],
      agent: expect.objectContaining({ tool_use: 'toolu_abc' }),
    });

    // T-313: read_only persists across restarts and clears when updated to false
    store4.upsert({ ...rec, read_only: true });
    expect(new SubagentStore(settingsFile).getChild(childId)?.read_only).toBe(true);
    store4.upsert({ ...rec, read_only: false });
    expect(new SubagentStore(settingsFile).getChild(childId)?.read_only).toBeUndefined();

    // Unsafe IDs are ignored safely without path traversal
    store4.upsert({ ...rec, parent: '../escape' });
    expect(store4.getChild('../escape')).toBeNull();
  });
});
