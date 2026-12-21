#!/usr/bin/env node
// Fake `agy` for tests (QED_AGY_BIN): `--version` and `models` (the output of agy 1.4.7: `<name>\t<Display>` per
// line, «Fetching available models...» on stderr). Driven by env:
//   FAKE_AGY_DIR     — a folder: `calls.log` gets `models <USERPROFILE>` per run; `renew` — a run writes `renewed`
//                      there (the test's reader of the Credential Manager then gives a new token)
//   FAKE_AGY_MODELS  — comma-separated names (default: the list of 26.10)
//   FAKE_AGY_FAIL    — 1: `models` fails (exit 1, «Error: not logged in»)
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const dir = process.env.FAKE_AGY_DIR || '';
if (args[0] === '--version') {
  process.stdout.write('1.4.7\n');
  process.exit(0);
}
if (args[0] === 'models') {
  if (dir) fs.appendFileSync(path.join(dir, 'calls.log'), `models ${process.env.USERPROFILE ?? ''}\n`);
  process.stderr.write('Fetching available models...\n');
  if (process.env.FAKE_AGY_FAIL === '1') {
    process.stderr.write('Error: not logged in\n');
    process.exit(1);
  }
  if (dir && fs.existsSync(path.join(dir, 'renew'))) fs.writeFileSync(path.join(dir, 'renewed'), '1');
  const list = (process.env.FAKE_AGY_MODELS || 'gemini-4-argon-medium,gemini-4-argon-high,gemini-3.8-flash-high,claude-opus-5-5-high,gpt-oss-120b-medium').split(',');
  for (const m of list) process.stdout.write(`${m}\t${m.replace(/-/g, ' ')}\n`);
  process.exit(0);
}
process.stderr.write(`fake agy: unknown ${args.join(' ')}\n`);
process.exit(2);
