/**
 * One clock for every live time of the chat («2 мин 10 с» of a call, an agent, the turn): a single interval while
 * anything shows such a time, none otherwise. A component asks for it only while its own time runs, so a feed of 1500
 * items re-renders the one or two rows that tick, not the feed.
 */
import { useSyncExternalStore } from 'react';

const subs = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;

function subscribe(cb: () => void): () => void {
  subs.add(cb);
  timer ??= setInterval(() => {
    for (const f of subs) f();
  }, 1000);
  return () => {
    subs.delete(cb);
    if (!subs.size && timer) {
      clearInterval(timer);
      timer = null;
    }
  };
}
const idle = () => () => {};
/** whole seconds: the snapshot changes once a second, not on every read */
const second = () => Math.floor(Date.now() / 1000) * 1000;
const frozen = () => 0;

/** Date.now() to the second while `on`; 0 (and no re-renders) while not. */
export function useNow(on: boolean): number {
  return useSyncExternalStore(on ? subscribe : idle, on ? second : frozen, frozen);
}
