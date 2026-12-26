import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { signatureOf } from '../src/server/chat/lines-testkit.js';

const root = fileURLToPath(new URL('../fixtures/', import.meta.url));
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');
const synthetic = /^dddddddd-0000-4000-8000-\d{12}$/;
const uuid = /[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}/gi;
// Empty and «sig» are the existing missing/malformed cases. Accept only the
// exact generated blocks, since a valid kind alone says nothing about the rest.
const signatures = new Set(['', 'sig', signatureOf('thinking'), signatureOf('narration')]);

function fixtureFiles(dir: string): string[] {
  return readdirSync(path.join(root, dir), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)));
}

describe('обезличенные примеры чатов', () => {
  it.each(['chat', 'agy', 'codex'])('%s — в путях и данных только учебные UUID', (dir) => {
    const ids = new Set<string>();
    for (const file of fixtureFiles(dir)) {
      for (const id of (file + '\n' + read(file)).match(uuid) ?? []) ids.add(id);
    }
    expect(ids.size).toBeGreaterThan(0);
    expect([...ids].filter((id) => !synthetic.test(id)).length).toBe(0);
  });

  it.each(['chat', 'agy', 'codex', 'hooks'])('%s — только учебные подписи и номера запросов', (dir) => {
    const files = fixtureFiles(dir).filter((file) => /\.jsonl?$/.test(file));
    expect(files.length).toBeGreaterThan(0);
    const problems: string[] = [];
    for (const file of files) {
      const body = read(file);
      const records = file.endsWith('.jsonl') ? body.trimEnd().split('\n') : [body];
      records.forEach((record, i) => {
        // The reviver visits nested objects and arrays. Never report the value.
        JSON.parse(record, (key, value: unknown) => {
          if (key === 'signature' && (typeof value !== 'string' || !signatures.has(value))) {
            problems.push(`${file}:${i + 1} signature`);
          }
          if (/^request[_-]?id$/i.test(key) && (typeof value !== 'string' || !/^req_demo\d{20}$/.test(value))) {
            problems.push(`${file}:${i + 1} requestId`);
          }
          return value;
        });
      });
    }
    expect(problems).toEqual([]);
  });

  it('пример состояния субагента содержит учебные идентификаторы сессии и запроса', () => {
    const body = JSON.parse(read('hooks/subagent-status.json'));
    expect(body.session_id).toMatch(synthetic);
    expect(body.prompt_id).toMatch(synthetic);
    expect(body.transcript_path).toContain(body.session_id);
    expect(body.scratchpad_dir).toContain(body.session_id);
  });

  it('обработчики Claude ссылаются на сессию из соседнего журнала', () => {
    const names = readdirSync(path.join(root, 'chat/live')).filter((name) => name.endsWith('.hooks.json'));
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      const hooks = JSON.parse(read('chat/live/' + name));
      const log = read('chat/live/' + name.replace(/\.hooks\.json$/, '.jsonl'));
      const sessions = new Set(log.trim().split('\n').map((line) => JSON.parse(line).sessionId).filter(Boolean));
      const requests = hooks.events.filter((e: { kind: string }) => e.kind === 'request');
      expect(requests.length, name).toBeGreaterThan(0);
      for (const { body } of requests) {
        expect(sessions.has(body.session_id), name).toBe(true);
        expect(path.win32.basename(body.transcript_path), name).toBe(body.session_id + '.jsonl');
      }
    }
  });

  it('в Antigravity пометки о прочтении соответствуют именам файлов сообщений', () => {
    const files = readdirSync(path.join(root, 'agy'), { recursive: true });
    const indexes = files.filter((f) => path.basename(f) === 'read.json');
    expect(indexes.length).toBeGreaterThan(0);
    for (const file of indexes) {
      const entries = Object.keys(JSON.parse(read(path.join('agy', file))));
      const siblings = readdirSync(path.join(root, 'agy', path.dirname(file))).filter((f) => f !== 'read.json');
      expect(entries.map((id) => id + '.json').sort()).toEqual(siblings.sort());
    }
  });

  it('оба журнала Codex используют одну учебную папку временных файлов Claude', () => {
    const ids = new Set<string>();
    for (const file of ['codex/rich.jsonl', 'codex/rollout-rich.jsonl']) {
      const paths = [...read(file).matchAll(/([a-f\d-]{36})[\\/]+scratchpad/gi)];
      expect(paths.length, file).toBeGreaterThan(0);
      for (const [, id] of paths) ids.add(id);
    }
    expect(ids.size).toBe(1);
    expect([...ids][0]).toMatch(synthetic);
  });
});
