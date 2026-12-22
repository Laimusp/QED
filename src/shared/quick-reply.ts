/**
 * Non-blocking quick-answer questions and replies for Codex `request_user_input_async` (T-353).
 *
 * Verified against Codex CLI 0.177.3:
 * - Codex emits `agentMessage` with `delivery: "async"` and `questions: Array<{ title: string; options: string[] | null }>`.
 * - A reply sent back via the normal chat turn/steer path uses:
 *   `<send_user_message_question_reply>[{"answer":"…","question":"…","questionItemId":"[\"request_user_input_async\",\"<msgId>\",0]"}]</send_user_message_question_reply>`
 *
 * Shared by both server (`src/server/codex/items.ts`, `session.ts`, `app.ts`) and board UI (`ui/src/chat/*`,
 * `ui/src/components/chat/*`) so wire formatting, display parsing, and duplicate-list stripping never drift.
 */
import type { ChatQuestionReply, ChatQuickQuestion } from './api.js';

export const CODEX_ASYNC_QUESTION_KIND = 'request_user_input_async';
export const CODEX_QUESTION_REPLY_OPEN = '<send_user_message_question_reply>';
export const CODEX_QUESTION_REPLY_CLOSE = '</send_user_message_question_reply>';

const REPLY_TAG_RE = /<send_user_message_question_reply>([\s\S]*?)<\/send_user_message_question_reply>/g;

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Builds Codex's `questionItemId` JSON string: `["request_user_input_async", itemId, index]`. */
export function formatCodexQuestionItemId(itemId: string, index: number): string {
  return JSON.stringify([CODEX_ASYNC_QUESTION_KIND, itemId, index]);
}

/** Parses Codex's `questionItemId` JSON string; null when malformed or not an async user-input question id. */
export function parseCodexQuestionItemId(raw: unknown): { itemId: string; index: number } | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 3) return null;
  const [kind, itemId, index] = parsed;
  if (kind !== CODEX_ASYNC_QUESTION_KIND) return null;
  if (typeof itemId !== 'string' || !itemId.trim()) return null;
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) return null;
  return { itemId, index };
}

/** Formats one or more structured quick-question replies into Codex's native `<send_user_message_question_reply>` text. */
export function formatCodexQuestionReply(replies: readonly ChatQuestionReply[]): string {
  const payload = replies.map((r) => ({
    answer: r.answer,
    question: r.question,
    questionItemId: formatCodexQuestionItemId(r.itemId, r.index),
  }));
  return `${CODEX_QUESTION_REPLY_OPEN}${JSON.stringify(payload)}${CODEX_QUESTION_REPLY_CLOSE}`;
}

/** Clean human-readable text for a list of quick-question replies shown in the user's chat bubble. */
export function formatQuickRepliesDisplay(replies: readonly ChatQuestionReply[]): string {
  if (replies.length === 1) return replies[0].answer;
  return replies.map((r) => (r.question.trim() ? `${r.question.trim()}: ${r.answer}` : r.answer)).join('\n');
}

function parseReplyPayload(inner: string): ChatQuestionReply[] | null {
  const trimmed = inner.trim();
  if (!trimmed) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: ChatQuestionReply[] = [];
  for (const entry of raw) {
    if (!isPlainObj(entry)) return null;
    if (typeof entry.answer !== 'string' || !entry.answer.trim()) return null;
    if (typeof entry.question !== 'string') return null;
    const ref = parseCodexQuestionItemId(entry.questionItemId);
    if (!ref) return null;
    out.push({
      itemId: ref.itemId,
      index: ref.index,
      question: entry.question,
      answer: entry.answer.trim(),
    });
  }
  return out;
}

/**
 * Replaces valid `<send_user_message_question_reply>…</send_user_message_question_reply>` blocks with readable answer
 * text and collects their structured targets. Any surrounding arbitrary text — and any malformed or non-reply tags —
 * is preserved verbatim so user text is never hidden.
 */
export function parseCodexQuestionReplyText(rawText: string): { text: string; replies: ChatQuestionReply[] } {
  if (!rawText.includes(CODEX_QUESTION_REPLY_OPEN)) return { text: rawText, replies: [] };
  const replies: ChatQuestionReply[] = [];
  let changed = false;
  const replaced = rawText.replace(REPLY_TAG_RE, (full, inner: string) => {
    const parsed = parseReplyPayload(inner);
    if (!parsed) return full;
    changed = true;
    replies.push(...parsed);
    return formatQuickRepliesDisplay(parsed);
  });
  if (!changed) return { text: rawText, replies: [] };
  return { text: replaced.replace(/\n{3,}/g, '\n\n').trim(), replies };
}

/**
 * True when `rawText` (trimmed) consists purely of valid `<send_user_message_question_reply>` block(s), with no extra
 * user prose around them. Used so server profile transforms (`layout`, `file`) never corrupt the native wire payload.
 */
export function isCodexQuestionReplyText(rawText: string): boolean {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith(CODEX_QUESTION_REPLY_OPEN) || !trimmed.endsWith(CODEX_QUESTION_REPLY_CLOSE)) return false;
  let validBlocks = 0;
  const leftover = trimmed.replace(REPLY_TAG_RE, (full, inner: string) => {
    const parsed = parseReplyPayload(inner);
    if (!parsed) return full;
    validBlocks++;
    return '';
  });
  return validBlocks > 0 && leftover.trim() === '';
}

/**
 * Extracts structured `ChatQuickQuestion[]` from a raw Codex `agentMessage` item.
 * Only `delivery === 'async'` with a non-empty `questions` array qualifies — ordinary messages and markdown lists are
 * never converted into buttons.
 */
export function extractAsyncQuestions(raw: Record<string, unknown>): ChatQuickQuestion[] {
  if (raw.delivery !== 'async' || !Array.isArray(raw.questions) || raw.questions.length === 0) return [];
  const out: ChatQuickQuestion[] = [];
  for (let i = 0; i < raw.questions.length; i++) {
    const entry = raw.questions[i];
    if (!isPlainObj(entry)) continue;
    const title = typeof entry.title === 'string' ? entry.title.trim() : '';
    if (!title) continue;
    const options: string[] = [];
    const seen = new Set<string>();
    if (Array.isArray(entry.options)) {
      for (const opt of entry.options) {
        if (typeof opt !== 'string') continue;
        const clean = opt.trim();
        if (!clean || seen.has(clean)) continue;
        seen.add(clean);
        options.push(clean);
      }
    }
    const q: ChatQuickQuestion = { index: i, title };
    if (options.length) q.options = options;
    out.push(q);
  }
  return out;
}

// ---------- stripping fallback markdown echo of async questions -----------------------------------------------------

function normWs(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function stripDecor(s: string): string {
  let t = normWs(s);
  t = t.replace(/^#{1,6}\s+/, '');
  t = t.replace(/^\d+[.)]\s+/, '');
  t = t.replace(/^[-*•]\s+/, '');
  if ((t.startsWith('**') && t.endsWith('**') && t.length > 4) || (t.startsWith('__') && t.endsWith('__') && t.length > 4)) {
    t = t.slice(2, -2).trim();
  }
  return normWs(t);
}

function parseListLine(line: string): string | null {
  const m = /^\s*(?:[-*•]|\d+[.)])\s+(.+?)\s*$/.exec(line);
  return m ? m[1] : null;
}

function sameOptionLine(line: string, option: string): boolean {
  const body = parseListLine(line);
  if (body === null) return false;
  const want = normWs(option);
  return normWs(body) === want || stripDecor(body) === want;
}

/** Finds a contiguous option list starting at or after `from` whose lines match `options` in order. */
function findOptionBlock(lines: readonly string[], from: number, options: readonly string[]): { start: number; end: number } | null {
  if (!options.length) return null;
  for (let start = from; start < lines.length; start++) {
    if (!sameOptionLine(lines[start], options[0])) continue;
    let cur = start + 1;
    let matched = 1;
    while (matched < options.length && cur < lines.length) {
      if (lines[cur].trim() === '') {
        cur++;
        continue;
      }
      if (!sameOptionLine(lines[cur], options[matched])) break;
      matched++;
      cur++;
    }
    if (matched === options.length) {
      // Ensure this block is not merely the prefix of a longer list with extra items
      let after = cur;
      while (after < lines.length && lines[after].trim() === '') after++;
      const trailingList = after === cur && after < lines.length && parseListLine(lines[after]) !== null;
      if (!trailingList) return { start, end: cur };
    }
  }
  return null;
}

/** Matches a question's title (single-line or multi-line) starting at line `i`; returns end index (exclusive) or -1. */
function matchTitleAt(lines: readonly string[], i: number, title: string): number {
  const titleLines = title
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (!titleLines.length) return -1;
  if (titleLines.length === 1) {
    return stripDecor(lines[i]) === stripDecor(titleLines[0]) ? i + 1 : -1;
  }
  let cur = i;
  for (let k = 0; k < titleLines.length; k++) {
    while (cur < lines.length && lines[cur].trim() === '' && k > 0) cur++;
    if (cur >= lines.length) return -1;
    if (stripDecor(lines[cur]) !== stripDecor(titleLines[k])) return -1;
    cur++;
  }
  return cur;
}

/**
 * Strips the fallback markdown rendering of `questions` (titles and/or bullet/numbered option lists) from
 * `agentMessage.text` so options are never duplicated once rendered as buttons, while keeping any non-duplicate
 * explanatory prose intact.
 */
export function stripAsyncQuestionEcho(
  rawText: string,
  questions: readonly ChatQuickQuestion[],
): { text: string; questions: ChatQuickQuestion[] } {
  const normalized = rawText.replace(/\r\n?/g, '\n');
  if (!normalized.trim() || !questions.length) {
    return { text: '', questions: questions.map((q) => ({ ...q })) };
  }
  const lines = normalized.split('\n');
  const drop = new Array<boolean>(lines.length).fill(false);
  let cursor = 0;

  for (const q of questions) {
    let titleStart = -1;
    let titleEnd = -1;
    for (let i = cursor; i < lines.length; i++) {
      if (drop[i] || !lines[i].trim()) continue;
      const end = matchTitleAt(lines, i, q.title);
      if (end > i) {
        titleStart = i;
        titleEnd = end;
        break;
      }
    }
    const optSearchFrom = titleEnd >= 0 ? titleEnd : cursor;
    const opts = q.options?.length ? findOptionBlock(lines, optSearchFrom, q.options) : null;
    if (titleStart >= 0) {
      // Only strip title when followed by matching options (or question has no options)
      if (!q.options?.length || (opts && lines.slice(titleEnd, opts.start).every((l) => l.trim() === ''))) {
        for (let k = titleStart; k < titleEnd; k++) drop[k] = true;
      }
    }
    if (opts) {
      for (let k = opts.start; k < opts.end; k++) drop[k] = true;
      cursor = opts.end;
    } else if (titleEnd >= 0) {
      cursor = titleEnd;
    }
  }

  const remaining = lines
    .filter((_, idx) => !drop[idx])
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const outQuestions = questions.map((q) => ({ ...q }));
  if (outQuestions.length === 1 && remaining) {
    const q = outQuestions[0];
    if (stripDecor(remaining) === stripDecor(q.title)) {
      return { text: '', questions: outQuestions };
    }
    if (normWs(remaining).endsWith(normWs(q.title))) {
      q.inlineTitle = true;
    }
  }

  return { text: remaining, questions: outQuestions };
}
