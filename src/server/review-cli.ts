/**
 * CLI `qed review <task>` for live-subagent «Ревью» (T-395).
 *
 * - `qed review T-NNN --brief [--out <file>]` — prints/saves the clean blind review brief for chat-driven `/qed-review`
 * - `qed review T-NNN [--agents codex,antigravity,claude]` — launches (or auto-queues if busy) live review on the board server
 * - `qed review T-NNN --stop` — cancels a queued review or stops running reviewer subagents
 */
import fs from 'node:fs';
import path from 'node:path';
import { HELPER_IDS, ROUTES, isHelperId, type HelperId, type ReviewRequest, type ReviewStartResponse } from '../shared/api.js';
import { HELPER_LABEL } from '../shared/labels.js';
import { TASK_ID_RE } from '../shared/schema.js';
import { mainCheckoutOf, readTask, requireRepoRoot, taskExists, taskRootFor } from '../shared/store.js';
import { ValidationFailure } from '../cli.js';
import { api, failFrom, serverPort } from './client.js';
import { buildReviewBrief } from './review-brief.js';

export interface ReviewCliOptions {
  repo?: string;
  port?: string;
  agents?: string;
  stop?: boolean;
  brief?: boolean;
  out?: string;
  watch?: boolean;
  deliver?: boolean;
  json?: boolean;
}

function parseAgentsFlag(raw?: string): HelperId[] | undefined {
  if (!raw?.trim()) return undefined;
  const parts = raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!parts.length) throw new ValidationFailure(['--agents: укажи хотя бы одну модель (codex, antigravity, claude)']);
  const out: HelperId[] = [];
  for (const p of parts) {
    if (!isHelperId(p)) throw new ValidationFailure([`--agents: неизвестная модель «${p}» — есть ${HELPER_IDS.join(', ')}`]);
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

export async function reviewCommand(taskId: string, opts: ReviewCliOptions = {}): Promise<void> {
  if (!TASK_ID_RE.test(taskId)) {
    throw new ValidationFailure([`неверный номер задачи: ${taskId} (ожидается T-NNN)`]);
  }
  const root = requireRepoRoot(opts.repo);
  const main = mainCheckoutOf(root);

  if (opts.brief) {
    const taskRoot = taskRootFor(main, taskId);
    const useRoot = taskExists(taskRoot, taskId) ? taskRoot : main;
    if (!taskExists(useRoot, taskId)) throw new ValidationFailure([`задача ${taskId} не найдена`]);
    const task = readTask(useRoot, taskId);
    const brief = buildReviewBrief({ mainRoot: main, task, cwdOverride: taskRoot });
    if (brief.empty) throw new ValidationFailure([brief.emptyReason ?? `в задаче ${taskId} нечего проверять`]);
    if (opts.out) {
      const target = path.resolve(opts.out);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, brief.prompt, 'utf8');
      if (opts.json) console.log(JSON.stringify({ ok: true, task: taskId, kind: brief.kind, cwd: brief.cwd, out: target, chars: brief.prompt.length }));
      else console.log(`Бриф ревью ${taskId} записан: ${target}`);
      return;
    }
    if (opts.json) console.log(JSON.stringify({ ok: true, task: taskId, kind: brief.kind, cwd: brief.cwd, prompt: brief.prompt }));
    else process.stdout.write(`${brief.prompt}\n`);
    return;
  }

  const port = serverPort(opts.port);
  const route = `${ROUTES.tasks}/${encodeURIComponent(taskId)}/review`;

  if (opts.stop) {
    const res = await api<{ ok: true }>(port, 'DELETE', route);
    if (res.status >= 400) failFrom(res.status, res.body);
    if (opts.json) console.log(JSON.stringify(res.body));
    else console.log(`Ревью ${taskId}: остановлено.`);
    return;
  }

  const agents = parseAgentsFlag(opts.agents);
  const caller = (process.env.QED_SESSION || process.env.CLAUDE_CODE_SESSION_ID || '').trim();
  if (opts.watch && !caller) {
    throw new ValidationFailure(['флаг --watch работает только внутри чата доски QED (переменная QED_SESSION не задана)']);
  }
  const body: ReviewRequest = {
    repo: main,
    ...(agents ? { agents } : {}),
    ...(opts.watch
      ? { watcher_session: caller, deliver_to_task: opts.deliver === true }
      : caller
        ? { caller_session: caller, ...(opts.deliver !== undefined ? { deliver_to_task: opts.deliver } : {}) }
        : {}),
  };
  const res = await api<ReviewStartResponse>(port, 'POST', route, body);
  if (res.status >= 400) failFrom(res.status, res.body);
  if (opts.json) {
    console.log(JSON.stringify(res.body));
    return;
  }
  const names = res.body.agents.map((a) => HELPER_LABEL[a]).join(', ');
  const watchHint = res.body.watching
    ? ' — освободи ход, доска сама разбудит этот чат сводкой по итогам ревью.'
    : '';
  if (res.body.state === 'queued') {
    console.log(`Ревью ${taskId}: поставлено в очередь (${names}) — запустится, когда агент закончит текущий ход.${watchHint}`);
  } else {
    console.log(`Ревью ${taskId}: запущены живые субагенты (${names}).${watchHint}`);
  }
}
