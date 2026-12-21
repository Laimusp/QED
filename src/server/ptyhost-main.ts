/**
 * The entry of the terminal holder's process (T-173, ptyhost.ts): `node ptyhost-main.js --port <n> [--log <file>]`.
 * Started by the server (ptyclient.ts), never by a person — so not a `qed` command: it must run the very build of the
 * server that starts it, whatever `dist` the global `qed` points at.
 */
import { runPtyHost } from './ptyhost.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const port = Number(arg('--port'));
if (Number.isInteger(port) && port > 0 && port <= 65535) await runPtyHost({ port, log: arg('--log') });
else console.error('держатель терминалов: нужен --port <1–65535>');
// node-pty keeps native handles of the ConPTYs it had (its output worker) after they are gone: the holder, a process
// of its own that nobody waits on, exits once it ended instead of hanging on them
setTimeout(() => process.exit(0), 1_000).unref();
