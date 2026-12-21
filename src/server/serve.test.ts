import { sampleLoginUrl } from '../../test/helpers/urls.js';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseRemote } from '../shared/remote.js';
import { serveAccess, startServer } from './serve.js';

describe('qed serve — separate device listener', () => {
  const proxy = { mode: 'reverse-proxy', publicUrl: 'https://Board.Example.org:8443/' };

  it('uses the file unless explicitly kept local and never exposes the PC listener', async () => {
    expect(serveAccess({})).toBeUndefined();
    expect(serveAccess({ mode: 'local' })).toBeNull();
    expect(parseRemote({ mode: 'local', https: { domain: 'old.example.org' } })).toBeNull();
    expect(() => serveAccess({ host: '0.0.0.0' })).toThrow();
    await expect(startServer({ root: null, port: 0, host: '0.0.0.0' })).rejects.toThrow(/только на этом компьютере/);
  });

  it('requires an explicit HTTPS authority, a separate port, and a complete key pair for TLS', () => {
    expect(serveAccess(proxy)).toMatchObject({ mode: 'reverse-proxy', host: '127.0.0.1', listen: 42443,
      public_url: 'https://board.example.org:8443', domain: 'board.example.org' });
    expect(serveAccess({ ...proxy, mode: 'byo-tls', host: '::1', listen: '9443', key: 'key.pem', cert: 'cert.pem' }))
      .toMatchObject({ host: '::1', listen: 9443, cert: path.resolve('cert.pem'), key: path.resolve('key.pem') });
    for (const bad of [{ host: 'host.test' }, { cert: 'cert.pem' }, { mode: 'byo-tls', cert: 'cert.pem' }, { listen: '4242' },
      { listen: '0' }, { listen: '65536' }, { mode: 'unknown' }]) expect(() => serveAccess({ ...proxy, ...bad })).toThrow();
    for (const publicUrl of ['', 'http://example.org', 'https://a@b.test', 'https://b.test:0', 'https://b.test/path',
      'https://b.test#', 'https://b.test?x', 'https://b.test\\host', 'https://b.test\r\nHost: a']) {
      expect(() => serveAccess({ ...proxy, publicUrl })).toThrow();
    }
  });

  it('recognises earlier VPS settings without opting into UDP, rejects invalid DNS or ACME options', () => {
    const old = { host: '192.0.2.1', https: { domain: 'board.example.org', zone: 'example.org', listen: 42443 } };
    expect(parseRemote(old)).toMatchObject({ mode: 'vps-ssh', udp: false, manual_dns: false });
    expect(parseRemote({ ...old, udp: 'true' })?.udp).toBe(false);
    expect(() => parseRemote({ ...old, manual_dns: 'yes' })).toThrow();
    for (const acme_url of ['http://example.org/dir', sampleLoginUrl('https://ca.test/dir', 'user', 'pass'), 'https://ca.test/#id']) {
      expect(() => parseRemote({ ...old, acme_url })).toThrow();
    }
  });
});
