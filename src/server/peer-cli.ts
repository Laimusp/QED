/**
 * CLI `qed chat list|read|send|watch` for native inter-chat communication and night dispatcher workflows (T-429).
 * Talks to the running QED server over PC-only `/api/peer/*` routes with server-verified sender identity (`QED_SESSION`).
 */
import fs from 'node:fs';
import {
  PEER_MESSAGE_MAX,
  ROUTES,
  type ErrorResponse,
  type PeerChatListResponse,
  type PeerChatReadResponse,
  type PeerSendRequest,
  type PeerSendResponse,
  type PeerWatchRequest,
  type PeerWatchResponse,
} from '../shared/api.js';
import { AGENT_LABEL, CHAT_REF, taskRef } from '../shared/labels.js';
import { ValidationFailure } from '../cli.js';
import { api, failFrom, humanTime, projectOf, serverPort } from './client.js';

function requireCallerSession(): string {
  if (process.env.QED_SUBAGENT === '1') {
    throw new ValidationFailure(['дочерний субагент не может обращаться к другим чатам — используй reply_to_parent']);
  }
  const session = (process.env.QED_SESSION || process.env.CLAUDE_CODE_SESSION_ID || '').trim();
  if (!session) {
    throw new ValidationFailure(['команда qed chat работает только внутри чата доски QED (переменная QED_SESSION не задана)']);
  }
  return session;
}

function readMessageInput(opts: { stdin?: boolean; text?: string }): string {
  let text = opts.text ?? '';
  if (opts.stdin) {
    if (process.stdin.isTTY) {
      throw new ValidationFailure(['--stdin: данных нет (stdin — терминал) → передай текст конвейером или heredoc']);
    }
    text = fs.readFileSync(0, 'utf8');
  }
  text = text.trim();
  if (!text) throw new ValidationFailure(['текст сообщения пустой → передай его через --stdin или --text']);
  if (text.length > PEER_MESSAGE_MAX) {
    throw new ValidationFailure([`сообщение длиннее ${PEER_MESSAGE_MAX} символов`]);
  }
  return text;
}

function handlePeerError(status: number, body: unknown): never {
  if (status === 404) {
    const err = (body as Partial<ErrorResponse> | null)?.error ?? '';
    if (/^маршрут\s+/i.test(err)) {
      throw new ValidationFailure(['сервер QED старше этой команды → перезапусти сервер QED (значок у часов → «Перезапустить сервер»)']);
    }
  }
  failFrom(status, body);
}

export async function chatListCommand(opts: {
  allProjects?: boolean;
  all?: boolean;
  port?: string;
  json?: boolean;
} = {}): Promise<PeerChatListResponse> {
  const caller = requireCallerSession();
  const port = serverPort(opts.port);
  const qs = new URLSearchParams({
    session: caller,
    ...(opts.allProjects ? { all_projects: '1' } : {}),
    ...(opts.all ? { include_ended: '1' } : {}),
  });
  const r = await api<PeerChatListResponse | ErrorResponse>(port, 'GET', `${ROUTES.peer}/chats?${qs.toString()}`);
  if (r.status !== 200) handlePeerError(r.status, r.body);
  const res = r.body as PeerChatListResponse;
  if (opts.json) {
    console.log(JSON.stringify(res));
    return res;
  }
  if (!res.chats.length) {
    console.log('Открытых чатов нет.');
    return res;
  }
  for (const c of res.chats) {
    const who = c.task ? taskRef(c.task, c.task_title, 50) : c.chat_title ? `Чат «${c.chat_title}»` : CHAT_REF;
    const flags = [
      c.is_self ? 'текущий чат' : '',
      AGENT_LABEL[c.agent],
      c.model ?? '',
      c.state_label,
      c.watching ? 'подписан' : '',
      c.repo_name,
      humanTime(c.updated),
    ]
      .filter(Boolean)
      .join(' · ');
    console.log(`${who} [${flags}] — session_id: ${c.session_id}`);
    if (c.last_ask) console.log(`  ждёт: ${c.last_ask}`);
  }
  if (res.watches.length) {
    console.log(`Активные подписки (${res.watches.length}): ${res.watches.map((w) => `${w.target_label} (${w.target_task ?? w.target_session})`).join(', ')}`);
  }
  console.log(`Разрешение на автозакрытие в этом чате: ${res.auto_close_authorized ? 'есть' : 'нет'}`);
  return res;
}

export async function chatReadCommand(
  target: string,
  opts: {
    repo?: string;
    offset?: string;
    max?: string;
    turns?: string;
    review?: boolean;
    agent?: string;
    port?: string;
    json?: boolean;
  } = {},
): Promise<PeerChatReadResponse> {
  const caller = requireCallerSession();
  const port = serverPort(opts.port);
  const project = projectOf(opts.repo ?? process.cwd());
  const qs = new URLSearchParams({
    session: caller,
    ...(project ? { repo: project } : {}),
    ...(opts.offset !== undefined ? { offset: String(opts.offset) } : {}),
    ...(opts.max !== undefined ? { max_chars: String(opts.max) } : {}),
    ...(opts.turns !== undefined ? { last_turns: String(opts.turns) } : {}),
    ...(opts.review ? { review: '1' } : {}),
    ...(opts.agent ? { review_agent: opts.agent.trim() } : {}),
  });
  const r = await api<PeerChatReadResponse | ErrorResponse>(
    port,
    'GET',
    `${ROUTES.peer}/chats/${encodeURIComponent(target.trim())}?${qs.toString()}`,
  );
  if (r.status !== 200) handlePeerError(r.status, r.body);
  const res = r.body as PeerChatReadResponse;
  if (opts.json) {
    console.log(JSON.stringify(res));
    return res;
  }
  const c = res.chat;
  const who = c.task ? taskRef(c.task, c.task_title, 60) : c.chat_title ? `Чат «${c.chat_title}»` : CHAT_REF;
  console.log(`${who} (${AGENT_LABEL[c.agent]} · ${c.state_label} · session_id=${c.session_id})`);
  if (c.last_ask) console.log(`Открытый вопрос: ${c.last_ask}`);
  if (res.last_review) {
    console.log(
      `Последнее ревью: ${res.last_review.verdict} — ${res.last_review.reason}${res.last_review.stale_code ? ' (код менялся после ревью)' : ''}`,
    );
  }
  if (res.recent_turns?.length) {
    console.log('');
    console.log('Последние реплики:');
    for (const t of res.recent_turns) {
      const prefix = t.role === 'peer' ? `[от ${t.from_label ?? 'чата'}]` : t.role === 'user' ? '[пользователь]' : '[ответ]';
      console.log(`${prefix} ${t.text}`);
    }
  }
  if (res.text) {
    console.log('');
    if (res.review_mode) console.log('Полный отчёт ревью:');
    console.log(res.text);
    if (res.has_more) {
      const next = res.offset + res.returned_chars;
      const reviewFlag = res.review_mode ? ` --review${res.review_agent ? ` --agent ${res.review_agent}` : ''}` : '';
      console.log(`\n[Показано ${res.offset}..${next} из ${res.total_chars} симв. Продолжить:${reviewFlag} --offset ${next}]`);
    }
  } else {
    console.log(res.review_mode ? '(текст ревью пуст)' : '(последний ответ пуст)');
  }
  return res;
}

export async function chatSendCommand(
  target: string,
  opts: {
    stdin?: boolean;
    text?: string;
    wake?: boolean;
    close?: boolean;
    authorized?: boolean;
    requireReview?: boolean;
    skipReview?: boolean;
    testsGreen?: boolean;
    checks?: string;
    noRelease?: boolean;
    alreadyReleased?: boolean;
    noWakeIdle?: boolean;
    repo?: string;
    port?: string;
    json?: boolean;
  } = {},
): Promise<PeerSendResponse> {
  const caller = requireCallerSession();
  if (opts.requireReview && opts.skipReview) {
    throw new ValidationFailure(['нельзя указывать одновременно --require-review и --skip-review']);
  }
  const message = readMessageInput(opts);
  const port = serverPort(opts.port);
  const project = projectOf(opts.repo ?? process.cwd());
  const req: PeerSendRequest = {
    from_session: caller,
    target: target.trim(),
    message,
    ...(project ? { repo: project } : {}),
    ...(opts.wake ? { wake_on_finish: true } : {}),
    ...(opts.close ? { intent: 'close_task' } : {}),
    ...(opts.authorized ? { auto_close_authorized: true } : {}),
    ...(opts.requireReview ? { require_review: true } : opts.skipReview ? { require_review: false } : {}),
    ...(opts.testsGreen ? { tests_green: true } : {}),
    ...(opts.checks ? { checks_evidence: opts.checks } : {}),
    ...(opts.noRelease ? { skip_release: true } : {}),
    ...(opts.alreadyReleased ? { already_released: true } : {}),
    ...(opts.noWakeIdle ? { wake_if_asleep: false } : {}),
  };
  const r = await api<PeerSendResponse | ErrorResponse>(port, 'POST', `${ROUTES.peer}/send`, req);
  if (r.status !== 200) handlePeerError(r.status, r.body);
  const res = r.body as PeerSendResponse;
  if (opts.json) {
    console.log(JSON.stringify(res));
    return res;
  }
  console.log(
    `Отправлено в ${res.target_label} от ${res.from_label} (обмен ${res.hop}/${res.hop_limit}${res.intent === 'close_task' ? ', команда закрытия' : ''}).`,
  );
  if (res.wake_on_finish) {
    console.log('Подписка на итог включена — освободи ход, доска сама разбудит этот чат по окончанию хода, вопросу, лимиту или ошибке.');
  }
  return res;
}

export async function chatWatchCommand(
  target: string,
  opts: {
    off?: boolean;
    repo?: string;
    port?: string;
    json?: boolean;
  } = {},
): Promise<PeerWatchResponse> {
  const caller = requireCallerSession();
  const port = serverPort(opts.port);
  const project = projectOf(opts.repo ?? process.cwd());
  const req: PeerWatchRequest = {
    from_session: caller,
    target: target.trim(),
    ...(project ? { repo: project } : {}),
    ...(opts.off ? { unwatch: true } : {}),
  };
  const r = await api<PeerWatchResponse | ErrorResponse>(port, 'POST', `${ROUTES.peer}/watch`, req);
  if (r.status !== 200) handlePeerError(r.status, r.body);
  const res = r.body as PeerWatchResponse;
  if (opts.json) {
    console.log(JSON.stringify(res));
    return res;
  }
  if (!res.watching) {
    console.log(`Подписка на ${res.target_label} снята.`);
  } else if (res.target_already_idle) {
    console.log(`Подписка на ${res.target_label} оформлена, но целевой чат уже не занят (${res.target_state}) — проверь через qed chat read.`);
  } else {
    console.log(`Подписка на ${res.target_label} оформлена — освободи ход, доска разбудит этот чат по окончании хода или ошибке.`);
  }
  return res;
}
