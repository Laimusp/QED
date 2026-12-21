/**
 * «Выключить сервер» (Settings → «Сервер QED», ui/design/app-window.md): POST /api/shutdown. The server answers 202, closes every
 * session of every project and exits; the board then shows «Сервер QED выключен» instead of «нет связи,
 * переподключение…» and comes back by itself with the first `state` of the server started again (store `serverStopped`).
 */
import { ApiError, rest } from './api';
import { plural } from './lib/text';
import { addToast, getState, liveCount, markServerStopped } from './store';

/**
 * How many live Claude sessions a stop closes. The server counts them in every project it holds (GET /api/health); the
 * board sees only the open project's — its own count is the fallback when the server cannot be asked (an older one).
 */
export async function liveToClose(): Promise<number> {
  try {
    const { live } = await rest.health();
    if (typeof live === 'number' && live >= 0) return live;
  } catch {
    /* the board's own count below */
  }
  return liveCount(getState().sessions);
}

/** The question before a stop that closes `live` sessions; null — none would close, nothing to ask. */
export function stopQuestion(live: number): string | null {
  if (live <= 0) return null;
  const one = live % 10 === 1 && live % 100 !== 11; // «1 / 21 живая сессия закроется», «2 / 11 / 25 … закроются»
  return `Выключить сервер QED? ${plural(live, ['живая сессия', 'живые сессии', 'живых сессий'])} ${one ? 'закроется' : 'закроются'}.`;
}

/** Why a stop was refused when the server has no such route: the board is newer than the server it talks to. */
export const OLD_SERVER_STOP = 'старая версия сервера не умеет выключаться с доски → перезапусти QED.';

/**
 * Stops the server. Accepted (202), or it is stopping already (409: the tray, `qed stop` or another board asked first)
 * → the board gives way to «Сервер QED выключен»; null. Refused → why, for the row of the button; it also stays as a
 * toast (under the modal window it is seen once the window closes).
 */
export async function stopServer(): Promise<string | null> {
  try {
    await rest.shutdown();
  } catch (e) {
    if (!(e instanceof ApiError && e.status === 409)) {
      const why = e instanceof ApiError ? (e.status === 404 ? OLD_SERVER_STOP : e.lines.length ? e.lines.join('\n') : e.message) : String((e as Error)?.message ?? e);
      addToast('error', `Сервер QED не выключен: ${why}`);
      return why;
    }
  }
  markServerStopped();
  return null;
}
