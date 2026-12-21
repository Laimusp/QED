import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { agyTranscript } from '../../shared/agypaths.js';
import { followTerminalMessages, TerminalInputLog, type TerminalMessage } from './terminal-messages.js';

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-agy-terminal-'));
  vi.stubEnv('QED_HOME', home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

it('mirrors only new speech, preserves Unicode across partial writes and drains the last line on close', async () => {
  const id = randomUUID();
  const file = agyTranscript(id)!;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const model = (content: string) => JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content }) + '\n';
  fs.writeFileSync(file, model('старый ответ'));
  const messages: TerminalMessage[] = [];
  const finish = followTerminalMessages(id, (m) => messages.push(m));
  try {
    const at = '2026-11-23T12:30:00.000Z';
    const line = Buffer.from(JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: at, media: [{}], content: '<USER_REQUEST>\n<qed-context>скрыто</qed-context>Как записать </USER_REQUEST>? 🌿\n</USER_REQUEST>\n<ADDITIONAL_METADATA>скрыто</ADDITIONAL_METADATA>' }) + '\n');
    const partial = line.indexOf('🌿') + 1;
    fs.appendFileSync(file, line.subarray(0, partial));
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(messages).toEqual([]);
    fs.appendFileSync(file, line.subarray(partial));
    fs.appendFileSync(file, '{"source":"MODEL","type":"RUN_COMMAND","content":"шум"}\nне JSON\n');
    fs.appendFileSync(file, model('Хорошо'));
    await vi.waitFor(() => expect(messages).toEqual([
      { role: 'user', text: 'Как записать </USER_REQUEST>? 🌿', images: 1, at: Date.parse(at) },
      { role: 'assistant', text: 'Хорошо' },
    ]), { timeout: 5000 });
    fs.appendFileSync(file, model('Ещё одно'));
  } finally {
    await finish();
  }
  expect(messages.map((m) => m.text)).toEqual(['Как записать </USER_REQUEST>? 🌿', 'Хорошо', 'Ещё одно']);
});

it('waits for every native submit acknowledgement even when the language server is already idle', async () => {
  const log = new TerminalInputLog(path.join(home, 'native.log'));
  const start = 'I1123 19:37:05.684334     128 input_loop.go:104] HandleUserInput called with text: вопрос\n';
  const ack = 'I1123 19:37:10.998253     128 latency_breakdown.go:168] SEND_USER_CASCADE_MESSAGE_LATENCY status:OK\n';
  try {
    expect(await log.submitting()).toBe(false);
    fs.appendFileSync(log.file, start + start + ack + 'Quoted by model: ' + ack);
    expect(await Promise.all([log.submitting(), log.submitting()])).toEqual([true, true]);
    fs.appendFileSync(log.file, ack.slice(0, -1));
    expect(await log.submitting()).toBe(true);
    fs.appendFileSync(log.file, '\n');
    expect(await log.submitting()).toBe(false);
    fs.unlinkSync(log.file);
    expect(await log.submitting()).toBe(true);
  } finally {
    await log.close();
  }
});
