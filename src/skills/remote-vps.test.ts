import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readRemoteHttps } from '../shared/remote.js';
import { claimsDone } from '../shared/schema.js';
import {
  REMOTE_FILES,
  VPS_SCRIPT,
  parseVpsOutput,
  readSetup,
  readTunnelState,
  remoteStatus,
  remoteVps,
  tunnelForwards,
  tunnelStateText,
  type Proc,
  type ProcRunner,
  type RemoteDeps,
} from './remote.js';
import { pathOf, testBash } from '../../test/helpers/programs.js';

/**
 * bash by full path, the same whoever runs the tests (T-238): bare `bash` in the board's PATH was WSL's, and these
 * tests skipped in its merge checks; in a merge check with no bash they fail with the reason instead.
 */
const BASH = testBash();

/** a real ed25519 public key in OpenSSH form: string "ssh-ed25519" + string <32 raw bytes> */
function ed25519Line(comment = 'test'): string {
  const { publicKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const str = (b: Buffer) => Buffer.concat([Buffer.from([0, 0, 0, b.length]), b]);
  const blob = Buffer.concat([str(Buffer.from('ssh-ed25519')), str(raw)]).toString('base64');
  return `ssh-ed25519 ${blob} ${comment}`.trim();
}

const NGINX_SAMPLE = `user www-data;
worker_processes auto;
pid /run/nginx.pid;
include /etc/nginx/modules-enabled/*.conf;

events {
\tworker_connections 768;
}

stream {
    map $ssl_preread_server_name $sni_upstream {
        default $sni_auto;
        "" 127.0.0.1:8081;
        wakatime.com wakatime.com:443;
        www.wakatime.com www.wakatime.com:443;
    }

    map $ssl_preread_server_name $sni_auto {
        default 127.0.0.1:8443;
    }

    server {
        listen 443;
        proxy_pass $sni_upstream;
        ssl_preread on;
        proxy_timeout 10m;
    }
}

http {
\tinclude /etc/nginx/mime.types;
\tinclude /etc/nginx/sites-enabled/*;
}
`;

/**
 * nginx -V/-v/-t/-s reload; flag files in $FAKE_NGINX_DIR: fail-test (broken before us), fail-test-new (refuses our
 * include), no-stream (no stream module: `stream {` is an unknown directive), fail-reload, fail-bind (the reload keeps
 * the old config: 443 stays free). A reload with a stream server on 443 writes the line of `ss` (FAKE_SS) that says so.
 */
const FAKE_NGINX = `#!/bin/bash
d=$FAKE_NGINX_DIR
case "$1" in
  -V) printf 'nginx version: nginx/1.24.0 (Ubuntu)\\nconfigure arguments: --with-stream=dynamic --with-stream_ssl_module %s\\n' "\${FAKE_NGINX_PREREAD---with-stream_ssl_preread_module}" >&2 ;;
  -v) echo 'nginx version: nginx/1.24.0 (Ubuntu)' >&2 ;;
  -t)
    echo "-t" >>"$d/log"
    if [ -f "$d/fail-test" ]; then printf 'nginx: [emerg] unknown directive "foo" in %s:3\\nnginx: configuration file %s test failed\\n' "$QED_NGINX_CONF" "$QED_NGINX_CONF" >&2; exit 1; fi
    if [ -f "$d/no-stream" ] && grep -q '^stream {' "$QED_NGINX_CONF"; then printf 'nginx: [emerg] unknown directive "stream" in %s:20\\nnginx: configuration file %s test failed\\n' "$QED_NGINX_CONF" "$QED_NGINX_CONF" >&2; exit 1; fi
    if [ -f "$d/fail-test-new" ] && grep -q "include $QED_SNI_FILE;" "$QED_NGINX_CONF"; then printf 'nginx: [emerg] conflicting parameter "qed.example.com"\\nnginx: configuration file %s test failed\\n' "$QED_NGINX_CONF" >&2; exit 1; fi
    if grep -q "include $QED_SNI_FILE;" "$QED_NGINX_CONF" && [ ! -f "$QED_SNI_FILE" ]; then echo "nginx: [emerg] open() \\"$QED_SNI_FILE\\" failed (2: No such file or directory)" >&2; exit 1; fi
    echo "nginx: configuration file $QED_NGINX_CONF test is successful" >&2 ;;
  -s)
    echo "reload" >>"$d/log"
    if [ -f "$d/fail-reload" ]; then echo 'nginx: [error] invalid PID number "" in "/run/nginx.pid"' >&2; exit 1; fi
    if [ ! -f "$d/fail-bind" ] && grep -q '^        listen 443;' "$QED_NGINX_CONF"; then echo 'LISTEN 0 511 0.0.0.0:443 0.0.0.0:* users:(("nginx",pid=1,fd=6))' >"$d/ss.state"; else rm -f "$d/ss.state"; fi ;;
  *) exit 2 ;;
esac
`;

/**
 * vps.sh main as root would run it, with the root-only commands as bash functions over a state folder: the users,
 * sshd (-t, -T, -V), systemctl, ss, userdel/pkill. The owner's state after T-033: both users, qed.conf for 42022, the
 * PC key and the old key, the channel listening on 42022.
 */
const VPS_STUBS = String.raw`
D=$QED_STATE
PATH="$D/bin:$PATH"
CONF="$D/etc/ssh/sshd_config.d/qed.conf"
MAIN="$D/etc/ssh/sshd_config"
find_nologin() { NOLOGIN=/usr/sbin/nologin; }
id() {
  case "$*" in
    -u) echo 0 ;;
    -un) echo root ;;
    "-u qed-pc" | "-u qed-jump") if [ -f "$D/users/$2" ]; then echo 1000; else return 1; fi ;;
    *) command id "$@" ;;
  esac
}
useradd() { local u=${"$"}{!#}; mkdir -p "$D/data/$u" "$D/users"; : >"$D/users/$u"; echo "useradd $u" >>"$D/log"; }
usermod() { :; }
userdel() { local u=${"$"}{!#}; rm -f "$D/users/$u"; echo "userdel $*" >>"$D/log"; }
pkill() { echo "pkill $*" >>"$D/log"; }
getent() { if [ "$1" = passwd ] && [ -f "$D/users/$2" ]; then echo "$2:x:999:999::$D/data/$2:/usr/sbin/nologin"; else return 2; fi; }
install() {
  local dir=0 a=()
  while [ $# -gt 0 ]; do case "$1" in -d) dir=1 ;; -m | -o | -g) shift ;; *) a+=("$1") ;; esac; shift; done
  if [ $dir = 1 ]; then mkdir -p "${"$"}{a[@]}"; else : >"${"$"}{a[1]}"; fi
}
chown() { :; }
ss() { cat "$D/ss.out" 2>/dev/null || true; }
systemctl() {
  case "$1" in
    is-active) shift; [ "$1" = --quiet ] && shift; case "$1" in ssh) return 0 ;; nginx) if [ -f "$D/nginx-down" ]; then return 3; fi; return 0 ;; *) return 3 ;; esac ;;
    reload) echo "reload $2" >>"$D/log"; if [ "$2" = nginx ] && [ -f "$D/fail-reload" ]; then return 1; fi; return 0 ;;
  esac
}
main "$@"
`;

const FAKE_SSHD = `#!/bin/bash
D=$QED_STATE
case "$1" in
  -t) echo "sshd -t" >>"$D/log"; if [ -f "$D/fail-sshd" ]; then echo "qed.conf line 3: Bad configuration option: Foo" >&2; exit 255; fi ;;
  -T) grep -h -E 'PermitListen|PermitOpen' "$D/etc/ssh/sshd_config.d/qed.conf" 2>/dev/null | head -1 | tr 'A-Z' 'a-z' | sed 's/^ *//' ;;
  -V) echo "OpenSSH_9.6p1 Ubuntu-3ubuntu13.5" >&2 ;;
esac
`;

describe.skipIf(BASH.skip)('vps.sh main on a stubbed root (the owner\'s state after T-033): setup, refusals, put-backs', () => {
  const made: string[] = [];
  afterEach(() => {
    for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });
  /** MSYS form without a drive colon (getent lines are colon-separated): C:\a\b → /c/a/b */
  const posix = (p: string) => p.replace(/^([A-Za-z]):[\\/]/, (_, d: string) => `/${d.toLowerCase()}/`).replace(/\\/g, '/');
  const PC = 'AAAAC3NzaC1lZDI1NTE5AAAAIOldPcKey0000000000000000000000000000000000';
  const MAC = 'AAAAC3NzaC1lZDI1NTE5AAAAICClv4/M4i5Yzu9IbC8kIODXW0k0+HOiuwitTphKG34e';

  function state() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-vps-main-'));
    made.push(dir);
    const p = (...a: string[]) => path.join(dir, ...a);
    for (const d of ['bin', 'users', 'etc/ssh/sshd_config.d', 'etc/nginx', 'data/qed-pc/.ssh', 'data/qed-jump/.ssh']) fs.mkdirSync(p(d), { recursive: true });
    fs.writeFileSync(p('bin', 'sshd'), FAKE_SSHD);
    fs.writeFileSync(p('bin', 'nginx'), FAKE_NGINX);
    fs.writeFileSync(p('etc', 'nginx', 'nginx.conf'), NGINX_SAMPLE);
    fs.writeFileSync(p('etc', 'ssh', 'sshd_config'), 'Include /etc/ssh/sshd_config.d/*.conf\nPort 22\n');
    fs.writeFileSync(p('users', 'qed-pc'), '');
    fs.writeFileSync(p('users', 'qed-jump'), '');
    fs.writeFileSync(p('data', 'qed-pc', '.ssh', 'authorized_keys'), `restrict,port-forwarding,permitlisten="127.0.0.1:42022" ssh-ed25519 ${PC} qed-pc\n`);
    fs.writeFileSync(p('data', 'qed-jump', '.ssh', 'authorized_keys'), `restrict,port-forwarding,permitopen="127.0.0.1:42022" ssh-ed25519 ${MAC} qed-device:old\n`);
    fs.writeFileSync(p('etc', 'ssh', 'sshd_config.d', 'qed.conf'), '# QED (T-033)\nMatch User qed-pc\n    PermitListen 127.0.0.1:42022\nMatch User qed-jump\n    PermitOpen 127.0.0.1:42022\n');
    fs.writeFileSync(p('ss.out'), 'State Recv-Q Send-Q Local Address:Port Peer Address:Port Process\nLISTEN 0 128 127.0.0.1:42022 0.0.0.0:* users:(("sshd",pid=4242,fd=9))\n');
    const main = (args: string[]) => {
      const r = spawnSync(pathOf(BASH), ['-c', `. "$0"; ${VPS_STUBS}`, posix(VPS_SCRIPT), ...args], {
        encoding: 'utf8',
        windowsHide: true,
        env: {
          ...process.env,
          QED_VPS_LIB: '1',
          QED_STATE: posix(dir),
          QED_NGINX: posix(p('bin', 'nginx')),
          QED_NGINX_CONF: posix(p('etc', 'nginx', 'nginx.conf')),
          QED_SNI_FILE: posix(p('etc', 'nginx', 'qed-sni.conf')),
          FAKE_NGINX_DIR: posix(dir),
        },
      });
      return { status: r.status, out: parseVpsOutput(r.stdout), stdout: r.stdout, stderr: r.stderr };
    };
    const read = (...a: string[]) => (fs.existsSync(p(...a)) ? fs.readFileSync(p(...a), 'utf8') : null);
    const snapshot = () => [read('etc', 'ssh', 'sshd_config.d', 'qed.conf'), read('data', 'qed-pc', '.ssh', 'authorized_keys'), read('data', 'qed-jump', '.ssh', 'authorized_keys'), read('etc', 'nginx', 'nginx.conf'), read('etc', 'nginx', 'qed-sni.conf')];
    /** temp files and copies a run must not leave (the copy of nginx.conf for the owner is allowed) */
    const leftovers = () => {
      const found: string[] = [];
      const walk = (d: string) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const f = path.join(d, e.name);
          if (e.isDirectory()) walk(f);
          else if (/\.qed(-old)?\.|qed-bak|^qed\.conf\./.test(e.name) && !/bak-qed-/.test(e.name)) found.push(path.relative(dir, f));
        }
      };
      walk(p('etc'));
      walk(p('data'));
      return found;
    };
    const log = () => (read('log') ?? '').split('\n').filter(Boolean);
    const flag = (name: string) => fs.writeFileSync(p(name), '');
    return { dir, p, main, read, snapshot, leftovers, log, flag };
  }

  const setupArgs = ['setup', 'ssh-ed25519', PC, 'qed.example.com', '42443'];

  it('setup over the owner\'s state: the device port only and the retired account blocked, the route; again — nothing changes, nothing reloads', () => {
    const s = state();
    const r = s.main(setupArgs);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.out.fields).toMatchObject({ 'pc-key': ['set'], conf: ['written'], reload: ['ssh'], route: ['added'], ok: ['setup'] });
    expect(s.read('data', 'qed-pc', '.ssh', 'authorized_keys')).toBe(`restrict,port-forwarding,permitlisten="127.0.0.1:42443" ssh-ed25519 ${PC} qed-pc\n`);
    const conf = s.read('etc', 'ssh', 'sshd_config.d', 'qed.conf')!;
    expect(conf).toContain('    PermitListen 127.0.0.1:42443\n');
    expect(conf).toContain('Match User qed-jump\n    DenyUsers *\n    AllowTcpForwarding no');
    expect(s.read('data', 'qed-jump', '.ssh', 'authorized_keys')).toContain('qed-device:old');
    expect(s.read('etc', 'nginx', 'qed-sni.conf')).toMatch(/qed\.example\.com 127\.0\.0\.1:42443;\n$/);
    expect(s.log()).toEqual(['-t', 'sshd -t', 'reload ssh', '-t', '-t', 'reload nginx']);
    expect(s.leftovers()).toEqual([]);

    const before = s.snapshot();
    fs.writeFileSync(s.p('log'), '');
    const again = s.main(setupArgs);
    expect(again.out.fields).toMatchObject({ conf: ['unchanged'], route: ['unchanged'], ok: ['setup'] });
    expect(s.snapshot()).toEqual(before);
    expect(s.log().filter((l) => l.startsWith('reload'))).toEqual([]);
    expect(s.leftovers()).toEqual([]);
  });

  it('put-backs: sshd -t refuses → qed.conf and the key of qed-pc as before, nginx untouched; nginx -t refuses after the sshd part → the sshd part holds, nginx back', () => {
    const a = state();
    const before = a.snapshot();
    a.flag('fail-sshd');
    const r = a.main(setupArgs);
    expect(r.status).toBe(3);
    expect(r.out.error?.code).toBe('sshd-test');
    expect(r.out.fields.conf).toEqual(['restored']);
    expect(a.snapshot()).toEqual(before);
    expect(a.log()).not.toContain('reload ssh');
    expect(a.leftovers()).toEqual([]);

    const b = state();
    b.flag('fail-test-new');
    const n = b.main(setupArgs);
    expect(n.status).toBe(3);
    expect(n.out.error?.code).toBe('nginx-test');
    expect(n.out.fields.nginx).toEqual(['restored']);
    expect(b.read('etc', 'ssh', 'sshd_config.d', 'qed.conf')).toContain('PermitListen 127.0.0.1:42443');
    expect(b.read('data', 'qed-pc', '.ssh', 'authorized_keys')).toContain('permitlisten="127.0.0.1:42443"');
    expect(b.read('etc', 'nginx', 'nginx.conf')).toBe(NGINX_SAMPLE);
    expect(b.read('etc', 'nginx', 'qed-sni.conf')).toBeNull();
    expect(fs.readdirSync(b.p('etc', 'nginx'))).toEqual(['nginx.conf']);
    expect(b.leftovers()).toEqual([]);
  });

  it('refusals before any change: 42443 held by another program, nginx not running, bad arguments', () => {
    const busy = state();
    fs.appendFileSync(busy.p('ss.out'), 'LISTEN 0 511 127.0.0.1:42443 0.0.0.0:* users:(("nginx",pid=77,fd=6))\n');
    const before = busy.snapshot();
    expect(busy.main(setupArgs).out.error).toEqual({ code: 'port-busy', detail: '42443 nginx' });
    expect(busy.snapshot()).toEqual(before);

    const down = state();
    down.flag('nginx-down');
    const d0 = down.snapshot();
    expect(down.main(setupArgs).out.error?.code).toBe('nginx-down');
    expect(down.snapshot()).toEqual(d0);

    const odd = state();
    expect(odd.main(['setup', 'ssh-ed25519', PC]).out.error?.code).toBe('usage');
    expect(odd.main(['setup', 'ssh-ed25519', PC, 'qed.example.com', '42022,']).out.error).toEqual({ code: 'bad-port', detail: '42022,' });
    expect(odd.main(['check', 'QED.example.com']).out.error?.code).toBe('bad-domain');
    expect(odd.main(['frobnicate']).out.error).toEqual({ code: 'usage', detail: 'frobnicate' });
  });

  it('check: the listeners of the given ports and the nginx facts', () => {
    const s = state();
    const c = s.main(['check', 'qed.example.com', '42022', '42443']).out.fields;
    expect(c).toMatchObject({ include: ['yes'], user: ['qed-pc'], listener: ['42022 sshd', '42443'], map: ['1'], 'route-include': ['no'], 'nginx-test': ['ok'] });
    expect(s.leftovers()).toEqual([]);
  });
});

describe('remote: the channel state written by QED.exe --tunnel', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-state-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('read with a BOM or without; unknown state or broken JSON → none; words by state and liveness', () => {
    const f = path.join(dir, 'tunnel.state');
    fs.writeFileSync(f, '\uFEFF{"state":"up","since":"2026-10-23T21:05:07+03:00","reason":"","attention":false,"pid":42}');
    const s = readTunnelState(f);
    expect(s).toEqual({ state: 'up', since: '2026-10-23T21:05:07+03:00', reason: '', attention: false, pid: 42 });
    expect(tunnelStateText(s, true)).toBe('работает с 21:05');
    expect(tunnelStateText(s, false)).toBe('не запущен');
    expect(tunnelStateText({ ...s!, state: 'waiting', reason: 'VPS не отвечает' }, true)).toBe('нет связи: VPS не отвечает');
    expect(tunnelStateText({ ...s!, state: 'off' }, false)).toBe('выключен');
    expect(tunnelStateText(null, true)).toBe('не запущен');
    fs.writeFileSync(f, '{"state":"flying"}');
    expect(readTunnelState(f)).toBeNull();
    fs.writeFileSync(f, '{');
    expect(readTunnelState(f)).toBeNull();
  });
});

// ---------- commands with fake ssh, ssh-keygen, UAC -----------------------------------------------------------

interface Fake {
  deps: RemoteDeps;
  calls: Array<{ cmd: string; args: string[]; input?: string }>;
  lines: string[];
  home: string;
}

const base = (cmd: string) => path.basename(cmd).replace(/\.exe$/i, '');

/** check of vps.sh on a fresh Ubuntu with the owner's nginx: sshd fine, nginx with the SNI map, no route yet */
const CHECK_BASE: Record<string, string> = {
  os: 'Ubuntu 24.04.1 LTS',
  sshd: 'OpenSSH_9.6p1',
  include: 'yes',
  access: '',
  nginx: 'nginx/1.24.0 (Ubuntu)',
  preread: 'yes',
  'nginx-active': 'yes',
  map: '1',
  'map-closed': 'yes',
  'map-inline': 'no',
  'route-include': 'no',
  'nginx-test': 'ok',
};

/** `check <domain> <port>…` with some facts replaced (null — the line is not there) and who listens on which port */
function checkOut(a: string[], over: Record<string, string | null> = {}, listeners: Record<string, string> = {}): Proc {
  const lines = Object.entries({ ...CHECK_BASE, ...over })
    .filter((e): e is [string, string] => e[1] !== null)
    .map(([k, v]) => `${k}=${v}`);
  for (const p of a.slice(2)) lines.push(`listener=${p} ${listeners[p] ?? ''}`);
  return { status: 0, stdout: `${lines.join('\n')}\n`, stderr: '' };
}

/** what vps.sh answers: `check <domain> <port>…`, `setup <type> <b64> <domain> <port>`, the rest — ok */
function fakeVps(a: string[], extra = ''): Proc {
  if (a[0] === 'check') return checkOut(a);
  if (a[0] === 'setup') {
    const route = a[3] ? 'nginx-reload=systemctl\nnginx-backup=/etc/nginx/nginx.conf.bak-qed-20261023-210000\nroute=added\n' : '';
    return { status: 0, stdout: `user-created=qed-pc\npc-key=set\nconf=written\nreload=ssh\n${route}ok=setup\n${extra}`, stderr: '' };
  }
  if (a[0] === 'status') {
    return { status: 0, stdout: `user=qed-pc\nconf=present\nlistener=42443 sshd\nnginx=nginx/1.24.0 (Ubuntu)\npreread=yes\nmap=1\nroute-include=yes\nroute=qed.example.com 127.0.0.1:42443;\nnginx-test=ok\nok=status\n${extra}`, stderr: '' };
  }
  return { status: 0, stdout: `ok=${a[0]}\n`, stderr: '' };
}

function fake(o: {
  vps?: (args: string[]) => Proc;
  knownHost?: string | null;
  alive?: boolean;
} = {}): Fake {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-remote-home-'));
  const knownHosts = path.join(home, 'known_hosts');
  fs.writeFileSync(knownHosts, 'whatever\n');
  const calls: Fake['calls'] = [];
  const lines: string[] = [];
  const pcKey = ed25519Line('qed-pc@TEST');
  const run: ProcRunner = (cmd, args, opts) => {
    calls.push({ cmd, args: [...args], input: opts?.input });
    const b = base(cmd);
    if (b === 'ssh' && args[0] === '-G') {
      return { status: 0, stdout: `user root\nhostname 203.0.113.20\nport 22\nuserknownhostsfile ${knownHosts}\n`, stderr: '' };
    }
    if (b === 'ssh-keygen' && args[0] === '-F') {
      return o.knownHost === null ? { status: 1, stdout: '', stderr: '' } : { status: 0, stdout: `# Host 203.0.113.20 found: line 1\n${o.knownHost ?? '203.0.113.20 ssh-ed25519 AAAAvpshostkey'}\n`, stderr: '' };
    }
    if (b === 'ssh-keygen' && args.includes('-t')) {
      const f = args[args.indexOf('-f') + 1]!;
      fs.writeFileSync(f, 'PRIVATE');
      fs.writeFileSync(`${f}.pub`, `${pcKey}\n`);
      return { status: 0, stdout: '', stderr: '' };
    }
    if (b === 'ssh') {
      const remote = args[args.length - 1]!.split(' ');
      const vpsArgs = remote.slice(remote.indexOf('--') + 1);
      if (o.vps) return o.vps(vpsArgs);
      return fakeVps(vpsArgs);
    }
    return { status: 1, stdout: '', stderr: `unexpected ${cmd}` };
  };
  const deps: RemoteDeps = {
    run,
    env: { ...process.env, QED_HOME: path.join(home, '.qed'), COMPUTERNAME: 'TESTPC' },
    alive: () => o.alive ?? true,
    say: (l) => lines.push(l),
  };
  return { deps, calls, lines, home };
}

describe('remote: commands', () => {
  const made: string[] = [];
  afterEach(() => {
    for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });
  const use = (f: Fake) => {
    made.push(f.home);
    return f;
  };

  /** the address of the board and its zone: `qed remote vps` has no default for them */
  const SITE = { domain: 'qed.example.com', zone: 'example.com' };
  const vpsCalls = (f: Fake) => f.calls.filter((c) => base(c.cmd) === 'ssh' && c.args[0] !== '-G').map((c) => c.args.at(-1)!);
  const pcPub = (f: Fake) => fs.readFileSync(path.join(f.home, '.qed', 'remote', 'id_ed25519.pub'), 'utf8').split(' ')[1]!;
  const sshConfig = (f: Fake) => fs.readFileSync(path.join(f.home, '.qed', 'remote', REMOTE_FILES.sshConfig), 'utf8');

  it('requires manual DNS for the zone apex and refuses before connecting to the VPS', async () => {
    const f = use(fake());
    const apex = { alias: 'example-vps', domain: 'EXAMPLE.COM', zone: 'example.com' };
    await expect(remoteVps(apex, f.deps)).rejects.toMatchObject({ lines: [expect.stringMatching(/свободный поддомен.*--manual-dns/)] });
    expect(f.calls).toEqual([]);
    await remoteVps({ ...apex, manualDns: true }, f.deps);
    expect(readRemoteHttps(f.deps.env)).toMatchObject({ domain: apex.zone, manual_dns: true });
    const before = f.calls.length;
    await expect(remoteVps({ alias: apex.alias, manualDns: false }, f.deps)).rejects.toThrow();
    expect(f.calls).toHaveLength(before);
    expect(readRemoteHttps(f.deps.env)?.manual_dns).toBe(true);
  });

  it('stores the manual DNS choice and ACME directory on a repeat run, with UDP opt-in only', async () => {
    const f = use(fake());
    const alias = 'example-vps';
    const acmeUrl = 'https://acme.example.org/directory';
    await expect(remoteVps({ ...SITE, alias, udp: true }, f.deps)).rejects.toThrow();
    await expect(remoteVps({ ...SITE, alias, acmeUrl: 'http://example.org' }, f.deps)).rejects.toThrow();
    expect(vpsCalls(f)).toEqual([]);
    await remoteVps({ ...SITE, alias, manualDns: true, acmeUrl }, f.deps);
    await remoteVps({ alias }, f.deps);
    expect(readRemoteHttps(f.deps.env)).toMatchObject({ manual_dns: true, acme_url: acmeUrl, udp: false });
    await remoteVps({ alias, manualDns: false }, f.deps);
    expect(readRemoteHttps(f.deps.env)).toMatchObject({ manual_dns: false, acme_url: acmeUrl });
  });

  it('vps: check, then setup with the PC key, the device port and the nginx route; the script on stdin with LF; remote.json with `https`, ssh_config with the device port only', async () => {
    const f = use(fake());
    const r = await remoteVps({ ...SITE, alias: 'example-vps' }, f.deps);
    expect(r).toMatchObject({
      vps: 'example-vps',
      host: '203.0.113.20',
      https: { domain: 'qed.example.com', zone: 'example.com', listen: 42443, url: 'https://qed.example.com' },
      keyCreated: true,
      usersCreated: ['qed-pc'],
      confChanged: true,
      route: 'added',
      nginxBackup: '/etc/nginx/nginx.conf.bak-qed-20261023-210000',
      channel: 'written',
    });
    expect(vpsCalls(f)).toEqual(['bash -s -- check qed.example.com 42443', `bash -s -- setup ssh-ed25519 ${pcPub(f)} qed.example.com 42443`]);
    for (const c of f.calls.filter((x) => base(x.cmd) === 'ssh' && x.args[0] !== '-G')) {
      expect(c.args).toEqual(expect.arrayContaining(['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', 'example-vps']));
      expect(c.input?.startsWith('#!/bin/bash\n')).toBe(true);
      expect(c.input?.includes('\r')).toBe(false);
    }
    const remote = path.join(f.home, '.qed', 'remote');
    expect(fs.readFileSync(path.join(remote, REMOTE_FILES.knownHosts), 'utf8')).toBe('203.0.113.20 ssh-ed25519 AAAAvpshostkey\n');
    const cfg = sshConfig(f);
    expect(tunnelForwards(cfg)).toEqual([42443]);
    expect(cfg).toContain('RemoteForward 127.0.0.1:42443 127.0.0.1:42443');
    expect(cfg).toContain(`IdentityFile "${path.join(remote, 'id_ed25519').replace(/\\/g, '/')}"`);
    expect(readSetup(f.deps.env)).toMatchObject({ admin: 'example-vps', host: '203.0.113.20', port: 22, hostKey: 'ssh-ed25519 AAAAvpshostkey', mode: 'vps-ssh', https: { domain: 'qed.example.com', zone: 'example.com', listen: 42443 } });
    // the server reads the same part
    expect(readRemoteHttps(f.deps.env)).toEqual({ mode: 'vps-ssh', udp: false, manual_dns: false, vps: '203.0.113.20', domain: 'qed.example.com', zone: 'example.com', listen: 42443 });
    expect(f.lines[0]).toBe('ключ канала ПК: создан');
    expect(f.lines).toContain('VPS example-vps: маршрут nginx qed.example.com → 127.0.0.1:42443 — добавлен');
    expect(f.lines).toContain('адрес для других устройств: https://qed.example.com');
    // a second run keeps the key and leaves ssh_config alone: no needless reconnect of the channel (ufw counts them)
    const cfgFile = path.join(remote, REMOTE_FILES.sshConfig);
    const stamp = fs.statSync(cfgFile).mtimeMs;
    const again = await remoteVps({ alias: 'example-vps' }, f.deps);
    expect(again).toMatchObject({ keyCreated: false, channel: 'unchanged' });
    expect(fs.statSync(cfgFile).mtimeMs).toBe(stamp);
    expect(f.calls.filter((c) => base(c.cmd) === 'ssh-keygen' && c.args.includes('-t'))).toHaveLength(1);
    // the zone of the last setup goes only with its domain: a new address needs its own --zone
    await expect(remoteVps({ alias: 'example-vps', domain: 'board.example.org' }, f.deps)).rejects.toMatchObject({ lines: [expect.stringMatching(/^зона адреса board\.example\.org не задана .*\(флаг --zone\)$/)] });
    // another domain and port: both reach the VPS and remote.json
    const other = use(fake());
    await remoteVps({ alias: 'root@203.0.113.10', domain: 'Board.Example.org', zone: 'example.org', httpsListen: '43443' }, other.deps);
    expect(vpsCalls(other).at(-1)).toBe(`bash -s -- setup ssh-ed25519 ${pcPub(other)} board.example.org 43443`);
    expect(readSetup(other.deps.env)).toMatchObject({ admin: 'root@203.0.113.10', https: { domain: 'board.example.org', zone: 'example.org', listen: 43443 } });
  });

  it('vps on a VPS without an SNI router: the dry run names our own stream block, the setup tells it went in and ufw let 443 in', async () => {
    const clean = { map: '0', stream: '0', 'https-holder': '' };
    const dry = use(fake({ vps: (a) => checkOut(a, clean) }));
    await remoteVps({ ...SITE, alias: 'example-vps', dryRun: true }, dry.deps);
    expect(dry.lines).toContain('[пробный прогон] маршрут nginx qed.example.com → 127.0.0.1:42443: свой блок stream в конце nginx.conf (порт 443 по имени сайта) и файл qed-sni.conf (копия nginx.conf до правки, nginx -t до перечитывания)');
    const f = use(fake({ vps: (a) => (a[0] === 'check' ? checkOut(a, clean) : fakeVps(a, 'nginx-stream=added\nufw=443-opened\n')) }));
    await expect(remoteVps({ ...SITE, alias: 'example-vps' }, f.deps)).resolves.toMatchObject({ route: 'added' });
    expect(f.lines).toContain('VPS example-vps: в nginx.conf добавлен блок stream — порт 443 идёт по имени сайта');
    expect(f.lines).toContain('VPS example-vps: ufw пропускает 443/tcp');
  });

  it('vps: refusals before any change — a server never connected to, no Include, a port taken by another program, nginx not fit for the route, bad names and ports', async () => {
    await expect(remoteVps({ ...SITE, alias: 'example-vps' }, use(fake({ knownHost: null })).deps)).rejects.toMatchObject({ name: 'ValidationFailure', lines: [expect.stringMatching(/зайди на него один раз \(ssh example-vps\)/)] });
    const noInclude = use(fake({ vps: () => ({ status: 0, stdout: 'include=no\n', stderr: '' }) }));
    await expect(remoteVps({ ...SITE, alias: 'example-vps' }, noInclude.deps)).rejects.toMatchObject({ lines: [expect.stringMatching(/Include \/etc\/ssh\/sshd_config\.d\/\*\.conf/)] });
    const busy = use(fake({ vps: (a) => checkOut(a, {}, { '42443': 'nginx' }) }));
    await expect(remoteVps({ ...SITE, alias: 'example-vps' }, busy.deps)).rejects.toMatchObject({ lines: ['VPS example-vps: порт 42443 занят программой nginx → выбери другой (флаг --https-listen)'] });
    const nginxCases: Array<[Record<string, string | null>, RegExp]> = [
      [{ nginx: 'none', preread: null, 'nginx-active': null, map: null }, /нет nginx/],
      [{ preread: 'no' }, /без модуля stream_ssl_preread/],
      [{ 'nginx-active': 'no' }, /nginx на VPS не запущен/],
      [{ map: '0', stream: '1' }, /уже есть свой блок stream без map \$ssl_preread_server_name \$sni_upstream/],
      [{ map: '0', stream: '0', 'https-holder': 'apache2' }, /^VPS example-vps: порт 443 на VPS уже занят .* \(apache2\)$/],
      [{ map: '2' }, /несколько блоков map/],
      [{ taken: 'qed.example.com 127.0.0.1:9999' }, /уже есть свой маршрут/],
      [{ 'nginx-test': 'fail' }, /уже не принимает свои настройки/],
    ];
    for (const [over, re] of nginxCases) {
      const n = use(fake({ vps: (a) => (a[0] === 'check' ? checkOut(a, over) : fakeVps(a)) }));
      await expect(remoteVps({ ...SITE, alias: 'example-vps' }, n.deps), JSON.stringify(over)).rejects.toMatchObject({ lines: [expect.stringMatching(re)] });
      expect(vpsCalls(n).map((c) => c.split(' ')[3]), JSON.stringify(over)).toEqual(['check']);
      expect(fs.existsSync(path.join(n.home, '.qed', 'remote', REMOTE_FILES.sshConfig))).toBe(false);
    }
    const allow = use(fake({ vps: (a) => (a[0] === 'check' ? checkOut(a, { access: 'AllowUsers root qed-pc;' }) : fakeVps(a)) }));
    await expect(remoteVps({ ...SITE, alias: 'example-vps' }, allow.deps)).resolves.toMatchObject({ route: 'added' });
    const deny = use(fake({ vps: (a) => (a[0] === 'check' ? checkOut(a, { access: 'AllowUsers root;' }) : fakeVps(a)) }));
    await expect(remoteVps({ ...SITE, alias: 'example-vps' }, deny.deps)).rejects.toMatchObject({ lines: ['VPS example-vps: вход в sshd ограничен строкой «AllowUsers root» → допиши туда qed-pc'] });
    for (const o of [{ ...SITE, alias: 'test server' }, { ...SITE, alias: 'example-vps', httpsListen: '80' }, { ...SITE, alias: 'example-vps', acmeUrl: 'http://acme.example.org' }, { ...SITE, alias: 'example-vps', domain: 'qed_example' }, { ...SITE, alias: 'example-vps', domain: 'qed.example.org' }, { alias: 'example-vps' }, { alias: 'example-vps', domain: 'qed.example.com' }]) {
      const b = use(fake());
      await expect(remoteVps(o, b.deps), JSON.stringify(o)).rejects.toMatchObject({ name: 'ValidationFailure' });
      expect(vpsCalls(b), JSON.stringify(o)).toEqual([]);
    }
    // no default address: a fresh PC names its own domain and zone
    await expect(remoteVps({ alias: 'example-vps' }, use(fake()).deps)).rejects.toMatchObject({ lines: ['адрес доски не задан → укажи свой домен и его зону у регистратора (флаги --domain qed.<домен> --zone <домен>)'] });
    await expect(remoteVps({ alias: 'example-vps', domain: 'qed.example.com' }, use(fake()).deps)).rejects.toMatchObject({ lines: [expect.stringMatching(/^зона адреса qed\.example\.com не задана/)] });
    const denied = use(fake({ vps: () => ({ status: 255, stdout: '', stderr: 'root@203.0.113.20: Permission denied (publickey).' }) }));
    await expect(remoteVps({ ...SITE, alias: 'example-vps' }, denied.deps)).rejects.toMatchObject({ lines: ['VPS example-vps не пустил ПК по ключу → проверь вход: ssh example-vps'] });
    // a refusal of setup itself (nginx -t after the edit): nothing written on the PC
    const late = use(fake({ vps: (a) => (a[0] === 'setup' ? { status: 3, stdout: 'pc-key=set\nconf=written\nerror=nginx-test\ndetail=nginx: [emerg] boom\nnginx=restored\n', stderr: '' } : fakeVps(a)) }));
    await expect(remoteVps({ ...SITE, alias: 'example-vps' }, late.deps)).rejects.toMatchObject({ lines: ['VPS example-vps: nginx на VPS не принял маршрут (nginx -t) — правка не применена, прежние файлы на месте (nginx: [emerg] boom)'] });
    expect(readSetup(late.deps.env)).toBeNull();
    expect(fs.existsSync(path.join(late.home, '.qed', 'remote', REMOTE_FILES.sshConfig))).toBe(false);
  });

  it('vps --dry-run: only the check; no key, no files; what would change, the route already there, a proxy_protocol warning', async () => {
    const f = use(fake());
    const r = await remoteVps({ ...SITE, alias: 'example-vps', dryRun: true }, f.deps);
    expect(r).toMatchObject({ dryRun: true, route: null, channel: null, https: { url: 'https://qed.example.com' } });
    expect(vpsCalls(f)).toEqual(['bash -s -- check qed.example.com 42443']);
    expect(fs.existsSync(path.join(f.home, '.qed', 'remote'))).toBe(false);
    expect(f.lines.every((l) => l.startsWith('[пробный прогон] '))).toBe(true);
    expect(f.lines.some((l) => /маршрут nginx qed\.example\.com → 127\.0\.0\.1:42443: строка include/.test(l))).toBe(true);
    expect(f.lines).toContain('[пробный прогон] адрес для других устройств: https://qed.example.com');
    const there = use(fake({ vps: (a) => checkOut(a, { 'route-include': 'yes', route: 'qed.example.com 127.0.0.1:42443;', 'proxy-protocol': 'on' }) }));
    await remoteVps({ ...SITE, alias: 'example-vps', dryRun: true }, there.deps);
    expect(there.lines).toContain('[пробный прогон] маршрут nginx qed.example.com → 127.0.0.1:42443: уже есть');
    expect(there.lines.some((l) => /proxy_protocol/.test(l))).toBe(true);
    expect(there.lines.every((l) => l.startsWith('[пробный прогон] '))).toBe(true);
  });

  it('status: not set up; then the VPS, the channel by its state file and what it carries, the address; --vps asks the VPS', async () => {
    const f = use(fake());
    const none = await remoteStatus(f.deps);
    expect(none).toMatchObject({ configured: false, vps: null, https: null, forwards: [], tunnel: null, mode: 'local', remote: null });
    expect(f.lines).toEqual(['Только на этом ПК']);
    await expect(remoteStatus(f.deps, { vps: true })).rejects.toMatchObject({ name: 'ValidationFailure' });
    await remoteVps({ ...SITE, alias: 'example-vps' }, f.deps);
    fs.writeFileSync(path.join(f.home, '.qed', 'remote', REMOTE_FILES.state), '{"state":"waiting","since":"2026-10-23T21:00:00+03:00","reason":"VPS не отвечает","attention":false,"pid":7}');
    f.lines.length = 0;
    const s = await remoteStatus(f.deps);
    expect(s).toMatchObject({ configured: true, https: { domain: 'qed.example.com', listen: 42443, url: 'https://qed.example.com' }, forwards: [42443], remote: null });
    expect(s.tunnel).toMatchObject({ state: 'waiting', alive: true, text: 'нет связи: VPS не отвечает' });
    expect(f.lines).toEqual([
      'VPS: 203.0.113.20',
      'канал до VPS: нет связи: VPS не отвечает',
      'канал несёт: доступ по адресу (127.0.0.1:42443)',
      'адрес для других устройств: https://qed.example.com (VPS → канал → ПК 127.0.0.1:42443)',
    ]);
    f.calls.length = 0;
    const v = await remoteStatus(f.deps, { vps: true });
    expect(vpsCalls(f)).toEqual(['bash -s -- status']);
    expect(v.remote).toEqual({ route: ['qed.example.com 127.0.0.1:42443;'], include: true, listeners: [{ port: 42443, who: 'sshd' }], nginx: 'nginx/1.24.0 (Ubuntu)' });
    expect(f.lines).toContain('VPS: 127.0.0.1:42443 — слушает канал ПК');
  });

  it('nothing a person reads says the task is closed (Stop hook rule)', async () => {
    const f = use(fake());
    await remoteVps({ ...SITE, alias: 'example-vps', dryRun: true }, f.deps);
    await remoteVps({ ...SITE, alias: 'example-vps' }, f.deps);
    await remoteStatus(f.deps, { vps: true });
    await remoteStatus(f.deps);
    for (const l of f.lines) expect(claimsDone(l), l).toBe(false);
  });
});
