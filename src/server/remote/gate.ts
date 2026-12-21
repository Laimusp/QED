/**
 * Dedicated device listener. HTTP only behind an explicitly configured reverse proxy, TLS 1.3 with a
 * supplied certificate or the managed certificate for a VPS. The peer address never grants local access.
 *
 * - A new certificate goes in without a restart (`setSecureContext`) with every TLS option again: Node 24 forgets a
 *   `minVersion` it is not given and would let TLS 1.2 in. A PEM that does not load leaves the one in use.
 * - The port is taken even before there is a certificate: the process that holds it is the one that keeps the
 *   certificate, the notifications and the checks (remote/service.ts) — a second `qed serve` with the same ~/.qed never
 *   issues a certificate of its own. In either TLS mode, handshakes fail until a certificate is installed.
 * - Requests go through the same handler as the board on the PC (http.ts) with the device policy; the WebSocket through
 *   ws.ts with the device gate. Both enforce the public authority and device credentials.
 */
import http from 'node:http';
import https from 'node:https';
import type { App } from '../app.js';
import { createRequestHandler, type DeviceHttp } from '../http.js';
import { attachWs, type WsDeviceGate, type WsHandle } from '../ws.js';

/** Every context of the listener: TLS 1.3 only. */
export const GATE_TLS = { minVersion: 'TLSv1.3' } as const;
/** How long an idle connection of the listener is kept: longer than the board's ask of its limits (60 s while visible). */
export const GATE_KEEP_ALIVE_MS = 75_000;

export interface GateOptions {
  app: App;
  /** HTTP only behind an explicitly selected TLS terminator. Same device policy for both transports. */
  proxy?: boolean;
  host: string;
  /** the `listen` of remote.json; 0 — any free port (tests) */
  port: number;
  staticDir: string | null;
  log: (line: string) => void;
  http: DeviceHttp;
  ws: WsDeviceGate;
}

export type GateOpen = 'listening' | 'busy' | 'failed';

export class Gate {
  private server: https.Server | http.Server | null = null;
  private ws: WsHandle | null = null;
  /** the certificate and key in use; null — none (every handshake fails) */
  private pem: { cert: string; key: string } | null = null;
  /** what `setTls` asked before the port was taken */
  private wanted: { cert: string; key: string } | null = null;
  private failure: string | null = null;

  constructor(private readonly o: GateOptions) {}

  /** Takes the port. `busy` — another program (or another `qed serve`) holds it; `failed` — another reason (`problem()`). */
  async open(): Promise<GateOpen> {
    if (this.server) return 'listening';
    const handle = createRequestHandler(this.o.app, { staticDir: this.o.staticDir, log: this.o.log, remote: this.o.http });
    const server = this.o.proxy ? http.createServer(handle) : https.createServer({ ...GATE_TLS, handshakeTimeout: 10_000 }, handle);
    // the internet is on the other side of the channel: slow clients do not hold connections for long — but an idle one
    // of a paired board lives past its limits' ask every 60 s (T-227): a project switch from the phone went through a new
    // TCP and TLS handshake via the VPS each time, 2–3 round trips of a mobile network before the request itself
    server.keepAliveTimeout = GATE_KEEP_ALIVE_MS;
    server.headersTimeout = 15_000;
    server.requestTimeout = 60_000;
    server.maxConnections = 256;
    if (this.wanted && server instanceof https.Server) this.apply(server, this.wanted);
    const r = await new Promise<GateOpen>((resolve) => {
      const onError = (e: NodeJS.ErrnoException) => {
        server.off('listening', onListening);
        if (e.code === 'EADDRINUSE') resolve('busy');
        else {
          this.failure = `порт ${this.o.port}: ${e.message}`;
          resolve('failed');
        }
      };
      const onListening = () => {
        server.off('error', onError);
        resolve('listening');
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.o.port, this.o.host);
    });
    if (r !== 'listening') {
      this.pem = null;
      server.close();
      return r;
    }
    this.failure = null;
    server.on('error', (e) => this.o.log(`вход с других устройств: ошибка слушателя: ${e.message}`));
    // failed handshakes (scanners, a TLS 1.2 client, no certificate yet) are not worth a journal line each
    server.on('tlsClientError', () => {});
    this.server = server;
    this.ws = attachWs(server, this.o.app, this.o.log, { remote: this.o.ws });
    return 'listening';
  }

  /** Why `open()` failed other than a busy port. */
  problem(): string | null {
    return this.failure;
  }

  /**
   * The certificate to serve: a new one replaces the one in use for new connections; null — none (handshakes fail).
   * false — the PEM did not load (the one in use stays).
   */
  setTls(tls: { cert: string; key: string } | null): boolean {
    this.wanted = tls;
    if (!(this.server instanceof https.Server)) return true;
    return this.apply(this.server, tls);
  }

  private apply(server: https.Server, tls: { cert: string; key: string } | null): boolean {
    if (tls && this.pem && tls.cert === this.pem.cert && tls.key === this.pem.key) return true;
    if (!tls && !this.pem) return true;
    try {
      server.setSecureContext(tls ? { ...GATE_TLS, cert: tls.cert, key: tls.key } : { ...GATE_TLS });
    } catch (e) {
      this.o.log(`вход с других устройств: сертификат не загрузился: ${(e as Error).message}`);
      return false;
    }
    this.pem = tls;
    return true;
  }

  /** A certificate is in use. */
  hasTls(): boolean {
    return this.pem !== null;
  }

  listening(): boolean {
    return this.server !== null;
  }

  /** The port taken (the real one when opened with 0); null — not listening. */
  port(): number | null {
    const a = this.server?.address();
    return a && typeof a === 'object' ? a.port : null;
  }

  /** Lets the port go: device sockets and connections are cut. */
  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.pem = null;
    this.ws?.close();
    this.ws = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  }
}
