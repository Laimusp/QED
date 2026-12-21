import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claimsDone } from '../shared/schema.js';
import {
  REMOTE_FILES,
  VPS_SCRIPT,
  accessBlocks,
  knownHostsPattern,
  nginxRefusal,
  parsePublicKey,
  parseSshG,
  parseVpsOutput,
  pickHostKey,
  tunnelConfigText,
  tunnelForwards,
  udpForwards,
  udpVia,
  vpsErrorText,
  writeTunnelConfig,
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

function rsaLine(bits: number): string {
  const len = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  };
  const str = (b: Buffer) => Buffer.concat([len(b.length), b]);
  const n = Buffer.concat([Buffer.from([0]), Buffer.alloc(bits / 8, 0xab)]);
  return `ssh-rsa ${Buffer.concat([str(Buffer.from('ssh-rsa')), str(Buffer.from([1, 0, 1])), str(n)]).toString('base64')} r`;
}

describe('remote: keys and known hosts (pure)', () => {
  it('a public key: ed25519 accepted with its comment; options, two lines, a wrong inner type, short rsa refused', () => {
    const line = ed25519Line('qed-pc');
    const r = parsePublicKey(`\uFEFF${line}\n`);
    expect('key' in r && r.key.type).toBe('ssh-ed25519');
    expect('key' in r && r.key.comment).toBe('qed-pc');
    expect(parsePublicKey('')).toEqual({ problem: 'empty' });
    expect(parsePublicKey(`${line}\n${line}`)).toEqual({ problem: 'lines' });
    expect(parsePublicKey(`restrict,port-forwarding ${line}`)).toEqual({ problem: 'options' });
    expect(parsePublicKey('ssh-dss AAAAB3NzaC1kc3M=')).toEqual({ problem: 'type' });
    expect(parsePublicKey('ssh-ed25519 not*base64')).toEqual({ problem: 'blob' });
    const blob = line.split(' ')[1]!;
    expect(parsePublicKey(`ecdsa-sha2-nistp256 ${blob}`)).toEqual({ problem: 'mismatch' });
    expect(parsePublicKey(rsaLine(2048))).toEqual({ problem: 'rsa-short' });
    expect('key' in parsePublicKey(rsaLine(3072))).toBe(true);
  });

  it('host keys: comments and @-lines skipped, ed25519 preferred; known_hosts pattern off port 22', () => {
    const text = [
      '# Host 203.0.113.20 found: line 3',
      '203.0.113.20 ssh-rsa AAAArsa',
      '@cert-authority * ssh-ed25519 AAAAca',
      '|1|hash|salt ecdsa-sha2-nistp256 AAAAecdsa',
      '203.0.113.20 ssh-ed25519 AAAAed',
    ].join('\n');
    expect(pickHostKey(text)).toEqual({ type: 'ssh-ed25519', key: 'AAAAed' });
    expect(pickHostKey('# nothing\n')).toBeNull();
    expect(knownHostsPattern('1.2.3.4', 22)).toBe('1.2.3.4');
    expect(knownHostsPattern('1.2.3.4', 2200)).toBe('[1.2.3.4]:2200');
  });

  it('ssh -G: first value per key, every value of list keys', () => {
    const g = parseSshG('user root\r\nhostname 203.0.113.20\nport 22\nuserknownhostsfile ~/.ssh/known_hosts ~/.ssh/known_hosts2\nidentityfile a\nidentityfile b\n');
    expect(g.first).toMatchObject({ user: 'root', hostname: '203.0.113.20', port: '22', identityfile: 'a' });
    expect(g.all.identityfile).toEqual(['a', 'b']);
  });
});

describe('remote: texts for ssh, the VPS (pure)', () => {
  it('the channel config: the device port to the same port of the PC; pinned host key, quoted forward-slash paths', () => {
    const t = tunnelConfigText({
      host: '203.0.113.20',
      port: 22,
      hostKeyType: 'ssh-ed25519',
      key: 'C:\\Users\\dev\\.qed\\remote\\id_ed25519',
      knownHosts: 'C:\\Users\\dev\\.qed\\remote\\known_hosts',
      https: 42443,
    });
    const lines = t.split('\n').map((l) => l.trim());
    expect(lines).toContain('Host qed-tunnel');
    expect(lines).toContain('User qed-pc');
    expect(lines).toContain('IdentityFile "C:/Users/dev/.qed/remote/id_ed25519"');
    expect(lines).toContain('UserKnownHostsFile "C:/Users/dev/.qed/remote/known_hosts"');
    expect(lines).toContain('StrictHostKeyChecking yes');
    expect(lines).toContain('HostKeyAlgorithms ssh-ed25519');
    expect(lines).toContain('ExitOnForwardFailure yes');
    expect(lines).toContain('BatchMode yes');
    expect(lines.filter((l) => l.startsWith('RemoteForward'))).toEqual(['RemoteForward 127.0.0.1:42443 127.0.0.1:42443']);
    expect(tunnelForwards(t)).toEqual([42443]);
    expect(t.includes('\r')).toBe(false);
    const httpsOnly = tunnelConfigText({ host: 'h', port: 22, hostKeyType: 'ssh-rsa', key: 'k', knownHosts: 'n', https: 42443 });
    expect(httpsOnly).toContain('HostKeyAlgorithms rsa-sha2-512,rsa-sha2-256');
    expect(tunnelForwards(httpsOnly)).toEqual([42443]);
  });

  it('T-236: the channel over UDP — ssh goes to the client on the PC and checks the VPS key under its own name', () => {
    const t = tunnelConfigText({ host: '203.0.113.20', port: 22, hostKeyType: 'ssh-ed25519', key: 'k', knownHosts: 'n', https: 42443, via: 42122 });
    const lines = t.split('\n').map((l) => l.trim());
    expect(lines).toContain('HostName 127.0.0.1');
    expect(lines).toContain('HostKeyAlias 203.0.113.20');
    expect(lines).toContain('CheckHostIP no');
    expect(lines).toContain('Port 42122');
    expect(lines).not.toContain('HostName 203.0.113.20');
    expect(lines).toContain('StrictHostKeyChecking yes');
    expect(tunnelForwards(t)).toEqual([42443]);
    // known_hosts names a VPS on another port as [host]:port
    const other = tunnelConfigText({ host: '203.0.113.20', port: 2222, hostKeyType: 'ssh-ed25519', key: 'k', knownHosts: 'n', https: 42443, via: 42122 });
    expect(other).toContain('    HostKeyAlias [203.0.113.20]:2222\n');
    // no via → as before
    expect(tunnelConfigText({ host: 'h', port: 22, hostKeyType: 'ssh-ed25519', key: 'k', knownHosts: 'n', https: 42443, via: null })).toBe(
      tunnelConfigText({ host: 'h', port: 22, hostKeyType: 'ssh-ed25519', key: 'k', knownHosts: 'n', https: 42443 }),
    );
    expect(udpForwards('tcpForwarding:\n  - listen: 127.0.0.1:42122\n    remote: 127.0.0.1:22\n  - listen: 127.0.0.1:42144\n    remote: 127.0.0.1:443\n')).toEqual([
      { listen: 42122, remote: 22 },
      { listen: 42144, remote: 443 },
    ]);
  });

  it('T-236: the files alone never enable UDP or silently switch an opted-in transport', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-udp-cfg-'));
    try {
      const env = { QED_HOME: home };
      const dir = path.join(home, 'remote');
      fs.mkdirSync(dir, { recursive: true });
      const setup = { admin: 'a', host: '203.0.113.20', port: 22, hostKey: 'ssh-ed25519 AAAA', mode: 'vps-ssh' as const, udp: false, manual_dns: false, https: { domain: 'qed.example.com', zone: 'example.com', listen: 42443 } };
      const yamlText = 'server: 203.0.113.20:8445\ntcpForwarding:\n  - listen: 127.0.0.1:42122\n    remote: 127.0.0.1:22\n';
      fs.writeFileSync(path.join(dir, REMOTE_FILES.udp), yamlText, 'utf8');
      expect(udpVia(env, 22)).toBeNull(); // no client yet
      fs.writeFileSync(path.join(dir, REMOTE_FILES.udpClient), '', 'utf8');
      expect(udpVia(env, 22)).toBe(42122);
      expect(udpVia(env, 2222)).toBeNull(); // no forward to that port of the VPS
      expect(writeTunnelConfig(env, setup)).toBe('written');
      expect(fs.readFileSync(path.join(dir, REMOTE_FILES.sshConfig), 'utf8')).toContain('HostName 203.0.113.20');
      setup.udp = true;
      expect(writeTunnelConfig(env, setup)).toBe('written');
      const cfg = fs.readFileSync(path.join(dir, REMOTE_FILES.sshConfig), 'utf8');
      expect(cfg).toContain('    HostName 127.0.0.1\n    HostKeyAlias 203.0.113.20\n    CheckHostIP no\n    Port 42122\n');
      expect(writeTunnelConfig(env, setup)).toBe('unchanged');
      fs.rmSync(path.join(dir, REMOTE_FILES.udp));
      expect(() => writeTunnelConfig(env, setup)).toThrow(/udp.yaml/);
      setup.udp = false;
      expect(writeTunnelConfig(env, setup)).toBe('written');
      expect(fs.readFileSync(path.join(dir, REMOTE_FILES.sshConfig), 'utf8')).toContain('    HostName 203.0.113.20\n    Port 22\n');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('vps.sh output: key=value lines, a refusal code with its detail and words for it', () => {
    const out = parseVpsOutput('os=Ubuntu 24.04\nuser=qed-pc\nuser=example-user\nerror=port-busy\ndetail=42022 nginx\n');
    expect(out.fields.user).toEqual(['qed-pc', 'example-user']);
    expect(out.error).toEqual({ code: 'port-busy', detail: '42022 nginx' });
    expect(parseVpsOutput('ok=setup\n').error).toBeNull();
    expect(vpsErrorText('port-busy', '42022 nginx')).toMatch(/^порт на VPS занят другой программой → .* \(42022 nginx\)$/);
    expect(vpsErrorText('weird', '')).toBe('скрипт VPS отказал: weird');
    // the codes of the nginx route have words, each with what to do or what stayed as it was
    for (const code of ['no-nginx', 'no-preread', 'nginx-down', 'no-nginx-conf', 'no-map', 'port-443-busy', 'no-stream', 'stream-bind', 'map-many', 'map-open', 'map-inline', 'domain-taken', 'nginx-broken', 'nginx-test', 'nginx-reload', 'bad-domain']) {
      expect(vpsErrorText(code, ''), code).not.toMatch(/^скрипт VPS отказал/);
      expect(claimsDone(vpsErrorText(code, '')), code).toBe(false);
    }
  });

  it('nginx facts of vps.sh check → the refusal of the route before any change, or none', () => {
    const facts = (extra: Record<string, string> = {}): Record<string, string[]> => {
      const base: Record<string, string> = { nginx: 'nginx/1.24.0 (Ubuntu)', preread: 'yes', 'nginx-active': 'yes', map: '1', 'map-closed': 'yes', 'map-inline': 'no', 'route-include': 'no', 'nginx-test': 'ok', ...extra };
      return Object.fromEntries(Object.entries(base).filter(([, v]) => v !== '').map(([k, v]) => [k, [v]]));
    };
    expect(nginxRefusal(facts())).toBeNull();
    expect(nginxRefusal(facts({ nginx: 'none' }))).toMatch(/нет nginx/);
    expect(nginxRefusal(facts({ preread: 'no' }))).toMatch(/stream_ssl_preread/);
    expect(nginxRefusal(facts({ 'nginx-active': 'no' }))).toMatch(/не запущен/);
    // no SNI router: a clean nginx.conf takes our own stream block; someone else's stream block or a busy 443 do not
    expect(nginxRefusal(facts({ map: '0', stream: '0', 'https-holder': '' }))).toBeNull();
    expect(nginxRefusal(facts({ map: '0', stream: '1', 'https-holder': '' }))).toMatch(/уже есть свой блок stream без map \$ssl_preread_server_name \$sni_upstream/);
    expect(nginxRefusal(facts({ map: '0', stream: '0', 'https-holder': 'nginx' }))).toMatch(/^порт 443 на VPS уже занят .* \(nginx\)$/);
    expect(nginxRefusal(facts({ map: '2' }))).toMatch(/несколько блоков map/);
    expect(nginxRefusal(facts({ 'map-inline': 'yes' }))).toMatch(/одной строкой/);
    expect(nginxRefusal(facts({ taken: 'qed.example.com 127.0.0.1:9999' }))).toMatch(/уже есть свой маршрут.*\(qed\.example\.com 127\.0\.0\.1:9999\)$/);
    expect(nginxRefusal(facts({ 'nginx-test': 'fail' }))).toMatch(/уже не принимает свои настройки/);
    // our include whose file went missing: setup heals it instead of refusing
    expect(nginxRefusal(facts({ 'nginx-test': 'fail', 'route-include': 'yes' }))).toBeNull();
    expect(nginxRefusal({ ...facts({ 'nginx-test': 'fail', 'route-include': 'yes' }), route: ['qed.example.com 127.0.0.1:42443;'] })).toMatch(/уже не принимает/);
  });

  it('access rules of the VPS sshd: AllowUsers without our users, any AllowGroups, a Deny of ours turn the channel away', () => {
    expect(accessBlocks('')).toBeNull();
    expect(accessBlocks('AllowUsers root admin;')).toBe('AllowUsers root admin');
    expect(accessBlocks('AllowUsers root qed-pc;')).toBeNull();
    expect(accessBlocks('AllowGroups sshusers;')).toBe('AllowGroups sshusers');
    expect(accessBlocks('DenyUsers guest;')).toBeNull();
    expect(accessBlocks('DenyUsers qed-pc;')).toBe('DenyUsers qed-pc');
  });

});

// ---------- vps.sh functions on copies (bash, QED_VPS_LIB=1, a fake nginx; nothing of a real server) ----------

/** A stream block with existing routes and ssl_preread */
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

/** ss -ltnp: the lines of $FAKE_NGINX_DIR/ss.state (none — nobody listens) */
const FAKE_SS = `#!/bin/bash
echo 'State Recv-Q Send-Q Local Address:Port Peer Address:Port Process'
[ ! -f "$FAKE_NGINX_DIR/ss.state" ] || cat "$FAKE_NGINX_DIR/ss.state"
`;

/** nginx.conf of a fresh Ubuntu VPS: no stream block, the http part only */
const NGINX_CLEAN = `user www-data;
worker_processes auto;
pid /run/nginx.pid;
include /etc/nginx/modules-enabled/*.conf;

events {
\tworker_connections 768;
}

http {
\tinclude /etc/nginx/mime.types;
\tinclude /etc/nginx/conf.d/*.conf;
\tinclude /etc/nginx/sites-enabled/*;
}
`;

describe.skipIf(BASH.skip)('vps.sh: the route of nginx and the sshd config, run on copies (fake nginx)', () => {
  const made: string[] = [];
  afterEach(() => {
    for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });
  /** bash-friendly path: forward slashes (MSYS takes C:/…) */
  const fwd = (p: string) => p.replace(/\\/g, '/');

  function box(conf: string | null = NGINX_SAMPLE) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-vps-nginx-'));
    made.push(dir);
    fs.mkdirSync(path.join(dir, 'etc'));
    const nginxConf = path.join(dir, 'etc', 'nginx.conf');
    const sni = path.join(dir, 'etc', 'qed-sni.conf');
    if (conf !== null) fs.writeFileSync(nginxConf, conf);
    fs.writeFileSync(path.join(dir, 'nginx'), FAKE_NGINX);
    fs.writeFileSync(path.join(dir, 'ss'), FAKE_SS);
    const run = (fn: string[], env: NodeJS.ProcessEnv = {}) => {
      const r = spawnSync(pathOf(BASH), ['-c', '. "$0"; "$@"', fwd(VPS_SCRIPT), ...fn], {
        encoding: 'utf8',
        windowsHide: true,
        cwd: dir,
        env: { ...process.env, QED_VPS_LIB: '1', QED_NGINX: fwd(path.join(dir, 'nginx')), QED_SS: fwd(path.join(dir, 'ss')), QED_NGINX_CONF: fwd(nginxConf), QED_SNI_FILE: fwd(sni), FAKE_NGINX_DIR: fwd(dir), ...env },
      });
      return { status: r.status, out: parseVpsOutput(r.stdout), stdout: r.stdout, stderr: r.stderr };
    };
    const etc = () => fs.readdirSync(path.join(dir, 'etc')).sort();
    /** someone listens on 443 (a line of `ss -ltnp`) */
    const busy443 = (who: string) => fs.writeFileSync(path.join(dir, 'ss.state'), `LISTEN 0 511 0.0.0.0:443 0.0.0.0:* users:(("${who}",pid=7,fd=6))\n`);
    const text = () => fs.readFileSync(nginxConf, 'utf8');
    const flag = (name: string) => fs.writeFileSync(path.join(dir, name), '');
    const log = () => (fs.existsSync(path.join(dir, 'log')) ? fs.readFileSync(path.join(dir, 'log'), 'utf8').split('\n').filter(Boolean) : []);
    return { dir, nginxConf, sni, run, etc, text, flag, log, busy443 };
  }

  it('the route goes in: the include right inside the map block, qed-sni.conf, a copy of nginx.conf, nginx -t before the reload; again — nothing doubled; another port — only qed-sni.conf', () => {
    const b = box();
    const r = b.run(['nginx_route', 'qed.example.com', '42443']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.out.fields.route).toEqual(['added']);
    const lines = b.text().split('\n');
    const map = lines.indexOf('    map $ssl_preread_server_name $sni_upstream {');
    expect(lines[map + 1]).toBe(`        include ${fwd(b.sni)}; # QED: the board by its domain (qed remote vps)`);
    // nothing else of the owner's file moved
    expect(lines.filter((_, i) => i !== map + 1).join('\n')).toBe(NGINX_SAMPLE);
    expect(fs.readFileSync(b.sni, 'utf8')).toMatch(/\nqed\.example\.com 127\.0\.0\.1:42443;\n$/);
    const backup = r.out.fields['nginx-backup']![0]!;
    expect(fs.readFileSync(backup, 'utf8')).toBe(NGINX_SAMPLE);
    expect(b.log()).toEqual(['-t', '-t', 'reload']);
    expect(b.etc()).toEqual(['nginx.conf', path.basename(backup), 'qed-sni.conf'].sort());

    const after = b.text();
    const again = b.run(['nginx_route', 'qed.example.com', '42443']);
    expect(again.out.fields.route).toEqual(['unchanged']);
    expect(b.text()).toBe(after);
    expect(b.log()).toEqual(['-t', '-t', 'reload', '-t']); // only the check before any change: no reload

    const port = b.run(['nginx_route', 'qed.example.com', '42444']);
    expect(port.out.fields.route).toEqual(['updated']);
    expect(port.out.fields['nginx-backup']).toBeUndefined();
    expect(b.text()).toBe(after);
    expect(fs.readFileSync(b.sni, 'utf8')).toMatch(/\nqed\.example\.com 127\.0\.0\.1:42444;\n$/);
    expect(b.etc()).toEqual(['nginx.conf', path.basename(backup), 'qed-sni.conf'].sort());
  });

  it('nginx -t refuses the change, or the reload fails → both files back as they were, the copy gone; an old qed-sni.conf comes back too', () => {
    for (const f of ['fail-test-new', 'fail-reload']) {
      const b = box();
      b.flag(f);
      const r = b.run(['nginx_route', 'qed.example.com', '42443']);
      expect(r.status, f).toBe(3);
      expect(r.out.error?.code, f).toBe(f === 'fail-reload' ? 'nginx-reload' : 'nginx-test');
      expect(r.out.fields.nginx, f).toEqual(['restored']);
      expect(b.text(), f).toBe(NGINX_SAMPLE);
      expect(b.etc(), f).toEqual(['nginx.conf']);
    }
    const old = box();
    fs.writeFileSync(old.sni, '# old\nqed.example.com 127.0.0.1:40000;\n');
    old.flag('fail-test-new');
    expect(old.run(['nginx_route', 'qed.example.com', '42443']).out.error?.code).toBe('nginx-test');
    expect(fs.readFileSync(old.sni, 'utf8')).toBe('# old\nqed.example.com 127.0.0.1:40000;\n');
    expect(old.text()).toBe(NGINX_SAMPLE);
    expect(old.etc()).toEqual(['nginx.conf', 'qed-sni.conf']);
  });

  it('refusals before any change: broken already, no map block (other layout), two of them, one line, the domain routed already, no ssl_preread, no nginx, no nginx.conf', () => {
    const cases: Array<[string, string | null, string, NodeJS.ProcessEnv?]> = [
      ['nginx-broken', NGINX_SAMPLE, 'fail-test'],
      ['no-map', NGINX_SAMPLE.replace('$sni_upstream {', '$upstream_other {'), ''],
      ['no-stream', NGINX_CLEAN, 'no-stream'],
      ['map-many', NGINX_SAMPLE.replace('map $ssl_preread_server_name $sni_auto {', 'map $ssl_preread_server_name $sni_upstream {'), ''],
      ['map-inline', 'stream {\n    map $ssl_preread_server_name $sni_upstream { default x; }\n}\n', ''],
      ['domain-taken', NGINX_SAMPLE.replace('        wakatime.com wakatime.com:443;\n', '        wakatime.com wakatime.com:443;\n        "QED.example.com" 127.0.0.1:9999;\n'), ''],
      ['no-preread', NGINX_SAMPLE, '', { FAKE_NGINX_PREREAD: '' }],
      ['no-nginx', NGINX_SAMPLE, '', { QED_NGINX: '' }],
      ['no-nginx-conf', null, ''],
    ];
    for (const [code, conf, flag, env] of cases) {
      const b = box(conf);
      if (flag) b.flag(flag);
      const before = conf === null ? null : b.text();
      const r = b.run(['nginx_route', 'qed.example.com', '42443'], env);
      expect(r.status, code).toBe(3);
      expect(r.out.error?.code, `${code}: ${r.stdout}${r.stderr}`).toBe(code);
      if (before !== null) expect(b.text(), code).toBe(before);
      expect(b.etc(), code).toEqual(conf === null ? [] : ['nginx.conf']);
      expect(b.log().filter((l) => l === 'reload'), code).toEqual([]);
    }
  });

  // Eight Bash calls and their child processes can take more than 30 s on Windows during parallel test runs.
  it('a VPS without an SNI router: our own stream block at the end of nginx.conf, nginx holds 443; again — only qed-sni.conf; refusals: 443 busy, a stream block of someone else, 443 not taken after the reload', { timeout: 120_000 }, () => {
    const b = box(NGINX_CLEAN);
    const r = b.run(['nginx_route', 'qed.example.com', '42443']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.out.fields).toMatchObject({ route: ['added'], 'nginx-stream': ['added'] });
    const text = b.text();
    // the owner's lines stay as they were, ours come after them
    expect(text.startsWith(NGINX_CLEAN)).toBe(true);
    const ours = text.slice(NGINX_CLEAN.length);
    expect(ours).toContain(`stream {\n    map $ssl_preread_server_name $sni_upstream {\n        include ${fwd(b.sni)}; # QED: the board by its domain (qed remote vps)\n        default 127.0.0.1:9;\n    }\n`);
    expect(ours).toContain('    server {\n        listen 443;\n        ssl_preread on;\n        proxy_pass $sni_upstream;\n    }\n}\n');
    expect(fs.readFileSync(b.sni, 'utf8')).toMatch(/\nqed\.example\.com 127\.0\.0\.1:42443;\n$/);
    expect(fs.readFileSync(r.out.fields['nginx-backup']![0]!, 'utf8')).toBe(NGINX_CLEAN);
    expect(b.log()).toEqual(['-t', '-t', 'reload']);
    // what check reads afterwards: the map is there, with our include — the usual path from now on
    expect(b.run(['nginx_facts', 'qed.example.com']).out.fields).toMatchObject({ map: ['1'], stream: ['1'], 'route-include': ['yes'] });
    const port = b.run(['nginx_route', 'qed.example.com', '42444']);
    expect(port.out.fields).toMatchObject({ route: ['updated'] });
    expect(port.out.fields['nginx-stream']).toBeUndefined();
    expect(b.text()).toBe(text);

    const facts = box(NGINX_CLEAN).run(['nginx_facts', 'qed.example.com']).out.fields;
    expect(facts).toMatchObject({ map: ['0'], stream: ['0'], 'https-holder': [''] });

    const busy = box(NGINX_CLEAN);
    busy.busy443('nginx');
    expect(busy.run(['nginx_facts', 'qed.example.com']).out.fields['https-holder']).toEqual(['nginx']);
    const busyRun = busy.run(['nginx_route', 'qed.example.com', '42443']);
    expect(busyRun.out.error).toEqual({ code: 'port-443-busy', detail: 'nginx' });
    expect(busy.text()).toBe(NGINX_CLEAN);
    expect(busy.etc()).toEqual(['nginx.conf']);

    const other = box(NGINX_CLEAN.replace('http {', 'stream {\n    server {\n        listen 8443;\n        proxy_pass 127.0.0.1:9000;\n    }\n}\n\nhttp {'));
    expect(other.run(['nginx_route', 'qed.example.com', '42443']).out.error?.code).toBe('no-map');
    expect(other.etc()).toEqual(['nginx.conf']);

    const unbound = box(NGINX_CLEAN);
    unbound.flag('fail-bind');
    const ub = unbound.run(['nginx_route', 'qed.example.com', '42443']);
    expect(ub.out.error?.code, ub.stdout + ub.stderr).toBe('stream-bind');
    expect(ub.out.fields.nginx).toEqual(['restored']);
    expect(unbound.text()).toBe(NGINX_CLEAN);
    expect(unbound.etc()).toEqual(['nginx.conf']);
    // the files went back, and nginx was told to read them again
    expect(unbound.log()).toEqual(['-t', '-t', 'reload', 'reload']);
  });

  it('other layouts it does take: the brace on the next line with comments and tabs, a quoted value with # and ;, our include whose file went missing (healed)', () => {
    // what bash said goes with a failure: once in a full run (T-149, T-088) the route was missing, the cause unseen
    const said = (r: { status: number | null; stdout: string; stderr: string }) => `код ${r.status}; stdout: ${r.stdout}; stderr: ${r.stderr}`;
    const next = box('stream {\n\tmap $ssl_preread_server_name $sni_upstream   # by the name\n\t{   default $sni_auto;   # the rest\n\t\t"" 127.0.0.1:8081;\n\t}\n}\n');
    const nextRun = next.run(['nginx_route', 'qed.example.com', '42443']);
    expect(nextRun.out.fields.route, said(nextRun)).toEqual(['added']);
    expect(next.text().split('\n')[3]).toBe(`\t    include ${fwd(next.sni)}; # QED: the board by its domain (qed remote vps)`);

    const quoted = box(NGINX_SAMPLE.replace('        wakatime.com wakatime.com:443;\n', '        wakatime.com wakatime.com:443;\n        "odd#name;x" 127.0.0.1:7777;\n'));
    const quotedRun = quoted.run(['nginx_route', 'qed.example.com', '42443']);
    expect(quotedRun.out.fields.route, said(quotedRun)).toEqual(['added']);

    const healed = box();
    healed.run(['nginx_route', 'qed.example.com', '42443']);
    fs.rmSync(healed.sni);
    const withInclude = healed.text();
    const r = healed.run(['nginx_route', 'qed.example.com', '42443']);
    expect(r.out.error).toBeNull();
    expect(r.out.fields.route).toEqual(['updated']);
    expect(healed.text()).toBe(withInclude);
    expect(fs.existsSync(healed.sni)).toBe(true);
  });

  it('facts for check and status: nginx, the module, the map, the route; proxy_protocol at the 443 server is told', () => {
    const b = box();
    const before = b.run(['nginx_facts', 'qed.example.com']).out.fields;
    expect(before).toMatchObject({ nginx: ['nginx/1.24.0 (Ubuntu)'], preread: ['yes'], 'nginx-active': ['yes'], map: ['1'], 'map-closed': ['yes'], 'map-inline': ['no'], 'route-include': ['no'], 'nginx-test': ['ok'] });
    expect(before.route).toBeUndefined();
    expect(before['proxy-protocol']).toBeUndefined();
    b.run(['nginx_route', 'qed.example.com', '42443']);
    expect(b.run(['nginx_facts', 'qed.example.com']).out.fields).toMatchObject({ 'route-include': ['yes'], route: ['qed.example.com 127.0.0.1:42443;'] });
    const pp = box(NGINX_SAMPLE.replace('        ssl_preread on;\n', '        ssl_preread on;\n        proxy_protocol on;\n'));
    expect(pp.run(['nginx_facts', 'qed.example.com']).out.fields['proxy-protocol']).toEqual(['on']);
  });

  it('qed.conf grants only the device listener to the channel key', () => {
    const b = box();
    const conf = b.run(['conf_text', '42443']).stdout;
    expect(conf).toContain('    PermitListen 127.0.0.1:42443\n');
    expect(conf).toContain('    PermitOpen none\n');
    expect(conf).toContain('    AllowTcpForwarding remote\n');
    const key = (ports: string) => b.run(['pc_key_line', 'ssh-ed25519', 'AAAAC3NzaC1lZDI1NTE5AAAAIB', ports]).stdout.trim();
    expect(key('42443')).toBe('restrict,port-forwarding,permitlisten="127.0.0.1:42443" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB qed-pc');
    expect(key('-')).toBe('restrict ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB qed-pc');
    const ok = (fn: string, v: string) => b.run([fn, v]).status === 0;
    expect([ok('valid_ports', '42022,42443'), ok('valid_ports', '-'), ok('valid_ports', '80'), ok('valid_ports', '42022,'), ok('valid_domain', 'qed.example.com'), ok('valid_domain', 'QED.example.com')]).toEqual([true, true, false, false, true, false]);
    // the same under any locale of the VPS (and of the shell running the tests): under en_US.UTF-8 or ru_RU.UTF-8 a
    // range such as [a-z] follows the collation order and takes capitals and «é»; a locale not installed falls back to C.
    // LANG goes the same way as LC_ALL: a locale whose [a-z] takes capitals and «é» (en_US.UTF-8, ru_RU.UTF-8 — the
    // owner's PC) in both, and the checks hold all the same
    for (const LC_ALL of ['C.UTF-8', 'en_US.UTF-8', 'ru_RU.UTF-8']) {
      const okIn = (fn: string, v: string) => b.run([fn, v], { LC_ALL, LANG: LC_ALL }).status === 0;
      expect(
        [okIn('valid_domain', 'qed.example.com'), okIn('valid_domain', 'QED.example.com'), okIn('valid_domain', 'qéd.example.com'), okIn('valid_ports', '42022,42443')],
        LC_ALL,
      ).toEqual([true, false, false, true]);
    }
  });
});
