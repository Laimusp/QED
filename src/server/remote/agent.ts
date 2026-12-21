/**
 * The mini-agent of a device (T-314, SPEC §«Мини-агент на устройстве»): a small script on the person's
 * Mac or Windows computer that takes files and commands from the board — `qed device put`, `qed device run`.
 *
 * - The way is the devices' own: https://<domain> through the VPS to the device listener (gate.ts). The agent asks
 *   `GET /api/agent/poll` with its key (`Authorization: Bearer <device id>.<secret>`, devices.ts — not the cookie of the
 *   device's board) and the answer waits for a job up to AGENT_POLL_HOLD_MS: a long poll needs nothing but an HTTP client
 *   on the device (curl on macOS, .NET in PowerShell on Windows, anything on a future system).
 * - A job and its result are lines of text with base64 values (`jobText`, `parseResult`): no JSON on the device, where
 *   bash 3.2 of macOS has no parser. The bytes of a file go apart: `GET /api/agent/jobs/:id/files/:n`.
 * - Connected — a poll waits now, the last request ended within AGENT_ONLINE_GRACE_MS (the agent polls again at once),
 *   or the agent runs a job it took (one at a time: it polls no more till the end — the job's own time counts then; a
 *   `run` tells «still on» every AGENT_BEAT_S, `alive`). A job for an agent not connected is refused at once
 *   (`agent-offline`): the person may be away from the device. A job for an agent busy with one waits its turn.
 * - Dangerous commands (deleting, the system, the disk, stopping programs…, `dangerReason`) and the replacing of files
 *   the agent finds on the device wait for «Разрешить» in a window there (AGENT_CONFIRM_S; no answer — refused).
 * - The device revoked, or its agent removed: the waiting poll gets 401 `agent-revoked` at once, a file on its way is cut,
 *   a command running there is stopped at its next `alive`, the agent removes itself from the device; its jobs fail.
 *   The devices' file unreadable is no revocation: 503, the agent waits. A key replaced by a new install is none either:
 *   the old agent's poll ends at once, its next one is refused (`agent-replaced`).
 * - Jobs live in memory: a restart of the server fails nothing on the device that was not sent yet — it was never sent.
 */
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {
  AGENT_CONFIRM_S,
  AGENT_OSES,
  AGENT_JOB_MAGIC,
  AGENT_ONLINE_GRACE_MS,
  AGENT_OUTPUT_MAX,
  AGENT_POLL_HOLD_MS,
  AGENT_RESULT_MAGIC,
  AGENT_RUN_DEFAULT_S,
  AGENT_RUN_MAX_S,
  AGENT_VERSION,
  type AgentCheckResponse,
  type DeviceInfo,
  type DeviceJobKind,
  type DeviceJobRequest,
  type DeviceJobStatus,
  type DevicePlaced,
} from '../../shared/api.js';
import { DEVICE_JOB_KIND_LABEL, agentOsLabel, oneLine, plural } from '../../shared/labels.js';
import { Refusal, type AgentHello, type DeviceRegistry } from './devices.js';

/** A job the agent did not take this long after it was made fails: the agent went away between the check and the job. */
export const AGENT_PICKUP_MS = 20_000;
/** Ended jobs are kept for `qed device` to read this long, at most AGENT_JOBS_KEPT of them. */
export const AGENT_JOB_KEEP_MS = 10 * 60_000;
export const AGENT_JOBS_KEPT = 200;
/** «Проверить связь» waits for the agent's answer this long. */
export const AGENT_CHECK_WAIT_MS = 15_000;
/** An agent of an older version is offered the new scripts at most this often (a failed update does not loop). */
export const AGENT_UPDATE_EVERY_MS = 10 * 60_000;
/** One `put` sends at most this many files. */
export const DEVICE_JOB_FILES_MAX = 5_000;
/** The result the agent posts: the output, a line per file of a `put` (its path on the device in base64) and a few more. */
export const AGENT_RESULT_MAX = AGENT_OUTPUT_MAX + 64 * 1024 + DEVICE_JOB_FILES_MAX * 2048;
/** A `run` on the device tells the board «still on» this often (the agent's own constant, the same). */
export const AGENT_BEAT_S = 10;
/** One `run` command — at most this long. */
export const DEVICE_JOB_COMMAND_MAX = 64 * 1024;
/** A `put` gets this long to deliver, plus its bytes at a slow 256 KB/s. */
const PUT_BASE_MS = 3 * 60_000;
const PUT_BYTES_PER_MS = 256;
/** a file of a put is a request of its own (a new connection on a Mac): this much more per file */
const PUT_PER_FILE_MS = 1_000;
/** Past the command's own time: the window of «Разрешить», the trip back, the agent's own stop of the command. */
const RUN_SLACK_MS = (AGENT_CONFIRM_S + 60) * 1000;
const PING_DEADLINE_MS = AGENT_CHECK_WAIT_MS;
const PICKUP_WHY = 'мини-агент не забрал задание — связь с устройством пропала';

/** Where on the device: a folder of the person (resolved there — a Windows desktop may live in OneDrive) or a path. */
export type PlaceBase = 'desktop' | 'downloads' | 'documents' | 'home' | 'abs';
export interface Place {
  base: PlaceBase;
  /** under the base, `/` between parts ('' — the base itself); `abs` — the whole path as given */
  dir: string;
}

const BASE_WORDS: Record<string, PlaceBase> = {
  desktop: 'desktop',
  'рабочий стол': 'desktop',
  рабочий_стол: 'desktop',
  стол: 'desktop',
  downloads: 'downloads',
  загрузки: 'downloads',
  documents: 'documents',
  документы: 'documents',
  home: 'home',
  дом: 'home',
  домой: 'home',
  '~': 'home',
};

/** The person's words for the base, for the lines of `qed device`. */
export const PLACE_LABEL: Record<PlaceBase, string> = {
  desktop: 'Рабочий стол',
  downloads: 'Загрузки',
  documents: 'Документы',
  home: 'папка пользователя',
  abs: '',
};

/**
 * A place of `DeviceJobRequest` (`dest`, `cwd`) → its base and the path under it; a string — why it is refused. Empty —
 * `fallback` itself; `desktop/Отчёты`, `загрузки`, `~/proj` — a folder of the person and a path under it; `/Users/dev/`,
 * `C:\…`, `\\server\…` — an absolute path as is; anything else — under `fallback`. `..` never climbs out of a base.
 */
export function parsePlace(raw: string | undefined, fallback: Exclude<PlaceBase, 'abs'>): Place | string {
  const s = (raw ?? '').trim();
  if (!s) return { base: fallback, dir: '' };
  if (/[\u0000-\u001f]/.test(s)) return 'в пути есть управляющие знаки';
  const dots = '«..» и «.» в пути не годятся → назови папку прямо или дай полный путь';
  if (/^[A-Za-z]:(?![\\/])/.test(s)) return 'после буквы диска нет «\\» → дай полный путь: C:\\…';
  if (/^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(s)) return s.split(/[\\/]/).some((p) => p === '.' || p === '..') ? dots : { base: 'abs', dir: s };
  const parts = s.replace(/\\/g, '/').split('/').filter((p) => p !== '');
  let base: Exclude<PlaceBase, 'abs'> = fallback;
  const head = (parts[0] ?? '').toLowerCase();
  if (Object.prototype.hasOwnProperty.call(BASE_WORDS, head)) {
    base = BASE_WORDS[head] as Exclude<PlaceBase, 'abs'>;
    parts.shift();
  }
  for (const p of parts) {
    if (p === '.' || p === '..') return dots;
    if (p.length > 255) return 'часть пути длиннее 255 знаков';
    if (p.includes(':')) return `двоеточие в имени папки не годится: ${p}`;
  }
  return { base, dir: parts.join('/') };
}

/** «Рабочий стол/Отчёты» — a place for a person; abs — the path as is. */
export function placeLabel(p: Place): string {
  if (p.base === 'abs') return p.dir;
  return p.dir ? `${PLACE_LABEL[p.base]}/${p.dir}` : PLACE_LABEL[p.base];
}

/** A path of a file under its place: parts by `/`, none empty, no `.` or `..`, no control characters. */
export function validRelPath(rel: string): boolean {
  // «:» on Windows is a drive or a hidden stream of a file, not a name
  if (!rel || rel.length > 4096 || /[\u0000-\u001f\u007f\\:]/.test(rel)) return false;
  return rel.split('/').every((p) => p !== '' && p !== '.' && p !== '..' && p.length <= 255);
}

/**
 * A command named as a word of the line: after its start, a space, `;&|(\`{`, a quote or `\` (`sh -c 'rm …'`, `\rm`),
 * with a path before it or not (`/bin/rm`, `C:\Windows\System32\shutdown.exe`), `.exe` or not, and then its end, a space,
 * `;&|()` or a quote.
 */
const cmd = (names: string): RegExp => new RegExp(`(?:^|[\\s;&|(\`{'"\\\\])(?:[\\w.~:$-]*[\\/\\\\])*(?:${names})(?:\\.exe)?(?=$|[\\s;&|()'"\`])`, 'i');

const DANGER: ReadonlyArray<[RegExp, string]> = [
  [cmd('sudo|doas|runas'), 'права администратора'],
  [cmd('rm|rmdir|unlink|shred|srm|trash'), 'удаление файлов'],
  [cmd('Remove-Item|ri|del|erase|rd|Clear-Content|Clear-RecycleBin'), 'удаление файлов'],
  [/\[(?:System\.)?IO\.(?:File|Directory)\]::Delete\b|\.Delete\s*\(/i, 'удаление файлов'],
  [/\b(?:find\b[^\n|;&]*\s-delete\b|xargs\s+(?:\S*\/)?rm\b)/i, 'удаление файлов'],
  [/\brobocopy\b[^\n]*\s\/(?:MIR|PURGE)\b|\brsync\b[^\n]*\s--(?:delete|remove-source-files)|\bosascript\b[^\n]*\bdelete\b/i, 'удаление файлов'],
  [/\b(?:winget|brew|choco|scoop)\s+(?:uninstall|remove|rm)\b/i, 'удаление программ'],
  [/\b(?:mkfs\S*|diskutil\s+(?:erase\w*|partition\w*|zeroDisk|secureErase|reformat|apfs\s+delete\w*)|Format-Volume|Clear-Disk|Initialize-Disk|Remove-Partition|diskpart|format\s+[a-z]:)/i, 'стирание или разметка диска'],
  [/\bdd\b[^\n|;&]*\bof=/i, 'запись на диск напрямую'],
  [cmd('shutdown|reboot|halt|poweroff|logoff|Stop-Computer|Restart-Computer'), 'выключение или перезагрузка'],
  [/\bpmset\s+sleepnow\b/i, 'выключение или перезагрузка'],
  [cmd('kill|killall|pkill|taskkill|Stop-Process|spps'), 'остановка программ'],
  [/\b(?:chmod|chown|chflags|chgrp)\s+(?:-\w*R|[^\n]*\s-R\b)|\b(?:icacls|takeown)\b[^\n]*\s\/[TR]\b/i, 'права на папки целиком'],
  [/\b(?:launchctl\s+(?:unload|bootout|remove|disable)|csrutil|nvram|spctl|tccutil|systemsetup|defaults\s+delete|dscl\s+\S+\s+-(?:delete|passwd)|security\s+delete-\w+|fdesetup)\b/i, 'системные настройки'],
  [/\b(?:reg(?:\.exe)?\s+(?:delete|add|import)|Remove-ItemProperty|New-ItemProperty|Set-ItemProperty|bcdedit|netsh|Set-ExecutionPolicy|Set-MpPreference|Disable-\w+|Uninstall-\w+|sc(?:\.exe)?\s+(?:delete|config|stop))\b/i, 'системные настройки'],
  [/\b(?:crontab\s+(?:-\w+\s+)*-\w*r|vssadmin\s+delete|schtasks\b[^\n]*\s\/delete)\b/i, 'системные настройки'],
  // code a pipe hands to a shell (downloaded, decoded — any), by a path or through sudo/env too; iex of a string
  [/\|\s*(?:(?:\S*[\\/])?(?:sudo|doas|env)(?:\.exe)?\s+(?:-\S+\s+)*)*(?:\S*[\\/])?(?:sh|bash|zsh|dash|ksh|fish|pwsh|powershell|iex|Invoke-Expression)(?:\.exe)?(?=$|[\s;&|)'"])/i, 'запуск скачанного или переданного кода'],
  [cmd('iex|Invoke-Expression'), 'запуск скачанного или переданного кода'],
  [/\b(?:powershell|pwsh)(?:\.exe)?\b[^\n]*\s-(?:e|ec|en|enc|enco|encod|encode|encoded|encodedc\w*)\s/i, 'скрытый код (base64)'],
  [/\bgit\s+(?:reset\s+--hard|clean\s+-\w*f|push\b[^\n]*(?:--force|\s-f\b)|checkout\s+--\s|branch\s+-D\b)/i, 'потеря правок git'],
];

/** Why a command waits for «Разрешить» on the device; null — QED sees nothing dangerous in it. */
export function dangerReason(command: string): string | null {
  const found: string[] = [];
  for (const [re, why] of DANGER) if (re.test(command) && !found.includes(why)) found.push(why);
  return found.length ? found.join(', ') : null;
}

/** The text of the window on the device: what QED wants to run and why QED asks. */
export function runConfirmText(command: string, reason: string | null): string {
  const shown = command.length > 600 ? `${command.slice(0, 600)}…` : command;
  return `QED хочет выполнить на этом устройстве:\n\n${shown}\n\n${reason ? `Похоже на опасное: ${reason}.` : 'QED просит подтверждения.'} Разрешить?`;
}

const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64');
const unb64 = (s: string): string => Buffer.from(s, 'base64').toString('utf8');

/** What a job carries to the agent. */
export interface JobSpec {
  kind: DeviceJobKind;
  place?: Place;
  /** put: the files with their size, `dest` under the place */
  files?: Array<{ src: string; dest: string; size: number }>;
  replace?: boolean;
  command?: string;
  timeoutS?: number;
  /** the text of the window on the device; null — it does not ask (put may still ask about replaced files) */
  confirm: string | null;
}

/**
 * The job as the agent reads it: `qed-job 1`, then `key value…` lines, then `end` (a job cut on the way has no `end`
 * and is not run). Values that may hold anything are base64 of UTF-8.
 */
export function jobText(id: string, spec: JobSpec | { kind: 'update' }): string {
  const lines = [AGENT_JOB_MAGIC, `id ${id}`, `kind ${spec.kind}`];
  if (spec.kind !== 'update') {
    const s = spec as JobSpec;
    if (s.confirm) lines.push(`confirm ${b64(s.confirm)}`);
    if (s.place) {
      lines.push(`base ${s.place.base}`);
      if (s.place.dir) lines.push(`dir ${b64(s.place.dir)}`);
    }
    if (s.kind === 'put') {
      lines.push(`replace ${s.replace ? 1 : 0}`);
      (s.files ?? []).forEach((f, n) => lines.push(`file ${n} ${f.size} ${b64(f.dest)}`));
    }
    if (s.kind === 'run') {
      lines.push(`timeout ${s.timeoutS ?? AGENT_RUN_DEFAULT_S}`);
      lines.push(`cmd ${b64(s.command ?? '')}`);
    }
  }
  lines.push('end');
  return `${lines.join('\n')}\n`;
}

/** What the agent posted back (`parseResult`). */
export interface AgentResult {
  exit: number | null;
  /** the person said no on the device, or nobody answered — the reason */
  refused: string | null;
  /** the agent could not do it (no folder, no access…) */
  error: string | null;
  placed: DevicePlaced[];
  cut: boolean;
  host: string | null;
  desktop: string | null;
  output: string;
}

/**
 * The agent's result: `qed-result 1`, `key value…` lines, then `output` — everything after that line is the output as
 * it is. null — not a result (another first line).
 */
export function parseResult(body: Buffer): AgentResult | null {
  const text = body.toString('utf8');
  const nl = text.indexOf('\n');
  if ((nl < 0 ? text : text.slice(0, nl)).replace(/\r$/, '') !== AGENT_RESULT_MAGIC) return null;
  const r: AgentResult = { exit: null, refused: null, error: null, placed: [], cut: false, host: null, desktop: null, output: '' };
  let at = nl + 1;
  while (at > 0 && at < text.length) {
    const end = text.indexOf('\n', at);
    const line = (end < 0 ? text.slice(at) : text.slice(at, end)).replace(/\r$/, '');
    at = end < 0 ? text.length : end + 1;
    if (line === 'output') {
      r.output = text.slice(at);
      break;
    }
    const [k, a = '', b = '', c = ''] = line.split(' ');
    if (k === 'exit') r.exit = /^-?\d{1,10}$/.test(a) ? Number(a) : null;
    else if (k === 'refused') r.refused = oneLine(unb64(a)) || 'отклонено на устройстве';
    else if (k === 'error') r.error = oneLine(unb64(a)) || 'ошибка на устройстве';
    else if (k === 'cut') r.cut = a === '1';
    else if (k === 'host') r.host = oneLine(unb64(a));
    else if (k === 'desktop') r.desktop = oneLine(unb64(a));
    else if (k === 'placed' && /^\d{1,6}$/.test(a) && Number(a) < DEVICE_JOB_FILES_MAX) {
      const n = Number(a);
      r.placed[n] = b === 'ok' ? { path: unb64(c), ok: true } : { path: r.placed[n]?.path ?? '', ok: false, error: oneLine(unb64(c)) || 'не записан' };
    }
  }
  r.placed = Array.from(r.placed, (p) => p ?? { path: '', ok: false, error: 'устройство о файле не ответило' });
  return r;
}

/**
 * What a waiting poll is answered with: a job; nothing; 401 — the key is revoked (the agent removes itself); 409 — another
 * poll with the same key came (a second agent with one key: both wait a bit); 503 — retry later (file busy or update pending).
 */
export type PollAnswer = { status: 200; text: string } | { status: 204 } | { status: 401 } | { status: 409 } | { status: 503 };

interface WaitingPoll {
  device: string;
  /** the Authorization of the poll: checked again before a job is handed over (a key of an older install takes none) */
  auth: string;
  /** false — the request is gone (the agent's connection closed): the job goes back to the queue */
  answer: (a: PollAnswer) => boolean;
  timer: NodeJS.Timeout;
}

interface Job {
  id: string;
  device: string;
  name: string;
  os: string;
  spec: JobSpec;
  text: string;
  made: number;
  /** when the agent took it; null — waits in the queue */
  sent: number | null;
  /** how long it may take on the device, from when the agent took it */
  life: number;
  /** sent + life; 0 — not sent */
  deadline: number;
  timer: NodeJS.Timeout | null;
  status: DeviceJobStatus;
  waiters: Set<() => void>;
  /** when it ended; absent — still on */
  ended?: number;
}

export interface AgentHubOptions {
  devices: DeviceRegistry;
  log: (line: string) => void;
  now?: () => number;
  holdMs?: number;
  graceMs?: number;
  pickupMs?: number;
  checkWaitMs?: number;
  /** a job just handed over: its window «Разрешить» may be open this long, the agent asks nothing meanwhile */
  askMs?: number;
}

const LOST_WHY = 'мини-агент пропал со связи посреди задания → проверь устройство и повтори';
const DROPPED_WHY = 'мини-агент начал заново и задание не довёл (перезапуск, сон, обрыв) → повтори';

export interface AgentHub {
  /** an agent connected or went away: the devices' list changed */
  on(event: 'change', listener: () => void): this;
  off(event: 'change', listener: () => void): this;
  emit(event: 'change'): boolean;
}

function allowed(device: DeviceInfo | null, kind: JobSpec['kind']): boolean {
  if (!device) return false;
  return kind === 'ping' || (kind === 'put' ? device.permissions?.files : device.permissions?.commands) === true;
}

export class AgentHub extends EventEmitter {
  private readonly devices: DeviceRegistry;
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private readonly holdMs: number;
  private readonly graceMs: number;
  private readonly pickupMs: number;
  private readonly checkWaitMs: number;
  private readonly askMs: number;
  private readonly polls = new Map<string, WaitingPoll>();
  /** device → when its agent last asked anything (a poll ended, a file, a result) */
  private readonly lastSeen = new Map<string, number>();
  /** device → when it was offered the new scripts last */
  private readonly updateOffered = new Map<string, number>();
  private readonly jobs = new Map<string, Job>();
  /** device → a timer that says «gone» once the grace after its last request passed */
  private readonly offTimers = new Map<string, NodeJS.Timeout>();
  /** device → the files going to it now (with their job): each cut when it loses access or the job ends */
  private readonly transfers = new Map<string, Set<{ job: string; abort: () => void }>>();
  private stopped = false;
  // a device gone from a file that does not read now is no revocation: its agent waits (503) instead of removing itself
  private readonly onPermissions = (id: string): void => {
    const device = this.devices.get(id);
    this.fail(id, (j) => !allowed(device, j.spec.kind), 'на ПК отозвано разрешение на это задание');
  };

  private readonly onRevoked = (id: string): void =>
    this.devices.readable() ? this.drop(id, 'устройство отвязано на ПК') : this.drop(id, 'файл устройств на ПК сейчас не читается', { status: 503 });
  private readonly onAgentRemoved = (id: string): void => this.drop(id, 'мини-агент убран');
  // a new install took the key: the old agent's poll ends now (its next is refused), its jobs fail, it is no more online
  private readonly onAgentReplaced = (id: string): void => this.drop(id, 'мини-агент переустановлен', { status: 204 });

  constructor(o: AgentHubOptions) {
    super();
    this.devices = o.devices;
    this.log = o.log;
    this.now = o.now ?? Date.now;
    this.holdMs = o.holdMs ?? AGENT_POLL_HOLD_MS;
    this.graceMs = o.graceMs ?? AGENT_ONLINE_GRACE_MS;
    this.pickupMs = o.pickupMs ?? AGENT_PICKUP_MS;
    this.checkWaitMs = o.checkWaitMs ?? AGENT_CHECK_WAIT_MS;
    this.askMs = o.askMs ?? AGENT_CONFIRM_S * 1000;
    this.devices.agentOnline = (id) => this.online(id);
    this.devices.on('permissions', this.onPermissions);
    this.devices.on('revoked', this.onRevoked);
    this.devices.on('agent-removed', this.onAgentRemoved);
    this.devices.on('agent-replaced', this.onAgentReplaced);
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.devices.off('permissions', this.onPermissions);
    this.devices.off('revoked', this.onRevoked);
    this.devices.off('agent-removed', this.onAgentRemoved);
    this.devices.off('agent-replaced', this.onAgentReplaced);
    this.devices.agentOnline = () => false;
    for (const p of this.polls.values()) {
      clearTimeout(p.timer);
      p.answer({ status: 204 });
    }
    this.polls.clear();
    for (const t of this.offTimers.values()) clearTimeout(t);
    this.offTimers.clear();
    for (const set of this.transfers.values()) for (const t of [...set]) t.abort();
    this.transfers.clear();
    this.lastSeen.clear();
    for (const j of this.jobs.values()) if (!ended(j)) this.finish(j, { state: 'failed', error: 'сервер QED остановлен' });
  }

  // ---------- connected or not -------------------------------------------------------------------

  /**
   * Connected: a poll waits, the agent asked something within the grace (a running command says «still on» every
   * AGENT_BEAT_S), a file goes to it now, or it has just taken a job (its window «Разрешить» may be open).
   */
  online(id: string): boolean {
    if (this.polls.has(id) || this.transfers.get(id)?.size) return true;
    const now = this.now();
    const at = this.lastSeen.get(id);
    if (at !== undefined && now - at < this.graceMs && now >= at) return true;
    return this.handedUntil(id) > now;
  }

  /** Until when a job just handed to the device keeps it connected without a word (0 — none). */
  private handedUntil(id: string): number {
    let until = 0;
    for (const j of this.jobs.values()) if (j.device === id && j.sent !== null && !ended(j)) until = Math.max(until, j.sent + this.askMs + this.graceMs);
    return until;
  }

  /** The agent runs a job it took: it polls no more till the end. */
  private busy(id: string): boolean {
    for (const j of this.jobs.values()) if (j.device === id && j.sent !== null && !ended(j)) return true;
    return false;
  }

  /** The agent asked something: it counts as connected for the grace from now; the board learns when that flips. */
  private seen(id: string): void {
    const was = this.online(id);
    this.lastSeen.set(id, this.now());
    this.watch(id);
    if (!was) this.emit('change');
  }

  /**
   * «Gone» once the grace after the agent's last request passed (and the window of a job just taken) — unless a poll
   * waits or a file goes (they watch again as they end). Gone with jobs on: they fail, the device is not waited for.
   */
  private watch(id: string): void {
    const t = this.offTimers.get(id);
    if (t) clearTimeout(t);
    this.offTimers.delete(id);
    if (this.stopped) return;
    const at = this.lastSeen.get(id);
    if (at === undefined) return;
    const until = Math.max(at + this.graceMs, this.handedUntil(id));
    const timer = setTimeout(() => {
      this.offTimers.delete(id);
      if (this.online(id)) return;
      this.fail(id, (j) => j.sent !== null, LOST_WHY);
      this.emit('change');
    }, Math.max(0, until - this.now()) + 50);
    timer.unref?.();
    this.offTimers.set(id, timer);
  }

  // ---------- the agent's side -------------------------------------------------------------------

  /**
   * A poll of the agent of `device` (its key checked by the caller; `auth` — its Authorization, checked again before a
   * job is handed over). Only current agents may take jobs or leave a poll waiting. Older agents get an
   * update or a temporary refusal until the next offer. A second compatible poll ends the first one.
   * `cancel` — the request closed.
   */
  poll(device: string, auth: string, hello: AgentHello, answer: (a: PollAnswer) => boolean): { cancel: () => void } {
    const none = { cancel: () => {} };
    if (this.stopped) {
      answer({ status: 204 });
      return none;
    }
    this.devices.agentHello(device, hello);
    // A failed download leaves the old script running. Do not let it take a queued job, wait for a new
    // one, or interfere with an active job of an upgraded instance. 503 makes both old scripts back off.
    if (!Number.isSafeInteger(hello.version) || hello.version < AGENT_VERSION || hello.version >= 1_000_000) {
      const now = this.now();
      const last = this.updateOffered.get(device);
      if ((AGENT_OSES as readonly string[]).includes(hello.os) && (last === undefined || now - last >= AGENT_UPDATE_EVERY_MS || now < last)) {
        this.updateOffered.set(device, now);
        this.log(`мини-агент «${this.nameOf(device)}»: версия ${hello.version} → ${AGENT_VERSION}, обновляю`);
        if (!answer({ status: 200, text: jobText(`upd-${randomId()}`, { kind: 'update' }) })) this.updateOffered.delete(device);
      } else {
        answer({ status: 503 });
      }
      return none;
    }
    this.seen(device);
    // the agent does one job at a time and polls only after its answer: a poll now means the job it took is lost
    this.fail(device, (j) => j.sent !== null, DROPPED_WHY);
    const prev = this.polls.get(device);
    if (prev) {
      // the same agent asking again finds its old request gone; a second agent with this key waits a bit
      clearTimeout(prev.timer);
      this.polls.delete(device);
      prev.answer({ status: 409 });
    }
    const queued = this.nextQueued(device);
    if (queued) {
      this.hand(queued, answer);
      return none;
    }
    const poll: WaitingPoll = {
      device,
      auth,
      answer,
      timer: setTimeout(() => {
        if (this.polls.get(device) !== poll) return;
        this.polls.delete(device);
        this.seen(device);
        answer({ status: 204 });
      }, this.holdMs),
    };
    poll.timer.unref?.();
    this.polls.set(device, poll);
    return {
      cancel: () => {
        if (this.polls.get(device) !== poll) return;
        clearTimeout(poll.timer);
        this.polls.delete(device);
        this.seen(device);
      },
    };
  }

  /**
   * The job goes to the agent; the request gone — back to the queue. Its own time counts from now; the jobs after it
   * wait for its end with no time of their own (`finish` gives it).
   */
  private hand(job: Job, answer: (a: PollAnswer) => boolean): boolean {
    if (!allowed(this.devices.get(job.device), job.spec.kind) || ended(job)) {
      if (!ended(job)) this.finish(job, { state: 'failed', error: 'на ПК отозвано разрешение на это задание' });
      answer({ status: 204 });
      return false;
    }
    if (!answer({ status: 200, text: job.text })) return false;
    job.sent = this.now();
    job.deadline = job.sent + job.life;
    job.status.state = 'running';
    this.arm(job, job.life, '');
    for (const j of this.jobs.values()) {
      if (j === job || j.device !== job.device || j.sent !== null || ended(j) || !j.timer) continue;
      clearTimeout(j.timer);
      j.timer = null;
    }
    this.watch(job.device);
    return true;
  }

  private nextQueued(device: string): Job | null {
    let best: Job | null = null;
    for (const j of this.jobs.values()) if (j.device === device && j.sent === null && !ended(j) && (!best || j.made < best.made)) best = j;
    return best;
  }

  /** A job is ready: the waiting poll of its device takes it — if its key is still the device's. */
  private offer(job: Job): void {
    const poll = this.polls.get(job.device);
    if (!poll) return;
    if (this.devices.authenticateAgent(poll.auth) !== job.device) {
      // a key of an older install: its poll ends, the job waits for the new agent
      clearTimeout(poll.timer);
      this.polls.delete(job.device);
      poll.answer({ status: 204 });
      return;
    }
    clearTimeout(poll.timer);
    this.polls.delete(job.device);
    this.seen(job.device);
    this.hand(job, poll.answer);
  }

  /**
   * A file of job `jobId` goes to the device now: `abort` cuts it when the device loses access or the job ends; the
   * answer — «it ended».
   */
  transfer(device: string, jobId: string, abort: () => void): () => void {
    const job = this.jobs.get(jobId);
    if (this.stopped || !job || ended(job)) {
      abort();
      return () => {};
    }
    let set = this.transfers.get(device);
    if (!set) {
      set = new Set();
      this.transfers.set(device, set);
    }
    const mine = set;
    const t = { job: jobId, abort };
    mine.add(t);
    return () => {
      if (!mine.delete(t)) return;
      if (!mine.size && this.transfers.get(device) === mine) this.transfers.delete(device);
      this.watch(device);
    };
  }

  /**
   * `POST /api/agent/jobs/:id/alive`: a `run` on the device is still on (every AGENT_BEAT_S). false — the job ended here
   * (its time, the device revoked: then the request itself is refused first): the agent stops the command.
   */
  alive(device: string, jobId: string): boolean {
    this.seen(device);
    const job = this.jobs.get(jobId);
    return !!job && job.device === device && job.sent !== null && !ended(job);
  }

  /** `GET /api/agent/jobs/:id/files/:n`: the file of a job of this device that the agent holds now. */
  fileOf(device: string, jobId: string, n: number): { path: string; size: number } {
    this.seen(device);
    const job = this.jobs.get(jobId);
    if (!job || job.device !== device || job.spec.kind !== 'put' || job.sent === null || ended(job)) throw new Refusal(404, 'задания нет или оно уже закончилось');
    const f = job.spec.files?.[n];
    if (!f) throw new Refusal(404, 'такого файла в задании нет');
    return { path: f.src, size: f.size };
  }

  /** `POST /api/agent/jobs/:id/result`: the job ends with what the agent says. */
  result(device: string, jobId: string, body: Buffer): void {
    this.seen(device);
    const job = this.jobs.get(jobId);
    if (!job || job.device !== device) throw new Refusal(404, 'задания нет');
    if (ended(job)) return;
    const r = parseResult(body);
    if (!r) {
      this.finish(job, { state: 'failed', error: 'устройство ответило не тем видом — обнови мини-агента: Настройки → Устройства → «Настроить агента»' });
      return;
    }
    if (r.refused) {
      this.finish(job, { state: 'failed', refused: true, error: r.refused });
      return;
    }
    const s: Partial<DeviceJobStatus> = {};
    if (job.spec.kind === 'run') {
      // the end of the output, from a whole character (the device cut it by bytes)
      let out = r.output;
      let cut = r.cut;
      const bytes = Buffer.from(out, 'utf8');
      if (bytes.length > AGENT_OUTPUT_MAX) {
        out = bytes.subarray(bytes.length - AGENT_OUTPUT_MAX).toString('utf8');
        cut = true;
      }
      s.exit = r.exit;
      s.output = cut ? out.replace(/^\uFFFD{1,3}/, '') : out;
      s.cut = cut;
    }
    if (job.spec.kind === 'put') s.placed = r.placed;
    if (job.spec.kind === 'ping') s.ms = Math.max(0, this.now() - (job.sent ?? job.made));
    if (r.error) {
      this.finish(job, { ...s, state: 'failed', error: r.error });
      return;
    }
    if (job.spec.kind === 'put' && r.placed.length !== (job.spec.files?.length ?? 0)) {
      this.finish(job, { ...s, state: 'failed', error: 'устройство ответило не про все файлы' });
      return;
    }
    if (job.spec.kind === 'put' && r.placed.some((p) => !p.ok)) {
      const bad = r.placed.filter((p) => !p.ok);
      // the device's own reasons (no access to the folder — where to allow it): the person needs them, not a count
      const why = [...new Set(bad.map((p) => p.error ?? ''))].filter(Boolean).slice(0, 3).join('; ');
      this.finish(job, { ...s, state: 'failed', error: `не записано ${bad.length} ${plural(bad.length, ['файл', 'файла', 'файлов'])} из ${r.placed.length}${why ? `: ${why}` : ''}` });
      return;
    }
    this.finish(job, { ...s, state: 'done' });
  }

  // ---------- the PC's side ----------------------------------------------------------------------

  /**
   * A job for the device's agent. No agent — 409 `no-agent`; not connected — 409 `agent-offline` (with when it was
   * seen): the person is told at once, the job is not kept for later.
   */
  submit(device: DeviceInfo, spec: JobSpec): DeviceJobStatus {
    if (this.stopped) throw new Refusal(409, 'сервер QED останавливается → повтори после перезапуска');
    if (!device.agent) throw new Refusal(409, `на «${device.name}» нет мини-агента → настрой его: Настройки → Устройства → «Настроить агента»`, 'no-agent');
    if (!allowed(this.devices.get(device.id), spec.kind)) {
      const action = spec.kind === 'put' ? 'приём файлов' : 'выполнение команд';
      throw new Refusal(403, `на «${device.name}» запрещено это действие → на ПК в настройках устройства разреши ${action}`, 'refused');
    }
    if (!this.online(device.id)) {
      const seen = device.agent.last_seen ? ` (был на связи ${humanAgo(device.agent.last_seen, this.now())})` : ' (ещё ни разу не подключался)';
      throw new Refusal(409, `мини-агент на «${device.name}» не на связи${seen} → включи устройство и проверь агента: Настройки → Устройства → «Проверить связь»`, 'agent-offline');
    }
    const id = randomId();
    const made = this.now();
    const bytes = (spec.files ?? []).reduce((n, f) => n + f.size, 0);
    const life =
      spec.kind === 'put'
        ? PUT_BASE_MS + Math.ceil(bytes / PUT_BYTES_PER_MS) + (spec.files?.length ?? 0) * PUT_PER_FILE_MS + (spec.replace ? AGENT_CONFIRM_S * 1000 : 0)
        : spec.kind === 'run'
          ? Math.min(spec.timeoutS ?? AGENT_RUN_DEFAULT_S, AGENT_RUN_MAX_S) * 1000 + RUN_SLACK_MS
          : PING_DEADLINE_MS;
    const job: Job = {
      id,
      device: device.id,
      name: device.name,
      os: device.agent.os,
      spec,
      text: jobText(id, spec),
      made,
      sent: null,
      life: life + (spec.confirm && spec.kind !== 'run' ? AGENT_CONFIRM_S * 1000 : 0),
      deadline: 0,
      timer: null,
      status: { id, kind: spec.kind, device: { id: device.id, name: device.name, os: device.agent.os }, state: 'waiting', confirm: spec.confirm },
      waiters: new Set(),
    };
    this.jobs.set(id, job);
    this.sweep();
    if (spec.kind !== 'ping') this.log(`мини-агент «${device.name}»: ${DEVICE_JOB_KIND_LABEL[spec.kind]}${spec.confirm ? ' — с вопросом на устройстве' : ''}`);
    // an agent busy with a job takes this one after it: the time to take it counts from then (`finish`)
    if (!this.busy(device.id)) this.arm(job, this.pickupMs, PICKUP_WHY);
    const next = this.nextQueued(device.id);
    if (next) this.offer(next);
    return { ...job.status };
  }

  /** The job's state once it ends, or after `ms` as it is then (0 — at once). */
  async wait(jobId: string, ms: number): Promise<DeviceJobStatus> {
    const job = this.jobs.get(jobId);
    if (!job) throw new Refusal(404, 'задания нет: сервер QED перезапускался или прошло больше 10 минут');
    if (!ended(job) && ms > 0) {
      const waiters = job.waiters;
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(t);
          waiters.delete(done);
          resolve();
        };
        const t = setTimeout(done, ms);
        t.unref?.();
        waiters.add(done);
      });
    }
    return { ...job.status };
  }

  /** «Проверить связь»: a job `ping` and its round trip; an agent busy with a job is connected (`ms` null). */
  async check(device: DeviceInfo): Promise<AgentCheckResponse> {
    if (this.busy(device.id)) return { ok: true, ms: null, agent: this.devices.get(device.id)?.agent ?? null };
    let st: DeviceJobStatus;
    try {
      st = this.submit(device, { kind: 'ping', confirm: null });
    } catch (e) {
      const why = e instanceof Refusal ? e.message : (e as Error).message;
      return { ok: false, ms: null, error: why, agent: this.devices.get(device.id)?.agent ?? null };
    }
    st = await this.wait(st.id, this.checkWaitMs);
    const agent = this.devices.get(device.id)?.agent ?? null;
    if (st.state === 'done') return { ok: true, ms: st.ms ?? null, agent };
    return { ok: false, ms: null, error: st.error ?? 'мини-агент не ответил вовремя', agent };
  }

  /**
   * The device lost its access or its agent: the waiting poll is answered at once (`answer`: 401 — the agent removes
   * itself), a file on its way is cut, its jobs fail.
   */
  drop(device: string, why: string, answer: PollAnswer = { status: 401 }): void {
    const poll = this.polls.get(device);
    if (poll) {
      clearTimeout(poll.timer);
      this.polls.delete(device);
      poll.answer(answer);
    }
    for (const t of [...(this.transfers.get(device) ?? [])]) t.abort();
    this.transfers.delete(device);
    this.lastSeen.delete(device);
    const t = this.offTimers.get(device);
    if (t) clearTimeout(t);
    this.offTimers.delete(device);
    this.fail(device, () => true, why);
    this.emit('change');
  }

  // ---------- jobs -------------------------------------------------------------------------------

  /** Not sent: the job fails with `why` unless the agent takes it within `ms`. Sent: its own deadline counts. */
  private arm(job: Job, ms: number, why: string): void {
    if (job.timer) clearTimeout(job.timer);
    job.timer = setTimeout(() => {
      job.timer = null;
      if (ended(job)) return;
      if (job.sent === null) {
        this.finish(job, { state: 'failed', error: why });
        return;
      }
      const left = job.deadline - this.now();
      if (left > 0) {
        this.arm(job, left, why);
        return;
      }
      this.finish(job, { state: 'failed', error: `устройство не ответило за ${Math.round(job.life / 1000)} с` });
    }, Math.max(0, job.sent === null ? ms : Math.min(ms, job.deadline - this.now())));
    job.timer.unref?.();
  }

  private fail(device: string, which: (j: Job) => boolean, why: string): void {
    for (const j of this.jobs.values()) if (j.device === device && !ended(j) && which(j)) this.finish(j, { state: 'failed', error: why });
  }

  private finish(job: Job, s: Partial<DeviceJobStatus> & { state: 'done' | 'failed' }): void {
    if (job.timer) clearTimeout(job.timer);
    job.timer = null;
    job.status = { ...job.status, ...s };
    if (job.spec.kind !== 'ping') {
      const what = DEVICE_JOB_KIND_LABEL[job.spec.kind];
      this.log(s.state === 'done' ? `мини-агент «${job.name}»: ${what} — выполнено` : `мини-агент «${job.name}»: ${what} — не вышло: ${s.error ?? ''}`);
    }
    job.ended = this.now();
    // a file of the job still on its way (its time is over): cut
    const set = this.transfers.get(job.device);
    if (set) for (const t of [...set]) if (t.job === job.id) t.abort();
    this.wake(job);
    if (this.stopped) return;
    if (!this.busy(job.device)) {
      // the agent is free: the waiting jobs' time to be taken starts (or goes on); it may be gone — the board learns
      for (const j of this.jobs.values()) if (j.device === job.device && j.sent === null && !ended(j) && !j.timer) this.arm(j, this.pickupMs, PICKUP_WHY);
    }
    if (job.sent !== null) {
      this.watch(job.device);
      if (!this.online(job.device)) this.emit('change');
    }
  }

  private wake(job: Job): void {
    for (const w of [...job.waiters]) w();
  }

  /** Ended jobs older than AGENT_JOB_KEEP_MS go; more than AGENT_JOBS_KEPT — the oldest ended go. */
  private sweep(): void {
    const now = this.now();
    for (const [id, j] of this.jobs) {
      const e = j.ended;
      if (e !== undefined && (now - e > AGENT_JOB_KEEP_MS || now < e)) this.jobs.delete(id);
    }
    if (this.jobs.size <= AGENT_JOBS_KEPT) return;
    for (const [id, j] of this.jobs) {
      if (this.jobs.size <= AGENT_JOBS_KEPT) break;
      if (ended(j)) this.jobs.delete(id);
    }
  }

  private nameOf(device: string): string {
    return this.devices.get(device)?.name ?? device;
  }
}

function ended(j: Job): boolean {
  return j.status.state === 'done' || j.status.state === 'failed';
}

function randomId(): string {
  return crypto.randomBytes(9).toString('base64url');
}

/** «5 мин назад», «2 ч назад», «3 дн назад» from an ISO time. */
export function humanAgo(iso: string, now: number): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return 'давно';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return 'только что';
  if (s < 3600) return `${Math.round(s / 60)} мин назад`;
  if (s < 86_400) return `${Math.round(s / 3600)} ч назад`;
  return `${Math.round(s / 86_400)} дн назад`;
}

// ---------- the install --------------------------------------------------------------------------

/** The agent's scripts in the package: the server reads them (and puts the key and address into the install). */
export interface AgentScripts {
  /** the agent itself, as it runs on the device */
  agent(os: 'macos' | 'windows'): string;
  /** the install: puts the agent, its key and address, its start with the system, starts it */
  install(os: 'macos' | 'windows'): string;
}

export function packageScripts(dir: string): AgentScripts {
  const read = (name: string) => fs.readFileSync(path.join(dir, name), 'utf8').replace(/\r\n/g, '\n');
  return {
    agent: (os) => read(os === 'macos' ? 'agent.sh' : 'agent.ps1'),
    install: (os) => read(os === 'macos' ? 'install.sh' : 'install.ps1'),
  };
}

/**
 * The install script for the device: the template with the board's address, the key and the agent itself in base64
 * (no quoting of the agent's text in the shell). The key is in this answer only: the line that fetched it works once.
 */
export function installScript(scripts: AgentScripts, os: 'macos' | 'windows', url: string, key: string): string {
  const agent = Buffer.from(scripts.agent(os), 'utf8').toString('base64');
  const text = scripts
    .install(os)
    .replaceAll('__QED_URL__', url)
    .replaceAll('__QED_KEY__', key)
    .replaceAll('__QED_AGENT_B64__', agent)
    .replaceAll('__QED_AGENT_VERSION__', String(AGENT_VERSION));
  return os === 'windows' ? text.replace(/\n/g, '\r\n') : text;
}

/** The one line the person pastes: Terminal on macOS; Win+R or PowerShell on Windows (TLS 1.3: the listener takes no other). */
/**
 * The line of the install: it POSTs — a link preview of a messenger the line was sent through only GETs, and a GET of the
 * address spends nothing.
 */
export function installCommand(os: 'macos' | 'windows', url: string): string {
  if (os === 'macos') return `curl -fsSLX POST '${url}' | bash`;
  return `powershell -NoExit -NoProfile -Command "[Net.ServicePointManager]::SecurityProtocol=12288;irm -Method Post '${url}'|iex"`;
}

/** «macOS · MacBook-Pro» — the agent's line of a device. */
export function agentLine(a: { os: string; host: string }): string {
  return [a.os ? agentOsLabel(a.os) : '', a.host].filter(Boolean).join(' · ');
}
