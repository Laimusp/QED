/** Loopback calls and detached launches used by the update and by a restart without an update. */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DEFAULT_PORT } from '../shared/api.js';
import { PACKAGE_ROOT, selfCommand } from '../shared/self.js';
import { serverLogPath } from '../shared/settings.js';

export function loopback(port: number, method: 'GET' | 'POST', p: string, timeoutMs: number, json?: unknown): Promise<{ status: number; body: unknown } | null> {
  return new Promise((resolve) => {
    const payload = json === undefined ? '' : JSON.stringify(json);
    const headers: Record<string, string | number> = { Host: `127.0.0.1:${port}`, 'Content-Length': Buffer.byteLength(payload) };
    if (payload) headers['Content-Type'] = 'application/json';
    const req = http.request({ host: '127.0.0.1', port, method, path: p, timeout: timeoutMs, headers }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (data += c));
      res.on('end', () => {
        let body: unknown = null;
        try {
          body = JSON.parse(data);
        } catch {
          body = null;
        }
        resolve({ status: res.statusCode ?? 0, body });
      });
      res.on('error', () => resolve(null));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
    req.end(payload);
  });
}

export interface ServerLaunch {
  root: string;
  port: number;
  launcher?: boolean;
  dev?: boolean;
  logFile?: string;
}

/** The next server must be able to attach the holder before we let the current one go. */
export function checkRestartBuild(root: string, dev: boolean, protocol: number, live: boolean): void {
  const built = fs.existsSync(path.join(root, 'dist', 'cli.js'));
  if (!built && !dev) throw new Error('сборка QED не найдена');
  if (!live) return;
  const host = path.join(root, built ? 'dist/server/ptyhost.js' : 'src/server/ptyhost.ts');
  const next = /\bPTY_HOST_PROTOCOL\s*=\s*(\d+)/.exec(fs.readFileSync(host, 'utf8'));
  if (Number(next?.[1]) !== protocol) throw new Error('новая сборка меняет держатель терминалов, живые сессии могут закрыться');
}

/** QED.exe takes over a tray launch; a console launch keeps using the CLI. Neither opens another board window. */
export function launchServer(a: ServerLaunch): string | null {
  const exe = path.join(a.root, 'QED.exe');
  const cli = path.join(a.root, 'dist', 'cli.js');
  const portArgs = ['--port', String(a.port)];
  try {
    const tray = a.launcher !== false && process.platform === 'win32' && fs.existsSync(exe);
    if (!tray && !a.dev && !fs.existsSync(cli)) return `нет ${cli}`;
    const [cmd, ...args] = tray
      ? [exe, '--autostart', ...(a.port === DEFAULT_PORT ? [] : portArgs)]
      : [
          ...(a.dev ? selfCommand() : [process.execPath, cli]),
          'serve',
          ...portArgs,
          '--log',
          a.logFile ?? serverLogPath(),
          ...(a.dev ? ['--dev'] : []),
        ];
    const c = spawn(cmd, args, { cwd: a.root, detached: true, stdio: 'ignore', windowsHide: true });
    c.on('error', () => undefined);
    c.unref();
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

/** A worker lives beyond the server and its launcher: the relay starts it and exits at once, as for the terminal holder. */
const RELAY =
  "const c=require('node:child_process');c.spawn(process.argv[1],JSON.parse(process.argv[2]),{detached:true,stdio:'ignore',windowsHide:true,cwd:require('node:os').homedir()}).unref()";

export function startDetachedWorker(file: URL, args: unknown, failed: (error: Error) => void = () => undefined): void {
  const script = fileURLToPath(file);
  if (!fs.existsSync(script)) throw new Error(`нет ${script}`);
  const loader = script.endsWith('.ts') ? ['--import', pathToFileURL(path.join(PACKAGE_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href] : [];
  const relay = spawn(process.execPath, ['-e', RELAY, process.execPath, JSON.stringify([...loader, script, JSON.stringify(args)])], {
    stdio: 'ignore', windowsHide: true, cwd: os.homedir(),
  });
  relay.once('error', failed);
  relay.unref();
}
