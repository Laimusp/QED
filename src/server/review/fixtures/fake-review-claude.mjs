#!/usr/bin/env node
/**
 * Fake `claude` for the second opinion's tests (T-241). Point env QED_CLAUDE_BIN at this file.
 *   claude --version                 → "2.1.316 (Claude Code)"
 *   claude -p --output-format json … → reads the task from stdin; env FAKE_CLAUDE picks what it does:
 *     findings (default) — a result JSON with findings and ВЕРДИКТ; login — `is_error` with the login error, exit 1;
 *     empty — a result with no text; hang — never ends.
 * env FAKE_DUMP (a folder): claude-args.json, claude-env.json, claude-cwd.txt, claude-stdin.md.
 */
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const dump = process.env.FAKE_DUMP;
const put = (name, text) => dump && fs.writeFileSync(path.join(dump, name), text, 'utf8');

if (argv[0] === '--version') {
  console.log('2.1.316 (Claude Code)');
  process.exit(0);
}
if (!argv.includes('-p')) {
  console.error(`fake claude: unknown command ${argv.join(' ')}`);
  process.exit(2);
}

const stdin = fs.readFileSync(0, 'utf8');
put('claude-args.json', JSON.stringify(argv));
put('claude-env.json', JSON.stringify(process.env));
put('claude-cwd.txt', process.cwd());
put('claude-stdin.md', stdin);
const mode = process.env.FAKE_CLAUDE ?? 'findings';

const FINDINGS = [
  '[major] src/app.ts:1 — данные — нет проверки входа → падение на null — проверить вход — 0.7',
  '[nit] src/app.ts:3 — стиль — лишняя пустая строка — убрать — 0.3',
  '',
  'ВЕРДИКТ: 2 findings (0 blocker / 1 major / 0 minor / 1 nit)',
].join('\n');

const result = (o) => console.log(JSON.stringify({ type: 'result', session_id: 'fa7e0000-0000-4000-8000-000000000002', num_turns: 3, duration_ms: 900, ...o }));

if (mode === 'hang') setInterval(() => {}, 1000);
else if (mode === 'login') {
  result({ subtype: 'success', is_error: true, result: 'Invalid API key · Please run /login' });
  process.exit(1);
} else {
  result({ subtype: 'success', is_error: false, result: mode === 'empty' ? '' : FINDINGS });
  process.exit(0);
}
