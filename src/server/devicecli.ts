/**
 * `qed device list|put|run|check` (T-314, the skill qed-device): files and commands on the person's Mac or Windows
 * computer through its mini-agent (remote/agent.ts) — over the board's own way to its devices, no VPN, no cloud.
 *
 * - `here` (the default of `--to` / `--on`): the device the session's last message came from — the board knows it
 *   (`noteOrigin` of the server: the terminal or the chat of that device). From this PC — refused: do it here yourself.
 * - A device by its name (whole or a unique part), its id, or its system: `mac` / `мак`, `win` / `windows`.
 * - The command waits for the end: the agent places the files or runs the command and answers. A refusal on the device
 *   («Отклонить», no answer in 60 s) and an agent not connected — exit 1 with what to do; the device could not do it — 2.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  AGENT_RUN_DEFAULT_S,
  AGENT_RUN_MAX_S,
  ROUTES,
  type DeviceAgentsResponse,
  type DeviceInfo,
  type DeviceJobFile,
  type DeviceJobRequest,
  type DeviceJobStatus,
  type ErrorResponse,
} from '../shared/api.js';
import { BOARD_ONLY, DEVICE_PERMISSION_LABEL } from '../shared/remote-labels.js';
import { DEVICE_JOB_KIND_LABEL, agentOsLabel, plural } from '../shared/labels.js';
import { ValidationFailure } from '../cli.js';
import { api, failFrom, serverPort } from './client.js';

/** The words for «the device the message came from». */
const HERE_WORDS = new Set(['here', 'сюда', 'тут', 'здесь', 'этот', 'это']);
/** One `put` sends at most this many files (the server's own limit). */
const PUT_FILES_MAX = 5_000;
/** A GET of a job's state waits on the server up to 20 s: the request — a bit more. */
const JOB_POLL_TIMEOUT_MS = 40_000;

interface Common {
  port?: string | number;
  json?: boolean;
}

function session(): string | undefined {
  const s = process.env.QED_SESSION?.trim() || process.env.CLAUDE_CODE_SESSION_ID?.trim();
  return s || undefined;
}

async function agents(port: number): Promise<DeviceAgentsResponse> {
  const s = session();
  const r = await api<DeviceAgentsResponse | ErrorResponse>(port, 'GET', `${ROUTES.deviceAgents}${s ? `?session=${encodeURIComponent(s)}` : ''}`);
  if (r.status === 404) throw new ValidationFailure(['сервер QED старше этой команды → перезапусти сервер QED (значок у часов → «Перезапустить сервер»)']);
  if (r.status !== 200) failFrom(r.status, r.body);
  return r.body as DeviceAgentsResponse;
}

/** «MacBook — macOS, мини-агент на связи» */
export function deviceLine(d: DeviceInfo, here: string | null): string {
  const a = d.agent;
  const state = !a ? 'мини-агента нет' : a.online ? 'мини-агент на связи' : 'мини-агент не в сети';
  const what = [a?.os ? agentOsLabel(a.os) : '', state].filter(Boolean).join(', ');
  const permissions = d.permissions ?? BOARD_ONLY;
  const rights = (['board', 'files', 'commands', 'settings'] as const).filter((k) => permissions[k]).map((k) => DEVICE_PERMISSION_LABEL[k].toLowerCase());
  return `«${d.name}» — ${what}${d.id === here ? ' (сообщение пришло отсюда)' : ''} · ${rights.join(', ') || 'нет разрешений'}`;
}

/**
 * The device `name` names: `here` and its words → 'here' (the server resolves it); an id; a name whole or a unique
 * part; a system. A string — the id; refused with the list when none or several fit.
 */
export function pickDevice(devices: readonly DeviceInfo[], name: string | undefined): string {
  const n = (name ?? 'here').trim();
  if (!n || HERE_WORDS.has(n.toLowerCase())) return 'here';
  const low = n.toLowerCase();
  const byId = devices.find((d) => d.id === n);
  if (byId) return byId.id;
  const exact = devices.filter((d) => d.name.toLowerCase() === low);
  if (exact.length === 1) return exact[0].id;
  const os = /^(mac|macos|мак|макбук|macbook)$/.test(low) ? 'macos' : /^(win|windows|винда|виндовс)$/.test(low) ? 'windows' : null;
  const fit = os
    ? // the system its agent told wins over the name («Ноутбук Максима» with Windows is no Mac)
      devices.filter((d) => (d.agent?.os ? d.agent.os === os : os === 'macos' ? /mac|мак/i.test(d.name) : /win|винд/i.test(d.name)))
    : devices.filter((d) => d.name.toLowerCase().includes(low));
  if (fit.length === 1) return fit[0].id;
  // one computer paired by two browsers: files go only where the agent is
  const withAgent = fit.filter((d) => d.agent);
  if (withAgent.length === 1) return withAgent[0].id;
  const list = devices.length ? devices.map((d) => deviceLine(d, null)).join('; ') : 'привязанных устройств нет';
  if (!fit.length) throw new ValidationFailure([`устройства «${n}» нет → назови одно из: ${list}`]);
  // the same names: the number tells them apart (`--to <номер>`)
  const named = fit.map((d) => (fit.filter((x) => x.name === d.name).length > 1 ? `«${d.name}» (номер ${d.id})` : `«${d.name}»`));
  throw new ValidationFailure([`под «${n}» подходит ${fit.length} ${plural(fit.length, ['устройство', 'устройства', 'устройств'])} → назови точнее: ${named.join(', ')}`]);
}

/**
 * The files of `paths` on this PC: a file — by its name; a folder — with its files under its own name. A link inside a
 * folder is followed only within that folder (one out of it — `~/.aws` — is skipped and named in `skipped`); a link back
 * up its own branch is walked no more.
 */
export function collectFiles(paths: readonly string[], cwd = process.cwd(), skipped: string[] = []): DeviceJobFile[] {
  const out: DeviceJobFile[] = [];
  const add = (src: string, dest: string) => {
    if (out.length >= PUT_FILES_MAX) throw new ValidationFailure([`файлов больше ${PUT_FILES_MAX} → сложи их в архив и передай его`]);
    out.push({ src, dest });
  };
  const inside = (real: string, root: string) => real === root || real.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
  const walk = (dir: string, rel: string, root: string, up: ReadonlySet<string>) => {
    let real: string;
    try {
      real = fs.realpathSync(dir);
    } catch {
      return;
    }
    if (up.has(real)) return;
    const branch = new Set(up).add(real);
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      const r = `${rel}/${e.name}`;
      let st: fs.Stats | fs.Dirent | null = e;
      if (e.isSymbolicLink()) {
        // a link — what it points at, if that is in the folder given (a dangling one is skipped quietly)
        let to: string;
        try {
          to = fs.realpathSync(full);
        } catch {
          continue;
        }
        if (!inside(to, root)) {
          skipped.push(r);
          continue;
        }
        st = statOrNull(full);
      }
      if (!st) continue;
      if (st.isDirectory()) walk(full, r, root, branch);
      else if (st.isFile()) add(full, r);
    }
  };
  for (const raw of paths) {
    const src = path.resolve(cwd, raw);
    let st: fs.Stats;
    try {
      st = fs.statSync(src);
    } catch {
      throw new ValidationFailure([`нет такого файла или папки: ${raw}`]);
    }
    const name = path.basename(src);
    if (!name) throw new ValidationFailure([`это корень диска: ${raw} → передай папку внутри него`]);
    if (st.isDirectory()) walk(src, name, fs.realpathSync(src), new Set());
    else if (st.isFile()) add(src, name);
    else throw new ValidationFailure([`это не файл и не папка: ${raw}`]);
  }
  if (!out.length) throw new ValidationFailure(['в папках нет файлов — передавать нечего']);
  return out;
}

function statOrNull(p: string): fs.Stats | null {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

/** Sends the job and waits for its end; the window on the device is told on stderr once. */
async function runJob(port: number, req: DeviceJobRequest, quiet: boolean): Promise<DeviceJobStatus> {
  const r = await api<DeviceJobStatus | ErrorResponse>(port, 'POST', ROUTES.deviceJobs, req);
  if (r.status !== 200) failFrom(r.status, r.body);
  let st = r.body as DeviceJobStatus;
  if (st.confirm && !quiet) process.stderr.write(`на «${st.device.name}» открылось окно подтверждения → нажми там «Разрешить» (ждёт 60 с)\n`);
  while (st.state !== 'done' && st.state !== 'failed') {
    const g = await api<DeviceJobStatus | ErrorResponse>(port, 'GET', `${ROUTES.deviceJobs}/${encodeURIComponent(st.id)}?wait=1`, undefined, JOB_POLL_TIMEOUT_MS);
    if (g.status !== 200) failFrom(g.status, g.body);
    st = g.body as DeviceJobStatus;
  }
  return st;
}

/** A job that did not succeed: a refusal on the device — exit 1, anything else — 2. */
function failed(st: DeviceJobStatus): never {
  const what = DEVICE_JOB_KIND_LABEL[st.kind];
  if (st.refused) throw new ValidationFailure([`на «${st.device.name}» ${what} отклонена: ${st.error ?? 'отклонено на устройстве'} → спроси человека, повторять ли`]);
  throw new Error(`на «${st.device.name}» ${what} не вышла: ${st.error ?? 'причина неизвестна'}`);
}

export async function deviceList(o: Common = {}): Promise<DeviceAgentsResponse> {
  const r = await agents(serverPort(o.port));
  if (o.json) console.log(JSON.stringify(r));
  else if (!r.devices.length) console.log('привязанных устройств нет → привяжи устройство: на ПК Настройки → Устройства');
  else for (const d of r.devices) console.log(deviceLine(d, r.here));
  return r;
}

export async function devicePut(paths: readonly string[], o: Common & { to?: string; dest?: string; replace?: boolean; confirm?: boolean; cwd?: string } = {}): Promise<DeviceJobStatus> {
  if (!paths.length) throw new ValidationFailure(['не указаны файлы → qed device put <файл или папка>… [--to <устройство>] [--dest <куда>]']);
  const skipped: string[] = [];
  const files = collectFiles(paths, o.cwd, skipped);
  if (skipped.length) process.stderr.write(`ссылки за пределы переданной папки не переданы (${skipped.length}): ${skipped.slice(0, 5).join(', ')}${skipped.length > 5 ? ' …' : ''}\n`);
  const port = serverPort(o.port);
  const to = pickDevice((await agents(port)).devices, o.to);
  const req: DeviceJobRequest = { to, kind: 'put', files, ...(o.dest ? { dest: o.dest } : {}), ...(o.replace ? { replace: true } : {}), ...(o.confirm ? { confirm: true } : {}) };
  const s = session();
  if (s) req.session = s;
  const st = await runJob(port, req, !!o.json);
  if (o.json) console.log(JSON.stringify(st));
  if (st.state !== 'done') {
    // a part went: what lies where — the person is told that too
    const ok = (st.placed ?? []).filter((p) => p.ok);
    if (!o.json && ok.length) {
      console.log(`на «${st.device.name}» записано ${ok.length} ${plural(ok.length, ['файл', 'файла', 'файлов'])}:`);
      for (const p of ok.slice(0, 50)) console.log(p.path);
      if (ok.length > 50) console.log(`и ещё ${ok.length - 50}`);
    }
    failed(st);
  }
  if (!o.json) {
    const n = st.placed?.length ?? 0;
    console.log(`на «${st.device.name}» ${plural(n, ['передан', 'передано', 'передано'])} ${n} ${plural(n, ['файл', 'файла', 'файлов'])}:`);
    for (const p of (st.placed ?? []).slice(0, 50)) console.log(p.path);
    if (n > 50) console.log(`и ещё ${n - 50}`);
  }
  return st;
}

export async function deviceRun(o: Common & { on?: string; cwd?: string; timeout?: string | number; confirm?: boolean; stdin?: boolean; text?: string } = {}): Promise<DeviceJobStatus> {
  let command = o.text ?? '';
  if (o.stdin) {
    if (process.stdin.isTTY) throw new ValidationFailure(['--stdin: данных нет (stdin — терминал) → передай команду конвейером или heredoc']);
    command = fs.readFileSync(0, 'utf8');
  }
  if (!command.trim()) throw new ValidationFailure(['команда пуста → передай её через --stdin или --text']);
  let timeout: number | undefined;
  if (o.timeout !== undefined) {
    timeout = Number(o.timeout);
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > AGENT_RUN_MAX_S) throw new ValidationFailure([`--timeout: целое число секунд от 1 до ${AGENT_RUN_MAX_S}`]);
  }
  const port = serverPort(o.port);
  const to = pickDevice((await agents(port)).devices, o.on);
  const req: DeviceJobRequest = { to, kind: 'run', command, ...(o.cwd ? { cwd: o.cwd } : {}), ...(timeout ? { timeout_s: timeout } : {}), ...(o.confirm ? { confirm: true } : {}) };
  const s = session();
  if (s) req.session = s;
  const st = await runJob(port, req, !!o.json);
  // the same exit with --json: the JSON goes to stdout, the refusal to stderr
  if (o.json) console.log(JSON.stringify(st));
  else {
    if (st.output) process.stdout.write(st.output.endsWith('\n') ? st.output : `${st.output}\n`);
    if (st.cut) process.stderr.write('вывод длиннее 256 КБ — показан его конец\n');
  }
  if (st.state !== 'done') failed(st);
  if (st.exit === null || st.exit === undefined) throw new ValidationFailure([`команда на «${st.device.name}» остановлена: дольше ${timeout ?? AGENT_RUN_DEFAULT_S} с → дай больше времени (флаг --timeout)`]);
  if (st.exit !== 0) throw new ValidationFailure([`команда на «${st.device.name}» вышла с кодом ${st.exit}`]);
  return st;
}

export async function deviceCheck(name: string | undefined, o: Common = {}): Promise<DeviceJobStatus> {
  const port = serverPort(o.port);
  const to = pickDevice((await agents(port)).devices, name);
  const req: DeviceJobRequest = { to, kind: 'ping' };
  const s = session();
  if (s) req.session = s;
  const st = await runJob(port, req, true);
  if (o.json) console.log(JSON.stringify(st));
  if (st.state !== 'done') failed(st);
  if (!o.json) console.log(`«${st.device.name}»: мини-агент на связи, ответ за ${st.ms ?? 0} мс`);
  return st;
}
