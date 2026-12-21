/**
 * Second opinion (T-072): what a model's answer says — the findings by severity and its ВЕРДИКТ line — and why a run of
 * a model failed, in one line for a person.
 *
 * The answer is text in the second-opinion findings format (D-2026-10-26-T070: a cut-off answer keeps what came, a JSON one would lose
 * everything): a finding is a line `[blocker|major|minor|nit] файл:строка — …`, the last line `ВЕРДИКТ: …`, findings in
 * code the diff did not touch go under a heading «ВНЕ SCOPE» and are not counted. No ВЕРДИКТ line — no counts: the board
 * says «ответ без итога», Claude reads the text. Neither a finding nor ВЕРДИКТ — the model wrote something else (agy's
 * plan mode answers with a plan now and then): no answer.
 */
import { HELPER_INSTALL_HINT, HELPER_LABEL, HELPER_LOGIN_HINT, HELPER_VENDOR_LABEL, REVIEW_SEVERITY_FORMS, oneLine, plural, shorten } from '../../shared/labels.js';
import type { HelperId } from '../../shared/api.js';
import { REVIEW_SEVERITIES, type ReviewCounts, type ReviewSeverity } from '../../shared/schema.js';

/** A finding line: markdown marks, a list number and `[severity]` at its start. */
const FINDING_RE = /^[\s>*_`#|-]*(?:\d+[.)]\s*)?[*_`]*\[(blocker|major|minor|nit)\]/iu;
/** The verdict line: `ВЕРДИКТ: …`, bold or quoted as well. */
const VERDICT_RE = /^[\s>*_`#|-]*ВЕРДИКТ[*_`]*\s*[:：][*_`\s]*(.*?)[*_`\s]*$/imu;
/** The section of findings outside the diff: they are not the task's. */
const OUT_OF_SCOPE_RE = /^[\s>*_`#|-]*ВНЕ[\s_-]*SCOPE\b/iu;

export interface ParsedAnswer {
  /** findings by severity before «ВНЕ SCOPE»; null — no ВЕРДИКТ line («ответ без итога») */
  counts: ReviewCounts | null;
  /** the text after `ВЕРДИКТ:`; null — none */
  verdict: string | null;
  /** at least one finding line or the verdict: the answer is in the format (else — a plan or nothing to the point) */
  formatted: boolean;
  /** the finding lines in their order (round 2 takes them into the history) */
  findings: string[];
}

export function emptyCounts(): ReviewCounts {
  return { blocker: 0, major: 0, minor: 0, nit: 0 };
}

export function parseAnswer(text: string): ParsedAnswer {
  const counts = emptyCounts();
  const findings: string[] = [];
  let inFence = false;
  let outOfScope = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (OUT_OF_SCOPE_RE.test(line)) {
      outOfScope = true;
      continue;
    }
    const m = FINDING_RE.exec(line);
    if (!m) continue;
    if (outOfScope) continue;
    counts[m[1].toLowerCase() as ReviewSeverity] += 1;
    findings.push(line.trim());
  }
  const v = lastVerdict(text);
  return { counts: v === null ? null : counts, verdict: v, formatted: v !== null || findings.length > 0, findings };
}

function lastVerdict(text: string): string | null {
  let found: string | null = null;
  const re = new RegExp(VERDICT_RE.source, 'gimu');
  for (let m = re.exec(text); m; m = re.exec(text)) found = oneLine(m[1] ?? '');
  return found;
}

/** «1 блокирующее, 2 серьёзных, 5 мелких» / «замечаний нет»; nits are named last. */
export function countsLine(c: ReviewCounts): string {
  const parts = REVIEW_SEVERITIES.filter((s) => c[s] > 0).map((s) => `${c[s]} ${plural(c[s], REVIEW_SEVERITY_FORMS[s])}`);
  return parts.length ? parts.join(', ') : 'замечаний нет';
}

// ---------- why a run failed ---------------------------------------------------------------------

const QUOTA_RE = /quota|rate[ _-]?limit|usage limit|resource[_ ]exhausted|resource has been exhausted|too many requests|\b429\b|limit reached|insufficient_quota/i;
const LOGIN_RE = /not logged in|please log ?in|log ?in required|login required|run \/?login|codex login|unauthori[sz]ed|\b401\b|invalid api key|reauthenticate|authentication|no credentials|sign in/i;
const NETWORK_RE = /ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|getaddrinfo|network|stream disconnected|connection (?:refused|reset|closed|error)|error sending request|dns error|tls handshake|proxy/i;
const ELIGIBILITY_RE = /eligibility check failed|not eligible for antigravity|verifying your account|finishing verifying|eligibility verdict/i;
/** The vendor has no capacity for the model (503): agy 1.5.3 «UNAVAILABLE (code 503): No capacity available for model …». */
export const CAPACITY_RE = /no capacity available|UNAVAILABLE \(code 503\)|experiencing high traffic/i;
const UNSUPPORTED_LOCATION_RE = /UNSUPPORTED_LOCATION|not available in your (?:country|region)|location is not supported/i;
const NOT_FOUND_RE = /ENOENT|is not recognized as an internal or external command|не является внутренней или внешней|command not found|no such file or directory/i;

export type FailureKind = 'missing' | 'quota' | 'login' | 'network' | 'eligibility' | 'blocked' | 'capacity' | 'other';

/** What a failed run's output says about the cause; `other` — nothing known. */
export function failureKind(text: string): FailureKind {
  if (NOT_FOUND_RE.test(text)) return 'missing';
  if (UNSUPPORTED_LOCATION_RE.test(text)) return 'blocked';
  if (ELIGIBILITY_RE.test(text)) return 'eligibility';
  if (CAPACITY_RE.test(text)) return 'capacity';
  if (QUOTA_RE.test(text)) return 'quota';
  if (LOGIN_RE.test(text)) return 'login';
  if (NETWORK_RE.test(text)) return 'network';
  return 'other';
}

/** The last line of the output that says something (not a JSON event, not empty), for «упал: …». */
export function lastWords(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^[[{]/.test(l));
  return shorten(oneLine(lines[lines.length - 1] ?? ''), 120);
}

/** «Codex: кончилась квота → …» — one line for a person: what is wrong → what to do. */
export function failureReason(id: HelperId, kind: FailureKind, detail = ''): string {
  const name = HELPER_LABEL[id];
  switch (kind) {
    case 'missing':
      return `${name}: программа не найдена → ${HELPER_INSTALL_HINT[id]}`;
    case 'quota':
      return `${name}: кончилась квота → подожди сброса лимита или смотри без него`;
    case 'login':
      return `${name}: не выполнен вход → ${HELPER_LOGIN_HINT[id]}`;
    case 'network':
      return `${name}: нет связи с ${HELPER_VENDOR_LABEL[id]} → проверь интернет${id === 'antigravity' ? ' и прокси' : ''}`;
    case 'eligibility':
      return `${name}: Google ещё проверяет аккаунт → повтори через минуту`;
    case 'blocked':
      return `${name}: недоступен в твоей стране — так ответил Google`;
    case 'capacity':
      return `${name}: у ${HELPER_VENDOR_LABEL[id]} нет мощностей для модели (ответ 503) → повтори позже`;
    default:
      return detail ? `${name}: упал — ${detail}` : `${name}: упал, причина не известна`;
  }
}
