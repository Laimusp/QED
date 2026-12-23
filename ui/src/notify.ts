/**
 * document.title «(N) QED · <проект>», the number on the installed app's taskbar button + optional synthesized click
 * (WebAudio, no files). N and the number count the sessions of every project (T-030): the open one's and the others'.
 */
import { waitingCount } from './lib/text';
import { getState, subscribe, tasksById } from './store';

let ctx: AudioContext | null = null;

export function click(): void {
  try {
    ctx ??= new AudioContext();
    if (ctx.state === 'suspended') void ctx.resume();
    const t = ctx.currentTime;
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = 'sine';
    o.frequency.setValueAtTime(880, t);
    o.frequency.exponentialRampToValueAtTime(660, t + 0.08);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.12, t + 0.006);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.1);
    o.connect(g).connect(ctx.destination);
    o.start(t);
    o.stop(t + 0.11);
  } catch {
    /* no audio */
  }
}

export type BadgeApi = Partial<Pick<Navigator, 'setAppBadge' | 'clearAppBadge'>>;

/**
 * The number on the taskbar button of the installed app (Badging API; Windows draws it over the app's icon, up to «99+»):
 * set only when it changes, 0 clears it. A browser without the API — nothing; a refusal (a page that is not an installed
 * app may reject) is swallowed: the number is a hint, the header says the same.
 */
export function appBadge(api: BadgeApi | undefined): (n: number) => void {
  let shown: number | null = null;
  return (n) => {
    if (n === shown || typeof api?.setAppBadge !== 'function' || typeof api.clearAppBadge !== 'function') return;
    shown = n;
    try {
      const done = n > 0 ? api.setAppBadge(n) : api.clearAppBadge();
      void Promise.resolve(done).catch(() => {});
    } catch {
      /* not allowed here */
    }
  };
}

/**
 * The window's title: «QED · <проект>» — two windows of two servers, or the board and another app's window, tell apart
 * by it; «(N) …» while N sessions call for attention (`attention`: every project's).
 */
export function windowTitle(n: number, project: string | null | undefined): string {
  const base = project ? `QED · ${project}` : 'QED';
  return n ? `(${n}) ${base}` : base;
}

export function startNotifications(): () => void {
  let prevCount = getState().attention.size;
  const badge = appBadge(typeof navigator === 'undefined' ? undefined : navigator);
  const apply = () => {
    const s = getState();
    // switched off from the board: its sessions are closing — nothing waits, nothing calls
    const n = s.serverStopped ? 0 : s.attention.size;
    const title = windowTitle(n, s.repo?.name);
    if (document.title !== title) document.title = title;
    if (n > prevCount && s.sound) click();
    prevCount = n;
    // the N of «Ждут тебя · N»: every session where Claude waits for the user, looked at or not, of every project — not
    // one that waits only for review (T-180), automatic merge queue or active release (T-365)
    badge(s.serverStopped ? 0 : waitingCount(s.sessions, s.away, s.reviews, { tasks: tasksById(s.tasks), mergeWaits: s.mergeWaits, releases: s.releases }));
  };
  apply();
  return subscribe(apply);
}
