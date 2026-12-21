#!/usr/bin/env node
/**
 * Fake `agy` for the second opinion's tests (T-072). Point env QED_AGY_BIN at this file.
 *   agy --version                                   → "1.4.7"
 *   agy -p <prompt> --mode plan --model M --output-format json --print-timeout Ns
 *     → one JSON line like agy 1.4.7 (`{conversation_id, status, response, …}`); it reads `.qed-review.md` of its cwd
 *       (no file — exit 3). env FAKE_AGY picks the answer:
 *     findings (default); plan-then-answer — a plan the first time, findings the next; plan — always a plan;
 *     denied — an empty response with denied_actions; network — a refused connection, exit 1; hang — never ends;
 *     busy — Google has no capacity for the models of env FAKE_AGY_BUSY (comma list; unset — every model): 9 failed
 *       tries in `--log-file`, then `status: ERROR` with the 503 and AGY_ERROR, exit 0 (agy 1.5.3); the
 *       other models answer with findings;
 *     busy-hang — the same tries up to the 7th, then it waits forever (cut by QED from the log);
 *     print-timeout — 2 failed tries, then agy's print limit with no answer (agy 1.5.3);
 *     agy-error — `status: ERROR` with an error of its own, exit 0;
 *     no-log-flag — an agy without `--log-file`: «flag provided but not defined», exit 2; without the flag — findings.
 * env FAKE_DUMP (a folder): agy-args-<n>.json, agy-env.json, agy-cwd.txt, agy.pid, agy-calls (the call counter).
 */
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const dump = process.env.FAKE_DUMP;
const put = (name, text) => dump && fs.writeFileSync(path.join(dump, name), text, 'utf8');

if (argv[0] === '--version') {
  console.log('1.4.7');
  process.exit(0);
}
if (argv[0] !== '-p') {
  console.error(`fake agy: unknown command ${argv.join(' ')}`);
  process.exit(2);
}
let n = 1;
if (dump) {
  const f = path.join(dump, 'agy-calls');
  n = (fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0) + 1;
  fs.writeFileSync(f, String(n), 'utf8');
}
put(`agy-args-${n}.json`, JSON.stringify(argv));
put('agy-env.json', JSON.stringify(process.env));
put('agy-cwd.txt', process.cwd());
put('agy.pid', String(process.pid));
put(`agy-${n}.pid`, String(process.pid));
if (!fs.existsSync(path.join(process.cwd(), '.qed-review.md'))) {
  console.error('fake agy: no .qed-review.md in the working folder');
  process.exit(3);
}
const mode = process.env.FAKE_AGY ?? 'findings';
const flag = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const model = flag('--model') ?? 'gemini-default';
// agy resolves --log-file against its working folder
const logFile = flag('--log-file') ? path.resolve(process.cwd(), flag('--log-file')) : null;
const logLines = (lines) => logFile && fs.appendFileSync(logFile, lines.map((l) => `${l}\n`).join(''), 'utf8');
const NO_CAPACITY = `UNAVAILABLE (code 503): No capacity available for model ${model} on the server`;
const tries = (n) =>
  logLines([
    `I1110 18:43:19.456823       1 printmode.go:208] Print mode: starting (promptLength=337, model="${model}", conversationID="")`,
    ...Array.from({ length: n }, (_, i) => `I1110 18:53:24.145424     172 run.go:315] Run: attempt ${i + 1} failed (${NO_CAPACITY}), retrying in 4s`),
  ]);
const busyModels = (process.env.FAKE_AGY_BUSY ?? '').split(',').filter(Boolean);
const busy = (mode === 'busy' || mode === 'busy-hang') && (!busyModels.length || busyModels.includes(model));
if (mode === 'no-log-flag' && logFile) {
  console.error('flag provided but not defined: -log-file');
  process.exit(2);
}
const FINDINGS =['**[minor]** src/app.ts:3 — ошибки — исключение проглочено — пробросить — 0.5', '[nit] src/app.ts:1 — интент — имя функции — переименовать — 0.2', '', '**ВЕРДИКТ:** 2 findings (0 blocker / 0 major / 1 minor / 1 nit)'].join('\n');
const PLAN = 'План проверки:\n1. Прочитать .qed-review.md\n2. Открыть изменённые файлы\n3. Составить замечания';
const reply = (response, extra = {}) => console.log(JSON.stringify({ conversation_id: 'fake', status: 'SUCCESS', response, duration_seconds: 1, num_turns: 1, ...extra }));

const agyError = (error, finished, ae) => {
  console.log(JSON.stringify({ conversation_id: 'fake', status: 'ERROR', response: '', error, duration_seconds: 1, num_turns: 1, finished_reason: finished }));
  console.error(`error: ${error}`);
  console.error(`AGY_ERROR: ${JSON.stringify(ae)}`);
};

if (mode === 'hang') setInterval(() => {}, 1000);
else if (busy && mode === 'busy-hang') {
  tries(7);
  setInterval(() => {}, 1000);
} else if (busy) {
  tries(9);
  agyError(`Our servers are experiencing high traffic right now, please try again in a minute. (${NO_CAPACITY})`, 'error', {
    short_error: NO_CAPACITY,
    status: 'UNAVAILABLE',
    error_code: 503,
    code_kind: 'http',
    retryable: true,
  });
} else if (mode === 'print-timeout') {
  tries(2);
  console.error('[agy] print timeout after 23m59s with turn in progress; returning partial output');
  agyError(`API error (attempt 2): ${NO_CAPACITY}`, 'print_timeout', {
    short_error: 'print timeout after 23m59s with the turn still in progress; the response is partial',
    status: 'DEADLINE_EXCEEDED',
    retryable: false,
    reason: 'print_timeout',
  });
} else if (mode === 'agy-error') agyError('project default-cli-project not found', 'error', { short_error: 'project default-cli-project not found', status: 'NOT_FOUND', retryable: false });
else if (mode === 'network') {
  console.error('Error: dial tcp 127.0.0.1:9999: connectex: No connection could be made because the target machine actively refused it. connection refused');
  process.exit(1);
} else if (mode === 'plan') reply(PLAN);
else if (mode === 'plan-then-answer') reply(n === 1 ? PLAN : FINDINGS);
else if (mode === 'denied') {
  reply('', { denied_actions: [{ action: 'command', display_name: 'RunCommand' }] });
  console.error('jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for');
} else reply(FINDINGS);
