import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatRefusal } from './asks.js';
import {
  CLEAR_INPUT,
  CLEAR_PAUSE_MS,
  CLEAR_WRITES,
  CONFIRM_MS,
  ChatInput,
  DELIVERY_FALLBACK_EXTRA_MS,
  ESC_DOUBLE_MS,
  ENTER_DELAY_MAX_MS,
  ENTER_DELAY_MIN_MS,
  IMAGE_DELAY_MAX_MS,
  IMAGE_DELAY_MIN_MS,
  SEND_NOT_LIVE,
  SEND_WINDOW_OPEN,
  enterDelayMs,
  imageDelayMs,
  messageKey,
  pasteText,
  type ChatDeliveryOutcome,
} from './input.js';

/** A pty that records what is written; `live` false — the process is gone. */
function fakePty() {
  const writes: Array<{ at: number; session: string; data: string }> = [];
  const pty = { live: true, writes, write: (session: string, data: string) => (pty.live ? (writes.push({ at: Date.now(), session, data }), true) : false) };
  return pty;
}

const C = CLEAR_INPUT;
const P = (s: string) => `\x1b[200~${s}\x1b[201~`;
/** The writes of one message up to its Enter: the input cleared by two writes, the paste. */
const M = (s: string) => [C, C, P(s)];
/** From the first write to Enter, with a pause of `enter` ms before it. */
const upToEnter = (enter: number) => CLEAR_PAUSE_MS * CLEAR_WRITES + enter;
/** Claude Code began no turn after the last Esc. */
const noTurn = async () => false;

describe('the clearing before a paste (measured on 2.1.310)', () => {
  it('Ctrl+K ×31 + Ctrl+U ×31 — 62 bytes, under the 64 that Claude Code takes for a paste; two writes of their own', () => {
    expect(CLEAR_INPUT).toBe('\x0b'.repeat(31) + '\x15'.repeat(31));
    expect(Buffer.byteLength(CLEAR_INPUT)).toBe(62);
    expect(CLEAR_WRITES).toBe(2);
    expect(CLEAR_PAUSE_MS).toBe(30);
    expect(CONFIRM_MS).toBe(1500);
  });
});

describe('pasteText: what goes inside the paste', () => {
  it('line breaks as the terminal sends them (CRLF and LF → CR), none at the end', () => {
    expect(pasteText('одна\r\nдве\nтри\n\n')).toBe('одна\rдве\rтри');
    expect(pasteText('/model opus')).toBe('/model opus');
  });
  it('the paste markers and control characters are taken out: a text cannot end the paste and press keys', () => {
    expect(pasteText('a\x1b[201~\rrm -rf\x1b[200~b')).toBe('a\rrm -rfb');
    expect(pasteText('цвет\x1b[31mкрасный\x1b[0m\x07\x00')).toBe('цвет[31mкрасный[0m');
    expect(pasteText('таб\tостаётся')).toBe('таб\tостаётся');
  });
});

describe('messageKey: a message as its word of arrival carries it', () => {
  it('the wrapper of a long paste off, whitespace collapsed (UserPromptSubmit of 2.1.310)', () => {
    expect(messageKey('\n\n<pasted_content id="8157">\nдлинный\nтекст\n</pasted_content id="8157">\n')).toBe('длинный текст');
    expect(messageKey('одна\rдве')).toBe(messageKey('одна\nдве'));
  });
  it('the marks of pictures off (T-064): «текст[Image #1]» is «текст»', () => {
    expect(messageKey('текст[Image #1] [Image #2]')).toBe('текст');
    expect(messageKey('[Image #4]')).toBe('');
  });
});

describe('enterDelayMs: 400 ms, longer for a long text, at most 1.5 s', () => {
  it('grows with the length', () => {
    expect(enterDelayMs(0)).toBe(ENTER_DELAY_MIN_MS);
    expect(enterDelayMs(10)).toBe(ENTER_DELAY_MIN_MS + 50);
    expect(enterDelayMs(10_240)).toBe(ENTER_DELAY_MIN_MS + 500);
    expect(enterDelayMs(100_000)).toBe(ENTER_DELAY_MAX_MS);
  });
});

describe('ChatInput: cleared, pasted, Enter; the word that it arrived, else Enter once more; one message after another', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('the order of the writes: clear, 30 ms, clear, 30 ms, paste, the pause, Enter; the promise settles once Enter is out', async () => {
    const pty = fakePty();
    const input = new ChatInput(pty.write);
    let done = false;
    const p = input.send('s1', 'привет\nмир', () => null).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(pty.writes.map((w) => w.data)).toEqual([C]);
    // never two clearing writes in one go: Claude Code would read them as one write of 124 bytes
    await vi.advanceTimersByTimeAsync(CLEAR_PAUSE_MS - 1);
    expect(pty.writes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(pty.writes.map((w) => w.data)).toEqual([C, C]);
    await vi.advanceTimersByTimeAsync(CLEAR_PAUSE_MS);
    expect(pty.writes.map((w) => w.data)).toEqual(M('привет\rмир'));
    expect(pty.writes.map((w) => w.at - pty.writes[0].at)).toEqual([0, CLEAR_PAUSE_MS, 2 * CLEAR_PAUSE_MS]);
    await vi.advanceTimersByTimeAsync(enterDelayMs('привет\rмир'.length) - 1);
    expect(pty.writes).toHaveLength(3);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(pty.writes.map((w) => w.data)).toEqual([...M('привет\rмир'), '\r']);
    expect(pty.writes[3].at - pty.writes[2].at).toBe(enterDelayMs('привет\rмир'.length));
  });

  it('the word that it arrived (its prompt) within 1.5 s: no second Enter; none: Enter once more and a line in the journal', async () => {
    const pty = fakePty();
    const logs: string[] = [];
    const input = new ChatInput(pty.write, () => 400, (l) => void logs.push(l));
    const sent = input.send('s1', 'раз\nдва', () => null);
    await vi.advanceTimersByTimeAsync(upToEnter(400));
    await sent;
    // as UserPromptSubmit carries it: LF, not CR
    input.delivered('s1', 'раз\nдва');
    await vi.advanceTimersByTimeAsync(CONFIRM_MS);
    expect(pty.writes.map((w) => w.data)).toEqual([...M('раз\rдва'), '\r']);
    expect(logs).toEqual([]);
    expect(input.busy('s1')).toBe(false);
    // no word: Enter once more, only once
    pty.writes.length = 0;
    const p = input.send('s1', 'три', () => null);
    await vi.advanceTimersByTimeAsync(upToEnter(400));
    await p;
    await vi.advanceTimersByTimeAsync(CONFIRM_MS - 1);
    expect(pty.writes.map((w) => w.data)).toEqual([...M('три'), '\r']);
    await vi.advanceTimersByTimeAsync(1);
    expect(pty.writes.map((w) => w.data)).toEqual([...M('три'), '\r', '\r']);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/Enter нажат ещё раз/);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(pty.writes).toHaveLength(5);
  });

  it('a word of another message does not count; the journal’s line without the paste wrapper does; any word without a text does', async () => {
    const pty = fakePty();
    const input = new ChatInput(pty.write, () => 400);
    const long = `длинное ${'слово '.repeat(40)}конец`;
    void input.send('s1', long, () => null);
    await vi.advanceTimersByTimeAsync(upToEnter(400));
    input.delivered('s1', 'другое сообщение');
    input.delivered('s2', long);
    input.delivered('s1', `\n\n<pasted_content id="1">\n${long}\n</pasted_content id="1">\n`);
    await vi.advanceTimersByTimeAsync(CONFIRM_MS);
    expect(pty.writes.map((w) => w.data).filter((d) => d === '\r')).toHaveLength(1);
    void input.send('s1', 'ещё', () => null);
    await vi.advanceTimersByTimeAsync(upToEnter(400));
    input.delivered('s1');
    await vi.advanceTimersByTimeAsync(CONFIRM_MS);
    expect(pty.writes.map((w) => w.data).filter((d) => d === '\r')).toHaveLength(2);
  });

  it('T-189: the word without the invisible characters Claude Code took out of the paste is this message’s — no second Enter', async () => {
    const pty = fakePty();
    const logs: string[] = [];
    const input = new ChatInput(pty.write, () => 400, (l) => void logs.push(l));
    void input.send('s1', '\u200e[04.11.2026 15:14] Автор:\nЦена\u00ad -\u200b 92590 ‼\ufe0f', () => null);
    await vi.advanceTimersByTimeAsync(upToEnter(400));
    input.delivered('s1', '[04.11.2026 15:14] Автор:\nЦена - 92590 ‼\ufe0f');
    await vi.advanceTimersByTimeAsync(CONFIRM_MS);
    expect(pty.writes.map((w) => w.data).filter((d) => d === '\r')).toHaveLength(1);
    expect(logs).toEqual([]);
  });

  it('a slash command or a `!` command starts no turn: no wait for a word, no second Enter', async () => {
    const pty = fakePty();
    const input = new ChatInput(pty.write, () => 400);
    await Promise.all([input.send('s1', '/model opus', () => null), input.send('s1', '!git status', () => null), vi.advanceTimersByTimeAsync(2 * upToEnter(400))]);
    await vi.advanceTimersByTimeAsync(CONFIRM_MS * 2);
    expect(pty.writes.map((w) => w.data)).toEqual([...M('/model opus'), '\r', ...M('!git status'), '\r']);
    expect(input.busy('s1')).toBe(false);
  });

  it('no second Enter into a window that opened, or into a process that is gone', async () => {
    const pty = fakePty();
    let window = false;
    const input = new ChatInput(pty.write, () => 400);
    await Promise.all([input.send('s1', 'раз', () => (window ? SEND_WINDOW_OPEN : null)), vi.advanceTimersByTimeAsync(upToEnter(400))]);
    window = true;
    await vi.advanceTimersByTimeAsync(CONFIRM_MS);
    expect(pty.writes.map((w) => w.data)).toEqual([...M('раз'), '\r']);
    window = false;
    pty.writes.length = 0;
    await Promise.all([input.send('s1', 'два', () => (pty.live ? null : SEND_NOT_LIVE)), vi.advanceTimersByTimeAsync(upToEnter(400))]);
    pty.live = false;
    await vi.advanceTimersByTimeAsync(CONFIRM_MS);
    expect(pty.writes.map((w) => w.data)).toEqual([...M('два'), '\r']);
  });

  it('two messages: the second waits until the first arrived; Esc goes at once, out of the queue', async () => {
    const pty = fakePty();
    const input = new ChatInput(pty.write, () => 400);
    const a = input.send('s1', 'первое', () => null);
    const b = input.send('s1', 'второе', () => null);
    await vi.advanceTimersByTimeAsync(2 * CLEAR_PAUSE_MS);
    expect(pty.writes.map((w) => w.data)).toEqual(M('первое'));
    // a message on its way: Claude Code's input holds it — the Esc says so (it puts nothing back then)
    expect(await input.esc('s1', noTurn)).toEqual({ outcome: 'sent', sending: true });
    expect(pty.writes.map((w) => w.data)).toEqual([...M('первое'), '\x1b']);
    await vi.advanceTimersByTimeAsync(400);
    await a;
    // the first is out but not heard of yet: the second waits — its clearing would wipe the first from the input
    await vi.advanceTimersByTimeAsync(200);
    expect(pty.writes.map((w) => w.data)).toEqual([...M('первое'), '\x1b', '\r']);
    input.delivered('s1', 'первое');
    await vi.advanceTimersByTimeAsync(upToEnter(400));
    await b;
    expect(pty.writes.map((w) => w.data)).toEqual([...M('первое'), '\x1b', '\r', ...M('второе'), '\r']);
    input.delivered('s1', 'второе');
    await vi.advanceTimersByTimeAsync(0);
    expect(input.busy('s1')).toBe(false);
  });

  it('Esc (T-099): each goes at once, as in Claude Code; one within ESC_DOUBLE_MS of the last goes only once Claude Code began a turn after it — waited for till that time is over', async () => {
    const pty = fakePty();
    const input = new ChatInput(pty.write, () => 400);
    const t0 = Date.now();
    expect(await input.esc('s1', noTurn)).toEqual({ outcome: 'sent', sending: false });
    // right after it: the turn Claude Code took from its queue is there — this Esc stops it
    await vi.advanceTimersByTimeAsync(150);
    const began = vi.fn(async () => true);
    expect(await input.esc('s1', began)).toEqual({ outcome: 'sent', sending: false });
    expect(began).toHaveBeenCalledWith(t0, t0 + ESC_DOUBLE_MS);
    expect(pty.writes.map((w) => w.data)).toEqual(['\x1b', '\x1b']);
    // no turn after the last Esc: Claude stopped — nothing goes (on its idle prompt a pair of Esc opens the rewind)
    await vi.advanceTimersByTimeAsync(300);
    const t1 = t0 + 150;
    const asked: number[][] = [];
    expect(await input.esc('s1', async (since, until) => (asked.push([since, until]), false))).toEqual({ outcome: 'idle' });
    expect(asked).toEqual([[t1, t1 + ESC_DOUBLE_MS]]);
    expect(pty.writes).toHaveLength(2);
    // other sessions are their own
    expect(await input.esc('s2', noTurn)).toEqual({ outcome: 'sent', sending: false });
    // ESC_DOUBLE_MS after the last one: it goes without asking
    await vi.advanceTimersByTimeAsync(ESC_DOUBLE_MS);
    const unasked = vi.fn(noTurn);
    expect(await input.esc('s1', unasked)).toEqual({ outcome: 'sent', sending: false });
    expect(unasked).not.toHaveBeenCalled();
    expect(pty.writes.map((w) => `${w.session}:${w.data}`)).toEqual(['s1:\x1b', 's1:\x1b', 's2:\x1b', 's1:\x1b']);
  });

  it('Esc: one waits for a turn at a time — a press meanwhile is that one; the session stopped working meanwhile — nothing goes', async () => {
    const pty = fakePty();
    const input = new ChatInput(pty.write, () => 400);
    await input.esc('s1', noTurn);
    let answer!: (v: boolean) => void;
    const waiting = input.esc('s1', () => new Promise<boolean>((r) => (answer = r)));
    await vi.advanceTimersByTimeAsync(10);
    expect(await input.esc('s1', async () => true)).toEqual({ outcome: 'again' });
    answer(true);
    expect(await waiting).toEqual({ outcome: 'sent', sending: false });
    expect(pty.writes).toHaveLength(2);
    // a turn began, but the session no longer works (Claude stopped, a window opened): nothing goes
    let working = true;
    expect(await input.esc('s1', async () => ((working = false), true), () => working)).toEqual({ outcome: 'idle' });
    // a failed look at the journal is no turn
    expect(await input.esc('s1', () => Promise.reject(new Error('диск')))).toEqual({ outcome: 'idle' });
    expect(pty.writes).toHaveLength(2);
    // no live process: nothing goes, and the next Esc is not held by it
    await vi.advanceTimersByTimeAsync(ESC_DOUBLE_MS);
    pty.live = false;
    expect(await input.esc('s1', noTurn)).toEqual({ outcome: 'dead' });
    pty.live = true;
    expect(await input.esc('s1', noTurn)).toEqual({ outcome: 'sent', sending: false });
  });

  it('sessions do not wait for each other', async () => {
    const pty = fakePty();
    const input = new ChatInput(pty.write, () => 400);
    void input.send('s1', 'раз', () => null);
    void input.send('s2', 'два', () => null);
    await vi.advanceTimersByTimeAsync(2 * CLEAR_PAUSE_MS);
    expect(pty.writes.map((w) => `${w.session}:${w.data}`)).toEqual([`s1:${C}`, `s2:${C}`, `s1:${C}`, `s2:${C}`, `s1:${P('раз')}`, `s2:${P('два')}`]);
  });

  it('a window open in the terminal: nothing is written; one that opens meanwhile gets no paste or no Enter', async () => {
    const pty = fakePty();
    const input = new ChatInput(pty.write, () => 400);
    await expect(input.send('s1', 'текст', () => SEND_WINDOW_OPEN)).rejects.toMatchObject({ status: 409, message: SEND_WINDOW_OPEN });
    expect(pty.writes).toEqual([]);
    // opens during the clearing: no paste
    let window = false;
    let p = input.send('s1', 'текст', () => (window ? SEND_WINDOW_OPEN : null));
    let failed = p.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    window = true;
    await vi.advanceTimersByTimeAsync(2 * CLEAR_PAUSE_MS);
    expect(await failed).toBeInstanceOf(ChatRefusal);
    expect(pty.writes.map((w) => w.data)).toEqual([C]);
    // opens during the pause before Enter: no Enter
    window = false;
    pty.writes.length = 0;
    p = input.send('s1', 'текст', () => (window ? SEND_WINDOW_OPEN : null));
    failed = p.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(2 * CLEAR_PAUSE_MS);
    window = true;
    await vi.advanceTimersByTimeAsync(400);
    expect(await failed).toBeInstanceOf(ChatRefusal);
    expect(pty.writes.map((w) => w.data)).toEqual(M('текст'));
    // the queue goes on after a refusal
    window = false;
    pty.writes.length = 0;
    const next = input.send('s1', 'ещё', () => null);
    await vi.advanceTimersByTimeAsync(upToEnter(400));
    await next;
    expect(pty.writes.map((w) => w.data)).toEqual([...M('ещё'), '\r']);
  });

  it('the process is gone before the clearing or before Enter → 409 «не принимает сообщения»', async () => {
    const pty = fakePty();
    const input = new ChatInput(pty.write, () => 400);
    pty.live = false;
    await expect(input.send('s1', 'a', () => null)).rejects.toMatchObject({ status: 409, message: SEND_NOT_LIVE });
    expect(await input.esc('s1', noTurn)).toEqual({ outcome: 'dead' });
    pty.live = true;
    const p = input.send('s1', 'b', () => null);
    const failed = p.catch((e: unknown) => e as ChatRefusal);
    await vi.advanceTimersByTimeAsync(2 * CLEAR_PAUSE_MS);
    pty.live = false;
    await vi.advanceTimersByTimeAsync(400);
    expect((await failed).message).toBe(SEND_NOT_LIVE);
  });

  it('T-390: reports confirmed on delivered(), bounded ~2 s fallback when unheard, and failed on slash/window/dead', async () => {
    const pty = fakePty();
    const input = new ChatInput(pty.write, () => 400);
    const outcomes: ChatDeliveryOutcome[] = [];

    // 1) Immediate confirmation on UserPromptSubmit / journal user
    const p1 = input.send('s1', 'привет', () => null, undefined, undefined, (o) => outcomes.push(o));
    await vi.advanceTimersByTimeAsync(upToEnter(400));
    await p1;
    expect(outcomes).toEqual([]);
    expect(input.delivered('s1', 'другой текст')).toBe(false);
    expect(input.delivered('s1', 'привет')).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(outcomes).toEqual(['confirmed']);

    // 2) Confirmation arriving after the second Enter within DELIVERY_FALLBACK_EXTRA_MS
    const p2 = input.send('s1', 'второе', () => null, undefined, undefined, (o) => outcomes.push(o));
    await vi.advanceTimersByTimeAsync(upToEnter(400));
    await p2;
    await vi.advanceTimersByTimeAsync(CONFIRM_MS);
    expect(outcomes).toEqual(['confirmed']);
    expect(input.delivered('s1', 'второе')).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(outcomes).toEqual(['confirmed', 'confirmed']);

    // 3) Bounded fallback at CONFIRM_MS + DELIVERY_FALLBACK_EXTRA_MS (2 s) prevents deadlock while MCP blocks UserPromptSubmit
    const p3 = input.send('s1', 'без хука', () => null, undefined, undefined, (o) => outcomes.push(o));
    await vi.advanceTimersByTimeAsync(upToEnter(400));
    await p3;
    await vi.advanceTimersByTimeAsync(CONFIRM_MS + DELIVERY_FALLBACK_EXTRA_MS - 1);
    expect(outcomes).toEqual(['confirmed', 'confirmed']);
    await vi.advanceTimersByTimeAsync(1);
    expect(outcomes).toEqual(['confirmed', 'confirmed', 'fallback']);

    // 4) Slash command -> failed (never interrupts wait_agent)
    const p4 = input.send('s1', '/status', () => null, undefined, undefined, (o) => outcomes.push(o));
    await vi.advanceTimersByTimeAsync(upToEnter(400));
    await p4;
    await vi.advanceTimersByTimeAsync(0);
    expect(outcomes).toEqual(['confirmed', 'confirmed', 'fallback', 'failed']);

    // 5) Window opens after Enter -> failed (no fallback interrupt)
    let blocked = false;
    const p5 = input.send('s1', 'окно', () => (blocked ? SEND_WINDOW_OPEN : null), undefined, undefined, (o) => outcomes.push(o));
    await vi.advanceTimersByTimeAsync(upToEnter(400));
    await p5;
    blocked = true;
    await vi.advanceTimersByTimeAsync(CONFIRM_MS + DELIVERY_FALLBACK_EXTRA_MS);
    expect(outcomes).toEqual(['confirmed', 'confirmed', 'fallback', 'failed', 'failed']);

    // 6) Refused before Enter -> rejects and reports failed once
    await expect(input.send('s1', 'отказ', () => SEND_WINDOW_OPEN, undefined, undefined, (o) => outcomes.push(o))).rejects.toBeInstanceOf(ChatRefusal);
    expect(outcomes).toEqual(['confirmed', 'confirmed', 'fallback', 'failed', 'failed', 'failed']);
  });
});

describe('ChatInput with pictures (T-064, measured on 2.1.310)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const A = 'C:\\Temp\\qed-images\\s1\\a-1.png';
  const B = 'C:\\Temp\\qed-images\\s1\\a-2.jpg';

  it('imageDelayMs: 400 ms, +100 ms per MB, at most 3 s', () => {
    expect(imageDelayMs(0)).toBe(IMAGE_DELAY_MIN_MS);
    expect(imageDelayMs(3_330_312)).toBe(IMAGE_DELAY_MIN_MS + 400);
    expect(imageDelayMs(20 * 1024 * 1024)).toBe(IMAGE_DELAY_MIN_MS + 2000);
    expect(imageDelayMs(40 * 1024 * 1024)).toBe(IMAGE_DELAY_MAX_MS);
  });

  it('the text, its pause, then the paths in a paste of their own (space between), their pause, Enter', async () => {
    const pty = fakePty();
    const input = new ChatInput(pty.write, () => 400, undefined, () => 700);
    let done = false;
    const p = input.send('s1', 'что тут?', () => null, { paths: [A, B], bytes: 2_000_000 }).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(upToEnter(400));
    expect(pty.writes.map((w) => w.data)).toEqual([...M('что тут?'), P(`${A} ${B}`)]);
    await vi.advanceTimersByTimeAsync(699);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(pty.writes.map((w) => w.data)).toEqual([...M('что тут?'), P(`${A} ${B}`), '\r']);
    expect(pty.writes[4].at - pty.writes[3].at).toBe(700);
    // Claude Code's prompt carries the marks of the pictures: it is the same message, no second Enter
    input.delivered('s1', 'что тут?[Image #5] [Image #6]');
    await vi.advanceTimersByTimeAsync(CONFIRM_MS);
    expect(pty.writes).toHaveLength(5);
  });

  it('pictures only: no empty paste of text; the prompt of marks only is its word', async () => {
    const pty = fakePty();
    const input = new ChatInput(pty.write, () => 400, undefined, () => 500);
    const p = input.send('s1', '', () => null, { paths: [A], bytes: 100 });
    await vi.advanceTimersByTimeAsync(CLEAR_PAUSE_MS * CLEAR_WRITES + 500);
    await p;
    expect(pty.writes.map((w) => w.data)).toEqual([C, C, P(A), '\r']);
    input.delivered('s1', '[Image #4]');
    await vi.advanceTimersByTimeAsync(CONFIRM_MS);
    expect(pty.writes).toHaveLength(4);
  });

  it('a window that opens while the pictures are being read gets no Enter', async () => {
    const pty = fakePty();
    let window = false;
    const input = new ChatInput(pty.write, () => 400, undefined, () => 500);
    const failed = input.send('s1', 'смотри', () => (window ? SEND_WINDOW_OPEN : null), { paths: [A], bytes: 100 }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(upToEnter(400));
    window = true;
    await vi.advanceTimersByTimeAsync(500);
    expect(await failed).toBeInstanceOf(ChatRefusal);
    expect(pty.writes.map((w) => w.data)).toEqual([...M('смотри'), P(A)]);
  });
});
