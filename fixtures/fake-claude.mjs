#!/usr/bin/env node
/**
 * Fake `claude` binary for offline tests. Point env QED_CLAUDE_BIN at this file;
 * callers must run `.mjs`/`.js` bins via process.execPath (node), real `claude` via shell.
 *
 * Emulates:
 *   claude --version                              → "2.1.306 (Claude Code)"
 *   claude -p --output-format json [--json-schema S] [--resume ID] [--model M]   (the prompt on stdin, as QED sends it)
 *       → JSON like the real headless result; `structured_output` = contents of
 *         env QED_FAKE_OUTPUT (path to a JSON file) or fixtures/link-response.json.
 *       env QED_FAKE_FAIL=1 → exit 1 with error JSON; QED_FAKE_SLEEP_MS=N → delay.
 *   claude -p --input-format stream-json --output-format stream-json …   (how the server reads the model list and
 *   the slash commands of a folder)
 *       → answers the `initialize` control request with `models` = env QED_FAKE_MODELS (path to a JSON list) or
 *         fixtures/models-response.json (the real answer of 2.1.309) and `commands` = env QED_FAKE_COMMANDS or
 *         fixtures/commands-response.json (rows of the real answer of 2.1.312); exits on EOF of stdin.
 *       env QED_FAKE_MODELS_MODE: hang → never answers; exit → exits 1 at once; nomodels → answers without `models`;
 *       nocommands → without `commands`; error → answers with a control error.
 *   claude --resume ID --rewind-files MSG   (the files back to before the person's message, T-212)
 *       → «Files rewound to state at message MSG», exit 0; without CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING — refused
 *         as 2.1.319 refuses; env QED_FAKE_REWIND_FILES=none → «No file checkpoint found for this message.», exit 1;
 *         env QED_FAKE_REWIND_JOURNAL (the journal) → MSG not a user line after its last compaction — refused as 2.1.319 does.
 * Records every invocation (argv + stdin) to env QED_FAKE_LOG if set (JSON lines; stream-json: argv only).
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);

if (argv.includes('--input-format') && argv[argv.indexOf('--input-format') + 1] === 'stream-json') {
  await streamJson();
  process.exit(0);
}

/** The stream-json side of Claude Code, as far as the server uses it: `initialize` → the model list. */
async function streamJson() {
  if (process.env.QED_FAKE_LOG) fs.appendFileSync(process.env.QED_FAKE_LOG, JSON.stringify({ argv, stdin: '', cwd: process.cwd(), env: pickEnv() }) + '\n');
  const mode = process.env.QED_FAKE_MODELS_MODE || '';
  if (mode === 'exit') {
    process.stderr.write('fake claude: stream-json is not supported\n');
    process.exit(1);
  }
  const models = JSON.parse(fs.readFileSync(process.env.QED_FAKE_MODELS || path.join(here, 'models-response.json'), 'utf8'));
  const commands = JSON.parse(fs.readFileSync(process.env.QED_FAKE_COMMANDS || path.join(here, 'commands-response.json'), 'utf8'));
  for await (const line of readline.createInterface({ input: process.stdin })) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.type !== 'control_request' || msg.request?.subtype !== 'initialize' || mode === 'hang') continue;
    const response =
      mode === 'error'
        ? { subtype: 'error', request_id: msg.request_id, error: 'fake refusal' }
        : {
            subtype: 'success',
            request_id: msg.request_id,
            response: { ...(mode === 'nocommands' ? {} : { commands }), output_style: 'default', ...(mode === 'nomodels' ? {} : { models }), pid: process.pid },
          };
    process.stdout.write(JSON.stringify({ type: 'control_response', response }) + '\n');
  }
}

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

const stdin = process.stdin.isTTY ? '' : readStdin();
if (process.env.QED_FAKE_LOG) {
  fs.appendFileSync(process.env.QED_FAKE_LOG, JSON.stringify({ argv, stdin, cwd: process.cwd(), env: pickEnv() }) + '\n');
}

if (argv.includes('--version')) {
  process.stdout.write('2.1.306 (Claude Code)\n');
  process.exit(0);
}

// claude --resume ID --rewind-files MSG (T-212): the files back to their state before the person's message, then exit —
// as 2.1.319 says it; without the SDK's switch of checkpoints it refuses, as the real one does
if (argv.includes('--rewind-files')) {
  const msg = argv[argv.indexOf('--rewind-files') + 1];
  if (!process.env.CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING) {
    process.stderr.write('Error: File rewinding is not enabled.\n');
    process.exit(1);
  }
  if (process.env.QED_FAKE_REWIND_FILES === 'none') {
    process.stderr.write('Error: No file checkpoint found for this message.\n');
    process.exit(1);
  }
  // env QED_FAKE_REWIND_JOURNAL (the journal's path): the message must be a user line after its last compaction — the
  // real one reads a journal from there on and refuses any other
  if (process.env.QED_FAKE_REWIND_JOURNAL) {
    const rows = fs.readFileSync(process.env.QED_FAKE_REWIND_JOURNAL, 'utf8').split('\n').filter(Boolean).flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return [];
      }
    });
    const from = rows.findLastIndex((o) => o.type === 'system' && o.subtype === 'compact_boundary');
    if (!rows.slice(from + 1).some((o) => o.type === 'user' && o.uuid === msg)) {
      process.stderr.write(`Error: --rewind-files requires a user message UUID, but ${msg} is not a user message in this session\n`);
      process.exit(1);
    }
  }
  process.stdout.write(`Files rewound to state at message ${msg}\n`);
  process.exit(0);
}

const sleep = Number(process.env.QED_FAKE_SLEEP_MS || 0);
await new Promise((r) => setTimeout(r, sleep));

if (process.env.QED_FAKE_FAIL === '1') {
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'fake failure', session_id: sid() }) + '\n');
  process.exit(1);
}

const outFile = process.env.QED_FAKE_OUTPUT || path.join(here, 'link-response.json');
const structured = JSON.parse(fs.readFileSync(outFile, 'utf8'));
const wantsSchema = argv.includes('--json-schema');
const resumeIdx = argv.indexOf('--resume');
const result = {
  type: 'result',
  subtype: 'success',
  is_error: false,
  duration_ms: 1234,
  num_turns: 1,
  result: wantsSchema ? JSON.stringify(structured) : 'fake claude: done',
  session_id: resumeIdx >= 0 ? argv[resumeIdx + 1] : sid(),
  total_cost_usd: 0,
  usage: { input_tokens: 10, output_tokens: 10 },
  ...(wantsSchema ? { structured_output: structured } : {}),
};
process.stdout.write(JSON.stringify(result) + '\n');

function sid() {
  return 'fa7e0000-0000-4000-8000-000000000001';
}
function pickEnv() {
  const o = {};
  for (const k of Object.keys(process.env)) if (k.startsWith('QED_') || k.startsWith('CLAUDE_') || k.startsWith('ANTHROPIC_') || k === 'HTTPS_PROXY') o[k] = process.env[k];
  return o;
}
