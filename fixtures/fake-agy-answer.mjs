#!/usr/bin/env node
// Fake `agy` of the print runs (T-253, src/context/agy.ts): point env QED_AGY_BIN at this file.
//   agy -p= --input-format stream-json --output-format stream-json … [--json-schema <f>] [--conversation <id>]
//     → reads one NDJSON line `{"event":"user","message":{"content":…}}` from stdin; prints agy 1.5.14's stream:
//       an `init` event, a `step_update`, then `{"event":"result","result":{status, response, structured_output, …}}`
// env FAKE_AGY_MODE: answer (default) | error (result status ERROR with FAKE_AGY_ERROR, exit 0 — as agy does) |
//   refuse (stderr «error: <FAKE_AGY_ERROR>», exit 1 — a refused --model / --effort) | refuse-effort (refuse while
//   --effort is given, answer without it) | empty (exit 0, no result line) | hang (never ends)
// env FAKE_AGY_ANSWER — the answer's JSON text (`structured_output` and `response`); default `{}`
// env FAKE_AGY_DUMP (a folder): argv.json, stdin.txt, schema.json (the --json-schema file), env.json, cwd.txt; and
//   home.txt — the USERPROFILE of the run (a test checks the folder is gone after it: no conversation left)
// env FAKE_AGY_WRITE «<file>::<text>» — a file the run writes (a record of a resume)
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
if (argv[0] !== '-p=') {
  process.stderr.write(`fake agy: unknown ${argv.join(' ')}\n`);
  process.exit(2);
}
const stdin = fs.readFileSync(0, 'utf8');
const flag = (f) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : undefined);
const conv = flag('--conversation') ?? '11111111-2222-4333-8444-555555555555';
const dump = process.env.FAKE_AGY_DUMP;
// a print run keeps its conversation in its profile: the fake leaves one there too, so a test sees it go
const profile = process.env.USERPROFILE;
if (profile && !flag('--conversation')) {
  const brain = path.join(profile, '.gemini', 'antigravity-cli', 'conversations');
  fs.mkdirSync(brain, { recursive: true });
  fs.writeFileSync(path.join(brain, `${conv}.db`), '');
}
if (dump) {
  fs.mkdirSync(dump, { recursive: true });
  fs.writeFileSync(path.join(dump, 'argv.json'), JSON.stringify(argv));
  fs.writeFileSync(path.join(dump, 'stdin.txt'), stdin, 'utf8');
  fs.writeFileSync(path.join(dump, 'env.json'), JSON.stringify(process.env));
  fs.writeFileSync(path.join(dump, 'cwd.txt'), process.cwd());
  fs.writeFileSync(path.join(dump, 'home.txt'), profile ?? '');
  const schema = flag('--json-schema');
  if (schema) fs.copyFileSync(schema, path.join(dump, 'schema.json'));
  const agent = flag('--agent');
  if (agent && profile) {
    const root = path.join(profile, '.gemini');
    fs.copyFileSync(path.join(root, 'config', 'agents', agent + '.md'), path.join(dump, 'agent.md'));
    fs.copyFileSync(path.join(root, 'config', 'config.json'), path.join(dump, 'config.json'));
    fs.copyFileSync(path.join(root, 'antigravity-cli', 'settings.json'), path.join(dump, 'settings.json'));
  }
}
const write = process.env.FAKE_AGY_WRITE;
if (write) {
  const [file, text] = write.split('::');
  fs.writeFileSync(file, text ?? '', 'utf8');
}
const line = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const mode = process.env.FAKE_AGY_MODE ?? 'answer';
const error = process.env.FAKE_AGY_ERROR ?? 'boom';
const refuse = () => {
  process.stderr.write(`error: ${error}\nAvailable models:\n  Gemini 3.8 Flash (Low)\n`);
  process.exit(1);
};
if (mode === 'hang') setInterval(() => {}, 1000);
else if (mode === 'refuse') refuse();
else if (mode === 'refuse-effort' && argv.includes('--effort')) refuse();
else if (mode === 'empty') process.exit(0);
else {
  line({ event: 'init', conversation_id: conv, init: { model: flag('--model') ?? 'gemini-3.8-flash-low', cwd: process.cwd() } });
  line({ event: 'step_update', step_update: { conversation_id: conv, step_index: 0, state: 'DONE', step_type: 'user_input' } });
  if (mode === 'error') {
    line({ event: 'result', result: { conversation_id: conv, status: 'ERROR', response: '', error, finished_reason: 'error', num_turns: 0 } });
  } else {
    const answer = process.env.FAKE_AGY_ANSWER ?? '{}';
    let structured;
    try {
      structured = JSON.parse(answer);
    } catch {
      structured = undefined;
    }
    line({ event: 'result', result: { conversation_id: conv, status: 'SUCCESS', response: answer, ...(flag('--json-schema') && structured !== undefined ? { structured_output: structured } : {}), num_turns: 1 } });
  }
  process.exit(0);
}
