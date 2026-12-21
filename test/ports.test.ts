// The test setup's guard (test/setup/ports.ts via vitest.config.ts, T-150): a server on a free port never ends up on a
// port fetch refuses. Not imported here: without the setup in the config the second test fails.
import http from 'node:http';
import net from 'node:net';
import { describe, expect, it } from 'vitest';

/** A server whose first `address()` answers a blocked port — as if the OS had handed out 6000. */
function serverGivenBlockedPortOnce(): { server: http.Server; heard: string[] } {
  const server = http.createServer((_req, res) => res.end('ok'));
  const real = server.address.bind(server);
  let first = true;
  server.address = () => {
    const a = real();
    if (first && a && typeof a === 'object') {
      first = false;
      return { ...a, port: 6000 };
    }
    return a;
  };
  const heard: string[] = [];
  server.on('listening', () => heard.push('listening'));
  server.on('close', () => heard.push('close'));
  return { server, heard };
}

describe('listen(0) in tests avoids the ports fetch refuses', () => {
  it('fetch refuses 6000 before connecting («bad port»), 6001 it tries', async () => {
    const cause = async (port: number) => {
      try {
        await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) });
        return 'answered';
      } catch (e) {
        return String((e as { cause?: { message?: string } }).cause?.message ?? (e as Error).message);
      }
    };
    expect(await cause(6000)).toMatch(/bad port/);
    expect(await cause(6001)).not.toMatch(/bad port/);
  });

  it('a blocked port is dropped quietly: the server hears one `listening`, no `close`, its callback once; fetch reaches it', async () => {
    const { server, heard } = serverGivenBlockedPortOnce();
    let calls = 0;
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => {
        calls++;
        resolve();
      }),
    );
    try {
      expect(heard).toEqual(['listening']);
      expect(calls).toBe(1);
      const port = (server.address() as net.AddressInfo).port;
      expect(port).not.toBe(6000);
      expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe('ok');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
    expect(heard).toEqual(['listening', 'close']);
    expect(calls).toBe(1);
  });

  it('a fixed port, an options object and a refusal go as before', async () => {
    const a = net.createServer();
    await new Promise<void>((r) => a.listen({ port: 0, host: '127.0.0.1' }, () => r()));
    const port = (a.address() as net.AddressInfo).port;
    const b = net.createServer();
    const error = await new Promise<NodeJS.ErrnoException>((r) => {
      b.once('error', r);
      b.listen(port, '127.0.0.1');
    });
    expect(error.code).toBe('EADDRINUSE');
    await new Promise<void>((r) => a.close(() => r()));
  });
});
