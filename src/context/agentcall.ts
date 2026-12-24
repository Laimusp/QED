/**
 * `qed hook agent-call` — PreToolUse of the Agent tool, in `~/.claude/settings.json` of every session (SPEC §«Сессии, обработчики, живое состояние»,
 * «Агент без имени», «Итог агента текстом»).
 *
 * T-058. An agent started with a name (`name`) is a teammate of the session's team: Claude Code hands its answer to
 * the session in an idle notice cut to the first 4000 characters (2.1.310: `AY=4000`, no setting), with
 * «[result truncated — ask the agent for the rest via SendMessage]» — reports came cut, the rest had to be asked for or
 * was lost. An agent without a name is a background agent: its answer comes whole in the notification of its end
 * (seen up to 37 000 characters). So the hook drops `name` (and the dead `team_name`) from the call and tells Claude why;
 * the agent is still reached by SendMessage with its agentId.
 *
 * T-175. Claude Code (2.1.317, `validateInput` of Write) refuses a subagent's Write of a file named
 * `REPORT*.md`, `SUMMARY*.md`, `FINDINGS*.md` or `ANALYSIS*.md` — «Subagents should return findings as text, not write
 * report files» (no setting). Sessions kept asking for exactly such a file (44 of 53 refusals since 08.10), the agent
 * spent its whole report on a Write that failed, and the session read «could not write the report» and saved it again.
 * So the hook appends one line to every agent's task — the answer as text, no such file — and, when the task names such
 * a file, tells the session the file is its to save.
 *
 * `updatedInput` — the input as it was, but for these changes. Imports nothing heavy, never fails and never blocks the
 * call: anything unexpected → exit 0 without a word.
 */
import fs from 'node:fs';
import {
  CHAT_SESSION_HEADER,
  CLAUDE_BOARD_SUBAGENT_DENY_REASON,
  DEFAULT_HOST,
  ROUTES,
  type SubagentCallDeliveryRequest,
  type SubagentCallDeliveryResponse,
} from '../shared/api.js';

export type SubagentCallDeliver = (req: SubagentCallDeliveryRequest) => Promise<SubagentCallDeliveryResponse>;

/** The fields that make the agent a teammate. */
const NAME_FIELDS = ['name', 'team_name'] as const;

/** Claude Code's own test for a report file a subagent may not Write (the base name; 2.1.317). */
export const REPORT_FILE_RE = /^(REPORT|SUMMARY|FINDINGS|ANALYSIS).*\.md$/i;

/** Path-like words of a task that end in `.md`: no wildcards, quotes, brackets or `:` inside but a drive letter. */
const MD_WORD_RE = /(?:[A-Za-z]:)?[^\s`'"«»()<>[\]{}|,;:*?]+\.md(?![\w])/gi;

/** How many such files the notes name at most. */
const FILES_NAMED = 3;

/** The start of the line the hook appends to an agent's task — a task that already has it is left alone. */
export const REPORT_RULE_MARK = 'QED: итог работы — текстом последнего ответа';

/** What Claude reads next to the call's result: why the name is gone and how to reach the agent. */
export function agentNameNote(name: string): string {
  const who = name ? `агента «${name}»` : 'агента';
  return `QED убрал имя у ${who}: итог агента с именем Claude Code обрезает до 4000 знаков, без имени итог приходит целиком. Писать агенту — SendMessage с его agentId из ответа Agent.`;
}

/** The line at the end of the agent's task; `files` — report files its task names. */
export function agentReportRule(files: string[]): string {
  const list = files.map((f) => `\`${f}\``).join(', ');
  const named = files.length ? ` Это и ${list} из задачи: ${files.length > 1 ? 'их' : 'его'} сохранит вызвавший из твоего ответа, объяснять это в ответе не нужно.` : '';
  return `${REPORT_RULE_MARK}: он дойдёт до вызвавшего целиком, без обрезки. Файл с именем на REPORT, SUMMARY, FINDINGS или ANALYSIS и расширением .md Claude Code субагенту записать не даёт — такой файл не пиши, его текст — в ответ.${named}`;
}

/** What the session reads when the task names such files: the agent won't write them, the session saves them itself. */
export function agentReportNote(files: string[]): string {
  const list = files.map((f) => `\`${f}\``).join(', ');
  return `QED: субагент не сможет записать ${list} — Claude Code не даёт субагенту писать файлы с именем на REPORT, SUMMARY, FINDINGS или ANALYSIS и расширением .md. Отчёт придёт целиком текстом итога агента; нужен файл — запиши его сам.`;
}

/** Report files a task names (as written in it), Claude Code's refusal test on the base name; at most `FILES_NAMED`. */
export function reportFiles(prompt: string): string[] {
  const out: string[] = [];
  for (const m of prompt.matchAll(MD_WORD_RE)) {
    const word = m[0];
    const base = word.split(/[\\/]/).pop() ?? '';
    if (!REPORT_FILE_RE.test(base) || out.includes(word)) continue;
    out.push(word);
    if (out.length === FILES_NAMED) break;
  }
  return out;
}

/** Claude Code's PreToolUse JSON → the hook's answer (one JSON line); '' — the call goes on as it is. */
export function agentCallOutput(stdinText: string, env: NodeJS.ProcessEnv): string {
  if (env.QED_HOOK_SKIP === '1') return ''; // as `qed hook`: a run QED itself spawned
  let payload: unknown;
  try {
    payload = JSON.parse(stdinText.replace(/^\u{FEFF}/u, ''));
  } catch {
    return '';
  }
  if (!isObj(payload) || (payload.tool_name !== 'Agent' && payload.tool_name !== 'Task')) return '';
  const input = payload.tool_input;
  if (!isObj(input)) return '';
  const named = NAME_FIELDS.some((k) => k in input);
  const prompt = typeof input.prompt === 'string' ? input.prompt : null;
  const addRule = prompt !== null && !prompt.includes(REPORT_RULE_MARK);
  if (!named && !addRule) return '';
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) if (!(NAME_FIELDS as readonly string[]).includes(k)) rest[k] = v;
  const notes: string[] = [];
  if (named) notes.push(agentNameNote(typeof input.name === 'string' ? input.name.trim() : ''));
  if (addRule) {
    const files = reportFiles(prompt);
    rest.prompt = `${prompt.replace(/\s+$/u, '')}\n\n${agentReportRule(files)}`;
    if (files.length) notes.push(agentReportNote(files));
  }
  const out: Record<string, unknown> = { hookEventName: 'PreToolUse', updatedInput: rest };
  if (notes.length) out.additionalContext = notes.join('\n');
  return `${JSON.stringify({ hookSpecificOutput: out })}\n`;
}

async function deliverViaBoard(env: NodeJS.ProcessEnv, req: SubagentCallDeliveryRequest): Promise<SubagentCallDeliveryResponse> {
  const session = env.QED_SESSION?.trim();
  const port = Number(env.QED_PORT);
  if (!session || !Number.isInteger(port) || port <= 0 || port > 65535) {
    return { transformed: false, text: req.text };
  }
  try {
    const res = await fetch(`http://${DEFAULT_HOST}:${port}${ROUTES.hookSubagentCall}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [CHAT_SESSION_HEADER]: session,
      },
      body: JSON.stringify(req),
      signal: AbortSignal.timeout(2_500),
    });
    if (!res.ok) return { transformed: false, text: req.text };
    const data = (await res.json()) as Partial<SubagentCallDeliveryResponse>;
    if (data && data.deny === true) {
      return {
        transformed: false,
        text: req.text,
        deny: true,
        ...(typeof data.reason === 'string' && data.reason.trim() ? { reason: data.reason.trim() } : {}),
      };
    }
    if (data && data.transformed === true && typeof data.text === 'string') {
      return { transformed: true, text: data.text, ...(typeof data.file === 'string' ? { file: data.file } : {}) };
    }
  } catch {
    // fail-open: never block built-in subagents when the board server is unreachable
  }
  return { transformed: false, text: req.text };
}

/**
 * Async version of `agentCallOutput` used by `qed hook agent-call` (T-367):
 * handles `Agent`, `Task` and `SendMessage`, appending `agentReportRule` before asking the running board server
 * (`/hook/subagent-call`) to apply active profile `layout_switch` and/or `send_mode=file` delivery.
 */
export async function agentCallOutputAsync(
  stdinText: string,
  env: NodeJS.ProcessEnv,
  deliver?: SubagentCallDeliver,
): Promise<string> {
  if (env.QED_HOOK_SKIP === '1') return '';
  let payload: unknown;
  try {
    payload = JSON.parse(stdinText.replace(/^\u{FEFF}/u, ''));
  } catch {
    return '';
  }
  if (!isObj(payload)) return '';
  const tool = payload.tool_name;
  const input = payload.tool_input;
  if (!isObj(input)) return '';
  const cwd = (typeof payload.cwd === 'string' && payload.cwd.trim()) || env.QED_CWD?.trim() || undefined;
  const runDeliver: SubagentCallDeliver = deliver ?? ((req) => deliverViaBoard(env, req));

  if (tool === 'SendMessage') {
    const message = typeof input.message === 'string' ? input.message : null;
    if (message === null || !message.trim()) return '';
    const res = await runDeliver({ text: message, original: message, ...(cwd ? { cwd } : {}), engine: 'claude', tool: 'SendMessage' });
    if (!res.transformed || res.text === message) return '';
    return `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { ...input, message: res.text } } })}\n`;
  }

  if (tool !== 'Agent' && tool !== 'Task') return '';
  const subagentType = typeof input.subagent_type === 'string' ? input.subagent_type.trim() : '';
  const named = NAME_FIELDS.some((k) => k in input);
  const prompt = typeof input.prompt === 'string' ? input.prompt : null;
  const addRule = prompt !== null && !prompt.includes(REPORT_RULE_MARK);
  const files = addRule ? reportFiles(prompt) : [];
  const combined = addRule ? `${prompt.replace(/\s+$/u, '')}\n\n${agentReportRule(files)}` : prompt;

  let deliveredText = combined;
  let transformed = false;
  const res = await runDeliver({
    text: combined ?? '',
    original: prompt ?? '',
    ...(cwd ? { cwd } : {}),
    engine: 'claude',
    tool,
    ...(subagentType ? { subagent_type: subagentType } : {}),
  });
  if (res.deny === true) {
    return `${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: res.reason || CLAUDE_BOARD_SUBAGENT_DENY_REASON,
      },
    })}\n`;
  }
  if (combined !== null && combined.trim() && res.transformed && res.text !== combined) {
    deliveredText = res.text;
    transformed = true;
  }
  if (!named && !addRule && !transformed) return '';

  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) if (!(NAME_FIELDS as readonly string[]).includes(k)) rest[k] = v;
  const notes: string[] = [];
  if (named) notes.push(agentNameNote(typeof input.name === 'string' ? input.name.trim() : ''));
  if (addRule && files.length) notes.push(agentReportNote(files));
  if ((addRule || transformed) && deliveredText !== null) rest.prompt = deliveredText;
  const out: Record<string, unknown> = { hookEventName: 'PreToolUse', updatedInput: rest };
  if (notes.length) out.additionalContext = notes.join('\n');
  return `${JSON.stringify({ hookSpecificOutput: out })}\n`;
}

export async function agentCallCommand(): Promise<void> {
  let text = '';
  try {
    if (!process.stdin.isTTY) text = fs.readFileSync(0, 'utf8');
  } catch {
    return;
  }
  let out = '';
  try {
    out = await agentCallOutputAsync(text, process.env);
  } catch {
    return;
  }
  if (out) process.stdout.write(out);
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
