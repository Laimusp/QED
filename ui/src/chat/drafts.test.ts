import { describe, expect, it } from 'vitest';
import { DRAFT_TEXT_MAX, type ClientMessage } from '@shared/api';
import { DraftSync, type DraftMessage, type DraftTimers } from './drafts';

/** Timers run by hand: `run()` fires every one set and not cleared. */
function manualTimers(): DraftTimers & { run(): void; count(): number } {
  let next = 0;
  const due = new Map<number, () => void>();
  return {
    set: (fn) => {
      due.set(++next, fn);
      return next;
    },
    clear: (h) => void due.delete(h as number),
    run: () => {
      const fns = [...due.values()];
      due.clear();
      for (const fn of fns) fn();
    },
    count: () => due.size,
  };
}

interface Peer {
  sync: DraftSync;
  /** to the server, in order */
  out: Extract<ClientMessage, { type: 'draft' }>[];
  /** from the server, in order */
  in: DraftMessage[];
  connected: boolean;
  shown: Map<string, string>;
}

/** A server as src/server does it (App.setDraft + ws.ts) and its boards; each queue keeps the order of one socket. */
function world() {
  const timers = manualTimers();
  const server = new Map<string, string>();
  const serverPastes = new Map<string, import('@shared/api').DraftPaste[]>();
  let on = false;
  const peers: Peer[] = [];
  const peer = (): Peer => {
    const p: Peer = { out: [], in: [], connected: true, shown: new Map(), sync: null as unknown as DraftSync };
    p.sync = new DraftSync((m) => {
      if (!p.connected || m.type !== 'draft') return false;
      p.out.push(m);
      return true;
    }, timers);
    peers.push(p);
    return p;
  };
  /** the server takes the oldest message of `p` */
  const take = (p: Peer): void => {
    const m = p.out.shift();
    if (!m) throw new Error('нечего брать');
    const prevText = server.get(m.session);
    const prevPastes = serverPastes.get(m.session) ?? [];
    const nextPastes = m.pastes ? [...m.pastes] : [];
    const changed = prevText !== m.text || JSON.stringify(prevPastes) !== JSON.stringify(nextPastes);
    if (on && changed) {
      server.set(m.session, m.text);
      if (nextPastes.length) serverPastes.set(m.session, nextPastes);
      else serverPastes.delete(m.session);
      for (const q of peers) {
        if (q !== p && q.connected) {
          q.in.push({ type: 'draft', session: m.session, text: m.text, ...(nextPastes.length ? { pastes: nextPastes } : {}) });
        }
      }
    }
    p.in.push({ type: 'draft-ack', session: m.session });
  };
  /** `p` reads what came to it */
  const deliver = (p: Peer): void => {
    while (p.in.length) p.sync.receive(p.in.shift()!);
  };
  const snapshot = (): DraftMessage => {
    const dp = on && serverPastes.size ? Object.fromEntries(serverPastes) : undefined;
    return { type: 'drafts', on, drafts: on ? Object.fromEntries(server) : {}, ...(dp ? { draftPastes: dp } : {}) };
  };
  const connect = (p: Peer): void => {
    p.connected = true;
    p.in.push(snapshot());
  };
  const switchTo = (v: boolean): void => {
    on = v;
    if (!v) {
      server.clear();
      serverPastes.clear();
    }
    for (const q of peers) if (q.connected) q.in.push(snapshot());
  };
  /** everything settles: timers fire, every message is taken and read */
  const settle = (): void => {
    for (let i = 0; i < 20; i++) {
      timers.run();
      for (const p of peers) while (p.out.length) take(p);
      for (const p of peers) deliver(p);
      if (!timers.count() && peers.every((p) => !p.out.length && !p.in.length)) return;
    }
    throw new Error('не сошлось за 20 кругов');
  };
  return { timers, server, peer, take, deliver, connect, switchTo, settle };
}

const watch = (p: Peer, s: string) => p.sync.listen(s, (t) => p.shown.set(s, t));

describe('DraftSync (T-148)', () => {
  it('off: the draft stays on its board and nothing is sent', () => {
    const w = world();
    const pc = w.peer();
    w.connect(pc);
    w.settle();
    pc.sync.edit('s', 'привет');
    w.settle();
    expect(pc.sync.enabled).toBe(false);
    expect(pc.sync.text('s')).toBe('привет');
    expect(w.server.size).toBe(0);
  });

  it('keeps text after a board reload and resends edits that had no acknowledgement', () => {
    const w = world();
    const pc = w.peer();
    const phone = w.peer();
    w.switchTo(true);
    w.settle();
    phone.sync.edit('s', 'копия на сервере');
    w.settle();
    pc.sync.edit('s', 'мой свежий текст');
    w.timers.run();
    expect(pc.out).toHaveLength(1);
    const reloaded = w.peer();
    reloaded.sync.restore(pc.sync.forReload());
    pc.connected = false;
    pc.out.length = 0;
    w.connect(reloaded);
    w.settle();
    expect(reloaded.sync.text('s')).toBe('мой свежий текст');
    expect(w.server.get('s')).toBe('мой свежий текст');
  });

  it('on: the typed text reaches the other board — one send per DRAFT_SEND_MS while typing, the last text', () => {
    const w = world();
    const pc = w.peer();
    const phone = w.peer();
    watch(phone, 's');
    w.switchTo(true);
    w.settle();
    pc.sync.edit('s', 'п');
    pc.sync.edit('s', 'пр');
    pc.sync.edit('s', 'при');
    expect(w.timers.count()).toBe(1);
    w.timers.run();
    expect(pc.out).toEqual([{ type: 'draft', session: 's', text: 'при' }]);
    w.settle();
    expect(phone.sync.text('s')).toBe('при');
    expect(phone.shown.get('s')).toBe('при');
    // sent on the phone: the PC's field empties
    phone.sync.edit('s', '');
    w.settle();
    expect(pc.sync.text('s')).toBe('');
    expect(w.server.get('s')).toBe('');
  });

  it('two boards typing at once end on the same text — the one the server took last', () => {
    const w = world();
    const pc = w.peer();
    const phone = w.peer();
    w.switchTo(true);
    w.settle();
    pc.sync.edit('s', 'с компьютера');
    phone.sync.edit('s', 'с телефона');
    w.timers.run();
    // the server takes the PC's first, then the phone's; the phone reads the PC's text before its own ack
    w.take(pc);
    w.take(phone);
    w.deliver(phone);
    w.deliver(pc);
    w.settle();
    expect(w.server.get('s')).toBe('с телефона');
    expect(pc.sync.text('s')).toBe('с телефона');
    expect(phone.sync.text('s')).toBe('с телефона');
  });

  it('a text of another board does not replace what is typed here and not sent yet', () => {
    const w = world();
    const pc = w.peer();
    const phone = w.peer();
    watch(pc, 's');
    w.switchTo(true);
    w.settle();
    phone.sync.edit('s', 'старое');
    w.timers.run();
    w.take(phone);
    pc.sync.edit('s', 'набираю');
    w.deliver(pc);
    expect(pc.sync.text('s')).toBe('набираю');
    expect(pc.shown.has('s')).toBe(false);
    w.settle();
    expect(phone.sync.text('s')).toBe('набираю');
  });

  it('the connection dropped with a send in flight: the next connection pushes this board’s text over the server’s copy', () => {
    const w = world();
    const pc = w.peer();
    const phone = w.peer();
    w.switchTo(true);
    w.settle();
    phone.sync.edit('s', 'с телефона');
    w.settle();
    pc.sync.edit('s', 'с компьютера');
    w.timers.run();
    // the socket died: the send never reached the server, its ack never comes
    pc.out.length = 0;
    pc.connected = false;
    pc.sync.disconnected();
    pc.sync.edit('s', 'с компьютера, ещё');
    w.timers.run();
    expect(pc.out).toEqual([]);
    w.connect(pc);
    w.settle();
    expect(w.server.get('s')).toBe('с компьютера, ещё');
    expect(phone.sync.text('s')).toBe('с компьютера, ещё');
    expect(pc.sync.text('s')).toBe('с компьютера, ещё');
  });

  it('a board offline while the message went elsewhere empties its field on connect', () => {
    const w = world();
    const pc = w.peer();
    const phone = w.peer();
    w.switchTo(true);
    w.settle();
    pc.sync.edit('s', 'черновик');
    w.settle();
    phone.connected = false;
    phone.sync.disconnected();
    pc.sync.edit('s', '');
    w.settle();
    expect(phone.sync.text('s')).toBe('черновик');
    w.connect(phone);
    w.settle();
    expect(phone.sync.text('s')).toBe('');
  });

  it('switched on: this board’s drafts the server lacks go to the others; switched off: nothing more goes', () => {
    const w = world();
    const pc = w.peer();
    const phone = w.peer();
    w.connect(pc);
    w.connect(phone);
    w.settle();
    pc.sync.edit('a', 'набрано до включения');
    w.switchTo(true);
    w.settle();
    expect(phone.sync.text('a')).toBe('набрано до включения');
    w.switchTo(false);
    w.settle();
    pc.sync.edit('a', 'после выключения');
    w.settle();
    expect(phone.sync.text('a')).toBe('набрано до включения');
    expect(w.server.size).toBe(0);
  });

  it('not connected: the draft waits and goes with the next connection', () => {
    const w = world();
    const pc = w.peer();
    const phone = w.peer();
    w.switchTo(true);
    w.settle();
    pc.connected = false;
    pc.sync.edit('s', 'в метро');
    w.settle();
    expect(w.server.has('s')).toBe(false);
    pc.sync.disconnected();
    w.connect(pc);
    w.settle();
    expect(phone.sync.text('s')).toBe('в метро');
  });

  it('a text longer than DRAFT_TEXT_MAX stays on its board and is never replaced from another one', () => {
    const w = world();
    const pc = w.peer();
    const phone = w.peer();
    w.switchTo(true);
    w.settle();
    const long = 'x'.repeat(DRAFT_TEXT_MAX + 1);
    pc.sync.edit('s', long);
    phone.sync.edit('s', 'коротко');
    w.settle();
    expect(pc.sync.text('s')).toBe(long);
    expect(phone.sync.text('s')).toBe('коротко');
    // shortened: it goes again
    pc.sync.edit('s', 'x');
    w.settle();
    expect(phone.sync.text('s')).toBe('x');
  });

  it('the page is being hidden: what waits for its turn goes now; a session gone — its draft too', () => {
    const w = world();
    const pc = w.peer();
    w.switchTo(true);
    w.settle();
    pc.sync.edit('s', 'перед сном');
    pc.sync.flushAll();
    expect(pc.out).toEqual([{ type: 'draft', session: 's', text: 'перед сном' }]);
    expect(w.timers.count()).toBe(0);
    pc.sync.forget('s');
    expect(pc.sync.text('s')).toBe('');
    // the listener unsubscribes
    const seen: string[] = [];
    const off = pc.sync.listen('s', (t) => seen.push(t));
    off();
    pc.in.push({ type: 'draft', session: 's', text: 'после' });
    w.deliver(pc);
    expect(seen).toEqual([]);
  });

  it('T-281: onForget notifies subscribers on forget() and supports unsubscribe', () => {
    const w = world();
    const pc = w.peer();
    const forgotten: string[] = [];
    const off = pc.sync.onForget((id) => forgotten.push(id));
    pc.sync.forget('s1');
    off();
    pc.sync.forget('s2');
    expect(forgotten).toEqual(['s1']);
  });

  it('T-321: tracks snapshot readiness (`synced`) and remote drafts (`hasRemote`, including explicit empty string)', () => {
    const w = world();
    const pc = w.peer();
    const phone = w.peer();
    let ticks = 0;
    const off = phone.sync.subscribeSync(() => ticks++);
    expect(phone.sync.synced).toBe(false);
    expect(phone.sync.hasRemote('s1')).toBe(false);

    w.switchTo(true);
    w.settle();
    expect(phone.sync.synced).toBe(true);
    expect(ticks).toBeGreaterThan(0);

    // PC explicitly clears draft to '' on server; a newly connecting board sees hasRemote('s1') === true
    pc.sync.edit('s1', '');
    w.settle();
    expect(phone.sync.hasRemote('s1')).toBe(true);

    const late = w.peer();
    w.connect(late);
    w.settle();
    expect(late.sync.synced).toBe(true);
    expect(late.sync.hasRemote('s1')).toBe(true);
    expect(late.sync.text('s1')).toBe('');

    late.sync.forget('s1');
    expect(late.sync.hasRemote('s1')).toBe(false);

    phone.sync.disconnected();
    expect(phone.sync.synced).toBe(false);
    off();
  });

  it('T-406: syncs pastes alongside text, survives reload, and reconciles legacy text-only peers', () => {
    const w = world();
    const pc = w.peer();
    const phone = w.peer();
    w.switchTo(true);
    w.settle();

    const p1 = { id: 'p1', index: 1, token: '[Файл 1]', name: 'файл-1.txt', text: 'длинная вставка' };
    pc.sync.edit('s1', 'Разбери [Файл 1]', [p1]);
    w.settle();
    expect(phone.sync.text('s1')).toBe('Разбери [Файл 1]');
    expect(phone.sync.pastes('s1')).toEqual([p1]);

    // Reload preserves both text and pastes
    const reloaded = w.peer();
    reloaded.sync.restore(phone.sync.forReload());
    expect(reloaded.sync.text('s1')).toBe('Разбери [Файл 1]');
    expect(reloaded.sync.pastes('s1')).toEqual([p1]);

    // Legacy text-only draft removing placeholder prunes local paste
    phone.in.push({ type: 'draft', session: 's1', text: 'Стерли всё' });
    w.deliver(phone);
    expect(phone.sync.text('s1')).toBe('Стерли всё');
    expect(phone.sync.pastes('s1')).toEqual([]);
  });
});
