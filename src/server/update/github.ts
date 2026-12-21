/**
 * The latest release of a GitHub repository (T-184): `GET /repos/{owner}/{repo}/releases/latest` without a login —
 * 60 requests an hour from one address, the server asks a few times a day. A repository that is private or has no
 * releases answers 404: nothing to offer. Env QED_UPDATE_API points it at another address (tests).
 */
import type { UpdateRelease } from '../../shared/api.js';
import { releaseNotes, tagVersion } from './version.js';

export const GITHUB_API = 'https://api.github.com';
/** One ask, all in: the answer of GitHub is small. */
export const GITHUB_TIMEOUT_MS = 15_000;

export type LatestRelease =
  | { kind: 'release'; release: UpdateRelease }
  /** no release (404), or the latest one's tag is no version */
  | { kind: 'none' }
  /** the network, a refusal (403 / 429 — the hourly limit), an odd answer: ask again later */
  | { kind: 'error'; why: string };

export interface LatestOptions {
  /** the API's address; default env QED_UPDATE_API, else https://api.github.com */
  api?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export async function latestRelease(owner: string, repo: string, o: LatestOptions = {}): Promise<LatestRelease> {
  const api = (o.api ?? process.env.QED_UPDATE_API ?? GITHUB_API).replace(/\/+$/, '');
  const url = `${api}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/latest`;
  let res: Response;
  try {
    res = await (o.fetch ?? fetch)(url, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'qed-update-check', 'X-GitHub-Api-Version': '2022-11-28' },
      signal: AbortSignal.timeout(o.timeoutMs ?? GITHUB_TIMEOUT_MS),
    });
  } catch (e) {
    const err = e as Error & { cause?: { code?: string; message?: string } };
    const why = err.name === 'TimeoutError' || err.name === 'AbortError' ? `нет ответа за ${Math.round((o.timeoutMs ?? GITHUB_TIMEOUT_MS) / 1000)} с` : (err.cause?.code ?? err.cause?.message ?? err.message);
    return { kind: 'error', why: `GitHub не ответил: ${why}` };
  }
  if (res.status === 404) {
    await res.body?.cancel().catch(() => undefined);
    return { kind: 'none' };
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    const limit = res.status === 403 || res.status === 429 ? ' (предел запросов в час)' : '';
    return { kind: 'error', why: `GitHub ответил ${res.status}${limit}` };
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch (e) {
    return { kind: 'error', why: `ответ GitHub не читается: ${(e as Error).message}` };
  }
  return parseRelease(body);
}

/** The answer of `releases/latest` → the release; drafts and pre-releases never count. */
export function parseRelease(body: unknown): LatestRelease {
  if (!body || typeof body !== 'object') return { kind: 'error', why: 'ответ GitHub не похож на выпуск' };
  const b = body as Record<string, unknown>;
  if (typeof b.tag_name !== 'string') return { kind: 'error', why: 'в ответе GitHub нет тега выпуска' };
  if (b.draft === true || b.prerelease === true) return { kind: 'none' };
  const version = tagVersion(b.tag_name);
  if (!version) return { kind: 'none' };
  const url = typeof b.html_url === 'string' && /^https:\/\//.test(b.html_url) ? b.html_url : '';
  const published = typeof b.published_at === 'string' && !Number.isNaN(Date.parse(b.published_at)) ? b.published_at : '';
  return { kind: 'release', release: { version, tag: b.tag_name.trim(), notes: releaseNotes(typeof b.body === 'string' ? b.body : ''), published, url } };
}
