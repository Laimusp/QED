/**
 * Every test worker: a server that asks for any free port (`listen(0)`) never gets one that `fetch` refuses (T-150).
 *
 * Windows hands out a free port from its dynamic range; on a machine where that range starts at 1024 (here:
 * `netsh int ipv4 show dynamicport tcp` → 1024, 64511 ports) it can be one of the ports the Fetch standard blocks
 * (SIP 5060, X11 6000, IRC 6665–6669, …). The test's `fetch` to such a server fails with «fetch failed — bad port»
 * before any connection: a red test that has nothing to do with the code (once in ~3 full runs of `npm test`).
 *
 * The patch: `net.Server.prototype.listen` with port 0 hides a `listening` on a blocked port, closes it quietly and
 * listens again with the same arguments; the server's own listeners hear only the good port. Fixed ports, pipes and
 * handles go through untouched.
 */
import net from 'node:net';

/** The ports `fetch` of Node 24 refuses with «bad port» (all 65 535 tried): the Fetch standard's list. */
export const FETCH_BLOCKED_PORTS: ReadonlySet<number> = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143,
  161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045,
  4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

const PATCHED = Symbol.for('qed.test.listenAvoidsBlockedPorts');
/** a run of blocked ports in a row is all but impossible; the cap only keeps a broken OS from a loop */
const MAX_RETRIES = 20;

/** `listen(…)` asks for any free port: 0 (number or '0'), an options object with port 0 or none, or no port at all. */
function anyPort(args: unknown[]): boolean {
  const a = args[0];
  if (a === undefined || a === null || typeof a === 'function') return true;
  if (typeof a === 'number') return a === 0;
  if (typeof a === 'string') return a.trim() === '0';
  if (typeof a === 'object') {
    const o = a as { port?: unknown; path?: unknown; fd?: unknown; handle?: unknown; _handle?: unknown };
    if (o.path !== undefined || o.fd !== undefined || o.handle !== undefined || o._handle !== undefined) return false;
    return o.port === undefined || o.port === 0 || o.port === '0';
  }
  return false;
}

type Emit = (event: string | symbol, ...rest: unknown[]) => boolean;

const proto = net.Server.prototype as net.Server & { [PATCHED]?: true };
// vitest runs this file before every test file of a worker; `node:net` is one for the whole worker — patch once
if (!proto[PATCHED]) {
  const listen = proto.listen;
  proto.listen = function patchedListen(this: net.Server, ...args: unknown[]): net.Server {
    if (!anyPort(args)) return (listen as (...a: unknown[]) => net.Server).apply(this, args);
    const server = this;
    // the callback is the server's `once('listening')`: registered once here, so a hidden try does not call it
    const cb = args.find((a) => typeof a === 'function') as (() => void) | undefined;
    const bare = args.filter((a) => typeof a !== 'function');
    const hadOwnEmit = Object.prototype.hasOwnProperty.call(server, 'emit');
    const ownEmit = server.emit as Emit;
    let tries = 0;
    let closing = false;
    const restore = () => {
      if (hadOwnEmit) server.emit = ownEmit as typeof server.emit;
      else delete (server as unknown as { emit?: Emit }).emit;
    };
    server.emit = function emit(this: net.Server, event: string | symbol, ...rest: unknown[]): boolean {
      if (event === 'listening') {
        const addr = server.address();
        if (addr && typeof addr === 'object' && FETCH_BLOCKED_PORTS.has(addr.port) && tries < MAX_RETRIES) {
          tries++;
          closing = true;
          server.close();
          return true;
        }
        restore();
      } else if (event === 'close' && closing) {
        // our own close of the blocked port: nobody hears it; the next try asks the OS again
        closing = false;
        (listen as (...a: unknown[]) => net.Server).apply(server, bare);
        return true;
      } else if (event === 'error') {
        restore();
      }
      return ownEmit.call(server, event, ...rest);
    } as typeof server.emit;
    if (cb) server.once('listening', cb);
    return (listen as (...a: unknown[]) => net.Server).apply(server, bare);
  } as typeof proto.listen;
  proto[PATCHED] = true;
}
