/** No ACME, DNS credentials or public DNS lookups for a user-managed endpoint. */
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { isIP } from 'node:net';
import type { CertInfo } from '../../shared/api.js';
import type { RemoteHttps } from '../../shared/remote.js';
import { NO_CERT } from './status.js';

export class ExternalCertificate extends EventEmitter {
  private current: { cert: string; key: string } | null = null;
  private status: CertInfo = NO_CERT;
  private timer?: NodeJS.Timeout;

  constructor(private readonly cfg: RemoteHttps) {
    super();
  }

  start(): void {
    if (this.cfg.mode !== 'byo-tls') return;
    this.reload();
    this.timer = setInterval(() => this.reload(), 30_000);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  reload(): void {
    let next: { cert: string; key: string } | null = null;
    let info: CertInfo;
    try {
      const cert = fs.readFileSync(this.cfg.cert!, 'utf8');
      const key = fs.readFileSync(this.cfg.key!, 'utf8');
      const leaf = new X509Certificate(cert);
      const name = this.cfg.domain.replace(/^\[|\]$/g, '');
      if (!(isIP(name) ? leaf.checkIP(name) : leaf.checkHost(name)) || !leaf.checkPrivateKey(createPrivateKey(key)))
        throw new Error();
      const now = Date.now();
      if (!(Date.parse(leaf.validFrom) <= now && now < Date.parse(leaf.validTo))) throw new Error();
      next = { cert, key };
      info = { ...NO_CERT, state: 'valid', not_after: new Date(leaf.validTo).toISOString() };
    } catch {
      info = { ...NO_CERT, state: 'failed', problem: 'проверь файлы сертификата и ключа, домен и срок действия' };
    }
    if (this.current?.cert === next?.cert && this.current?.key === next?.key && this.status.state === info.state) return;
    this.status = info;
    this.current = next;
    this.emit('change');
  }

  tls() { return this.current; }
  info() { return this.status; }
}
