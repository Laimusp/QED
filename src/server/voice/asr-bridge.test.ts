import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { beforeEach, expect, it, vi } from 'vitest';
import { AsrBridge, ASR_VERSION } from './asr-bridge.js';

const hello = {
  protocol: 1, version: ASR_VERSION,
  capabilities: ['models', 'devices', 'hold', 'release', 'status', 'check', 'transcribe', 'cancel', 'import'],
};
let stdin: PassThrough;
let stdout: PassThrough;
let child: EventEmitter & { stdin: PassThrough; stdout: PassThrough };
const frame = (id: string, value: object) => {
  const data = Buffer.from(JSON.stringify({ id, ok: true, ...value }));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(data.length);
  return Buffer.concat([header, data]);
};
function read() {
  const bytes = stdin.read(4).readUInt32LE();
  return JSON.parse(stdin.read(bytes).toString('utf8'));
}

function makeChild() {
  stdin = new PassThrough();
  stdout = new PassThrough();
  child = Object.assign(new EventEmitter(), { stdin, stdout });
}
beforeEach(makeChild);

it('does not send audio to an incompatible component', async () => {
  const connecting = AsrBridge.handshake(child, () => {});
  expect(read()).toMatchObject({ id: '1', client: 'qed', protocol: 1, op: 'hello' });
  stdout.write(frame('1', { ...hello, capabilities: ['status'] }));
  await expect(connecting).rejects.toThrow(/обнови/i);
  expect(stdin.readableLength).toBe(0);
});

it('handles fragmented, coalesced, out-of-order and late replies while cancelling just one request', async () => {
  const connecting = AsrBridge.handshake(child, () => {});
  const data = frame(read().id, hello);
  stdout.write(data.subarray(0, 3));
  stdout.write(data.subarray(3));
  const bridge = await connecting;
  const abort = new AbortController();
  const first = bridge.request('transcribe', {}, Buffer.from('wav'), abort.signal);
  const second = bridge.request('status');
  expect(read()).toMatchObject({ op: 'transcribe', audioBytes: 3, id: '2' });
  expect(stdin.read(3).toString()).toBe('wav');
  expect(read().id).toBe('3');
  abort.abort();
  expect(read()).toMatchObject({ op: 'cancel', target: '2', id: '4' });
  stdout.write(Buffer.concat([frame('4', {}), frame('2', { text: 'поздно' }), frame('3', { loaded: true })]));
  await expect(first).rejects.toMatchObject({ status: 499 });
  await expect(second).resolves.toMatchObject({ loaded: true });
  bridge.close();
});

it('drops pending work on invalid frame length or process exit even if another process inherited stdout', async () => {
  for (const fail of [() => child.emit('exit', 1), () => stdout.write(Buffer.alloc(4, 255))]) {
    const stopped = vi.fn();
    const connecting = AsrBridge.handshake(child, stopped);
    stdout.write(frame(read().id, hello));
    const b = await connecting;
    const pending = b.request('status');
    fail();
    await expect(pending).rejects.toMatchObject({ status: 503 });
    expect(stopped).toHaveBeenCalledTimes(1);
    makeChild();
  }
});
