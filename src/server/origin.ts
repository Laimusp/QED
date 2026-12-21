/**
 * Origin allowlist for the browser-facing endpoints. The server binds to 127.0.0.1, but a page from any site can
 * still open a WebSocket to it (no same-origin policy for WS) or send a simple POST without preflight. Requests without
 * an Origin header come from non-browser clients (curl, `qed open`, `qed hook`) and pass; a browser Origin must be the
 * board itself: a local name (localhost, 127.0.0.1, [::1]) on one of `ports` — the board's own port, and vite's
 * (`DEV_UI_PORT`) only under `qed serve --dev`. Any port was let in before (T-185, N6): a page of any local dev server
 * (vite :5173 of another project, a test page) drove the board and the terminals of Claude Code.
 */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** The port of vite (`npm run dev:ui`, ui/vite.config.ts): it forwards /api, /hook, /ws with its own Origin. */
export const DEV_UI_PORT = 5173;

export function originAllowed(origin: string | string[] | undefined, ports: readonly number[]): boolean {
  if (origin === undefined) return true;
  const o = Array.isArray(origin) ? origin[0] : origin;
  if (!o) return true;
  let u: URL;
  try {
    u = new URL(o); // "null" (file://, sandboxed iframe) is not a URL → rejected
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (!LOCAL_HOSTS.has(u.hostname.toLowerCase())) return false;
  const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  return ports.includes(port);
}
