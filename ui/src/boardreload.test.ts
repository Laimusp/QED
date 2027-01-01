import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  state: {
    conn: 'open',
    repo: { root: 'project' },
    dock: { active: 'chat' as string | null, open: true, tabs: ['chat'], views: { chat: 'chat' } as Record<string, string> },
    busy: new Set(),
    sessions: [{ session_id: 'chat' }] as Array<{ session_id: string; state?: string }>,
    settingsOpen: false,
    build: undefined as { stale: boolean; since: string | null } | undefined,
  },
  drafts: { forReload: () => ({ chat: 'Черновик' }), restore: vi.fn(), hasLargePastes: () => false },
  setState: vi.fn(),
}));
vi.mock('./chat/store', () => ({ drafts: fake.drafts }));
vi.mock('./settings', () => ({ settingsSaving: () => false }));
vi.mock('./store', () => ({ tabDropped: (s: { state?: string }) => s.state === 'ended', getState: () => fake.state, setState: fake.setState }));

function board(asset: string) {
  return [{ tagName: 'SCRIPT', getAttribute: () => `/assets/${asset}.js` }];
}

function browser() {
  let pid = 100;
  let built = 'board-a';
  let online = true;
  let voice = false;
  let form = '';
  const doc = Object.assign(new EventTarget(), {
    hidden: false,
    querySelector: () => voice ? {} : null,
    querySelectorAll: (selector: string) => selector.startsWith('script') ? board('board-a') : [{ value: form, getClientRects: () => [1] }],
  });
  const win = Object.assign(new EventTarget(), { setInterval, clearInterval });
  const saved = new Map<string, string>();
  const reload = vi.fn();
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('location', { reload });
  vi.stubGlobal('sessionStorage', {
    setItem: (key: string, data: string) => saved.set(key, data),
    getItem: (key: string) => saved.get(key),
    removeItem: (key: string) => saved.delete(key),
  });
  vi.stubGlobal('DOMParser', class {
    parseFromString(text: string) { return { querySelectorAll: () => board(text) }; }
  });
  vi.stubGlobal('fetch', vi.fn(async (route: string) => {
    if (!online) throw new Error('offline');
    return route === '/api/health'
      ? { ok: true, json: async () => ({ app: 'qed', version: '1.0.0', pid }) }
      : { ok: true, text: async () => built };
  }));
  return {
    doc, reload,
    pid: (v: number) => { pid = v; },
    build: (v: string) => { built = v; },
    online: (v: boolean) => { online = v; },
    voice: (v: boolean) => { voice = v; },
    form: (v: string) => { form = v; },
  };
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  fake.state.dock = { active: 'chat', open: true, tabs: ['chat'], views: { chat: 'chat' } };
  fake.state.sessions = [{ session_id: 'chat' }];
  fake.state.build = undefined;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('a board left open across a server restart', () => {
  it('ignores a lost connection and reloads once for a new process of the same version and build', async () => {
    const b = browser();
    const { watchBoardBuild, restoreBoardReload } = await import('./boardreload');
    const check = watchBoardBuild();
    check();
    await vi.advanceTimersByTimeAsync(1200);
    b.online(false);
    check();
    await vi.advanceTimersByTimeAsync(1200);
    b.online(true);
    check();
    await vi.advanceTimersByTimeAsync(1200);
    expect(b.reload).not.toHaveBeenCalled();
    b.pid(101);
    check();
    await vi.advanceTimersByTimeAsync(1200);
    check();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(b.reload).toHaveBeenCalledOnce();
    restoreBoardReload()();
    expect(fake.drafts.restore).toHaveBeenCalledWith({ chat: 'Черновик' });
    expect(fake.setState).toHaveBeenCalledWith(expect.objectContaining({ dock: expect.objectContaining({ active: 'chat', open: true }) }));
  });

  it('T-285: preserves stashed chat text across an automatic board reload', async () => {
    const b = browser();
    const { stashes } = await import('./chat/stash');
    stashes.push('chat', { text: 'Отложенный текст', shots: [], caret: { start: 4, end: 4 } });
    const { watchBoardBuild, restoreBoardReload } = await import('./boardreload');
    const check = watchBoardBuild();
    check();
    await vi.advanceTimersByTimeAsync(1200);
    b.pid(101);
    check();
    await vi.advanceTimersByTimeAsync(1200);
    expect(b.reload).toHaveBeenCalledOnce();
    stashes.forget('chat');
    expect(stashes.peek('chat')).toBeNull();
    restoreBoardReload()();
    expect(stashes.pop('chat')).toEqual({ text: 'Отложенный текст', shots: [], caret: { start: 4, end: 4 } });
  });

  it('T-277: drops ended sessions from the saved dock when restoring after a reload', async () => {
    const b = browser();
    fake.state.dock = { active: 'live', open: true, tabs: ['live', 'dead'], views: { live: 'chat', dead: 'chat' } };
    fake.state.sessions = [{ session_id: 'live', state: 'waiting' } as never, { session_id: 'dead', state: 'ended' } as never];
    const { watchBoardBuild, restoreBoardReload } = await import('./boardreload');
    const check = watchBoardBuild();
    check();
    await vi.advanceTimersByTimeAsync(1200);
    b.pid(101);
    check();
    await vi.advanceTimersByTimeAsync(1200);
    expect(b.reload).toHaveBeenCalledOnce();
    fake.state.dock = { active: null, open: false, tabs: [], views: {} };
    restoreBoardReload()();
    expect(fake.setState).toHaveBeenCalledWith(expect.objectContaining({ dock: expect.objectContaining({ tabs: ['live'], active: 'live' }) }));
  });

  it('waits for a hidden board, the microphone and a form with text, then loads the new build once', async () => {
    const b = browser();
    const { watchBoardBuild } = await import('./boardreload');
    const check = watchBoardBuild();
    check();
    await vi.advanceTimersByTimeAsync(1200);
    b.doc.hidden = true;
    b.pid(101);
    b.build('board-b');
    check();
    await vi.advanceTimersByTimeAsync(1200);
    b.voice(true);
    b.doc.hidden = false;
    b.doc.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(1200);
    b.form('Несохранённый текст');
    b.voice(false);
    await vi.advanceTimersByTimeAsync(1200);
    expect(b.reload).not.toHaveBeenCalled();
    b.form('');
    await vi.advanceTimersByTimeAsync(1200);
    expect(b.reload).toHaveBeenCalledOnce();
  });

  it('T-281: does not run a 1 s reload interval while no reload is requested', async () => {
    const b = browser();
    const intervals: number[] = [];
    const origSetInterval = window.setInterval;
    (window as unknown as { setInterval: typeof setInterval }).setInterval = ((fn: TimerHandler, ms?: number) => {
      intervals.push(Number(ms));
      return origSetInterval(fn, ms);
    }) as typeof setInterval;

    const { watchBoardBuild, requestBoardReload } = await import('./boardreload');
    watchBoardBuild();
    expect(intervals).toEqual([30_000]);

    requestBoardReload();
    expect(intervals).toEqual([30_000, 1000]);
    await vi.advanceTimersByTimeAsync(1200);
    expect(b.reload).toHaveBeenCalledOnce();
  });

  it('T-437: reloadForChunk saves viewer reopen snapshot, guards against reload loops, and refuses stale server or unsaved edits', async () => {
    const b = browser();
    const { reloadForChunk, restoreBoardReload, consumeViewerReopen, peekViewerReopen } = await import('./boardreload');
    const { keepDraft } = await import('./components/chat/viewer/drafts');

    // Refuses when server build is stale (never load new UI over incompatible old server)
    fake.state.build = { stale: true, since: '2027-01-01T00:00:00Z' };
    expect(reloadForChunk({ sessionId: 'chat', filePath: 'C:/demo/readme.md', itemId: 'item-1' })).toBe(false);
    expect(b.reload).not.toHaveBeenCalled();
    fake.state.build = { stale: false, since: null };

    // Refuses while voice recording or viewer unsaved draft is active
    b.voice(true);
    expect(reloadForChunk({ sessionId: 'chat', filePath: 'C:/demo/readme.md' })).toBe(false);
    b.voice(false);
    keepDraft('text:C:/demo/edit.md', { etag: '1', data: 'draft' });
    expect(reloadForChunk({ sessionId: 'chat', filePath: 'C:/demo/readme.md' })).toBe(false);
    keepDraft('text:C:/demo/edit.md', null);

    // Reloads once and persists viewer reopen target alongside drafts and dock
    expect(reloadForChunk({ sessionId: 'chat', filePath: 'C:/demo/arch.zip', itemId: 'item-1', zipEntry: 'docs/a.txt' })).toBe(true);
    expect(b.reload).toHaveBeenCalledOnce();

    // Simulated new page with the SAME assets: restores snapshot, reopens viewer once, blocks second chunk reload within cooldown
    vi.resetModules();
    const next = await import('./boardreload');
    next.restoreBoardReload()();
    expect(next.peekViewerReopen()).toEqual({ sessionId: 'chat', filePath: 'C:/demo/arch.zip', itemId: 'item-1', zipEntry: 'docs/a.txt' });
    expect(next.consumeViewerReopen((v) => v.sessionId === 'chat' && v.filePath === 'C:/demo/arch.zip')).toEqual({
      sessionId: 'chat',
      filePath: 'C:/demo/arch.zip',
      itemId: 'item-1',
      zipEntry: 'docs/a.txt',
    });
    expect(next.peekViewerReopen()).toBeNull();
    expect(next.reloadForChunk({ sessionId: 'chat', filePath: 'C:/demo/arch.zip' })).toBe(false);
    expect(b.reload).toHaveBeenCalledOnce();
  });
});
