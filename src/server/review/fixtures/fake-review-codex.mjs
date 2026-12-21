#!/usr/bin/env node
/**
 * Fake `codex` for the second opinion's tests (T-072). Point env QED_CODEX_BIN at this file.
 *   codex --version            → "codex-cli 9.9.9"
 *   codex mcp list --json      → env FAKE_MCP (JSON) or [{"name":"antigravity"},{"name":"opencode"},{"name":"bad name"}]
 *   codex exec … -o <file> … - → reads the task from stdin; env FAKE_CODEX picks what it does:
 *     findings (default) — an answer with findings and ВЕРДИКТ into -o, events on stdout;
 *     noverdict — an answer without ВЕРДИКТ; crash — a network error, exit 1; quota — a usage limit, exit 1;
 *     hang — never ends (a child of its own too: the tree must be killed); touch — writes env FAKE_TOUCH, then answers.
 * env FAKE_DUMP (a folder): codex-args.json, codex-env.json, codex-cwd.txt, codex-stdin.md, codex.pid, codex-child.pid.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const dump = process.env.FAKE_DUMP;
const put = (name, text) => dump && fs.writeFileSync(path.join(dump, name), text, 'utf8');

if (argv[0] === '--version') {
  console.log('codex-cli 9.9.9');
  process.exit(0);
}
if (argv[0] === 'mcp' && argv[1] === 'list') {
  console.log(process.env.FAKE_MCP ?? JSON.stringify([{ name: 'antigravity' }, { name: 'opencode' }, { name: 'bad name' }]));
  process.exit(0);
}
if (argv[0] !== 'exec') {
  console.error(`fake codex: unknown command ${argv.join(' ')}`);
  process.exit(2);
}

const stdin = fs.readFileSync(0, 'utf8');
put('codex-args.json', JSON.stringify(argv));
put('codex-env.json', JSON.stringify(process.env));
put('codex-cwd.txt', process.cwd());
put('codex-stdin.md', stdin);
put('codex.pid', String(process.pid));
const out = argv[argv.indexOf('-o') + 1];
const mode = process.env.FAKE_CODEX ?? 'findings';
const event = (e) => console.log(JSON.stringify(e));
event({ type: 'thread.started', thread_id: 'fake' });
event({ type: 'turn.started' });

const FINDINGS = [
  '[blocker] src/app.ts:2 — логика — сложение вместо вычитания → неверный итог — заменить знак — 0.9',
  '[major] src/app.ts:1 — данные — нет проверки входа → падение на null — проверить вход — 0.6',
  '- [minor] src/app.ts:3 — ошибки — исключение проглочено — пробросить — 0.4',
  '',
  '## ВНЕ SCOPE',
  '[major] src/old.ts:9 — логика — старый баг не из этой задачи — отдельной задачей — 0.5',
  '',
  'ВЕРДИКТ: 3 findings (1 blocker / 1 major / 1 minor / 0 nit)',
].join('\n');

if (mode === 'crash') {
  event({ type: 'error', message: 'stream disconnected before completion: error sending request for url' });
  console.error('Error: stream disconnected before completion: error sending request for url (https://chatgpt.com/backend-api/codex/responses)');
  process.exit(1);
}
if (mode === 'quota') {
  event({ type: 'turn.failed', error: { message: "You've hit your usage limit. Try again in 3 hours." } });
  process.exit(1);
}
if (mode === 'hang') {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  put('codex-child.pid', String(child.pid));
  setInterval(() => {}, 1000);
} else {
  if (mode === 'touch' && process.env.FAKE_TOUCH) fs.writeFileSync(process.env.FAKE_TOUCH, 'codex was here\n', 'utf8');
  const text = mode === 'noverdict' ? 'Посмотрел правки: всё выглядит разумно, но тесты стоит дописать.' : FINDINGS;
  fs.writeFileSync(out, `${text}\n`, 'utf8');
  event({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text } });
  event({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });
  process.exit(0);
}
