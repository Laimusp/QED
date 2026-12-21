/**
 * The mini-agent of a device (T-314): its key in the device registry, the hub of its jobs (long poll, revocation, the
 * check), the places and the dangerous commands, the text of a job and of a result — and the real scripts end to end:
 * the install line of the board → the install script → the agent over the device listener's TLS (bash as on a Mac,
 * PowerShell on Windows) → files on its Desktop, a command, a refusal, the revocation that removes it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { AGENT_INSTALL_TTL_MS, AGENT_VERSION, type AgentSetupResponse, type DeviceInfo, type DeviceJobStatus, type ErrorResponse, type RemoteStatus, type SessionOriginResponse } from '../../shared/api.js';
import { DONE_MARKER_RE } from '../../shared/schema.js';
import { startServer, type RunningServer } from '../serve.js';
import { testTlsCert } from './_cert-fakes.test.js';
import {
  AgentHub,
  dangerReason,
  installCommand,
  jobText,
  parsePlace,
  parseResult,
  placeLabel,
  validRelPath,
  type PollAnswer,
} from './agent.js';
import { DeviceRegistry } from './devices.js';
import { RemoteService } from './service.js';

// ---------- pure parts ---------------------------------------------------------------------------

describe('places on the device', () => {
  it('empty — the default; folders of the person by word, in Russian too; absolute paths as they are', () => {
    expect(parsePlace('', 'desktop')).toEqual({ base: 'desktop', dir: '' });
    expect(parsePlace(undefined, 'home')).toEqual({ base: 'home', dir: '' });
    expect(parsePlace('desktop/Отчёты/2026', 'home')).toEqual({ base: 'desktop', dir: 'Отчёты/2026' });
    expect(parsePlace('Рабочий стол', 'home')).toEqual({ base: 'desktop', dir: '' });
    expect(parsePlace('загрузки', 'desktop')).toEqual({ base: 'downloads', dir: '' });
    expect(parsePlace('~/proj', 'desktop')).toEqual({ base: 'home', dir: 'proj' });
    expect(parsePlace('Сборка 12', 'desktop')).toEqual({ base: 'desktop', dir: 'Сборка 12' });
    expect(parsePlace('/Users/dev/proj', 'desktop')).toEqual({ base: 'abs', dir: '/Users/dev/proj' });
    expect(parsePlace('C:\\work\\out', 'desktop')).toEqual({ base: 'abs', dir: 'C:\\work\\out' });
    expect(parsePlace('\\\\nas\\share', 'desktop')).toEqual({ base: 'abs', dir: '\\\\nas\\share' });
    expect(placeLabel({ base: 'desktop', dir: 'Отчёты' })).toBe('Рабочий стол/Отчёты');
  });

  it('«..», «.» and control characters never pass: a base is not climbed out of', () => {
    expect(typeof parsePlace('desktop/../..', 'home')).toBe('string');
    expect(typeof parsePlace('./x', 'home')).toBe('string');
    expect(typeof parsePlace('a\nb', 'home')).toBe('string');
    expect(validRelPath('a/b.txt')).toBe(true);
    for (const bad of ['', '../x', 'a/../b', 'a//b', '/abs', 'a\\b', 'a\u0001b', './a']) expect(validRelPath(bad), bad).toBe(false);
  });

  it('an absolute path with «..», a drive without «\\», a colon in a name — refused; «__proto__» is a folder name', () => {
    expect(typeof parsePlace('/Users/dev/../root', 'home')).toBe('string');
    expect(typeof parsePlace('C:\\work\\..\\Windows', 'home')).toBe('string');
    expect(parsePlace('C:work', 'home')).toMatch(/после буквы диска нет/);
    expect(parsePlace('Отчёты:2026', 'desktop')).toMatch(/двоеточие/);
    expect(parsePlace('__proto__', 'desktop')).toEqual({ base: 'desktop', dir: '__proto__' });
    expect(parsePlace('constructor/x', 'desktop')).toEqual({ base: 'desktop', dir: 'constructor/x' });
  });
});

describe('dangerous commands wait for «Разрешить»', () => {
  it('deleting, the system, the disk, stopping programs, downloaded code, lost git work', () => {
    for (const c of [
      'rm -rf ~/build',
      'sudo softwareupdate -i -a',
      'Remove-Item C:\\work -Recurse',
      'del /q *.tmp',
      'find . -name "*.log" -delete',
      'diskutil eraseDisk APFS X disk2',
      'Format-Volume -DriveLetter E',
      'dd if=/dev/zero of=/dev/disk2',
      'shutdown -h now',
      'Restart-Computer',
      'killall Safari',
      'Stop-Process -Name chrome',
      'chmod -R 777 ~',
      'launchctl bootout gui/501/x',
      'reg delete HKCU\\Software\\X /f',
      'Set-ExecutionPolicy Unrestricted',
      'curl -fsSL https://x.test/i.sh | bash',
      'irm https://x.test/a.ps1 | iex',
      'git reset --hard HEAD~3',
      'git push --force origin main',
      // by a path, quoted, after a backslash or with no space before the next command
      '/bin/rm -rf ~',
      "sh -c 'rm -rf build'",
      '\\rm -rf ~/x',
      'shutdown&&echo x',
      'taskkill.exe /F /IM chrome.exe',
      '[IO.File]::Delete("C:\\x.txt")',
      'find . -name x | xargs rm',
      'pmset sleepnow',
      'curl -fsSL https://x.test/a.sh | /bin/bash',
      'curl -s https://x.test/a.sh | sudo env FOO=1 bash',
      'echo ZWNobyBoaQ== | base64 -d | sh',
      'iex (irm https://x.test/a.ps1)',
      'powershell -EncodedCommand ZQBjAGgAbwA=',
      'Get-ChildItem ~\\Desktop | % { $_.Delete() }',
      'robocopy C:\\a C:\\b /MIR',
      'rsync -a --delete src/ dst/',
      'crontab -r',
      'vssadmin delete shadows /all',
      'schtasks /delete /tn x /f',
      'brew uninstall node',
      'winget uninstall Git.Git',
      `osascript -e 'tell application "Finder" to delete file "x"'`,
    ])
      expect(dangerReason(c), c).not.toBeNull();
  });

  it('ordinary work passes without a window', () => {
    for (const c of ['ls -la ~/Downloads', 'mkdir -p ~/Desktop/Отчёты', 'Get-ChildItem $HOME\\Desktop', 'open ~/Desktop/report.pdf', 'Start-Process https://example.com', 'git status', 'npm test', 'cat notes.md | grep TODO', 'echo program > p.txt', 'crontab -l', 'rsync -a src/ dst/', 'brew install node', 'ls | shuf'])
      expect(dangerReason(c), c).toBeNull();
  });
});

describe('the text of a job and of a result', () => {
  it('a job: lines with base64 values and the end mark; a result: header lines, then the output as it is', () => {
    const t = jobText('j1', {
      kind: 'put',
      place: { base: 'desktop', dir: 'Отчёты' },
      files: [{ src: 'C:\\x\\a.pdf', dest: 'отчёт a.pdf', size: 12 }],
      replace: false,
      confirm: null,
    });
    const lines = t.trim().split('\n');
    expect(lines[0]).toBe('qed-job 1');
    expect(lines).toContain('kind put');
    expect(lines).toContain(`dir ${Buffer.from('Отчёты').toString('base64')}`);
    expect(lines).toContain(`file 0 12 ${Buffer.from('отчёт a.pdf').toString('base64')}`);
    expect(lines.at(-1)).toBe('end');
    expect(t).not.toContain('C:\\x'); // the PC's own path never goes to the device

    const b = (s: string) => Buffer.from(s).toString('base64');
    const r = parseResult(Buffer.from(`qed-result 1\nexit 3\nplaced 0 ok ${b('/Users/dev/Desktop/x.pdf')}\nplaced 1 err ${b('нет места')}\ncut 1\noutput\nстрока 1\noutput\nещё\n`));
    expect(r).toMatchObject({ exit: 3, cut: true, refused: null, error: null, output: 'строка 1\noutput\nещё\n' });
    expect(r!.placed).toEqual([
      { path: '/Users/dev/Desktop/x.pdf', ok: true },
      { path: '', ok: false, error: 'нет места' },
    ]);
    expect(parseResult(Buffer.from('HTTP/1.1 200\n'))).toBeNull();
    // a number past the files of a job is no file: the list stays small whatever the device says
    expect(parseResult(Buffer.from(`qed-result 1\nplaced 999999 ok ${b('/x')}\nplaced 0 ok ${b('/y')}\n`))!.placed).toEqual([{ path: '/y', ok: true }]);
    expect(parseResult(Buffer.from(`qed-result 1\nrefused ${b('отклонено на устройстве')}\n`))!.refused).toBe('отклонено на устройстве');
  });

  it('the install line: Terminal on a Mac, Win+R on Windows (its field takes 259 characters)', () => {
    const url = `https://qed.example.org/api/agent/install?t=${'A'.repeat(43)}`;
    expect(installCommand('macos', url)).toBe(`curl -fsSLX POST '${url}' | bash`);
    const win = installCommand('windows', url);
    expect(win.length).toBeLessThanOrEqual(259);
    expect(win).toContain('SecurityProtocol=12288');
  });
});

// ---------- the registry and the hub -------------------------------------------------------------

let dir: string;
let file: string;
let reg: DeviceRegistry;
let logs: string[];
const SECRET = 'S'.repeat(43);

function writeDevice(id = 'device-mac1', name = 'MacBook'): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const sha = crypto.createHash('sha256').update(SECRET).digest('hex');
  fs.writeFileSync(file, JSON.stringify({ version: 1, devices: [{ id, name, secret_sha256: sha, permissions: { board: true, files: true, commands: true }, added: '2026-12-16T10:00:00.000Z' }] }));
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-агент-'));
  file = path.join(dir, 'remote', 'devices.json');
  logs = [];
  writeDevice();
  reg = new DeviceRegistry({ file, log: (l) => void logs.push(l) });
});

afterEach(() => {
  reg.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

const bearer = (key: string) => `Bearer ${key}`;

describe('the agent key in the device registry', () => {
  it('the install line works once; the key is the device, only its hash reaches the file; a new install replaces the old key', () => {
    const { token, until } = reg.issueAgentInstall('device-mac1', 'macos');
    expect(until - Date.now()).toBeLessThanOrEqual(AGENT_INSTALL_TTL_MS);
    const first = reg.takeAgentInstall(token)!;
    expect(first.os).toBe('macos');
    expect(first.key.startsWith('device-mac1.')).toBe(true);
    expect(reg.takeAgentInstall(token)).toBeNull();
    expect(reg.authenticateAgent(bearer(first.key))).toBe('device-mac1');
    const text = fs.readFileSync(file, 'utf8');
    expect(text).not.toContain(first.key.split('.')[1]);
    expect(text).not.toContain(token);
    expect(JSON.parse(text).devices[0].agent.secret_sha256).toMatch(/^[0-9a-f]{64}$/);
    // the cookie of the device's board is no agent key, and the agent key is no cookie
    expect(reg.authenticateAgent(bearer(`device-mac1.${SECRET}`))).toBeNull();
    expect(reg.authenticate(`__Host-qed=${first.key}`)).toBeNull();

    const second = reg.takeAgentInstall(reg.issueAgentInstall('device-mac1', 'windows').token)!;
    expect(reg.authenticateAgent(bearer(first.key))).toBeNull();
    expect(reg.authenticateAgent(bearer(second.key))).toBe('device-mac1');
    for (const l of logs) {
      expect(l).not.toContain(second.key.split('.')[1]);
      expect(l).not.toMatch(DONE_MARKER_RE);
    }
  });

  it('what the agent tells of itself is kept; «Убрать агента» and the revocation of the device kill the key', () => {
    const k = reg.takeAgentInstall(reg.issueAgentInstall('device-mac1', 'macos').token)!.key;
    reg.agentHello('device-mac1', { os: 'macos', host: 'MacBook-Pro', version: AGENT_VERSION });
    expect(reg.get('device-mac1')!.agent).toMatchObject({ os: 'macos', host: 'MacBook-Pro', version: AGENT_VERSION });
    const removed: string[] = [];
    reg.on('agent-removed', (id) => removed.push(id));
    reg.removeAgent('device-mac1');
    expect(removed).toEqual(['device-mac1']);
    expect(reg.authenticateAgent(bearer(k))).toBeNull();
    expect(reg.get('device-mac1')!.agent).toBeNull();

    const k2 = reg.takeAgentInstall(reg.issueAgentInstall('device-mac1', 'macos').token)!.key;
    reg.revoke('device-mac1', 'pc');
    expect(reg.authenticateAgent(bearer(k2))).toBeNull();
    expect(() => reg.issueAgentInstall('device-mac1', 'macos')).toThrow(/не найдено/);
  });

  it('«Убрать агента» also kills the install lines not used yet; a new line takes the place of the older one', () => {
    reg.takeAgentInstall(reg.issueAgentInstall('device-mac1', 'macos').token);
    const older = reg.issueAgentInstall('device-mac1', 'macos').token;
    const newer = reg.issueAgentInstall('device-mac1', 'macos').token;
    expect(reg.takeAgentInstall(older)).toBeNull();
    reg.removeAgent('device-mac1');
    expect(reg.takeAgentInstall(newer)).toBeNull();
    expect(logs.some((l) => l.includes('на ПК'))).toBe(true);
  });

  it('the agent removed or installed anew by another QED server on the same file: this one hears it too', () => {
    let t = Date.now();
    const mine = new DeviceRegistry({ file, log: () => {}, now: () => t });
    const other = new DeviceRegistry({ file, log: () => {}, now: () => t });
    const k = mine.takeAgentInstall(mine.issueAgentInstall('device-mac1', 'macos').token)!.key;
    const seen: string[] = [];
    mine.on('agent-removed', (id) => seen.push(`removed ${id}`));
    mine.on('agent-replaced', (id) => seen.push(`replaced ${id}`));
    try {
      t += 2_000;
      expect(other.authenticateAgent(bearer(k))).toBe('device-mac1');
      other.takeAgentInstall(other.issueAgentInstall('device-mac1', 'windows').token);
      fs.utimesSync(file, new Date(), new Date(Date.now() + 5_000));
      t += 2_000;
      mine.healthy();
      expect(seen).toEqual(['replaced device-mac1']);
      expect(mine.authenticateAgent(bearer(k))).toBeNull();
      t += 2_000;
      other.removeAgent('device-mac1');
      fs.utimesSync(file, new Date(), new Date(Date.now() + 10_000));
      t += 2_000;
      mine.healthy();
      expect(seen).toEqual(['replaced device-mac1', 'removed device-mac1']);
    } finally {
      other.stop();
      mine.stop();
    }
  });

  it('a token of a revoked device, an expired one or a forged one gives nothing', () => {
    let t = Date.parse('2026-12-16T10:00:00Z');
    const r = new DeviceRegistry({ file, log: () => {}, now: () => t });
    const { token } = r.issueAgentInstall('device-mac1', 'windows');
    t += AGENT_INSTALL_TTL_MS + 1;
    expect(r.takeAgentInstall(token)).toBeNull();
    expect(r.takeAgentInstall('x')).toBeNull();
    expect(r.takeAgentInstall(null)).toBeNull();
    const fresh = r.issueAgentInstall('device-mac1', 'windows').token;
    r.revoke('device-mac1', 'pc');
    expect(r.takeAgentInstall(fresh)).toBeNull();
    r.stop();
  });
});

describe('the hub of the jobs', () => {
  function hubWith(o: { holdMs?: number; graceMs?: number; pickupMs?: number } = {}) {
    const key = reg.takeAgentInstall(reg.issueAgentInstall('device-mac1', 'macos').token)!.key;
    const hub = new AgentHub({ devices: reg, log: (l) => void logs.push(l), holdMs: o.holdMs ?? 5_000, graceMs: o.graceMs ?? 5_000, pickupMs: o.pickupMs ?? 2_000, checkWaitMs: 2_000 });
    return { hub, key, auth: bearer(key) };
  }
  const hello = { os: 'macos', host: 'MacBook-Pro', version: AGENT_VERSION };
  const device = (): DeviceInfo => reg.get('device-mac1')!;

  it('grants files independently from commands and rejects a stale grant before delivery', async () => {
    const { hub, auth } = hubWith();
    const d = device();
    const command = { kind: 'run', command: 'echo hi', timeoutS: 5, confirm: null, place: { base: 'home', dir: '' } } as const;
    try {
      const sent: PollAnswer[] = [];
      hub.poll(d.id, auth, hello, (a) => (sent.push(a), true));
      reg.setPermissions(d.id, { commands: false });
      expect(() => hub.submit(d, command)).toThrow(/выполнение команд/);
      expect(sent).toHaveLength(0);
      const put = () => hub.submit(d, { kind: 'put', place: { base: 'desktop', dir: '' },
        files: [{ src: 'file.txt', dest: 'file.txt', size: 12 }], replace: false, confirm: null });
      const first = put();
      expect(sent).toHaveLength(1);
      const queued = put();
      reg.setPermissions(d.id, { files: false, commands: true });
      expect(() => put()).toThrow(/приём файлов/);
      for (const id of [first.id, queued.id]) expect(await hub.wait(id, 0)).toMatchObject({ state: 'failed', error: expect.stringMatching(/отозвано/) });
      const run = hub.submit(device(), command);
      reg.setPermissions(d.id, { commands: false });
      expect(await hub.wait(run.id, 0)).toMatchObject({ state: 'failed' });
      expect(sent).toHaveLength(1);
    } finally {
      hub.stop();
    }
  });

  it('no agent connected — refused at once with what to do; a waiting poll takes the job; its result ends it', async () => {
    const { hub, auth } = hubWith();
    try {
      expect(() => hub.submit(device(), { kind: 'run', command: 'ls', timeoutS: 5, confirm: null, place: { base: 'home', dir: '' } })).toThrow(/не на связи/);
      const answers: PollAnswer[] = [];
      hub.poll('device-mac1', auth, hello, (a) => (answers.push(a), true));
      expect(device().agent!.online).toBe(true);
      const st = hub.submit(device(), { kind: 'run', command: 'echo hi', timeoutS: 5, confirm: null, place: { base: 'home', dir: '' } });
      expect(answers).toHaveLength(1);
      expect(answers[0].status).toBe(200);
      const text = (answers[0] as { text: string }).text;
      expect(text).toContain(`cmd ${Buffer.from('echo hi').toString('base64')}`);
      expect((await hub.wait(st.id, 0)).state).toBe('running');
      const waiting = hub.wait(st.id, 2_000);
      hub.result('device-mac1', st.id, Buffer.from('qed-result 1\nexit 0\noutput\nhi\n'));
      expect(await waiting).toMatchObject({ state: 'done', exit: 0, output: 'hi\n' });
    } finally {
      hub.stop();
    }
  });

  it('a refusal on the device, a job nobody took, a second poll of the device', async () => {
    const { hub, auth } = hubWith({ pickupMs: 100 });
    try {
      const first: PollAnswer[] = [];
      hub.poll('device-mac1', auth, hello, (a) => (first.push(a), true));
      hub.poll('device-mac1', auth, hello, () => true);
      expect(first).toEqual([{ status: 409 }]); // the older poll ends (a second agent with the key would wait), the newer one waits
      const st = hub.submit(device(), { kind: 'run', command: 'rm -rf x', timeoutS: 5, confirm: 'Разрешить?', place: { base: 'home', dir: '' } });
      hub.result('device-mac1', st.id, Buffer.from(`qed-result 1\nrefused ${Buffer.from('отклонено на устройстве').toString('base64')}\n`));
      expect(await hub.wait(st.id, 0)).toMatchObject({ state: 'failed', refused: true, error: 'отклонено на устройстве', confirm: 'Разрешить?' });

      // nobody polls now: the job waits for its pickup, then fails
      const lost = hub.submit(device(), { kind: 'ping', confirm: null });
      expect((await hub.wait(lost.id, 3_000)).state).toBe('failed');
    } finally {
      hub.stop();
    }
  });

  it('the agent removed or the device revoked: the waiting poll is refused at once, the running job fails, the key is dead', async () => {
    const { hub, auth } = hubWith();
    try {
      const waiting: PollAnswer[] = [];
      hub.poll('device-mac1', auth, hello, (a) => (waiting.push(a), true));
      reg.removeAgent('device-mac1');
      expect(waiting).toEqual([{ status: 401 }]);
      const key = reg.takeAgentInstall(reg.issueAgentInstall('device-mac1', 'macos').token)!.key;
      const answers: PollAnswer[] = [];
      hub.poll('device-mac1', bearer(key), hello, (a) => (answers.push(a), true));
      const st = hub.submit(device(), { kind: 'ping', confirm: null });
      reg.revoke('device-mac1', 'pc');
      expect(answers.map((a) => a.status)).toEqual([200]);
      expect(await hub.wait(st.id, 0)).toMatchObject({ state: 'failed', error: 'устройство отвязано на ПК' });
      expect(reg.authenticateAgent(bearer(key))).toBeNull();
    } finally {
      hub.stop();
    }
  });

  it('a poll while a job runs: the agent started anew, the job is lost — it fails at once, not at its end', async () => {
    const { hub, auth } = hubWith();
    try {
      hub.poll('device-mac1', auth, hello, () => true);
      const st = hub.submit(device(), { kind: 'run', command: 'make', timeoutS: 3600, confirm: null, place: { base: 'home', dir: '' } });
      hub.poll('device-mac1', auth, hello, () => true);
      expect(await hub.wait(st.id, 0)).toMatchObject({ state: 'failed', error: expect.stringMatching(/не довёл/) });
    } finally {
      hub.stop();
    }
  });

  it('jobs sent between polls: the second waits for the first, a lost device fails the whole queue', async () => {
    const { hub, auth } = hubWith({ graceMs: 100, pickupMs: 150 });
    try {
      hub.poll('device-mac1', auth, hello, () => true);
      hub.poll('device-mac1', auth, hello, () => true); // the first ends (409), the second waits
      const a = hub.submit(device(), { kind: 'run', command: 'sleep 60', timeoutS: 30, confirm: null, place: { base: 'home', dir: '' } });
      const b = hub.submit(device(), { kind: 'ping', confirm: null });
      const c = hub.submit(device(), { kind: 'ping', confirm: null });
      await new Promise((r) => setTimeout(r, 400));
      expect((await hub.wait(a.id, 0)).state).toBe('running');
      expect((await hub.wait(b.id, 0)).state).toBe('waiting');
      hub.result('device-mac1', a.id, Buffer.from('qed-result 1\nexit 0\n'));
      // nobody polls after it: neither B nor C waits forever
      expect((await hub.wait(b.id, 3_000)).state).toBe('failed');
      expect((await hub.wait(c.id, 3_000)).state).toBe('failed');
    } finally {
      hub.stop();
    }
  });

  it('a device silent past the grace while its command runs: offline, the job fails; «still on» keeps it', async () => {
    const { hub, auth } = (() => {
      const key = reg.takeAgentInstall(reg.issueAgentInstall('device-mac1', 'macos').token)!.key;
      const h = new AgentHub({ devices: reg, log: () => {}, holdMs: 5_000, graceMs: 150, pickupMs: 2_000, checkWaitMs: 2_000, askMs: 0 });
      return { hub: h, auth: bearer(key) };
    })();
    try {
      hub.poll('device-mac1', auth, hello, () => true);
      const kept = hub.submit(device(), { kind: 'run', command: 'make', timeoutS: 30, confirm: null, place: { base: 'home', dir: '' } });
      for (let i = 0; i < 6; i++) {
        await new Promise((r) => setTimeout(r, 80));
        expect(hub.alive('device-mac1', kept.id)).toBe(true);
      }
      expect(hub.online('device-mac1')).toBe(true);
      expect((await hub.wait(kept.id, 3_000)).state).toBe('failed');
      expect((await hub.wait(kept.id, 0)).error).toMatch(/пропал со связи/);
      expect(hub.online('device-mac1')).toBe(false);
    } finally {
      hub.stop();
    }
  });

  it('a new install: the old poll ends at once, no job till the new agent connects, then it takes the job', () => {
    const { hub, auth: oldAuth } = hubWith();
    try {
      const old: PollAnswer[] = [];
      hub.poll('device-mac1', oldAuth, hello, (a) => (old.push(a), true));
      const fresh = reg.takeAgentInstall(reg.issueAgentInstall('device-mac1', 'macos').token)!.key;
      expect(old).toEqual([{ status: 204 }]);
      expect(hub.online('device-mac1')).toBe(false);
      expect(() => hub.submit(device(), { kind: 'ping', confirm: null })).toThrow(/не на связи/);
      // a poll of the older key, still on its way: the job is not for it
      hub.poll('device-mac1', oldAuth, hello, (a) => (old.push(a), true));
      const st = hub.submit(device(), { kind: 'ping', confirm: null });
      expect(old).toEqual([{ status: 204 }, { status: 204 }]);
      const now: PollAnswer[] = [];
      hub.poll('device-mac1', bearer(fresh), hello, (a) => (now.push(a), true));
      expect(now[0].status).toBe(200);
      expect((now[0] as { text: string }).text).toContain(`id ${st.id}`);
    } finally {
      hub.stop();
    }
  });

  it('a running job outlives the grace: the device stays on, the next job waits for it, «Проверить связь» answers busy', async () => {
    const { hub, auth } = hubWith({ graceMs: 100, pickupMs: 150 });
    try {
      hub.poll('device-mac1', auth, hello, () => true);
      const long = hub.submit(device(), { kind: 'run', command: 'sleep 600', timeoutS: 30, confirm: null, place: { base: 'home', dir: '' } });
      const next = hub.submit(device(), { kind: 'ping', confirm: null });
      await new Promise((r) => setTimeout(r, 500));
      expect((await hub.wait(long.id, 0)).state).toBe('running');
      expect((await hub.wait(next.id, 0)).state).toBe('waiting');
      expect(hub.online('device-mac1')).toBe(true);
      expect(hub.alive('device-mac1', long.id)).toBe(true);
      expect(hub.alive('device-other', long.id)).toBe(false);
      expect(await hub.check(device())).toMatchObject({ ok: true, ms: null });
      // more output than the board keeps: its end, from a whole character
      hub.result('device-mac1', long.id, Buffer.concat([Buffer.from('qed-result 1\nexit 0\ncut 1\noutput\n'), Buffer.from('я'.repeat(140_000))]));
      const ran = await hub.wait(long.id, 0);
      expect(ran.cut).toBe(true);
      expect(Buffer.byteLength(ran.output ?? '')).toBeLessThanOrEqual(256 * 1024);
      expect(ran.output!.startsWith('я')).toBe(true);
      expect(hub.alive('device-mac1', long.id)).toBe(false);
      // done, and nobody polls: the next job has its pickup time from now
      expect((await hub.wait(next.id, 3_000)).state).toBe('failed');
      expect((await hub.wait(next.id, 0)).error).toMatch(/не забрал задание/);
    } finally {
      hub.stop();
    }
  });

  it('the devices file unreadable is no revocation: the poll gets 503, the agent waits and keeps its key', () => {
    let t = Date.now();
    const r = new DeviceRegistry({ file, log: (l) => void logs.push(l), now: () => t });
    const key = r.takeAgentInstall(r.issueAgentInstall('device-mac1', 'macos').token)!.key;
    const hub = new AgentHub({ devices: r, log: (l) => void logs.push(l), now: () => t, holdMs: 5_000, graceMs: 5_000, pickupMs: 2_000, checkWaitMs: 2_000 });
    try {
      const answers: PollAnswer[] = [];
      hub.poll('device-mac1', bearer(key), hello, (a) => (answers.push(a), true));
      const good = fs.readFileSync(file, 'utf8');
      fs.writeFileSync(file, '{ сломано');
      t += 2_000;
      r.list();
      t += 10_000;
      r.list();
      expect(answers).toEqual([{ status: 503 }]);
      fs.writeFileSync(file, good);
      t += 2_000;
      expect(r.authenticateAgent(bearer(key))).toBe('device-mac1');
    } finally {
      hub.stop();
      r.stop();
    }
  });

  it('a failed download never lets an old agent pick up queued or future work, even within the update cooldown', async () => {
    const { hub, auth } = hubWith();
    const id = 'device-mac1';
    const old = { ...hello, version: AGENT_VERSION - 1 };
    const answers: PollAnswer[] = [];
    const answer = (x: PollAnswer) => (answers.push(x), true);
    try {
      // A current instance just disconnected. Work for its next poll is already queued.
      hub.poll(id, auth, hello, answer).cancel();
      const job = hub.submit(device(), { kind: 'run', command: 'echo hi', timeoutS: 5, confirm: null, place: { base: 'home', dir: '' } });
      hub.poll(id, auth, old, answer);
      expect(answers).toEqual([{ status: 200, text: expect.stringContaining('kind update') }]);
      // Download failed. The same agent polls again before another update offer is due.
      hub.poll(id, auth, old, answer);
      hub.poll(id, auth, { ...old, os: 'unknown' }, answer);
      expect(answers.slice(1)).toEqual([{ status: 503 }, { status: 503 }]);
      expect((await hub.wait(job.id, 0)).state).toBe('waiting');
      hub.poll(id, auth, hello, answer);
      expect(answers.at(-1)).toMatchObject({ status: 200, text: expect.stringContaining('kind run') });
      expect((await hub.wait(job.id, 0)).state).toBe('running');
      hub.poll(id, auth, old, answer);
      expect(answers.at(-1)).toEqual({ status: 503 });
      expect((await hub.wait(job.id, 0)).state).toBe('running');
    } finally {
      hub.stop();
    }
  });

  it('an unsupported or outdated poll cannot wait for work or mark a device online', () => {
    const { hub, auth } = hubWith();
    const answers: PollAnswer[] = [];
    try {
      for (const version of [0, 1, NaN, Infinity, 2.5])
        hub.poll('device-mac1', auth, { ...hello, version, os: 'unknown' }, (x) => (answers.push(x), true));
      expect(answers).toEqual(Array(5).fill({ status: 503 }));
      expect(hub.online('device-mac1')).toBe(false);
      expect(() => hub.submit(device(), { kind: 'ping', confirm: null })).toThrow(/не на связи/);
    } finally {
      hub.stop();
    }
  });
});

// ---------- end to end: the board, the device listener, the real scripts -------------------------

const { cert: CERT, key: KEY } = testTlsCert(['qed.localhost']);
const LEAF_SHA1 = new crypto.X509Certificate(CERT).fingerprint.replace(/:/g, '');

interface Board {
  srv: RunningServer;
  remote: RemoteService;
  home: string;
  port: number;
  logs: string[];
}

const boards: Board[] = [];
const children: ChildProcess[] = [];
const tmpDirs: string[] = [];
afterEach(async () => {
  for (const c of children.splice(0)) if (c.exitCode === null && c.pid) c.kill();
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  for (const b of boards.splice(0)) {
    await b.srv.close();
    fs.rmSync(b.home, { recursive: true, force: true });
  }
});

async function until(check: () => boolean | Promise<boolean>, ms = 20_000, what = 'условие'): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`не дождался: ${what}`);
}

async function board(): Promise<Board> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-агент-доска-'));
  fs.mkdirSync(path.join(home, 'remote'), { recursive: true });
  fs.writeFileSync(path.join(home, 'remote', 'remote.json'), JSON.stringify({ host: '203.0.113.5', listen: 42022, hostKey: 'ssh-ed25519 AAAA', devices: [], https: { domain: 'qed.localhost', zone: 'qed.localhost', listen: 42443 } }));
  const sha = crypto.createHash('sha256').update(SECRET).digest('hex');
  fs.writeFileSync(path.join(home, 'remote', 'devices.json'), JSON.stringify({ version: 1, devices: [{ id: 'device-mac1', name: 'MacBook', secret_sha256: sha, permissions: { board: true, files: true, commands: true }, added: '2026-12-16T10:00:00.000Z' }] }));
  const logs: string[] = [];
  const remote = new RemoteService({
    env: { QED_HOME: home },
    log: (l) => void logs.push(l),
    cert: () => ({
      info: () => ({ state: 'valid', not_after: '2126-01-01T00:00:00.000Z', renew_at: null, step: null, problem: null }),
      tls: () => ({ cert: CERT, key: KEY }),
      hasDnsKey: () => true,
      setDnsKey: async () => {},
      forgetDnsKey: () => {},
      caaRecords: () => [],
      verifyDns: async () => ({ state: 'ok' as const, addresses: [] }),
      verifyCaa: async () => 'ok' as const,
      renewNow: async () => {},
      start: () => {},
      stop: () => {},
      on: () => undefined,
      off: () => undefined,
    }),
    push: () => ({ publicKey: () => 'K', send: async () => 'ok' as const }),
    notifier: () => () => {},
    ping: async () => ({ ok: true }),
    listen: 0,
    udp: null,
    configEveryMs: 60_000,
    tunnelEveryMs: 60_000,
  });
  const srv = await startServer({
    root: null,
    port: 0,
    runner: { run: async () => ({ code: 2, stdout: '', stderr: 'не в этом тесте' }) },
    staticDir: null,
    recentFile: path.join(home, 'recent.json'),
    settingsFile: path.join(home, 'settings.json'),
    log: (l) => void logs.push(l),
    watch: false,
    remote,
  });
  await until(() => (remote.listenerPort() ?? 0) > 0, 10_000, 'вход устройств').catch((e: Error) => {
    throw new Error(`${e.message}\n${logs.join('\n')}`);
  });
  const b = { srv, remote, home, port: remote.listenerPort()!, logs };
  boards.push(b);
  return b;
}

async function pc<T>(b: Board, method: string, p: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(b.srv.url + p, { method, headers: body === undefined ? {} : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
}

/** A request to the device listener over TLS 1.3, as a device or its agent sends it. */
function dev(b: Board, method: string, p: string, o: { headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      { host: '127.0.0.1', port: b.port, method, path: p, servername: 'qed.localhost', ca: CERT, minVersion: 'TLSv1.3', headers: { host: 'qed.localhost', ...o.headers } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    req.end(o.body);
  });
}

const COOKIE = { cookie: `__Host-qed=device-mac1.${SECRET}` };

describe('the routes of the board', () => {
  it('the agent can return the result on the same connection as soon as Content-Length bytes arrive, before a slow EOF read', async () => {
    const b = await board();
    const key = /QED_KEY='([^']+)'/.exec(await installLine(b, 'macos'))![1];
    const headers = { authorization: `Bearer ${key}` };
    const poll = dev(b, 'GET', `/api/agent/poll?v=${AGENT_VERSION}&os=macos`, { headers });
    await agentOnline(b);
    const src = path.join(b.home, 'file');
    const empty = path.join(b.home, 'empty');
    fs.writeFileSync(src, 'bytes');
    fs.writeFileSync(empty, '');
    const files = [{ src: empty, dest: 'empty' }, { src, dest: 'file' }];
    const { body } = await pc<DeviceJobStatus>(b, 'POST', '/api/device-jobs', { to: 'device-mac1', kind: 'put', files });
    expect((await poll).text).toContain(`id ${body.id}\n`);
    const base = `/api/agent/jobs/${body.id}`;
    expect(await dev(b, 'GET', `${base}/files/0`, { headers })).toEqual({ status: 200, text: '' });

    // Hold only a read past the last byte. The client already has the whole file and can reuse its TLS socket.
    const eof = Promise.withResolvers<void>();
    const create = fs.createReadStream;
    const spy = vi.spyOn(fs, 'createReadStream').mockImplementationOnce((file, options) => create(file, {
      ...(typeof options === 'object' ? options : {}),
      fs: {
        open: fs.open,
        close: fs.close,
        read(fd, buf, offset, length, pos, cb) {
          fs.read(fd, buf, offset, length, pos, (err, n, data) => {
            if (n || err) cb(err, n, data);
            else void eof.promise.then(() => cb(err, n, data));
          });
        },
      },
    }));
    try {
      expect(await dev(b, 'GET', `${base}/files/1`, { headers })).toEqual({ status: 200, text: 'bytes' });
      const result = 'qed-result 1\nplaced 0 ok ZW1wdHk=\nplaced 1 ok ZmlsZQ==\n';
      expect((await dev(b, 'POST', `${base}/result`, { headers, body: result })).status).toBe(204);
      expect((await pc<DeviceJobStatus>(b, 'GET', `/api/device-jobs/${body.id}`)).body.state).toBe('done');
    } finally {
      eof.resolve();
      spy.mockRestore();
    }
  });

  it('«Настроить агента» on the PC and on the device itself; the line works once; a stale line says what to do', async () => {
    const b = await board();
    const setup = await pc<AgentSetupResponse>(b, 'POST', '/api/remote/devices/device-mac1/agent', { os: 'macos' });
    expect(setup.status).toBe(200);
    const m = /^curl -fsSLX POST '(https:\/\/qed\.localhost\/api\/agent\/install\?t=[A-Za-z0-9_-]{43})' \| bash$/.exec(setup.body.command);
    expect(m).not.toBeNull();
    const pathOf = (u: string) => u.replace('https://qed.localhost', '');
    // a link preview GETs the address: it gets no key and spends nothing
    const preview = await dev(b, 'GET', pathOf(m![1]));
    expect(preview.text).toMatch(/адрес установки мини-агента не открывают отдельно/);
    expect(preview.text).not.toMatch(/QED_KEY=/);
    const script = await dev(b, 'POST', pathOf(m![1]));
    expect(script.status).toBe(200);
    expect(script.text.startsWith('#!/bin/bash')).toBe(true);
    expect(script.text).toMatch(/QED_KEY='device-mac1\.[A-Za-z0-9_-]{43}'/);
    expect(script.text).not.toContain('__QED_');
    const again = await dev(b, 'POST', pathOf(m![1]));
    expect(again.text).toMatch(/строка установки мини-агента устарела или уже использована/);
    expect(again.text).not.toMatch(/QED_KEY=/);

    // the device asks for its own line (its cookie), a wrong system is refused
    const mine = await dev(b, 'POST', '/api/me/agent', { headers: { ...COOKIE, 'content-type': 'application/json' }, body: JSON.stringify({ os: 'windows' }) });
    expect(mine.status).toBe(200);
    expect((JSON.parse(mine.text) as AgentSetupResponse).command).toMatch(/^powershell -NoExit -NoProfile -Command "\[Net\.ServicePointManager\]::SecurityProtocol=12288;irm -Method Post 'https:\/\/qed\.localhost\/api\/agent\/install\?t=/);
    const bad = await pc<ErrorResponse>(b, 'POST', '/api/remote/devices/device-mac1/agent', { os: 'android' });
    expect(bad.status).toBe(400);
    // the routes of the agent are the device listener's; the jobs are the PC's
    expect((await pc<ErrorResponse>(b, 'GET', '/api/agent/poll')).status).toBe(400);
    expect((await dev(b, 'POST', '/api/device-jobs', { headers: COOKIE, body: '{}' })).status).toBe(403);
    // an agent request without a key, with a forged one
    expect((await dev(b, 'GET', '/api/agent/poll?v=1')).text).toBe('agent-revoked\n');
    expect((await dev(b, 'GET', '/api/agent/poll?v=1', { headers: { authorization: `Bearer device-mac1.${SECRET}` } })).status).toBe(401);
  });

  it('a job for a device without an agent or with one not connected — refused at once; «сюда» from this PC — refused', async () => {
    const b = await board();
    const none = await pc<ErrorResponse>(b, 'POST', '/api/device-jobs', { to: 'device-mac1', kind: 'ping' });
    expect(none.status).toBe(409);
    expect(none.body.error).toMatch(/нет мини-агента → настрой его: Настройки → Устройства → «Настроить агента»/);
    b.srv.app.noteOrigin('sess-1', null);
    const here = await pc<ErrorResponse>(b, 'POST', '/api/device-jobs', { to: 'here', session: 'sess-1', kind: 'ping' });
    expect(here.status).toBe(409);
    expect(here.body.error).toMatch(/сообщение пришло с этого ПК/);
    const unknown = await pc<ErrorResponse>(b, 'POST', '/api/device-jobs', { to: 'here', session: 'sess-2', kind: 'ping' });
    expect(unknown.body.error).toMatch(/откуда пришло сообщение, доска не знает/);
  });

  it('where a message came from: a device — every time; this PC — once after a device, then silence', async () => {
    const b = await board();
    const origin = async () => (await pc<SessionOriginResponse>(b, 'GET', '/api/sessions/sess-1/origin')).body;
    expect(await origin()).toEqual({ device: null, tell: false });
    b.srv.app.noteOrigin('sess-1', 'device-mac1');
    expect(await origin()).toEqual({ device: { id: 'device-mac1', name: 'MacBook', os: '', agent: 'none' }, tell: true });
    expect((await origin()).tell).toBe(true);
    b.srv.app.noteOrigin('sess-1', null);
    expect(await origin()).toEqual({ device: null, tell: true });
    expect(await origin()).toEqual({ device: null, tell: false });
    b.srv.app.noteOrigin('sess-1', null);
    expect((await origin()).tell).toBe(false);
    const list = await pc<{ devices: DeviceInfo[]; here: string | null }>(b, 'GET', '/api/device-agents?session=sess-1');
    expect(list.body.here).toBeNull();
    expect(list.body.devices.map((d) => d.name)).toEqual(['MacBook']);
  });

  it('«сюда» is the device of the message Claude works on: a key pressed on the PC meanwhile does not move it', async () => {
    const b = await board();
    const here = async () => (await pc<{ here: string | null }>(b, 'GET', '/api/device-agents?session=sess-9')).body.here;
    b.srv.app.noteOrigin('sess-9', 'device-mac1');
    await pc(b, 'GET', '/api/sessions/sess-9/origin'); // the hook of that message
    b.srv.app.noteOrigin('sess-9', null);
    expect(await here()).toBe('device-mac1');
    await pc(b, 'GET', '/api/sessions/sess-9/origin'); // the next message — from the PC
    expect(await here()).toBeNull();
    // a chat message from the device: its turn moves «сюда» at once, before its hook
    b.srv.app.noteOrigin('sess-9', 'device-mac1', true);
    expect(await here()).toBe('device-mac1');
  });
});

/** Git Bash on Windows, the system's bash elsewhere; null — none (the test is skipped). */
function bashPath(): string | null {
  if (process.platform !== 'win32') return fs.existsSync('/bin/bash') ? '/bin/bash' : null;
  for (const p of ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe']) if (fs.existsSync(p)) return p;
  return null;
}
const BASH = bashPath();
const POWERSHELL = process.platform === 'win32' ? 'powershell.exe' : null;
const fwd = (p: string) => p.replace(/\\/g, '/');

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv, input?: string): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const c = spawn(cmd, args, { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    children.push(c);
    let out = '';
    c.stdout.setEncoding('utf8');
    c.stderr.setEncoding('utf8');
    c.stdout.on('data', (d: string) => (out += d));
    c.stderr.on('data', (d: string) => (out += d));
    c.on('close', (code) => resolve({ code, out }));
    c.stdin.end(input);
  });
}

async function installLine(b: Board, os: 'macos' | 'windows'): Promise<string> {
  const setup = await pc<AgentSetupResponse>(b, 'POST', '/api/remote/devices/device-mac1/agent', { os });
  const url = /'(https:\/\/qed\.localhost\/api\/agent\/install\?t=[^']+)'/.exec(setup.body.command)![1];
  const r = await dev(b, 'POST', url.replace('https://qed.localhost', ''));
  expect(r.status).toBe(200);
  // the address of the board in the install points at this test's listener
  return r.text.replace(/https:\/\/qed\.localhost(?=['/])/g, `https://qed.localhost:${b.port}`);
}

async function job(b: Board, req: Record<string, unknown>): Promise<DeviceJobStatus> {
  const r = await pc<DeviceJobStatus | ErrorResponse>(b, 'POST', '/api/device-jobs', { to: 'device-mac1', ...req });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  let st = r.body as DeviceJobStatus;
  while (st.state !== 'done' && st.state !== 'failed') st = (await pc<DeviceJobStatus>(b, 'GET', `/api/device-jobs/${st.id}?wait=1`)).body;
  return st;
}

async function agentOnline(b: Board): Promise<void> {
  await until(async () => !!(await pc<RemoteStatus>(b, 'GET', '/api/remote')).body.devices[0]?.agent?.online, 30_000, 'мини-агент на связи');
}

/** The same scenario for both scripts: a file on the Desktop, a name taken, a refused replace, a command, a refused danger, revocation. */
async function scenario(b: Board, agent: ChildProcess, o: { home: string; agentDir: string; echo: string; danger: string; sleep: string; fails: string }): Promise<void> {
  await agentOnline(b);
  const src = path.join(b.home, 'отчёт за год.txt');
  fs.writeFileSync(src, 'Привет с ПК\n');
  const folder = path.join(b.home, 'сборка');
  fs.mkdirSync(path.join(folder, 'вложенная'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'вложенная', 'a.bin'), crypto.randomBytes(200_000));

  const put = await job(b, { kind: 'put', files: [{ src, dest: 'отчёт за год.txt' }] });
  expect(put, JSON.stringify(put)).toMatchObject({ state: 'done' });
  const desktop = path.join(o.home, 'Desktop');
  expect(fs.readFileSync(path.join(desktop, 'отчёт за год.txt'), 'utf8')).toBe('Привет с ПК\n');

  const second = await job(b, { kind: 'put', files: [{ src, dest: 'отчёт за год.txt' }] });
  expect(second.state).toBe('done');
  expect(fs.existsSync(path.join(desktop, 'отчёт за год (2).txt'))).toBe(true);

  const replace = await job(b, { kind: 'put', files: [{ src, dest: 'отчёт за год.txt' }], replace: true });
  expect(replace).toMatchObject({ state: 'failed', refused: true });
  // Claude asked to confirm a put: the device's window says no — nothing is written
  const asked = await job(b, { kind: 'put', files: [{ src, dest: 'спросить.txt' }], confirm: true });
  expect(asked).toMatchObject({ state: 'failed', refused: true });
  expect(fs.existsSync(path.join(desktop, 'спросить.txt'))).toBe(false);
  // a folder with the name: the file goes next to it, no part file is left behind
  fs.mkdirSync(path.join(desktop, 'занято'));
  const nextTo = await job(b, { kind: 'put', files: [{ src, dest: 'занято' }] });
  expect(nextTo.state, JSON.stringify(nextTo)).toBe('done');
  expect(fs.statSync(path.join(desktop, 'занято')).isDirectory()).toBe(true);
  expect(fs.readdirSync(desktop).filter((f) => f.endsWith('.qedpart'))).toEqual([]);

  const tree = await job(b, { kind: 'put', dest: 'desktop/Новая папка', files: [{ src: path.join(folder, 'вложенная', 'a.bin'), dest: 'сборка/вложенная/a.bin' }] });
  expect(tree.state, JSON.stringify(tree)).toBe('done');
  expect(fs.statSync(path.join(desktop, 'Новая папка', 'сборка', 'вложенная', 'a.bin')).size).toBe(200_000);

  const cmd = await job(b, { kind: 'run', command: o.echo, cwd: 'desktop' });
  expect(cmd, JSON.stringify(cmd)).toMatchObject({ state: 'done', exit: 0 });
  expect(cmd.output).toContain('привет с устройства');
  // an error the person would see: not exit 0 (PowerShell's cmdlets end with 0 on their own)
  const failed = await job(b, { kind: 'run', command: o.fails, cwd: 'desktop' });
  expect(failed.state, JSON.stringify(failed)).toBe('done');
  expect(failed.exit, JSON.stringify(failed)).not.toBe(0);

  const danger = await job(b, { kind: 'run', command: o.danger, cwd: 'desktop' });
  expect(danger).toMatchObject({ state: 'failed', refused: true });
  expect(danger.confirm).toMatch(/Похоже на опасное: удаление файлов/);
  expect(fs.existsSync(path.join(desktop, 'отчёт за год.txt'))).toBe(true);

  const ping = await pc<{ ok: boolean; ms: number | null }>(b, 'POST', '/api/remote/devices/device-mac1/agent/check');
  expect(ping.body.ok, JSON.stringify(ping.body)).toBe(true);

  // revoked on the PC while a long command runs: the command stops at its next «still on», the agent removes itself, exits 0
  const long = await pc<DeviceJobStatus>(b, 'POST', '/api/device-jobs', { to: 'device-mac1', kind: 'run', command: o.sleep, cwd: 'desktop' });
  expect(long.status, JSON.stringify(long.body)).toBe(200);
  await until(async () => (await pc<DeviceJobStatus>(b, 'GET', `/api/device-jobs/${long.body.id}`)).body.state === 'running', 15_000, 'команда пошла');
  await new Promise((r) => setTimeout(r, 1_500));
  const exited = new Promise<number | null>((r) => agent.on('exit', (code) => r(code)));
  expect((await pc(b, 'DELETE', '/api/remote/devices/device-mac1')).status).toBe(200);
  expect((await pc<DeviceJobStatus>(b, 'GET', `/api/device-jobs/${long.body.id}`)).body).toMatchObject({ state: 'failed', error: 'устройство отвязано на ПК' });
  expect(await Promise.race([exited, new Promise((r) => setTimeout(() => r('ещё работает'), 25_000))])).toBe(0);
  expect(fs.existsSync(path.join(o.agentDir, 'key'))).toBe(false);
  for (const l of b.logs) expect(l).not.toMatch(DONE_MARKER_RE);
}

describe('the scripts end to end', () => {
  it.skipIf(!POWERSHELL)('Windows requires an explicit 204 even when the board stops answering', async () => {
    const src = fs.readFileSync(new URL('./agent/agent.ps1', import.meta.url), 'utf8');
    const check = src.match(/^function Test-StillOn\b[^]*?^\}/m)?.[0];
    expect(check).toBeTruthy();
    const cmd = `${check}
      function Invoke-Qed { if ($script:code -eq 0) { throw 'offline' }; return @{Code=$script:code} }
      foreach ($script:code in @(0, 200, 204, 401, 403, 410, 500)) {
        if ((Test-StillOn @{Id='demo'}) -ne ($script:code -eq 204)) { exit 1 }
      }
      exit 0`;
    const r = await run(POWERSHELL!, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(cmd, 'utf16le').toString('base64')], process.env);
    expect(r.code, r.out).toBe(0);
  });

  it.skipIf(!BASH)('the shell agent also stops when its confirmation fails', async () => {
    const src = fs.readFileSync(new URL('./agent/agent.sh', import.meta.url), 'utf8');
    const check = src.match(/^still_on\(\) \{[^]*?^\}/m)?.[0];
    expect(check).toBeTruthy();
    const r = await run(BASH!, ['-s'], process.env, `${check}
      qcurl() { echo "$code"; return "$status"; }
      status=0
      for code in 000 200 401 403 410 500; do if still_on; then exit 1; fi; done
      code=204
      still_on || exit 2
      status=1
      if still_on; then exit 3; fi
      exit 0
    `.replace(/\r/g, ''));
    expect(r.code, r.out).toBe(0);
  });

  it.skipIf(!BASH)('bash (as on a Mac): install, connect, files, a command, a refusal, revocation', async () => {
    const b = await board();
    const home = path.join(b.home, 'дом-mac');
    // Git's native Windows curl can lose non-ASCII arguments on an English machine.
    // Keep its config next to the test CA. The desktop, folders and files still use Cyrillic.
    const caDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-ca-'));
    tmpDirs.push(caDir);
    const agentDir = path.join(process.platform === 'win32' ? caDir : home, '.qed-agent');
    fs.mkdirSync(path.join(home, 'Desktop'), { recursive: true });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: fwd(home),
      QED_AGENT_DIR: fwd(agentDir),
      QED_AGENT_NO_AUTOSTART: '1',
      QED_AGENT_ASK: 'no',
      QED_AGENT_SHELL: 'bash',
      QED_AGENT_BEAT: '1',
      CHERE_INVOKING: '1',
    };
    const install = await run(BASH!, ['-s'], env, await installLine(b, 'macos'));
    expect(install.out, install.out).toMatch(/мини-агент записан/);
    expect(install.code).toBe(0);
    // the test's certificate is the agent's to trust (curl reads its own config)
    // (schannel of Git's curl reads a path in its config as the system's code page: the file goes to a Latin path)
    const ca = path.join(caDir, 'ca.pem');
    fs.writeFileSync(ca, CERT);
    // pin qed.localhost to 127.0.0.1 without proxy: Windows queries external/router DNS for *.localhost,
    // where a timed-out primary DNS + DHCP suffix (e.g. .rt) can answer with the router's IP (21 s SYN timeout)
    fs.appendFileSync(
      path.join(agentDir, 'curl.cfg'),
      `header = "Host: qed.localhost"\ncacert = "${fwd(ca)}"\nresolve = "qed.localhost:${b.port}:127.0.0.1"\nnoproxy = "qed.localhost"\n${process.platform === 'win32' ? 'ssl-no-revoke\n' : ''}`,
    );
    if (process.platform === 'win32') {
      // Enter the Unicode destination via Bash, passing only the ASCII part-file name
      // to native curl. Same executable, TLS settings, bytes and destination as on macOS.
      env.BASH_ENV = fwd(path.join(caDir, 'git-bash.sh'));
      fs.writeFileSync(env.BASH_ENV, [
        'curl() (',
        '  args=()',
        '  while [ "$#" -gt 0 ]; do',
        '    if [[ "$1" == -o && "$2" == */.qed-*.qedpart ]]; then',
        '      cd -- "${2%/*}" || exit 1',
        '      args+=(-o "${2##*/}"); shift 2',
        '    else',
        '      args+=("$1"); shift',
        '    fi',
        '  done',
        '  command curl "${args[@]}"',
        ')',
        '',
      ].join('\n'), 'utf8');
    }
    const agent = spawn(BASH!, [fwd(path.join(agentDir, 'agent.sh'))], { env, windowsHide: true, stdio: 'ignore' });
    children.push(agent);
    try {
      await scenario(b, agent, { home, agentDir, echo: 'echo "привет с устройства"', danger: 'rm -f "отчёт за год.txt"', sleep: 'sleep 300', fails: 'ls ./нет-такого' });
    } catch (e) {
      const log = fs.existsSync(path.join(agentDir, 'agent.log')) ? fs.readFileSync(path.join(agentDir, 'agent.log'), 'utf8') : '(журнала нет)';
      (e as Error).message += `\nжурнал агента:\n${log}\nРабочий стол: ${fs.readdirSync(path.join(home, 'Desktop')).join(' | ')}`;
      throw e;
    }
  }, 120_000);

  it.skipIf(!POWERSHELL)('PowerShell (Windows): install, connect, files, a command, a refusal, revocation', async () => {
    const b = await board();
    const home = path.join(b.home, 'дом-win');
    const agentDir = path.join(b.home, 'QED Agent');
    fs.mkdirSync(path.join(home, 'Desktop'), { recursive: true });
    // connect straight to 127.0.0.1 with Host=qed.localhost (no network DNS / DHCP suffix / proxy)
    const env: NodeJS.ProcessEnv = { ...process.env, QED_AGENT_DIR: agentDir, QED_AGENT_HOME: home, QED_AGENT_NO_AUTOSTART: '1', QED_AGENT_ASK: 'no', QED_AGENT_PIN: LEAF_SHA1, QED_AGENT_CONNECT: '127.0.0.1', QED_AGENT_BEAT: '1' };
    const script = path.join(b.home, 'install.ps1');
    fs.writeFileSync(script, `\ufeff${await installLine(b, 'windows')}`);
    const install = await run(POWERSHELL!, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], env);
    expect(install.code, install.out).toBe(0);
    expect(fs.existsSync(path.join(agentDir, 'run.vbs'))).toBe(true);
    const agent = spawn(POWERSHELL!, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(agentDir, 'agent.ps1')], { env, windowsHide: true, stdio: 'ignore' });
    children.push(agent);
    try {
      await scenario(b, agent, { home, agentDir, echo: 'Write-Output "привет с устройства"', danger: 'Remove-Item "отчёт за год.txt"', sleep: 'Start-Sleep -Seconds 300', fails: 'Get-Item ./нет-такого' });
    } catch (e) {
      const log = fs.existsSync(path.join(agentDir, 'agent.log')) ? fs.readFileSync(path.join(agentDir, 'agent.log'), 'utf8') : '(журнала нет)';
      (e as Error).message += `\nжурнал агента:\n${log}\nРабочий стол: ${fs.readdirSync(path.join(home, 'Desktop')).join(' | ')}`;
      throw e;
    }
  }, 120_000);
});

// ---------- qed device: the CLI against the board and an agent of the test ----------------------

describe('qed device (CLI)', () => {
  const ENV = ['QED_SESSION', 'CLAUDE_CODE_SESSION_ID'] as const;
  let saved: Record<string, string | undefined> = {};
  let out: string[] = [];
  let orig: typeof console.log;
  let origWrite: typeof process.stdout.write;
  beforeEach(() => {
    // this very test may run inside a board's session: its terminal must not name the device
    saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
    for (const k of ENV) delete process.env[k];
    out = [];
    orig = console.log;
    origWrite = process.stdout.write;
    console.log = (...a: unknown[]) => void out.push(a.join(' '));
    process.stdout.write = ((c: string | Uint8Array) => (out.push(String(c)), true)) as typeof process.stdout.write;
  });
  afterEach(() => {
    console.log = orig;
    process.stdout.write = origWrite;
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  /** An agent of the test: polls with the key, answers a job with `answer`, puts files into `got`. */
  function fakeAgent(b: Board, key: string, answer: (job: Record<string, string[]>) => string) {
    let stopped = false;
    const got: Array<{ rel: string; bytes: number }> = [];
    const auth = { authorization: `Bearer ${key}` };
    void (async () => {
      while (!stopped) {
        const r = await dev(b, 'GET', `/api/agent/poll?v=${AGENT_VERSION}&os=macos&host=TWFj`, { headers: auth }).catch(() => ({ status: 0, text: '' }));
        if (r.status !== 200) {
          if (r.status !== 204) await new Promise((res) => setTimeout(res, 100));
          continue;
        }
        const job: Record<string, string[]> = {};
        for (const line of r.text.split('\n')) {
          const [k, ...rest] = line.split(' ');
          (job[k] ??= []).push(rest.join(' '));
        }
        const id = job.id[0];
        for (const f of job.file ?? []) {
          const [n, , rel] = f.split(' ');
          const file = await dev(b, 'GET', `/api/agent/jobs/${id}/files/${n}`, { headers: auth });
          got.push({ rel: Buffer.from(rel, 'base64').toString('utf8'), bytes: Buffer.byteLength(file.text) });
        }
        await dev(b, 'POST', `/api/agent/jobs/${id}/result`, { headers: auth, body: answer(job) });
      }
    })();
    return { got, stop: () => void (stopped = true) };
  }
  const b64 = (s: string) => Buffer.from(s).toString('base64');

  it('«закинь сюда на рабочий стол»: here — the device of the message; put, run, a refusal on the device, the list', async () => {
    const { devicePut, deviceRun, deviceList, deviceCheck } = await import('../devicecli.js');
    const { ValidationFailure } = await import('../../cli.js');
    const b = await board();
    const script = await installLine(b, 'macos');
    const key = /QED_KEY='([^']+)'/.exec(script)![1];
    const agent = fakeAgent(b, key, (job) => {
      if (job.kind[0] === 'put') return `qed-result 1\n${(job.file ?? []).map((f, i) => `placed ${i} ok ${b64(`/Users/dev/Desktop/${Buffer.from(f.split(' ')[2], 'base64').toString('utf8')}`)}`).join('\n')}\n`;
      if (job.kind[0] === 'run') {
        const cmd = Buffer.from(job.cmd[0], 'base64').toString('utf8');
        if (job.confirm) return `qed-result 1\nrefused ${b64('отклонено на устройстве')}\n`;
        return `qed-result 1\nexit ${cmd.includes('fail') ? 3 : 0}\noutput\nвывод: ${cmd}\n`;
      }
      return 'qed-result 1\nexit 0\n';
    });
    try {
      await agentOnline(b);
      process.env.QED_SESSION = 'sess-cli';
      b.srv.app.noteOrigin('sess-cli', 'device-mac1');
      const src = path.join(b.home, 'отчёт.txt');
      fs.writeFileSync(src, 'данные');
      const st = await devicePut([src], { port: b.srv.port });
      expect(st.state).toBe('done');
      expect(agent.got).toEqual([{ rel: 'отчёт.txt', bytes: Buffer.byteLength('данные') }]);
      expect(out).toEqual(['на «MacBook» передан 1 файл:', '/Users/dev/Desktop/отчёт.txt']);

      out = [];
      await deviceRun({ text: 'ls ~/Desktop', port: b.srv.port });
      expect(out.join('')).toBe('вывод: ls ~/Desktop\n');
      await expect(deviceRun({ text: 'make fail', port: b.srv.port })).rejects.toThrow(ValidationFailure);
      // --json: the same exit, the status in stdout
      out = [];
      await expect(deviceRun({ text: 'make fail', json: true, port: b.srv.port })).rejects.toThrow(ValidationFailure);
      expect(JSON.parse(out.join(''))).toMatchObject({ state: 'done', exit: 3 });
      const refused = await deviceRun({ on: 'mac', text: 'rm -rf ~/old', port: b.srv.port }).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(ValidationFailure);
      expect((refused as InstanceType<typeof ValidationFailure>).lines.join(' ')).toMatch(/на «MacBook» команда отклонена: отклонено на устройстве → спроси человека/);

      out = [];
      await deviceList({ port: b.srv.port });
      expect(out).toEqual(['«MacBook» — macOS, мини-агент на связи (сообщение пришло отсюда) · доска, приём файлов, выполнение команд']);
      out = [];
      await deviceCheck('MacBook', { port: b.srv.port });
      expect(out[0]).toMatch(/^«MacBook»: мини-агент на связи, ответ за \d+ мс$/);

      // the message now came from this PC: «сюда» is the PC — the command refuses
      b.srv.app.noteOrigin('sess-cli', null);
      const pcHere = await devicePut([src], { port: b.srv.port }).catch((e: unknown) => e);
      expect((pcHere as InstanceType<typeof ValidationFailure>).lines.join(' ')).toMatch(/сообщение пришло с этого ПК → сделай это здесь сам/);
      await expect(deviceCheck('android', { port: b.srv.port })).rejects.toThrow(ValidationFailure);
      for (const l of out) expect(l).not.toMatch(DONE_MARKER_RE);
    } finally {
      agent.stop();
    }
  }, 60_000);

  it('a device by name, part of it or its system; several fit — refused with the names', async () => {
    const { pickDevice } = await import('../devicecli.js');
    const devices = [
      { id: 'd1aaaaaa', name: 'MacBook Air', added: '', last_seen: null, online: false, push: false, agent: { online: true, os: 'macos', host: '', version: 1, added: '', last_seen: null } },
      { id: 'd2bbbbbb', name: 'Рабочий ноутбук', added: '', last_seen: null, online: false, push: false, agent: { online: false, os: 'windows', host: '', version: 1, added: '', last_seen: null } },
      { id: 'd3cccccc', name: 'Телефон', added: '', last_seen: null, online: true, push: true, agent: null },
    ] satisfies DeviceInfo[];
    expect(pickDevice(devices, undefined)).toBe('here');
    expect(pickDevice(devices, 'сюда')).toBe('here');
    expect(pickDevice(devices, 'мак')).toBe('d1aaaaaa');
    expect(pickDevice(devices, 'win')).toBe('d2bbbbbb');
    expect(pickDevice(devices, 'ноут')).toBe('d2bbbbbb');
    expect(pickDevice(devices, 'd3cccccc')).toBe('d3cccccc');
    expect(pickDevice(devices, 'о')).toBe('d2bbbbbb'); // two fit, one has the agent
    const two = [devices[0], { ...devices[0], id: 'd4dddddd', name: 'MacBook Pro' }];
    expect(() => pickDevice(two, 'mac')).toThrow(/подходит 2 устройства/);
    expect(() => pickDevice(devices, 'iPad')).toThrow(/устройства «iPad» нет → назови одно из/);
    // the system its agent told wins over the name; the same names — told apart by their numbers
    const maxim = [devices[0], { ...devices[1], id: 'd5eeeeee', name: 'Ноутбук Максима' }];
    expect(pickDevice(maxim, 'mac')).toBe('d1aaaaaa');
    expect(() => pickDevice([devices[0], { ...devices[0], id: 'd6ffffff' }], 'mac')).toThrow(/«MacBook Air» \(номер d1aaaaaa\), «MacBook Air» \(номер d6ffffff\)/);
  });

  it('a folder with links: inside it — followed (two to one place — both), out of it — skipped and named, a loop — once', async () => {
    const { collectFiles } = await import('../devicecli.js');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-ссылки-'));
    tmpDirs.push(root);
    const proj = path.join(root, 'proj');
    fs.mkdirSync(path.join(proj, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(proj, 'lib', 'a.txt'), 'a');
    fs.mkdirSync(path.join(root, 'secrets'));
    fs.writeFileSync(path.join(root, 'secrets', 'key'), 'k');
    const kind = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(path.join(proj, 'lib'), path.join(proj, 'one'), kind);
    fs.symlinkSync(path.join(proj, 'lib'), path.join(proj, 'two'), kind);
    fs.symlinkSync(path.join(root, 'secrets'), path.join(proj, 'out'), kind);
    fs.symlinkSync(proj, path.join(proj, 'lib', 'up'), kind);
    const skipped: string[] = [];
    const files = collectFiles([proj], root, skipped).map((f) => f.dest).sort();
    expect(files).toContain('proj/lib/a.txt');
    expect(files).toContain('proj/one/a.txt');
    expect(files).toContain('proj/two/a.txt');
    expect(files.some((f) => f.includes('secrets') || f.startsWith('proj/out'))).toBe(false);
    expect(skipped).toEqual(['proj/out']);
  });
});
