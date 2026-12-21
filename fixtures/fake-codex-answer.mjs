#!/usr/bin/env node
// Fake `codex` of the one-answer runs (T-243, src/context/codex.ts): point env QED_CODEX_BIN at this file.
//   codex exec … --output-schema <f> -o <out> -   → reads the prompt from stdin; writes FAKE_CODEX_ANSWER into <out>
//   codex exec resume … <thread> -                → reads the prompt from stdin
// env FAKE_CODEX_MODE: answer (default) | fail (stderr «ERROR: <FAKE_CODEX_ERROR>» twice, exit 1) | empty (exit 0, no
//   answer) | hang (never ends)
// env FAKE_CODEX_DUMP (a folder): argv.json, stdin.txt, schema.json (the --output-schema file), env.json, cwd.txt —
//   one set per run, the last one wins; FAKE_CODEX_WRITE «<file>::<text>» — a file the run writes (a record of a resume)
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
if (argv[0] !== 'exec') {
  process.stderr.write(`fake codex: unknown ${argv.join(' ')}\n`);
  process.exit(2);
}
const stdin = fs.readFileSync(0, 'utf8');
const flag = (f) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : undefined);
const dump = process.env.FAKE_CODEX_DUMP;
if (dump) {
  fs.mkdirSync(dump, { recursive: true });
  fs.writeFileSync(path.join(dump, 'argv.json'), JSON.stringify(argv));
  fs.writeFileSync(path.join(dump, 'stdin.txt'), stdin, 'utf8');
  fs.writeFileSync(path.join(dump, 'env.json'), JSON.stringify(process.env));
  fs.writeFileSync(path.join(dump, 'cwd.txt'), process.cwd());
  const schema = flag('--output-schema');
  if (schema) fs.copyFileSync(schema, path.join(dump, 'schema.json'));
  const instr = argv.find((a) => a.startsWith('model_instructions_file='));
  if (instr) fs.copyFileSync(instr.slice('model_instructions_file='.length), path.join(dump, 'instructions.md'));
}
const write = process.env.FAKE_CODEX_WRITE;
if (write) {
  const [file, text] = write.split('::');
  fs.writeFileSync(file, text ?? '', 'utf8');
}
const mode = process.env.FAKE_CODEX_MODE ?? 'answer';
if (mode === 'hang') setInterval(() => {}, 1000);
else if (mode === 'fail') {
  const e = process.env.FAKE_CODEX_ERROR ?? 'boom';
  process.stderr.write(`OpenAI Codex v9.9.9\n--------\nERROR: ${e}\nERROR: ${e}\n`);
  process.exit(1);
} else {
  const out = flag('-o');
  if (mode === 'answer' && out) fs.writeFileSync(out, process.env.FAKE_CODEX_ANSWER ?? '{}', 'utf8');
  process.exit(0);
}
