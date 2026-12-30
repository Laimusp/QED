#!/usr/bin/env node
/**
 * QED mock backend for UI development (no TypeScript, no pty).
 * Implements ROUTES + WS from src/shared/api.ts on top of fixtures/repo.
 *
 *   node ui/mock/server.mjs [--port 4242] [--no-repo] [--tasks 200] [--seed 7] [--pick-cancel] [--pick-error] [--latency 600]
 *                           [--limits normal|high|full|idle|stale|stale-high|passed|model|offline|nologin]
 *                           [--effort low|medium|high|xhigh|max] [--inherit low|medium|high|xhigh|max|none]
 *                           [--link-model NAME] [--link-effort low|…|max] [--models ok|slow|none|old|fail]
 *                           [--restart-after MS] [--old-server] [--chat demo|empty|long|none|old] [--voice off]
 *                           [--remote ok|pairing|setup|caa|cloudflare|off|old] [--device unpaired|paired] [--pair-code 482913]
 *                           [--pair-result approved|rejected|expired|wait] [--pair-decide MS]
 *
 * Access from other devices (T-034, ui/src/remote/):
 * --remote NAME  the PC board: GET /api/me says `pc`; GET /api/remote — ok (everything works, two devices), pairing
 *                (ok + a pairing window with a request «iPhone · Safari»), setup (no registrar key, no certificate, CAA
 *                missing, the old Mac access still set up), caa (a certificate, CAA missing), cloudflare (the key of
 *                Cloudflare, its own CAA records next to ours — Universal SSL), off (not configured), old (a server
 *                before T-034: /api/me and /api/remote → 404). Actions change the status and broadcast {type:'remote'};
 *                «Привязать устройство» gets a fake request «iPhone · Safari» 3 s later. A key with «bad» in it is
 *                refused in the words of its registrar (`provider` of the PUT; none — NameSilo).
 * --device MODE  the mock plays the device listener (https://qed.example.com) instead: unpaired — /api/me and every
 *                other /api/* answer 401 'unpaired', the WebSocket upgrade is refused (HTTP 401), until a pairing is
 *                approved (cookie `qed-mock-device`); paired — the board opens as the device «Android · Chrome».
 *                A pairing window is open with --pair-code; a claim is decided --pair-decide MS later (default 4000)
 *                as --pair-result (wait — only by hand). By hand, from a shell:
 *                  curl -X POST "http://127.0.0.1:PORT/mock/pair/decide?approve=1"   (0 — reject)
 *                  curl -X POST http://127.0.0.1:PORT/mock/pair/open                 (a new window, failures reset)
 *                  curl -X POST http://127.0.0.1:PORT/mock/revoke                    (the PC revokes: sockets close 4401)
 *                The PC-only routes answer 403 'pc-only' there.
 *
 * --voice-engine codex  the voice input recognized by ChatGPT through the login of Codex (T-169); --voice-codex
 *                none|api-key — that login missing or by an API key (the microphone says what to do)
 * --voice off    the voice input (T-105) without an OpenRouter key: the microphone says to set one; by default a key is
 *                set, POST /api/voice/transcribe answers a fixed sentence after 0.9 s; a proxy line with «down» does not
 *                answer the check, one with «bad» is not a proxy
 * --voice-ms MS  how long the recognition takes (default 900): long enough to switch tabs while it goes (T-166); asked
 *                again with the same `?id=`, it joins the one going or answers from memory, as the server does.
 *                GET /mock/voice → { asks, heard }: the requests and the recognitions; POST /mock/voice-drop breaks
 *                the connections of the requests going (a phone that froze the page)
 * --providers MODE  the model providers (T-134, GET/POST /api/providers…): some (default) — OpenRouter (4 models, one
 *                with prices set by hand, one with levels from the documentation, one whose check failed), DeepSeek (CNY,
 *                its last check failed), Mistral (format OpenAI Chat — «нужен переходник»), ProxyAPI (RUB, prices and
 *                levels missing — «Разобрать документацию» fills them in 10 s); the profile «DeepSeek V4.1 Flash» on
 *                OpenRouter, and T-006 of --chat demo runs on it with `usage` growing every answer. none — no providers;
 *                old — a server before them: every /api/providers* → 404. «Подключить»: a key with «bad» is refused, an
 *                address with «down» does not answer, one with «openai» or ending in /v1 is format OpenAI Chat; an
 *                address with «fail» fails «Разобрать документацию», one with «nolist» gives no model list (502: only an id
 *                by hand); «Добавить модель» takes an id the list does not have, its fields empty
 * --provider-proxy none  `ProvidersResponse.proxy` null (no proxy of the voice input: the «через прокси» switch is off)
 * --no-repo     start with repo = null (repo picker screen); POST /api/repos opens the fixture repo
 * --away         two more projects where Claude works (T-030): shop-api waits for an answer (a task and a chat),
 *                photo-sorter works — the dot on the project button, «Открытые», rows of another project in «Ждут тебя».
 *                Every project the mock opens keeps its own data and its sessions: a switch ends nothing
 * --tasks N      generate N extra tasks (perf / variety: long titles, sessions in every state, records)
 * --pick-cancel  POST /api/repos/pick answers { path: null } (user closed the dialog)
 * --pick-error   POST /api/repos/pick answers { path: null, error } (dialog could not be shown)
 * --latency MS   delay every PATCH /api/tasks/:id answer (the real server runs a CLI subprocess per action, ~0.5 s)
 * --limits NAME  GET /api/limits scenario (Claude subscription windows); a page opened with ?usage=NAME overrides it
 * --effort NAME  the board settings start with this effort chosen (default: nothing chosen); PATCH /api/settings keeps
 *                the choice in memory
 * --inherit NAME the effort a session inherits while nothing is chosen (CLAUDE_CODE_EFFORT_LEVEL of the real server;
 *                default max, `none` = unknown)
 * --link-model NAME / --link-effort NAME  the model / effort of linking chosen at start (default: nothing chosen —
 *                linking takes config.yaml: opus, medium)
 * --models NAME  GET /api/models: ok — Claude Code's list (fixtures/models-response.json); slow — the same after 1.5 s
 *                (the first read of the real server); none — no Claude Code; old — a version without the list;
 *                fail — no answer in time
 * --codex NAME   GET /api/codex/models (T-229): ok (default) — three made-up models of Codex with their levels; none —
 *                Codex has no login (`no-login`); old — a server before Codex sessions: the route → 404
 * --codex-sessions LIST  sessions on Codex (T-229): task ids by commas, `chat` — the chats without a task, `all` — every
 *                session; their info says `agent: 'codex'` and a model, POST /api/sessions/:id/codex changes it
 * --restart-after MS  POST /api/shutdown (ui/design/app-window.md) answers 202 { ok, live } as the real server, then drops every
 *                WebSocket, ends the live sessions («server shutdown») and stops listening; MS later it listens again
 *                with the same data — the server started anew from the desktop icon. 0 (default): the process exits, as
 *                the real server does. A second POST while stopping → 409 «сервер уже выключается».
 * --old-server   a server from before /api/health and /api/shutdown: both answer 404 (the board must say so); its
 *                config has no `release` and its state no `releases` (T-067)
 * --release MODE the project's release after «Готово» (T-067): unset (default — not decided yet), merge (only the merge),
 *                command (a release script; the first closed tasks get «выложено» with a note, «не выложено» at a step
 *                and «без выкладки»)
 *
 * Other models and the second opinion (T-072, `AppState.helpers` / `reviews`, WS `helpers` / `helper-limits` / `review`):
 * --helpers NAME Codex and Antigravity at start: none (default — both not installed: the board looks as without the
 *                feature), off (installed, not connected), codex (Codex connected, Plus; Antigravity off), both (both
 *                connected; Antigravity lists its models, the strongest by default), nologin (both connected, no login),
 *                apikey (Codex by API key, Antigravity refused in this country), checking (both checking the login),
 *                failed (Codex's check failed; Antigravity connected), high (both connected, high limits; Antigravity's
 *                numbers old — its login lapsed), login (Codex without login and a device login going: code K7QF-2M9D;
 *                Antigravity off). Runtime: POST /mock/helpers?s=NAME — the same scenarios, broadcast to every board.
 *                GET /api/helpers; PATCH /api/helpers/:id {enabled, model}; POST /api/helpers/:id/connect («Подключить»,
 *                «Проверить снова»: checking, 1.2 s later ready — or no-login in nologin/login, api-key/blocked in apikey);
 *                POST /api/helpers/codex/login {device} (a login 8 s long: then ready) and DELETE (cancel);
 *                GET /api/helpers/limits[?refresh=1] — the connected (enabled + ready/api-key) models only.
 * --review NAME  the last second opinion of --review-task (default T-006 — in work, an analysis; T-002 is an
 *                implementation) at start: none (default), running (Codex 3 min, Antigravity 2 min), partial (Codex fell
 *                — no login, Antigravity goes on), answered (both answered, typed into the session, Claude at it), pending
 *                (both answered, nobody typed it — «Разобрать»; T-006 has a live session in --chat demo, use --chat
 *                empty for a task without one), outcome (Claude's verdict at 12:40: accepted 3, rejected 1), touched
 *                (Codex changed files), failed (neither answered), stopped («Остановить»). Runtime:
 *                POST /mock/review?task=T-006&s=NAME (s=none — no review). POST /api/tasks/:id/review starts a real-time
 *                one (Codex answers in 7 s, Antigravity in 11 s; a live session of the task gets `/qed-review T-NNN` typed
 *                and Claude's outcome 5 s later; none — the answers wait for «Разобрать»); DELETE stops it.
 *                `/qed-review T-NNN` typed or as the first prompt of a session: Claude «разбирает» — delivered at once,
 *                the outcome 5 s later. With --old-server: none of these routes (404), no `helpers` / `reviews` in the state.
 *
 * Folders: a path containing «нет», «missing» or «no-qed» has no .qed/ → POST /api/repos without init → 400 with a hint;
 * with init: true the folder opens (fixture data under the given root, `inited: true`).
 * Analyses (ui/design/task-kind.md): the fixture gets three analysis tasks (T-004 closed with two records, one replacing the
 * other; T-005 in the queue; T-006 in work) and T-003 / T-005 build on records (`builds_on`: an analysis, a replaced
 * one, a missing one); T-003 also contradicts a draft. PATCH `kind` / `unuse` change the card and broadcast it; the
 * fake linking marks a title like «Сравнить…» / «Выбрать…» as an analysis (unless the kind was chosen by hand) and
 * builds on a closed analysis with a shared tag; `--tasks N` makes ~15 % analyses and lets some tasks build on their
 * records.
 * Edit (ui/design/task-edit.md): PATCH `{action: 'edit', text}` works as the real server (`qed edit T-… --no-ai`): 400 — no text,
 * an empty one, one longer than TASK_TEXT_MAX or with a NUL; 409 with lines as the CLI writes them — the task is not in
 * the queue, its links are still being searched, the text has a `#` / `##` line or an unclosed ``` block, the text did
 * not change; 200 — «Задача» replaced (a card without it: the text before its first `## `), the title taken from the
 * first line (≤ 60, cut at a phrase boundary — `titleFromText`); a card a search linked loses the links, tags, reasons,
 * contradictions, its `builds_on` entries not added by hand and a kind not chosen by hand, and is `linked: false`; a
 * card no search linked keeps its links. Before the answer the fake linking starts and every board gets the state with
 * the task in `linking`. The fake linking gives a title still taken from the first line an «AI title» (`pickTitle`):
 * the first sentence of the text, capitalised, ≤ 50 characters — the rename is visible on the board.
 * Fake pty: `/qed-done T-NNN` (typed or as the spawn prompt) closes the task with a fake record; a card without a
 * description makes Claude ask for one first (needs_input) and write the answer into the card; `agents` ends the turn
 * with two background subagents still running (background), each one starts a turn when it reports back.
 *
 * The chat of a session (T-053, WS `chat-open` / `chat-close` / `chat-more` / `chat-agent`, POST /api/sessions/:id/chat
 * and /answer): every session has one; the fake pty's flows write into it as the journal would (the person's messages,
 * text growing while printed and then the journal's text over it, calls running → ok, notes); a message sent from the
 * chat shows ~300 ms later (queued while Claude works) and Claude answers 1–2 s after; Esc — «Остановлено»; an answer
 * clears the question or the plan, a second one → 409; `/model X`, `/compact`, `/clear` — notes.
 * --chat NAME    demo (default) — T-002 (waiting): a whole conversation (markdown, a table, code, file links, ~15 calls of
 *                every kind with a long output, an edit with its diff and an error), agents (one works — a step every
 *                2 s — two ended with an answer, one failed), «Разговор сжат», «Остановлено» and a question waiting for
 *                the board (two questions, one with several answers); T-006 (running): a live stream — the text grows
 *                every 1.5 s, the journal's text takes its place, a call runs 2 s → ok, forever; a chat without a task
 *                (its tab comes back by itself) waits for its plan to be approved. Other sessions: their first message
 *                and Claude's last words.
 *                empty — every journal `wait`, 2 s later `ok` with no items; long — T-002 has 1500 items (pages of
 *                older ones); none — no journal for any session; old — a server before T-053: `chat-*` → «неизвестный
 *                тип сообщения «chat-open»», POST …/chat and …/answer → 404 (the board shows terminals).
 * For checks: POST /mock/drop — every WebSocket dropped (the board reconnects and asks what it missed);
 *             POST /mock/chat-gap?task=T-006 (or ?session=<id>) — the boards miss the session's next change (a gap).
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, generateKeyPairSync, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
import YAML from 'yaml';

// ---------- args ----------------------------------------------------------------
const argv = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] != null ? argv[i + 1] : dflt;
};
const PORT = Number(arg('--port', 4242));
const NO_REPO = argv.includes('--no-repo');
/** T-030: two more projects with Claude at work (`addAwayDemo`) */
const AWAY_DEMO = argv.includes('--away');
const PICK_CANCEL = argv.includes('--pick-cancel');
const PICK_ERROR = argv.includes('--pick-error');
const EXTRA_TASKS = Number(arg('--tasks', 0));
/**
 * T-208: a stand for the speed of a project switch — the cards and records of a real project folder (`--real <папка>`, its
 * `.qed/tasks` and `.qed/decisions`, read only), opened as `--real-projects N` projects (the folder itself, then «<папка>-2»…),
 * each with `--live K` live sessions; their chats are the item lists of `--chat-file <json>` (an array of arrays, in turn —
 * a dump of real journals), their terminals `--term-lines L` lines of history. `--deflate` — WebSocket frames from 1 KB
 * compressed, as the device listener sends them to a phone.
 */
const REAL_DIR = arg('--real', '');
const REAL_PROJECTS = Math.max(1, Number(arg('--real-projects', 3)) || 1);
const REAL_LIVE = Math.max(0, Number(arg('--live', 3)) || 0);
const CHAT_FILE = arg('--chat-file', '');
const TERM_LINES = Math.max(0, Number(arg('--term-lines', 0)) || 0);
/**
 * --term-stream normal|fullscreen (T-208): a session «Claude работает» of the stand prints as Claude Code does — normal:
 * its renderer without the full screen, the line under the cursor rewritten every 150 ms and, every few seconds, the
 * screen cleared and its whole output printed again (ConPTY redraws); fullscreen: the alternate screen, a few rows
 * redrawn in place.
 */
const TERM_STREAM = ['normal', 'fullscreen'].includes(arg('--term-stream', '')) ? arg('--term-stream', '') : '';
const LATENCY_MS = Math.max(0, Number(arg('--latency', 0)) || 0);
const SEED = Number(arg('--seed', 7));
/** GET /api/limits scenario: normal | high | full | idle | stale | stale-high | passed | model | offline | nologin (a page's ?usage= wins) */
const LIMITS = arg('--limits', 'normal');
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
/** GET / PATCH /api/settings: the board settings (the real server keeps them in ~/.qed/settings.json) */
const boardSettings = {
  chat_effort: EFFORTS.includes(arg('--effort', '')) ? arg('--effort', '') : null,
  link_model: arg('--link-model', '') || null,
  link_effort: EFFORTS.includes(arg('--link-effort', '')) ? arg('--link-effort', '') : null,
  // T-211: a profile or a provider's model for linking, the model of the sessions
  link_profile: null,
  chat_model: null,
  chat_profile: null,
  limit_sleep: false,
  idle_sleep: true,
  idle_sleep_minutes: 240,
  // T-148: --drafts — the drafts of the chat field shared by every board from the start
  draft_sync: process.argv.includes('--drafts'),
  // T-200: --loose — a new chat opens without a project from the start
  chat_loose: process.argv.includes('--loose'),
  // T-201: Claude's messages to the phone — on by default
  claude_notify: true,
  // T-406: long pasted text as a TXT attachment with an indivisible placeholder
  long_paste_file: true,
  long_paste_threshold: 1024,
  long_paste_mode: 'file',
  // T-229: the main agent and Codex's model and level of new Codex conversations
  chat_agent: arg('--agent', 'claude') === 'codex' ? 'codex' : arg('--agent', 'claude') === 'antigravity' ? 'antigravity' : 'claude',
  codex_model: null,
  codex_effort: null,
  // T-261, T-364: header limits switching and per-agent/per-window display customization
  limits_dynamic: true,
  limits_agent: null,
  limits_hidden_agents: [],
  limits_hidden_windows: {},
  limits_header_windows: {},
  // T-251, T-316, T-351, T-373, T-376, T-385: modern board settings defaults
  agy_model: null,
  agy_profile: null,
  agy_effort: null,
  agy_provider: null,
  agy_bridge_family: null,
  link_agent: null,
  link_codex_model: null,
  link_codex_profile: null,
  link_codex_effort: null,
  link_agy_model: null,
  link_agy_profile: null,
  link_agy_effort: null,
  answer_style: 'default',
  task_agent: null,
  analysis_agent: null,
  project_chat_agent: null,
  loose_chat_agent: null,
  agent_permissions: 'safe',
  board_subagents: true,
  subagent_delivery: 'events',
  subagent_max_per_parent: 6,
  protect_home_root: true,
  projects_dir: null,
  artifacts_dir: null,
  disabled_skills: [],
  blocked_mcps: [],
  git_trust_directories: false,
  git_skip_hooks: false,
  time_zone: null,
  updates_enabled: true,
  update_source: null,
  discord_presence: false,
  discord_app_id: null,
  discord_project_whitelist: [],
  discord_games_extra: [],
  discord_games_ignore: [],
};
/** T-229: GET /api/codex/models scenario, and the sessions that run on Codex */
const CODEX = arg('--codex', 'ok');
const CODEX_SESSIONS = arg('--codex-sessions', '')
  .split(',')
  .map((x) => x.trim())
  .filter(Boolean);
const CODEX_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const CODEX_MODELS = [
  { value: 'gpt-6-astra', name: 'GPT-6-Astra', description: 'Frontier agentic coding model.', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], default_effort: 'medium', is_default: true },
  { value: 'gpt-6-astra-mini', name: 'GPT-6-Astra-Mini', description: 'Smaller, faster.', efforts: ['minimal', 'low', 'medium', 'high'], default_effort: 'medium', is_default: false },
  { value: 'gpt-5.6-sol', name: 'GPT-5.6-Sol', description: 'Previous flagship.', efforts: ['low', 'medium', 'high', 'xhigh'], default_effort: 'high', is_default: false },
];
/** the session runs on Codex (`--codex-sessions`) */
const onCodex = (task) => CODEX_SESSIONS.includes('all') || CODEX_SESSIONS.includes(task ?? 'chat');
/** T-148: the drafts of the chat field by session, as src/server/drafts.ts keeps them ('' — emptied) */
const drafts = new Map();
const draftsMessage = () => ({ type: 'drafts', on: boardSettings.draft_sync, drafts: boardSettings.draft_sync ? Object.fromEntries(drafts) : {} });
const INHERITED_EFFORT = EFFORTS.includes(arg('--inherit', 'max')) ? arg('--inherit', 'max') : null;
/** what linking takes while nothing is chosen: config.yaml of the fixture (no link_* keys → opus, medium) */
const LINK_INHERITED = { model: 'opus', effort: 'medium' };
/** GET /api/models scenario */
const MODELS = arg('--models', 'ok');
/**
 * T-081: the model profiles (the real server keeps them in ~/.qed/settings.json and ~/.qed/profiles/<id>.md);
 * --profiles none starts with none, otherwise with two
 */
const profiles =
  arg('--profiles', 'some') === 'none'
    ? []
    : [
        { id: 'a1b2c3d4', name: 'Opus 4.8 без ограничений', model: 'claude-opus-4-8', prompt: 'Отвечай прямо и полно.\nНе отказывай без причины.' },
        { id: 'e5f6a7b8', name: 'Рецензент', model: 'opus', prompt: '' },
      ];
/** T-134: `--providers some|none|old` (see the header) */
const PROVIDERS_MODE = ['some', 'none', 'old'].includes(arg('--providers', 'some')) ? arg('--providers', 'some') : 'some';
/** the profile on a model of OpenRouter: T-006 of the chat demo runs on it */
const PROVIDER_PROFILE = 'c9d0e1f2';
if (profiles.length && PROVIDERS_MODE === 'some') {
  profiles.push({
    id: PROVIDER_PROFILE,
    name: 'DeepSeek V4.1 Flash',
    model: 'deepseek/deepseek-v4.1-flash-1017',
    provider: 'or7k2m9q',
    level: 'high',
    prompt: 'Отвечай по-русски, коротко.\nСначала читай код, потом предлагай.\nНе трогай src/shared без спроса.\nПроверки — npm test.',
  });
}
const PROFILES_DIR = 'C:\\Users\\dev\\.qed\\profiles';
/**
 * T-293: the agent roles (the real server keeps them in ~/.qed/settings.json `roles`, src/server/roles.ts): the five
 * ready-made ones, the designer and the oracle on Opus, one role of the person's own; the journal — three calls
 */
const roleBase = { profile: null, provider: null, quota: null };
const roles = [
  { id: 'designer', preset: 'designer', enabled: true, name: 'Дизайнер (UI/UX)', agent: 'claude', model: 'opus', effort: 'high', trigger: 'topic', call: 'ask', access: 'edit', ...roleBase, when: 'Большая работа по интерфейсу: новый экран или окно, перекладка раскладки, вёрстка по образцу или по дизайн-системе проекта, состояния и поведение на телефоне.', not: 'Правка одной надписи, цвета или отступа по готовому правилу; работа без интерфейса — сервер, данные, логика.', handoff: 'Какой экран и зачем, правила дизайна проекта (файлы), что уже есть в коде, какие файлы интерфейса можно править.' },
  { id: 'architect', preset: 'architect', enabled: false, name: 'Архитектор', agent: 'claude', model: null, effort: 'high', trigger: 'architecture', call: 'ask', access: 'advice', ...roleBase, when: 'Задача пересматривает прошлое решение QED, меняет несущую стену (общий формат данных, протокол, контракт между модулями) или вводит новый слой или подсистему с нуля.', not: 'Дописывание и переделка внутри старых правил проекта, даже на много файлов.', handoff: 'Что требуется, какое прошлое решение задето и чем, 2–3 варианта с ценой каждого.' },
  { id: 'oracle', preset: 'oracle', enabled: true, name: 'Оракул', agent: 'claude', model: 'opus', effort: 'high', trigger: 'stuck', call: 'ask', access: 'advice', ...roleBase, quota: 90, when: 'Основной агент сам глубоко прокопал проблему, а проверенные гипотезы не объясняют поведение; правка чинит одно и ломает другое.', not: 'Ошибка с понятным местом в коде, упавшие типы или сборка, первые минуты разбора.', handoff: 'Симптом и как его повторить, проверенные гипотезы с доказательствами, что опровергнуто и чем.' },
  { id: 'researcher', preset: 'researcher', enabled: false, name: 'Исследователь', agent: 'claude', model: null, effort: 'medium', trigger: 'topic', call: 'auto', access: 'advice', ...roleBase, when: 'Нужно обойти больше 15 файлов: найти все места использования, собрать карту незнакомого модуля.', not: 'Нужные 2–3 файла уже известны.', handoff: 'Конкретный вопрос, в каких папках искать, в каком виде вернуть ответ.' },
  { id: 'tester', preset: 'tester', enabled: false, name: 'Тестировщик', agent: 'claude', model: null, effort: 'high', trigger: 'topic', call: 'ask', access: 'edit', ...roleBase, when: 'Закончена важная логика (деньги, права, откаты, гонки), и нужны тесты на крайние случаи.', not: 'Один простой тест рядом с функцией.', handoff: 'Какое поведение ожидается, крайние условия, изменённые файлы.' },
  { id: 'b7c8d9e0', enabled: true, name: 'Безопасность', agent: 'codex', model: null, effort: 'high', trigger: 'topic', call: 'auto', access: 'advice', ...roleBase, when: 'Правки входа, прав доступа, хранения ключей и паролей, платежей или приёма данных извне.', not: 'Интерфейс, тексты и внутренние утилиты без прав и ключей.', handoff: 'Какие точки входа извне затронуты, как текут данные, список изменённых файлов.' },
];
const ROLE_LOG = 'C:\\Users\\dev\\.qed\\roles-log.jsonl';
const rolesAnswer = () => ({ roles: roles.map((x) => ({ ...x })), log: ROLE_LOG });
const roleLog = () => {
  const t = (min) => new Date(Date.now() - min * 60_000).toISOString();
  return [
    { at: t(12), project: 'C:\\repo', task: 'T-006', task_title: 'Экран настроек с графиком', session: 's1', child: 'c1', role: 'designer', role_name: 'Дизайнер (UI/UX)', agent: 'claude', model: 'Opus 5.5', mode: 'edit', reason: 'Экран настроек', status: 'done', duration_ms: 214000, result: 'Свёрстан экран' },
    { at: t(55), project: 'C:\\repo', task: 'T-004', task_title: 'Краш на стыке модов', session: 's1', role: 'oracle', role_name: 'Оракул', agent: 'claude', model: '', mode: 'plan', reason: 'Краш без стектрейса', status: 'skipped', duration_ms: 0, result: 'лимит Claude Code израсходован на 93 % — порог роли 90 %' },
    { at: t(130), project: 'C:\\repo', task: null, session: 's2', child: 'c2', role: 'b7c8d9e0', role_name: 'Безопасность', agent: 'codex', model: 'gpt-5.6-sol', mode: 'plan', reason: 'Проверить вход по ключу', status: 'done', duration_ms: 95000, result: 'Две дыры' },
  ];
};
const profilesAnswer = () => ({ profiles: profiles.map((x) => ({ ...x })), dir: PROFILES_DIR });
/** POST /api/shutdown: how long the mock stays down before it listens again; 0 — it exits */
const RESTART_AFTER_MS = Math.max(0, Number(arg('--restart-after', 0)) || 0);
/** no /api/health and /api/shutdown (a server older than the board) */
const OLD_SERVER = argv.includes('--old-server');
/** T-067: `release` of config.yaml as the real server sends it (mergeConfig) and the releases of closed tasks */
const RELEASE_MODE = ['unset', 'merge', 'command'].includes(arg('--release', 'unset')) ? arg('--release', 'unset') : 'unset';
const RELEASE_SKIP = ['.qed/**', 'docs/**', '*.md'];
function releaseConfig() {
  if (RELEASE_MODE === 'command') return { mode: 'command', command: 'node scripts/release.mjs', summary: 'сборка, тесты, установка; сервер — напоминанием', skip: RELEASE_SKIP, timeout_sec: 480 };
  return { mode: RELEASE_MODE, command: '', summary: '', skip: RELEASE_SKIP, timeout_sec: 480 };
}
/** the first closed tasks of the project: released, failed at a step, not needed */
function sampleReleases(tasks) {
  if (RELEASE_MODE !== 'command') return [];
  const done = tasks.filter((t) => t.status === 'done').map((t) => t.id).sort();
  const at = '2026-10-25T21:00:00+03:00';
  const runs = [
    { status: 'ok', notes: ['перезапусти QED — сервер менялся'] },
    { status: 'failed', step: 'сборка интерфейса', reason: 'ошибка типов в ui/src/App.tsx (код выхода 2)', code: 2 },
    { status: 'skipped', step: 'изменились только .qed/analysis/T-004.md' },
  ];
  return done.slice(0, runs.length).map((task, i) => ({ task, started: at, ended: at, base: '', head: '', ...runs[i] }));
}
/** T-072: Codex and Antigravity at start (see the header) and the second opinion of a task */
const HELPER_SCENARIOS = ['none', 'off', 'codex', 'both', 'nologin', 'apikey', 'checking', 'failed', 'high', 'login'];
const REVIEW_SCENARIOS = ['none', 'running', 'partial', 'answered', 'pending', 'outcome', 'touched', 'failed', 'stopped'];
const HELPERS_AT_START = HELPER_SCENARIOS.includes(arg('--helpers', 'none')) ? arg('--helpers', 'none') : 'none';
const REVIEW_AT_START = REVIEW_SCENARIOS.includes(arg('--review', 'none')) ? arg('--review', 'none') : 'none';
const REVIEW_TASK = /^T-\d{3,}$/.test(arg('--review-task', '')) ? arg('--review-task', '') : 'T-006';
/** T-034: the PC board's access status scenario, or the device listener (`--device`) */
const REMOTE = arg('--remote', 'ok');
const DEVICE_MODE = ['unpaired', 'paired'].includes(arg('--device', '')) ? arg('--device', '') : null;
const PAIR_CODE = /^\d{6}$/.test(arg('--pair-code', '')) ? arg('--pair-code', '') : '482913';
const PAIR_RESULT = arg('--pair-result', 'approved');
const PAIR_DECIDE_MS = Math.max(0, Number(arg('--pair-decide', 4000)) || 0);
const NO_QED_RE = /нет|missing|no-qed|\.qed-less/i;
/** T-053: the chat of the sessions — demo (default) | empty | long | none | old (see the header) */
const CHAT_MODE = ['demo', 'empty', 'long', 'none', 'old'].includes(arg('--chat', 'demo')) ? arg('--chat', 'demo') : 'demo';

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * T-206: the files of the demo chat's answer — real bytes, so a picture, a video and a table open over the chat:
 * pictures and the video of the repository, a csv and a stub workbook written into a folder of this run.
 */
const MOCK_FILE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-mock-files-'));
fs.writeFileSync(
  path.join(MOCK_FILE_DIR, 'замеры кэша.csv'),
  // a BOM and `;`, as Excel of a Russian Windows saves a csv
  [String.fromCharCode(0xfeff) + 'запрос;без кэша, мс;с кэшем, мс;примечание', ...Array.from({ length: 40 }, (_, i) => `GET /orders?page=${i + 1};${180 + ((i * 37) % 90)};${3 + (i % 4)};${i % 9 === 0 ? '"первый запрос; промах"' : ''}`)].join(String.fromCharCode(10)),
);
// T-309: a real workbook (ui/mock/files: made by openpyxl), so the sheet viewer has cells, formulas and two sheets
fs.copyFileSync(path.resolve(here, 'files', 'Замеры кэша.xlsx'), path.join(MOCK_FILE_DIR, 'Итоги квартала по всем отделам.xlsx'));
fs.writeFileSync(
  path.join(MOCK_FILE_DIR, 'отчёт кэша.html'),
  '<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>Отчёт кэша</title><style>body{margin:0;padding:20px;background:#161513;color:#ebe9e6;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}</style></head><body><h1>Отчёт кэша API</h1><p>Повторный запрос — 3 мс вместо 180 мс.</p></body></html>',
);
const MOCK_FILES = [
  { path: path.resolve(here, '../../docs/readme/shot-phone.webp'), kind: 'image' },
  { path: path.resolve(here, '../public/icon-512.png'), kind: 'image' },
  { path: path.resolve(here, '../../docs/readme/intro.mp4'), kind: 'video' },
  { path: path.join(MOCK_FILE_DIR, 'замеры кэша.csv'), kind: 'table' },
  { path: path.join(MOCK_FILE_DIR, 'Итоги квартала по всем отделам.xlsx'), kind: 'table' },
  { path: path.join(MOCK_FILE_DIR, 'отчёт кэша.html'), kind: 'page' },
]
  .filter((f) => fs.existsSync(f.path))
  .map((f) => ({ path: f.path, name: path.basename(f.path), size: fs.statSync(f.path).size, kind: f.kind }));
// T-221: the files Claude sent with SendUserFile — a picture and a note of no kind (a download)
fs.writeFileSync(path.join(MOCK_FILE_DIR, 'итог замеров.md'), '# Итог замеров кэша\nПовторный запрос — 3 мс вместо 180.\n');
const MOCK_SENT_FILES = [
  { path: path.resolve(here, '../public/icon-512.png'), kind: 'image' },
  { path: path.join(MOCK_FILE_DIR, 'итог замеров.md'), kind: 'file' },
]
  .filter((f) => fs.existsSync(f.path))
  .map((f) => ({ path: f.path, name: path.basename(f.path), size: fs.statSync(f.path).size, kind: f.kind }));
/**
 * T-309: files of every format the viewer draws, sent by two SendUserFile calls (≤ 8 a call) — copies of ui/mock/files
 * in the folder of this run, so a save from the viewer (PUT) never changes the repository's samples.
 */
const sampleFiles = (names) =>
  names
    .map((n) => {
      const to = path.join(MOCK_FILE_DIR, n);
      fs.copyFileSync(path.resolve(here, 'files', n), to);
      return { path: to, name: n, size: fs.statSync(to).size, kind: MOCK_SAMPLE_KIND[path.extname(n)] ?? 'file' };
    });
const MOCK_SAMPLE_KIND = { '.docx': 'doc', '.pptx': 'doc', '.xlsx': 'table', '.pdf': 'pdf' };
const MOCK_SENT_DOCS = sampleFiles(['Итоги квартала.docx', 'Кэш — итоги.pptx', 'Замеры кэша.xlsx', 'Отчёт кэша.pdf']);
const MOCK_SENT_DATA = sampleFiles(['магазин.db', 'Архив отчёта.zip', 'заметки.md', 'настройки.json', 'пример.ts']);
const MOCK_FILE_TYPE = { '.png': 'image/png', '.mp4': 'video/mp4', '.csv': 'text/csv; charset=utf-8', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.html': 'text/html; charset=utf-8' };
const PKG_ROOT = path.resolve(here, '..', '..');

/** T-309: the ETag of a file as the real server makes it (src/server/chat/files.ts `fileEtag`). */
function mockEtag(st) {
  return `W/"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
}

/** T-309: a page of a table or a query's rows of a SQLite base (the real server reads in a worker: src/server/chat/sqlite.ts). */
async function mockDb(res, file, ask) {
  const { DatabaseSync } = await import('node:sqlite');
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true, returnArrays: true });
  } catch (e) {
    return json(res, 400, { error: `база не открылась: ${e.message}` });
  }
  try {
    const tables = db.prepare("SELECT name, type FROM sqlite_schema WHERE type IN ('table','view') AND name NOT LIKE 'sqlite%' ORDER BY type, name").all().map((r) => ({ name: r[0], kind: r[1] === 'view' ? 'view' : 'table', rows: r[1] === 'view' ? null : Number(db.prepare(`SELECT count(*) FROM "${r[0]}"`).get()[0]) }));
    if (ask.sql !== undefined) {
      let st;
      try {
        st = db.prepare(ask.sql);
      } catch (e) {
        return json(res, 400, { error: `запрос не разобран: ${e.message}` });
      }
      // the words of the real server (src/server/chat/sqlite.ts): a change is refused by the base itself, never kills the stand
      if (/^\s*(attach|detach)\b|load_extension|\bvacuum\b/i.test(ask.sql)) return json(res, 400, { error: 'такой запрос здесь не выполняется: база открыта только для чтения' });
      let rows;
      try {
        rows = st.all().slice(0, 2000);
      } catch (e) {
        return json(res, 400, { error: /readonly/i.test(e.message) ? 'база открыта только для чтения: изменения здесь не делаются' : `запрос не выполнился: ${e.message}` });
      }
      return json(res, 200, { tables, table: null, columns: st.columns().map((c) => c.name), rows, offset: 0, total: rows.length });
    }
    const name = ask.table ?? tables[0]?.name;
    if (!name) return json(res, 200, { tables, table: null, columns: [], rows: [], offset: 0, total: 0 });
    const st = db.prepare(`SELECT * FROM "${name.replace(/"/g, '""')}" LIMIT ? OFFSET ?`);
    const rows = st.all(ask.limit, ask.offset);
    return json(res, 200, { tables, table: name, columns: st.columns().map((c) => c.name), rows, offset: ask.offset, total: tables.find((t) => t.name === name)?.rows ?? null });
  } catch (e) {
    return json(res, 400, { error: `база не прочиталась: ${e.message}` });
  } finally {
    db.close();
  }
}
const FIXTURE_ROOT = path.join(PKG_ROOT, 'fixtures', 'repo');

/** The real answer of Claude Code 2.1.309 in the shape of GET /api/models (src/server/models.ts `parseModels`). */
function mockModels() {
  const raw = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'fixtures', 'models-response.json'), 'utf8'));
  return raw.map((m) => ({
    value: m.value,
    name: m.displayName || m.value,
    resolved: m.resolvedModel || '',
    efforts: m.supportsEffort === false ? [] : Array.isArray(m.supportedEffortLevels) ? EFFORTS.filter((l) => m.supportedEffortLevels.includes(l)) : m.supportsEffort ? [...EFFORTS] : [],
  }));
}

/** Rows of Claude Code 2.1.312's real answer in the shape of GET /api/sessions/:id/commands (src/server/slash.ts `parseCommands`). */
function mockCommands() {
  const raw = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'fixtures', 'commands-response.json'), 'utf8'));
  return raw
    .filter((c) => !c.name.startsWith('_') && !/^\(removed\)/i.test(c.description) && !/^Renamed to \//.test(c.description))
    .map((c) => ({ name: c.name, description: c.description.replace(/\s+/g, ' ').trim().slice(0, 400), hint: c.argumentHint || '', aliases: c.aliases ?? [], builtin: c.builtin === true }));
}

// ---------- helpers -------------------------------------------------------------
const pad = (n) => String(n).padStart(2, '0');
function nowIso(d = new Date()) {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const a = Math.abs(off);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}
const today = () => nowIso().slice(0, 10);
const log = (...a) => console.log(`[mock ${new Date().toLocaleTimeString('ru-RU')}]`, ...a);

function parseFrontmatter(text) {
  const m = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/.exec(text);
  if (!m) throw new Error('no frontmatter');
  return { data: YAML.parse(m[1]) ?? {}, body: m[2] };
}
const list = (v) => (Array.isArray(v) ? v.map(String) : v == null || v === '' ? [] : [String(v)]);

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------- state ---------------------------------------------------------------
/**
 * The open project's data (`repo`, `tasks`, `records`, `linking` point at its entry in `projects`) and every session the
 * mock runs, of every project — each knows its own (`sess.project`, T-030): a switch leaves them running, the board
 * gets the open project's as `session` and the others' as `away`.
 */
const state = {
  repo: null,
  tasks: new Map(), // id → Task
  records: new Map(), // id → DecisionRecord (full)
  sessions: new Map(), // id → { info, project, chunks, size, attached:Set<ws>, timers:Set }
  recent: [FIXTURE_ROOT, 'C:\\Users\\dev\\shop-api', 'C:\\Users\\dev\\photo-sorter'],
  linking: new Set(),
};
/** every project the mock opened, by root: { repo, tasks, records, linking } — its own copy of the fixture */
const projects = new Map();
const current = () => (state.repo ? projects.get(state.repo.root) : null);
/** the project is the one on the board */
/**
 * T-200: the chats without a project — a project of their own (QED's folder `~/.qed/chats`) that every board shows:
 * their rows stand under «Без проекта» whichever project is open, never among the other projects' (`away`).
 */
const LOOSE = { repo: { root: 'C:\\Users\\dev\\.qed\\chats', name: 'без проекта' }, tasks: new Map(), records: new Map(), loose: true };
const shown = (p) => !!p && (p === current() || p === LOOSE);

/** Makes `p` the open project (its data behind `state.*`). */
function use(p) {
  state.repo = p.repo;
  state.tasks = p.tasks;
  state.records = p.records;
  state.linking = p.linking;
}

/** Reads the fixture `dir` as the project `root` (its own copy, the open one from now on). */
function loadRepo(dir, root = dir) {
  const qed = path.join(dir, '.qed');
  const cfg = fs.existsSync(path.join(qed, 'config.yaml')) ? YAML.parse(fs.readFileSync(path.join(qed, 'config.yaml'), 'utf8')) : {};
  const config = OLD_SERVER ? cfg : { ...cfg, release: releaseConfig() };
  const p = { repo: { root, name: path.basename(root) === 'repo' ? 'qed-fixture' : path.basename(root) || root, branch: 'main', config }, tasks: new Map(), records: new Map(), linking: new Set() };
  projects.set(root, p);
  use(p);
  const tdir = path.join(qed, 'tasks');
  for (const f of fs.existsSync(tdir) ? fs.readdirSync(tdir).filter((x) => x.endsWith('.md')).sort() : []) {
    const { data, body } = parseFrontmatter(fs.readFileSync(path.join(tdir, f), 'utf8'));
    state.tasks.set(data.id, normalizeTask(data, body, path.join(tdir, f)));
  }
  const rdir = path.join(qed, 'decisions');
  for (const f of fs.existsSync(rdir) ? fs.readdirSync(rdir).filter((x) => x.endsWith('.md')).sort() : []) {
    const { data, body } = parseFrontmatter(fs.readFileSync(path.join(rdir, f), 'utf8'));
    state.records.set(data.id, normalizeRecord(data, body, path.join(rdir, f)));
  }
  if (dir === FIXTURE_ROOT) addAnalysisDemo();
  if (dir === FIXTURE_ROOT) addAnswerDemo();
  state.recent = [root, ...state.recent.filter((r) => r !== root)].slice(0, 8);
}

/**
 * Analysis tasks on top of the fixture (in memory, fixtures/ stays as it is): T-004 closed — its first record replaced
 * by the second, the write-up in `.qed/analysis/T-004.md`; T-005 in the queue, T-006 in work. T-003 shows every kind
 * of record row the panel tells apart: it contradicts a draft that is no analysis and builds on an analysis, a replaced
 * analysis and a missing record.
 */
/** Tomorrow at 10:00 Moscow time (UTC+3), as a card keeps it: `2026-11-10T10:00:00+03:00`. */
function tomorrowAtTen() {
  const msk = new Date(Date.now() + 3 * 3_600_000 + 24 * 3_600_000);
  const two = (n) => String(n).padStart(2, '0');
  return `${msk.getUTCFullYear()}-${two(msk.getUTCMonth() + 1)}-${two(msk.getUTCDate())}T10:00:00+03:00`;
}

function addAnalysisDemo() {
  const card = (id, title, status, day, extra = {}) => ({
    id,
    title,
    status,
    created: `2026-10-${day}T10:00:00+03:00`,
    updated: `2026-10-${day}T16:00:00+03:00`,
    parent: null,
    depends_on: [],
    related: [],
    tags: [],
    files: [],
    decisions: [],
    sessions: [],
    linked: true,
    merge: 'none',
    kind: 'analysis',
    body: `## Задача\n${title}: сравнить варианты и записать выбор.\n\n## Связи\n- связей нет\n\n## Критерии готовности\n- [ ] разбор и запись решения\n\n## Заметки\n`,
    path: '',
    ...extra,
  });
  const record = (id, task, date, title, status, decision, extra = {}) => ({
    id,
    task,
    date,
    title,
    class: 1,
    status,
    supersedes: [],
    files: [`.qed/analysis/${task}.md`],
    tags: ['cache', 'кэш'],
    reusable: false,
    revisit_when: 'появится второй процесс сервера',
    model: 'claude-opus-5-5',
    confidence: 'medium',
    human_reviewed: false,
    body: `## Проблема\nГде держать кэш ответов внешнего API.\n\n## Альтернативы\n### Redis\nотвергнута: второй сервис ради одного процесса.\n\n## Решение\n${decision}\nРазбор: .qed/analysis/${task}.md\n\n## Доказательства\ndoc: .qed/analysis/${task}.md — сравнение по задержке и по перезапуску\n\n## Не проверено\nПоведение при двух процессах сервера.\n`,
    path: '',
    ...extra,
  });
  const recs = [
    record('D-2026-10-17-T004', 'T-004', '2026-10-17', 'Redis для кэша ответов', 'superseded', 'Кэш в Redis: общий для процессов, переживает перезапуск.'),
    record('D-2026-10-19-T004', 'T-004', '2026-10-19', 'Кэш в памяти процесса, Redis не нужен', 'accepted', 'Кэш в Map внутри процесса: процесс один, перезапуск сбрасывает кэш — это приемлемо.', { supersedes: ['D-2026-10-17-T004'] }),
  ];
  // what a disputed point stands on (T-177): a fact, the owner's choice, a guess — the marks of ui/design/conflict-basis.md
  recs.push(
    record('D-2026-10-14-T002', 'T-002', '2026-10-14', 'Esc из чата не чаще раза в 2 с', 'accepted', 'Esc из чата шлётся не чаще раза в 2 с: второй Esc подряд открывает откат разговора.'),
    record('D-2026-10-15-T002', 'T-002', '2026-10-15', 'Лимиты справа в полосе терминалов', 'accepted', 'Лимиты — справа в полосе терминалов, цифры сервер берёт сам.'),
    record('D-2026-10-16-T002', 'T-002', '2026-10-16', 'Свой чат отвергнут: недели работы', 'accepted', 'Чат поверх терминала не делаем: свой чат — недели работы.'),
  );
  for (const r of recs) state.records.set(r.id, r);
  const tasks = [
    card('T-004', 'Сравнить кэш в памяти и Redis', 'done', 17, { tags: ['cache'], files: ['.qed/analysis/T-004.md'], decisions: recs.map((r) => r.id), merge: 'pending', updated: '2026-10-19T16:00:00+03:00' }),
    card('T-005', 'Выбрать подпись вебхуков', 'backlog', 20, { tags: ['webhook'], builds_on: [{ decision: 'D-2026-10-19-T004', reason: 'вебхук сбрасывает кэш → подпись проверять до сброса' }] }),
    card('T-006', 'Разобрать, почему терминал теряет вывод', 'doing', 21, {
      tags: ['терминал'],
      link_conflicts: [
        { decision: 'D-2026-10-15-T002', reason: 'лимиты справа → тут в шапке', point: 'лимиты — справа в полосе терминалов', basis: 'taste' },
        { decision: 'D-2026-10-14-T002', reason: 'Esc раз в 2 с → тут как в терминале', point: 'два Esc подряд на простаивающей строке открывают откат разговора', basis: 'fact', source: 'проверено вживую' },
      ],
    }),
    card('T-007', 'Сделать свой чат вместо терминала', 'backlog', 22, {
      tags: ['чат'],
      builds_on: [{ decision: 'D-2026-10-14-T002', reason: '' }],
      link_conflicts: [{ decision: 'D-2026-10-16-T002', reason: 'свой чат отвергли → тут его делаем', point: 'свой чат — недели работы', basis: 'assumption', source: 'оценка Claude, не проверено' }],
    }),
    // a deferred task (T-202, ui/design/task-later.md): tomorrow at 10:00 Moscow time — the clock mark beside «анализ»
    card('T-009', 'Проверить, как ведут себя обновления', 'backlog', 24, { tags: ['обновления'], start_at: tomorrowAtTen() }),
    card('T-008', 'Поменять место лимитов', 'backlog', 23, {
      tags: ['лимиты'],
      builds_on: [{ decision: 'D-2026-10-14-T002', reason: '' }],
      link_conflicts: [{ decision: 'D-2026-10-15-T002', reason: 'лимиты справа → в шапку', point: 'лимиты — справа в полосе терминалов', basis: 'taste' }],
    }),
  ];
  for (const t of tasks) state.tasks.set(t.id, t);
  const t3 = state.tasks.get('T-003');
  if (t3) {
    // both record groups of the panel: a draft it contradicts, and what it builds on
    // and one a record it builds on has replaced already: «Тревога снята», «уже пересмотрено в …» (T-177)
    t3.link_conflicts = [
      { decision: 'D-2026-10-18-T002', reason: 'решили ждать, пока кэш истечёт сам → тут сбрасывать сразу' },
      { decision: 'D-2026-10-17-T004', reason: 'кэш в Redis → тут в памяти', point: 'кэш общий для процессов', basis: 'fact', source: 'замер' },
    ];
    t3.builds_on = [
      { decision: 'D-2026-10-19-T004', reason: 'кэш в памяти процесса → сбрасывать в том же процессе' },
      { decision: 'D-2026-10-17-T004', reason: '', manual: true },
      { decision: 'D-2026-10-12-T000', reason: 'старый разбор вебхуков', manual: true },
    ];
  }
}

/**
 * «Ответ Claude» on closed cards (T-066, in memory): T-001 — a long report with a list, code and a table (cut in the
 * panel with «Показать целиком»), T-004 — a short one.
 */
function addAnswerDemo() {
  const answers = {
    'T-001': [
      'Кэш ответов работает: повторный запрос к API за 60 с отдаётся из памяти, без сети.',
      '',
      '- **Где:** `src/cache.ts` — `Map` с временем жизни; сервер берёт из него ответ до запроса к API.',
      '- **Как настроить:** время жизни — ключ `cache.ttl` в `.qed/config.yaml`, по умолчанию 60 с.',
      '- **Как сбросить:** перезапуск сервера или команда ниже.',
      '',
      '```bash',
      'qed cache clear',
      '```',
      '',
      '### Проверил',
      '| Случай | До | После |',
      '|---|---|---|',
      '| первый запрос | 420 мс | 420 мс |',
      '| повтор за 60 с | 410 мс | 3 мс |',
      '',
      '- **Риск:** два процесса сервера держат два кэша — сейчас процесс один.',
      '- **Дальше:** на доске заработает после «пересобери».',
    ].join('\n'),
    'T-004': 'Выбрал кэш в памяти процесса: процесс один, Redis не нужен. Разбор — `.qed/analysis/T-004.md`.',
  };
  for (const [id, text] of Object.entries(answers)) {
    const t = state.tasks.get(id);
    if (t) t.body = `${t.body.replace(/\s+$/, '')}\n\n## Ответ Claude\n${text}\n`;
  }
}

function normalizeTask(d, body, file) {
  return {
    id: String(d.id),
    title: String(d.title ?? ''),
    status: String(d.status ?? 'backlog'),
    created: String(d.created ?? nowIso()),
    updated: String(d.updated ?? nowIso()),
    parent: d.parent == null || d.parent === 'null' ? null : String(d.parent),
    depends_on: list(d.depends_on),
    related: list(d.related),
    tags: list(d.tags),
    files: list(d.files),
    decisions: list(d.decisions),
    sessions: list(d.sessions),
    linked: d.linked === true,
    merge: d.merge === 'pending' ? 'pending' : 'none',
    // like `normalizeTask` of src/shared/schema.ts: only an analysis carries `kind`
    ...(String(d.kind ?? '').toLowerCase() === 'analysis' ? { kind: 'analysis' } : {}),
    ...(d.kind_manual === true ? { kind_manual: true } : {}),
    // a deferred task (T-202): the time the board starts it at
    ...(typeof d.start_at === 'string' && d.start_at ? { start_at: d.start_at } : {}),
    ...(Array.isArray(d.builds_on) && d.builds_on.length ? { builds_on: d.builds_on.map((b) => (typeof b === 'string' ? { decision: b, reason: '' } : { decision: String(b.decision), reason: String(b.reason ?? ''), ...(b.manual ? { manual: true } : {}) })) } : {}),
    body,
    path: file,
  };
}

/** The write-up of an analysis among a record's files (`analysisFileOf` of src/shared/schema.ts); null — not an analysis record. */
function analysisFileOf(files) {
  for (const f of files) {
    const p = String(f).replace(/\\/g, '/').replace(/^\.\//, '').trim();
    if (p.startsWith('.qed/analysis/') && p.toLowerCase().endsWith('.md')) return p;
  }
  return null;
}
function normalizeRecord(d, body, file) {
  return {
    id: String(d.id),
    task: String(d.task),
    date: String(d.date ?? today()),
    title: String(d.title ?? ''),
    class: Number(d.class ?? 0),
    status: String(d.status ?? 'draft'),
    supersedes: list(d.supersedes),
    files: list(d.files),
    tags: list(d.tags),
    reusable: d.reusable === true,
    revisit_when: String(d.revisit_when ?? ''),
    model: String(d.model ?? ''),
    confidence: String(d.confidence ?? 'medium'),
    human_reviewed: d.human_reviewed === true,
    body,
    path: file,
  };
}

function recordSummary(r) {
  const m = /##\s+Решение\s*\n([\s\S]*?)(?:\n##\s|$)/.exec(r.body);
  const lines = (m ? m[1] : '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 3);
  return {
    id: r.id,
    task: r.task,
    date: r.date,
    title: r.title,
    class: r.class,
    status: r.status,
    reusable: r.reusable,
    stale: r.id.endsWith('T001'), // pretend store.ts changed after the record
    files: r.files,
    tags: r.tags,
    summary: lines.join(' '),
    analysis: analysisFileOf(r.files),
    // what settles a conflict and what stands on a record (T-177)
    supersedes: r.supersedes ?? [],
    revises: idsInSection(r.body, 'Пересматривает'),
    built_on: idsInSection(r.body, 'Опирался на'),
  };
}

/** Record ids a `## <title>` section of a record names, each once. */
function idsInSection(body, title) {
  const m = new RegExp(`##\\s+${title}\\s*\\n([\\s\\S]*?)(?:\\n##\\s|$)`).exec(body ?? '');
  return [...new Set((m ? m[1] : '').match(/\bD-\d{4}-\d{2}-\d{2}-T\d{3,}(?:-\d+)?/g) ?? [])];
}

function liveSessionFor(taskId) {
  let best = null;
  for (const s of state.sessions.values()) {
    if (s.info.task !== taskId || !shown(s.project)) continue;
    if (!best || s.info.updated > best.info.updated) best = s;
  }
  return best;
}

function buildGraph(withRecords) {
  const nodes = [];
  const edges = [];
  const seen = new Set();
  const decisionsOf = (id) => [...state.records.values()].filter((r) => r.task === id).length;
  for (const t of state.tasks.values()) {
    const live = liveSessionFor(t.id);
    nodes.push({ id: t.id, kind: 'task', label: t.title, status: t.status, live: live && !['ended', 'crashed'].includes(live.info.state) ? live.info.state : null, decisions: decisionsOf(t.id) });
    if (t.parent && state.tasks.has(t.parent)) edges.push({ from: t.id, to: t.parent, kind: 'parent' });
    for (const d of t.depends_on) if (state.tasks.has(d)) edges.push({ from: t.id, to: d, kind: 'depends_on' });
    for (const r of t.related) {
      const key = [t.id, r].sort().join('|');
      if (state.tasks.has(r) && !seen.has(key)) {
        seen.add(key);
        edges.push({ from: t.id, to: r, kind: 'related' });
      }
    }
  }
  if (withRecords) {
    for (const r of state.records.values()) {
      nodes.push({ id: r.id, kind: 'record', label: r.title, status: r.status, live: null, decisions: 0 });
      if (state.tasks.has(r.task)) edges.push({ from: r.id, to: r.task, kind: 'decision' });
      for (const s of r.supersedes) if (state.records.has(s)) edges.push({ from: r.id, to: s, kind: 'supersedes' });
    }
  }
  return { nodes, edges };
}

const isLiveInfo = (info) => !['ended', 'crashed'].includes(info.state);

/**
 * T-076: the pinned projects and own names of the project menu (the real server keeps them in ~/.qed/projects.json);
 * PATCH /api/projects changes them for every board. A name is what the board calls the project everywhere.
 */
const projectPrefs = { pinned: [], names: {} };
const prefKey = (root) => String(root).replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
/** T-324: manual session order per group (`'loose'` or `prefKey(root)`), mirrors `~/.qed/session-order.json`. */
const sessionOrder = {};
const orderGroupKeyOf = (group) => (group === null || group === LOOSE ? 'loose' : prefKey(typeof group === 'string' ? group : group.repo.root));
const sessionOrderSnapshot = () => Object.fromEntries(Object.entries(sessionOrder).map(([k, v]) => [k, [...v]]));
const dedupeOrderIds = (ids) => {
  const seen = new Set();
  const out = [];
  for (const x of ids) {
    if (typeof x !== 'string' || !x.trim() || seen.has(x.trim())) continue;
    seen.add(x.trim());
    out.push(x.trim());
  }
  return out.slice(0, 500);
};
function setMockSessionOrder(groupKey, ids) {
  const next = dedupeOrderIds([...ids, ...(sessionOrder[groupKey] ?? [])]);
  if (next.length) sessionOrder[groupKey] = next;
  else delete sessionOrder[groupKey];
}
function moveMockSessionOrder(id, fromKey, toKey, body, destProject) {
  for (const k of [fromKey]) {
    if (k && k !== toKey && sessionOrder[k]) {
      const rest = sessionOrder[k].filter((x) => x !== id);
      if (rest.length) sessionOrder[k] = rest;
      else delete sessionOrder[k];
    }
  }
  const prevTo = (sessionOrder[toKey] ?? []).filter((x) => x !== id);
  if (Array.isArray(body?.order)) {
    const clean = dedupeOrderIds(body.order);
    if (!clean.includes(id)) {
      const at = Number.isInteger(body.index) ? Math.max(0, Math.min(clean.length, body.index)) : clean.length;
      clean.splice(at, 0, id);
    }
    sessionOrder[toKey] = dedupeOrderIds([...clean, ...prevTo]);
    return;
  }
  const existing = [...state.sessions.values()]
    .filter((x) => x.project === destProject && x.info.session_id !== id)
    .sort((a, b) => (a.info.started < b.info.started ? -1 : a.info.started > b.info.started ? 1 : 0))
    .map((x) => x.info.session_id);
  const base = dedupeOrderIds([...prevTo, ...existing]);
  const at = Number.isInteger(body?.index) ? Math.max(0, Math.min(base.length, body.index)) : base.length;
  base.splice(at, 0, id);
  sessionOrder[toKey] = dedupeOrderIds(base);
}
function projectNameOf(root, fallback) {
  for (const [r, n] of Object.entries(projectPrefs.names)) if (prefKey(r) === prefKey(root)) return n;
  return fallback ?? String(root).split(/[\\/]/).filter(Boolean).pop() ?? root;
}

/**
 * A session of another project as the board gets it (AwaySession of src/shared/api.ts): its project, its task's title and
 * kind, the second opinion that holds it (T-180: the models look or their answers are about to be typed in).
 */
function awayOf(sess) {
  const p = sess.project;
  const t = sess.info.task ? p.tasks.get(sess.info.task) : undefined;
  return {
    ...sess.info,
    repo: p.repo.root,
    repo_name: projectNameOf(p.repo.root, p.repo.name),
    title: t?.title || '',
    ...(t?.kind === 'analysis' ? { kind: 'analysis' } : {}),
  };
}

function appState(withRecords = false) {
  const all = [...state.sessions.values()];
  return {
    repo: state.repo && { ...state.repo, name: projectNameOf(state.repo.root, state.repo.name) },
    tasks: [...state.tasks.values()],
    records: [...state.records.values()].map(recordSummary),
    sessions: all.filter((s) => shown(s.project)).map((s) => s.info),
    graph: buildGraph(withRecords),
    recent: state.recent,
    ...(OLD_SERVER ? {} : { projects: { pinned: [...projectPrefs.pinned], names: { ...projectPrefs.names } } }),
    ...(OLD_SERVER ? {} : { session_order: sessionOrderSnapshot() }),
    linking: [...state.linking],
    // the terminals of the other projects (T-030): live ones, oldest first
    away: all
      .filter((s) => !shown(s.project) && isLiveInfo(s.info))
      .sort((a, b) => (a.info.started < b.info.started ? -1 : a.info.started > b.info.started ? 1 : 0))
      .map(awayOf),
    ...(OLD_SERVER ? {} : { releases: sampleReleases([...state.tasks.values()]) }),
    // T-072: the server's Codex and Antigravity, the open project's second opinions
    ...(OLD_SERVER ? {} : { helpers: helpers.map((h) => ({ ...h })) }),
    // T-094: the pictures pasted with new tasks (kept in memory here; the real server — `.qed/images/T-NNN/`)
    ...(OLD_SERVER ? {} : { images: [...(state.images ?? new Map())].map(([task, list]) => ({ task, files: list.map((x) => x.name) })) }),
  };
}

/** T-094: the kind of a picture by its first bytes, as the real server tells it (src/server/chat/images.ts `imageExt`). */
function mockImageExt(b) {
  if (b.length >= 8 && b.readUInt32BE(0) === 0x89504e47) return 'png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.length >= 6 && /^GIF8[79]a$/.test(b.toString('latin1', 0, 6))) return 'gif';
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}
const MOCK_IMAGE_TYPE = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

// ---------- websocket -------------------------------------------------------------
const clients = new Set();
function broadcast(msg) {
  const s = JSON.stringify(msg);
  for (const ws of clients) if (ws.readyState === 1) ws.send(s);
}
const sendTask = (t) => broadcast({ type: 'task', task: t });
/** the open project's session as `session`, another project's as `away` (task ids repeat across projects) */
const sendSession = (s) => broadcast(shown(s.project) ? { type: 'session', session: s.info } : { type: 'away', session: awayOf(s) });
const toast = (level, message) => broadcast({ type: 'toast', level, message });

// ---------- fake pty -----------------------------------------------------------------
const SCROLLBACK_MAX = 200 * 1024;
const enc = (s) => Buffer.from(s, 'utf8');

function termWrite(sess, bytes) {
  sess.chunks.push(bytes);
  sess.size += bytes.length;
  while (sess.size > SCROLLBACK_MAX && sess.chunks.length > 1) sess.size -= sess.chunks.shift().length;
  const msg = JSON.stringify({ type: 'term', session: sess.info.session_id, data: bytes.toString('base64') });
  for (const ws of sess.attached) if (ws.readyState === 1) ws.send(msg);
}
function after(sess, ms, fn) {
  const t = setTimeout(() => {
    sess.timers.delete(t);
    if (['ended', 'crashed'].includes(sess.info.state)) return;
    fn();
  }, ms);
  sess.timers.add(t);
}
function setState(sess, st, extra = {}) {
  sess.info = { ...sess.info, state: st, updated: nowIso(), ...extra };
  sendSession(sess);
  // T-205: a move that waited for Claude goes once Claude has waited a moment
  if (sess.info.move && (st === 'waiting' || st === 'limit')) {
    clearTimeout(sess.moveTimer);
    sess.moveTimer = setTimeout(() => {
      const m = sess.info.move;
      if (!m || (sess.info.state !== 'waiting' && sess.info.state !== 'limit')) return;
      const to = m.to === null ? LOOSE : [...projects.values()].find((x) => prefKey(x.repo.root) === prefKey(m.to));
      if (to) moveNow(sess, to);
    }, 1500);
  } else if (st !== 'waiting' && st !== 'limit') clearTimeout(sess.moveTimer);
}

/**
 * T-205: a chat that waits is the new place's at once — its row, its folder — and the mock's Claude Code goes over in
 * the background (900 ms, as a real one closes and starts again).
 */
function moveNow(s, to) {
  const { loose: _was, move: _move, ...rest } = s.info;
  s.info = { ...rest, cwd: to.repo.root, ...(to === LOOSE ? { loose: true } : {}) };
  s.project = to;
  log('move', s.info.session_id.slice(0, 8), to === LOOSE ? 'без проекта' : to.repo.name);
  broadcast({ type: 'state', state: appState() });
  if (!isLiveInfo(s.info)) return;
  setState(s, 'starting');
  setTimeout(() => {
    termWrite(s, enc('\x1b[2J\x1b[H' + `Claude Code продолжает разговор в папке ${to.repo.root}\r\n` + PROMPT));
    setState(s, 'waiting');
  }, 900);
}
const PROMPT = '\r\n\x1b[2m›\x1b[0m ';

function think(sess, lines, finalMessage, finalState = 'waiting') {
  setState(sess, 'running');
  chatThink(sess, lines, finalMessage);
  let delay = 250;
  for (const l of lines) {
    after(sess, delay, () => {
      // split one Cyrillic line mid-UTF-8 to prove the client writes bytes, not strings
      const b = enc(l + '\r\n');
      if (b.length > 20) {
        termWrite(sess, b.subarray(0, 11));
        termWrite(sess, b.subarray(11));
      } else termWrite(sess, b);
    });
    delay += 350;
  }
  after(sess, delay + 200, () => {
    termWrite(sess, enc(`\x1b[1m${finalMessage.split('\n')[0]}\x1b[0m\r\n`));
    termWrite(sess, enc(PROMPT));
    setState(sess, finalState, { last_message: finalMessage.slice(0, 300) });
  });
}

/** «Задача» section minus the title line — the same rule the UI uses for the «без описания» badge. */
function hasDescription(t) {
  const m = /##\s+Задача\s*\n([\s\S]*?)(?=\n##\s|$)/.exec(t.body);
  const lines = (m ? m[1] : '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length) return false;
  // only a line that IS the title is the title; a longer line the title was cut from is the text (T-082)
  const norm = (s) =>
    s
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/(?:…|\.\.\.)$/u, '')
      .replace(/[\s,.;:—–-]+$/u, '')
      .toLowerCase();
  if (norm(lines[0]) === norm(t.title)) return lines.length > 1;
  return true;
}
function setDescription(t, text, project = current()) {
  const section = `## Задача\n${t.title}\n${text.trim()}\n`;
  t.body = /##\s+Задача\s*\n[\s\S]*?(?=\n##\s|$)/.test(t.body) ? t.body.replace(/##\s+Задача\s*\n[\s\S]*?(?=\n##\s|$)/, section) : section + '\n' + t.body;
  t.updated = nowIso();
  // a card of another project is not on the board (its number may be another task there)
  if (shown(project)) sendTask(t);
}

/** The /task briefing; first asks for a description when the card has none (what `qed describe` + the skill do). */
function startFlow(sess, task) {
  const t = sess.project.tasks.get(task);
  const brief = () =>
    think(
      sess,
      [
        `\x1b[36m●\x1b[0m qed start ${task} \x1b[2m→ doing\x1b[0m`,
        `\x1b[36m●\x1b[0m qed related ${task} \x1b[2m→ 2 записи, 1 устарела\x1b[0m`,
        `\x1b[33m◆\x1b[0m D-2026-10-15-T001 \x1b[2mMarkdown-файл на сущность\x1b[0m \x1b[33mустарела\x1b[0m`,
        `\x1b[32m✓\x1b[0m Брифинг: кэш в Map с TTL 60 с, ключ = метод + URL + Authorization`,
      ],
      `Прочитал карточку ${task} и 2 прошлых решения. Тесты зелёные, жду тебя: запускать правку src/cache.ts?`,
    );
  if (t && !hasDescription(t)) {
    think(sess, [`\x1b[36m●\x1b[0m qed start ${task} \x1b[2m→ doing\x1b[0m`, `\x1b[2m  в карточке только название\x1b[0m`], `Опиши задачу «${t.title}»: что должно получиться и где это проверить?`, 'needs_input');
    sess.pending = 'describe';
    sess.resume = brief;
    return;
  }
  brief();
}

/** /qed-done: class → draft → validate → done; the task gets an accepted record and moves to «Готово». */
function doneFlow(sess, task) {
  // the session's own project, whatever project the board shows by now
  const p = sess.project;
  const t = p.tasks.get(task);
  if (!t) {
    termWrite(sess, enc(`\x1b[31m✗\x1b[0m задача ${task} не найдена\x1b[0m\r\n` + PROMPT));
    setState(sess, 'waiting', { last_message: `задача ${task} не найдена` });
    return;
  }
  const recs = [...p.records.values()].filter((r) => r.task === t.id);
  const draft = recs.find((r) => r.status === 'draft');
  const rid = draft ? draft.id : `D-${today()}-${t.id.replace('-', '')}${recs.length ? `-${recs.length + 1}` : ''}`;
  think(
    sess,
    [
      `\x1b[36m●\x1b[0m qed class ${t.id} \x1b[2m→ 0 (src/cache.ts)\x1b[0m`,
      `\x1b[36m●\x1b[0m qed draft ${t.id} \x1b[2m→ .qed/decisions/${rid}.md\x1b[0m`,
      `\x1b[2m  Решение: Map с TTL 60 с внутри процесса; Доказательства: test: npm test → exit 0 · 7 passed\x1b[0m`,
      `\x1b[32m✓\x1b[0m qed validate ${rid} --run \x1b[2m→ ok\x1b[0m`,
      `\x1b[32m✓\x1b[0m qed done ${t.id} \x1b[2m→ коммит a1b2c3d «${t.id}: ${t.title} [${rid}]»\x1b[0m`,
    ],
    `закрыто: ${rid} (фейк)`,
  );
  after(sess, 250 + 5 * 350 + 150, () => {
    if (draft) {
      draft.status = 'accepted';
      draft.files = draft.files.length ? draft.files : ['src/cache.ts'];
      if (!/##\s+Доказательства\s*\n\s*(?:<!--[\s\S]*?-->)?\s*\S/.test(draft.body)) draft.body = draft.body.replace(/(##\s+Доказательства\s*\n(?:\s*<!--[\s\S]*?-->)?)/, '$1\ntest: npm test → exit 0 · 7 passed\n');
      if (shown(p)) broadcast({ type: 'record', record: recordSummary(draft) });
    } else {
      const rec = {
        id: rid,
        task: t.id,
        date: today(),
        title: 'Map с TTL внутри процесса вместо Redis',
        class: 0,
        status: 'accepted',
        supersedes: [],
        files: ['src/cache.ts'],
        tags: t.tags,
        reusable: false,
        revisit_when: '',
        model: 'claude-fable-5-1',
        confidence: 'medium',
        human_reviewed: false,
        body: `## Решение\nКэш в Map с TTL 60 с внутри процесса (фейковая запись мока).\n\n## Доказательства\ntest: npm test → exit 0 · 7 passed\n`,
        path: '',
      };
      p.records.set(rid, rec);
      if (shown(p)) broadcast({ type: 'record', record: recordSummary(rec) });
    }
    if (t.status === 'doing') t.status = 'done';
    t.decisions = [...new Set([...t.decisions, rid])];
    t.files = [...new Set([...t.files, 'src/cache.ts'])];
    t.updated = nowIso();
    if (shown(p)) sendTask(t);
  });
}

function spawnSession(task, cols = 120, rows = 30, prompt) {
  const id = randomUUID();
  const t = state.tasks.get(task);
  const sess = {
    info: {
      session_id: id,
      task,
      state: 'starting',
      started: nowIso(),
      updated: nowIso(),
      cwd: state.repo ? state.repo.root : '',
      pid: 10000 + state.sessions.size,
      cols,
      rows,
      worktree: [...state.sessions.values()].some((s) => shown(s.project) && s.info.task !== task && ['running', 'waiting', 'background', 'needs_input', 'starting'].includes(s.info.state)),
    },
    project: current(),
    chunks: [],
    size: 0,
    attached: new Set(),
    timers: new Set(),
    line: '',
    pending: null,
    resume: null,
  };
  state.sessions.set(id, sess);
  if (t && !t.sessions.includes(id)) {
    t.sessions = [...t.sessions, id];
    t.updated = nowIso();
    sendTask(t);
  }
  sendSession(sess);
  const first = (prompt && prompt.trim()) || `/task ${task}`;
  chatUser(sess, first);
  termWrite(sess, enc(`\x1b[1;36m▌\x1b[0m \x1b[1mClaude Code\x1b[0m v2.1.306 \x1b[2m· ${task} ${t ? t.title : ''}\x1b[0m\r\n`));
  termWrite(sess, enc(`\x1b[2mcwd ${sess.info.cwd}${sess.info.worktree ? ' (рабочая копия .qed/wt/' + task + ')' : ''}\x1b[0m\r\n\r\n`));
  termWrite(sess, enc(`\x1b[2m›\x1b[0m ${first}\r\n`));
  // first spawn of the mock run: stay `starting` a while so the «Claude ждёт в терминале» hint can be seen (`slow` in the title)
  const slow = t && /slow|медлен/i.test(t.title) ? 12000 : 120;
  after(sess, slow, () => {
    const done = /^\/(qed-)?done\b\s*(\S+)?/.exec(first);
    if (done) doneFlow(sess, done[2] || task);
    else startFlow(sess, task);
  });
  return sess;
}

/**
 * «Прошлые чаты» (T-060): the chats of the open project that ended before the mock started, with the names Claude Code
 * gave them — enough of them for the list's search (PAST_CHATS_SEARCH_FROM); one has no name («Чат 21:40»). The
 * fixture's only: another project has none.
 */
const PAST_CHAT_SEED = [
  ['Устройство сервера и сессий', 35],
  ['Почему падает сборка на Windows', 140],
  ['Кэш ответов API и время жизни', 60 * 5],
  ['', 60 * 9],
  ['Как устроены записи решений', 60 * 26],
  ['Англицизмы в текстах интерфейса', 60 * 30],
  ['Перетаскивание карточек на доске', 60 * 50],
  ['Очередь слияния в основную ветку', 60 * 52],
  ['Свайпы и кнопки на телефоне', 60 * 75],
  ['QED exe и значок на главном экране телефона, который не обновляется после установки новой версии', 60 * 98],
  ['Лимиты подписки Claude в полосе терминалов', 60 * 24 * 6],
  ['Неформальное приветствие', 60 * 24 * 9],
];
/** id → PastChat of the fixture's ended chats (`GET /api/chats`); a continued one becomes a session of `state.sessions` */
const pastChats = new Map();
for (const [title, min] of PAST_CHAT_SEED) {
  const id = randomUUID();
  const used = new Date(Date.now() - min * 60_000).toISOString();
  const started = new Date(Date.now() - (min + 25) * 60_000).toISOString();
  pastChats.set(id, { session_id: id, title, started, used, state: 'ended' });
}

/** `GET /api/chats`: the open project's chats — the past ones and its sessions without a task — the last used first. */
function listPastChats() {
  const rows = new Map();
  if (state.repo && state.repo.root === FIXTURE_ROOT) for (const c of pastChats.values()) rows.set(c.session_id, c);
  for (const sess of state.sessions.values()) {
    if (sess.project !== current() || sess.info.task || !sess.info.chat) continue;
    // a chat nobody wrote in is no past chat (the real server: no word of the person in its journal)
    if (!sess.chat || !sess.chat.items.some((i) => i.kind === 'user')) continue;
    rows.set(sess.info.session_id, { session_id: sess.info.session_id, title: sess.info.chat_title || '', started: sess.info.started, used: sess.info.updated, state: sess.info.state });
  }
  return [...rows.values()].sort((a, b) => (a.used < b.used ? 1 : -1));
}

/**
 * A chat without a task (`task: null`, SPEC §«Сессии, обработчики, живое состояние»): Claude Code in the project folder, no card; waits for the question.
 * `past` — a past chat continued (T-060): its id, name and start, its conversation shown as `claude --resume` would.
 */
function spawnChat(cols = 120, rows = 30, prompt, past, loose = false, agent) {
  const id = past ? past.session_id : randomUUID();
  const now = nowIso();
  const was = past ? state.sessions.get(id) : null;
  if (was) {
    for (const t of was.timers) clearTimeout(t);
    stopChatTimers(was);
  }
  const driven = agent === 'codex' || agent === 'antigravity' ? agent : undefined;
  const sess = {
    info: {
      session_id: id,
      task: null,
      chat: true,
      state: 'starting',
      started: past ? past.started : now,
      updated: now,
      cwd: loose ? LOOSE.repo.root : state.repo ? state.repo.root : '',
      pid: 10000 + state.sessions.size,
      cols,
      rows,
      worktree: false,
      ...(driven ? { agent: driven } : {}),
      ...(past && past.title ? { chat_title: past.title } : {}),
      ...(loose ? { loose: true } : {}),
    },
    project: loose ? LOOSE : current(),
    chunks: [],
    size: 0,
    attached: new Set(),
    timers: new Set(),
    line: '',
    pending: null,
    resume: null,
  };
  if (was && was.chat) sess.chat = was.chat;
  state.sessions.set(id, sess);
  pastChats.delete(id);
  sendSession(sess);
  if (past && !sess.chat && !NO_CHAT) {
    // the journal of the past conversation, as `claude --resume` shows it
    const c = chatOf(sess);
    c.items.push(userItem(c, past.title ? `${past.title}?` : 'Привет', past.started));
    c.items.push(textItem(c, `Разобрал: ${past.title ? past.title.toLowerCase() : 'вопрос'} — по шагам ниже.\n\n1. Где это в коде.\n2. Что проверить.`, past.used));
  }
  termWrite(sess, enc(`\x1b[1;36m▌\x1b[0m \x1b[1mClaude Code\x1b[0m v2.1.306 \x1b[2m· чат без задачи\x1b[0m\r\n`));
  termWrite(sess, enc(`\x1b[2mcwd ${sess.info.cwd}\x1b[0m\r\n`));
  after(sess, 120, () => {
    if (prompt && prompt.trim()) {
      chatUser(sess, prompt);
      return runCommand(sess, prompt.trim());
    }
    termWrite(sess, enc(PROMPT));
    setState(sess, 'waiting');
  });
  return sess;
}

function ptyInput(sess, data) {
  if (['ended', 'crashed'].includes(sess.info.state)) return;
  for (const ch of data) {
    if (ch === '\r' || ch === '\n') {
      const cmd = sess.line.trim();
      sess.line = '';
      termWrite(sess, enc('\r\n'));
      // typed in the terminal: the journal shows it in the chat too (an answer to a window of Claude Code — not a message)
      if (sess.info.state !== 'needs_input') chatUser(sess, cmd);
      runCommand(sess, cmd);
    } else if (ch === '\x7f' || ch === '\b') {
      if (sess.line.length) {
        sess.line = sess.line.slice(0, -1);
        termWrite(sess, enc('\b \b'));
      }
    } else if (ch === '\x03') {
      sess.line = '';
      termWrite(sess, enc('^C' + PROMPT));
      setState(sess, 'waiting');
    } else if (ch >= ' ' || ch > '\x7f') {
      sess.line += ch;
      termWrite(sess, enc(ch));
    }
  }
}

function runCommand(sess, cmd) {
  const done = /^\/(qed-)?done\b\s*(\S+)?/.exec(cmd);
  if (done) {
    doneFlow(sess, done[2] || sess.info.task);
    return;
  }
  if (sess.pending === 'describe') {
    sess.pending = null;
    const t = sess.project.tasks.get(sess.info.task);
    if (t && cmd) {
      setDescription(t, cmd, sess.project);
      termWrite(sess, enc(`\x1b[36m●\x1b[0m qed describe ${t.id} \x1b[2m→ описание записано в карточку\x1b[0m\r\n`));
    } else termWrite(sess, enc(`\x1b[2mбез описания — продолжаю по названию\x1b[0m\r\n`));
    const resume = sess.resume;
    sess.resume = null;
    if (resume) resume();
    return;
  }
  if (sess.info.state === 'needs_input') {
    termWrite(sess, enc(`\x1b[2mответ принят: ${cmd || '(пусто)'}\x1b[0m\r\n`));
    // a question or the plan the chat let go to the terminal: the chat shows the answer given here
    if (sess.chatTerminalAsk) chatTerminalAnswered(sess, cmd);
    think(sess, [`\x1b[36m●\x1b[0m продолжаю`], 'Готово: правка применена, тесты зелёные. Закрывать задачу записью решения?');
    return;
  }
  // slash commands Claude Code runs itself: their output is a note of the chat
  const model = /^\/model\s+(\S+)/.exec(cmd);
  if (model) {
    const name = { opus: 'Opus 5.5 (claude-opus-5-5)', sonnet: 'Sonnet 5.5 (claude-sonnet-5-5)', fable: 'Fable 5.1 (claude-fable-5-1)', haiku: 'Haiku 5.5 (claude-haiku-5-5)' }[model[1].toLowerCase()] ?? model[1];
    termWrite(sess, enc(`\x1b[2m⎿  Set model to ${name}\x1b[0m${PROMPT}`));
    if (!NO_CHAT) chatEmit(sess, [{ op: 'put', item: noteItem(chatOf(sess), 'command', `Set model to ${name}`) }, { op: 'meta', model: /\((.+)\)/.exec(name)?.[1] ?? model[1] }]);
    setState(sess, 'waiting');
    return;
  }
  if (cmd === '/compact' || cmd === '/clear') {
    termWrite(sess, enc(`\x1b[2m⎿  ${cmd === '/compact' ? 'Compacted' : '(no content)'}\x1b[0m${PROMPT}`));
    if (!NO_CHAT) chatEmit(sess, [{ op: 'put', item: noteItem(chatOf(sess), cmd === '/compact' ? 'compact' : 'clear', cmd === '/compact' ? 'Разговор сжат' : 'Новый разговор') }]);
    setState(sess, 'waiting');
    return;
  }
  if (cmd === 'crash') {
    termWrite(sess, enc('\x1b[31mFATAL: simulated crash\x1b[0m\r\n'));
    setState(sess, 'crashed', { ended: nowIso(), end_reason: 'exit 1', exit_code: 1 });
    return;
  }
  if (cmd === 'exit' || cmd === '/exit') {
    termWrite(sess, enc('\x1b[2mbye\x1b[0m\r\n'));
    setState(sess, 'ended', { ended: nowIso(), end_reason: 'exit', exit_code: 0 });
    return;
  }
  if (cmd === 'needs' || cmd.startsWith('rm ')) {
    termWrite(sess, enc(`\x1b[33m?\x1b[0m Разрешить Bash: \x1b[1m${cmd === 'needs' ? 'npm test' : cmd}\x1b[0m  \x1b[2m[y/n]\x1b[0m ` ));
    setState(sess, 'needs_input', { last_message: `Нужно разрешение: ${cmd === 'needs' ? 'npm test' : cmd}` });
    return;
  }
  if (cmd === 'agents') {
    // the turn ends while two background subagents still run; each report starts a turn by itself (SPEC §«Сессии, обработчики, живое состояние»)
    termWrite(sess, enc(`\x1b[36m●\x1b[0m Agent \x1b[2m(в фоне) · где считается статус сессии\x1b[0m\r\n`));
    termWrite(sess, enc(`\x1b[36m●\x1b[0m Agent \x1b[2m(в фоне) · прогон тестов\x1b[0m\r\n`));
    setState(sess, 'background', { last_message: 'Запустил двух субагентов: ищут, где считается статус сессии, и гоняют тесты. Жду их ответов.' });
    // the chat: two agents in the list and their rows in the conversation; each ends with its answer
    const pair = NO_CHAT ? [] : startAgents(sess, ['Где считается статус сессии', 'Прогнать тесты']);
    after(sess, 5000, () => {
      termWrite(sess, enc(`\x1b[2m  субагент вернулся: где считается статус сессии\x1b[0m\r\n`));
      if (pair[0]) endAgent(sess, pair[0], 'Статус ставит обработчик конца хода: `src/server/hooks.ts:88`.');
      setState(sess, 'running');
      after(sess, 1200, () => setState(sess, 'background', { last_message: 'Первый вернулся: статус ставит обработчик конца хода. Жду тесты.' }));
    });
    after(sess, 9000, () => {
      termWrite(sess, enc(`\x1b[2m  субагент вернулся: прогон тестов\x1b[0m\r\n`));
      if (pair[1]) endAgent(sess, pair[1], 'npm test → 7 passed.');
      think(sess, [`\x1b[32m✓\x1b[0m npm test \x1b[2m→ exit 0 · 7 passed\x1b[0m`], 'Оба субагента вернулись, тесты зелёные.\nТебе: правим обработчик конца хода?');
    });
    return;
  }
  if (!cmd) {
    termWrite(sess, enc(PROMPT));
    return;
  }
  if (sess.info.chat) {
    think(sess, [`\x1b[36m●\x1b[0m Read \x1b[2msrc/server/sessions.ts\x1b[0m`], `Ответ на «${cmd.slice(0, 60)}»: смотри src/server/sessions.ts.\nВопрос: что ещё посмотреть?`);
    return;
  }
  think(
    sess,
    [
      `\x1b[36m●\x1b[0m ${cmd}`,
      `\x1b[2m  src/cache.ts  +18 −3\x1b[0m`,
      `\x1b[32m✓\x1b[0m npm test \x1b[2m→ exit 0 · 7 passed\x1b[0m`,
    ],
    `Сделал: ${cmd.slice(0, 60)}.\nТесты \x1b[32mзелёные\x1b[0m (7 passed), жду: закрывать задачу записью решения?`,
  );
}

function killSession(sess, reason = 'killed') {
  for (const t of sess.timers) clearTimeout(t);
  sess.timers.clear();
  stopChatTimers(sess);
  if (!['ended', 'crashed'].includes(sess.info.state)) {
    termWrite(sess, enc(`\r\n\x1b[2m[процесс завершён: ${reason}]\x1b[0m\r\n`));
    setState(sess, 'ended', { ended: nowIso(), end_reason: reason, exit_code: 0 });
  }
}

// ---------- the chat of a session (T-053, src/shared/api.ts «the chat of a session») ---------------------------------
/*
 * Every session keeps a chat (`sess.chat`, made on first use): its items and agents, the number of the last change,
 * the last CHAT_RING changes for a board that reconnects (`chat-open` with `since`), the boards that opened it. The fake
 * pty's flows write into it as Claude Code's journal would: the person's messages, the text growing while printed
 * (`live:` items, then the journal's text over them), tool calls running → ok, notes.
 */
const CHAT_PAGE = 200;
const CHAT_RING = 1000;
const CHAT_TEXT_MAX = 4000;
const CHAT_SEND_MAX = 100_000;
/** a server before T-053: `chat-*` → the real server's «unknown type» error, POST …/chat and …/answer → 404 */
const NO_CHAT = CHAT_MODE === 'old';
/** GET …/commands answered once already: later ones answer at once (the server keeps the list) */
let commandsRead = false;
const isoNow = () => new Date().toISOString();
const isoAgo = (min) => new Date(Date.now() - min * 60_000).toISOString();
const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
/** a long output as the server keeps it: its start and its end with «…» between (CHAT_TEXT_MAX) */
const clip = (s) => (s.length > CHAT_TEXT_MAX ? `${s.slice(0, 1900)}\n…\n${s.slice(-1900)}` : s);

function chatOf(sess) {
  if (!sess.chat) {
    const journal = CHAT_MODE === 'none' ? 'none' : CHAT_MODE === 'empty' ? 'wait' : 'ok';
    sess.chat = { seq: 0, items: [], agents: [], journal, model: 'claude-opus-5-5', mode: 'default', ring: [], subs: new Set(), agentItems: new Map(), userImages: new Map(), n: 0, queue: [], skip: 0 };
    if (CHAT_MODE === 'empty') setTimeout(() => chatEmit(sess, [{ op: 'meta', journal: 'ok' }]), 2000);
    else if (journal === 'ok') startConversation(sess);
  }
  return sess.chat;
}

/** A stable id the way the journal gives them: `<uuid>` of a line, `toolu_…` of a call. */
function chatId(c, kind = 'j') {
  c.n++;
  return kind === 't' ? `toolu_${randomBytes(9).toString('hex')}` : `${kind}-${c.n.toString(36)}-${randomBytes(4).toString('hex')}`;
}

/** The changes applied to the mock's own copy — the same rules the board follows (put / replace / del / agent / meta). */
function chatApply(c, ops) {
  for (const op of ops) {
    if (op.op === 'put') {
      const own = c.items.findIndex((x) => x.id === op.item.id);
      const at = op.replace && op.replace !== op.item.id ? c.items.findIndex((x) => x.id === op.replace) : -1;
      if (at >= 0) {
        c.items[at] = op.item;
        if (own >= 0) c.items.splice(own, 1);
      } else if (own >= 0) c.items[own] = op.item;
      else c.items.push(op.item);
    } else if (op.op === 'append') {
      // a new object: the `put` kept in the ring for a board that reconnects must stay as it was sent
      const i = c.items.findIndex((x) => x.id === op.id);
      if (i >= 0 && c.items[i].kind === 'text') c.items[i] = { ...c.items[i], text: c.items[i].text + op.text };
    } else if (op.op === 'del') {
      const i = c.items.findIndex((x) => x.id === op.id);
      if (i >= 0) c.items.splice(i, 1);
    } else if (op.op === 'agent') {
      const i = c.agents.findIndex((a) => a.id === op.agent.id);
      if (i >= 0) c.agents[i] = op.agent;
      else c.agents.push(op.agent);
    } else if (op.op === 'meta') {
      // `usage` (T-134) — the whole new value, not an addition
      for (const k of ['model', 'mode', 'journal', 'usage']) if (op[k] !== undefined) c[k] = op[k];
    }
  }
}

/** One numbered change to every board that opened the chat (a session without a journal has none). */
function chatEmit(sess, ops) {
  if (NO_CHAT || !ops.length) return;
  const c = chatOf(sess);
  if (c.journal === 'none') return;
  chatApply(c, ops);
  c.seq++;
  c.ring.push({ seq: c.seq, ops });
  if (c.ring.length > CHAT_RING) c.ring.shift();
  // POST /mock/chat-gap: the boards miss this change — they must notice the gap and ask for it
  if (c.skip > 0) {
    c.skip--;
    log(`чат ${sess.info.task ?? 'без задачи'}: правка ${c.seq} пропущена нарочно`);
    return;
  }
  const msg = JSON.stringify({ type: 'chat-ops', session: sess.info.session_id, seq: c.seq, ops });
  for (const ws of c.subs) if (ws.readyState === 1) ws.send(msg);
}

function chatSnapshot(sess) {
  const c = chatOf(sess);
  return { session: sess.info.session_id, seq: c.seq, items: c.items.slice(-CHAT_PAGE), more: c.items.length > CHAT_PAGE, agents: c.agents, journal: c.journal, model: c.model, mode: c.mode, ...(c.usage ? { usage: c.usage } : {}) };
}

const userItem = (c, text, at = isoNow(), extra = {}) => ({ id: chatId(c, 'u'), at, kind: 'user', text, ...(text.startsWith('/') ? { command: true } : {}), ...extra });
const textItem = (c, text, at = isoNow()) => ({ id: chatId(c), at, kind: 'text', text });
const noteItem = (c, note, text, at = isoNow()) => ({ id: chatId(c), at, kind: 'note', note, text });
const toolItem = (c, name, title, extra = {}, at = isoNow()) => ({ id: chatId(c, 't'), at, kind: 'tool', name, title, status: 'ok', ...extra });

/** A message of the person, as the journal shows it. */
function chatUser(sess, text, extra = {}) {
  if (NO_CHAT) return;
  const t = String(text).trim();
  if (!t) return;
  const c = chatOf(sess);
  chatEmit(sess, [{ op: 'put', item: userItem(c, t, isoNow(), extra) }]);
  // Claude Code names a chat during its first turn (T-060: `ai-title` in the journal → `chat_title`)
  if (!sess.info.task && sess.info.chat && !sess.info.chat_title && !t.startsWith('/'))
    after(sess, 1500, () => setState(sess, sess.info.state, { chat_title: mockChatName(t) }));
}

/** The name Claude Code would give a chat by its first question: its first words, as a short title. */
function mockChatName(text) {
  const words = text.replace(/[?!.…]+$/u, '').split(/\s+/).slice(0, 5).join(' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The fake «thinking» of the pty in the chat: the text grows line by line (`live:`), then the journal's text over it. */
function chatThink(sess, lines, finalMessage) {
  if (NO_CHAT) return;
  const c = chatOf(sess);
  const live = `live:${chatId(c, 'm')}`;
  let shown = '';
  let delay = 250;
  for (const l of lines) {
    const t = stripAnsi(l).trim();
    after(sess, delay, () => {
      shown = shown ? `${shown}\n${t}` : t;
      chatEmit(sess, [{ op: 'put', item: { id: live, at: isoNow(), kind: 'text', text: shown, live: true } }]);
    });
    delay += 350;
  }
  after(sess, delay + 200, () => {
    chatEmit(sess, [{ op: 'put', item: textItem(c, stripAnsi(finalMessage)), replace: live }]);
    // a message that waited in Claude Code's queue goes in now
    setTimeout(() => deliverQueued(sess), 400);
  });
}

function deliverQueued(sess) {
  const c = sess.chat;
  if (!c || !c.queue.length || !isLiveInfo(sess.info) || sess.info.state === 'running') return;
  const q = c.queue.shift();
  const item = userItem(c, q.text, isoNow(), q.pics);
  if (q.imageFiles?.length) c.userImages.set(item.id, q.imageFiles);
  chatEmit(sess, [{ op: 'put', item, replace: q.id }]);
  runCommand(sess, q.text || 'картинка');
}

/** Decodes uploaded base64 chat pictures for GET /api/sessions/:id/image (T-329). */
function decodeMockChatImages(raw) {
  const out = [];
  for (const b64 of raw) {
    const bytes = Buffer.from(b64, 'base64');
    const ext = mockImageExt(bytes);
    if (ext) out.push({ bytes, type: MOCK_IMAGE_TYPE[ext] });
  }
  return out;
}

/** POST …/chat with `text`: the journal shows the message ~300 ms later (queued while Claude works), the answer follows. */
function chatSend(sess, text, rawImages = []) {
  const c = chatOf(sess);
  const t = text.trim();
  const imageFiles = Array.isArray(rawImages) ? decodeMockChatImages(rawImages) : [];
  const images = Array.isArray(rawImages) ? rawImages.length : Number(rawImages) || 0;
  // T-064: the pictures as the journal tells them — their number, the marks taken off the text
  const pics = images ? { images } : {};
  // pasted into the input line the prompt already shows
  termWrite(sess, enc(`${t.replace(/\r?\n/g, '\r\n  ')}${images ? ' [Image #1]'.repeat(images) : ''}\r\n`));
  setTimeout(() => {
    if (!isLiveInfo(sess.info)) return;
    if (sess.info.state === 'running' || sess.info.state === 'starting') {
      const id = `queue:${++c.n}`;
      if (imageFiles.length) c.userImages.set(id, imageFiles);
      c.queue.push({ id, text: t, pics, imageFiles });
      chatEmit(sess, [{ op: 'put', item: { id, at: isoNow(), kind: 'user', text: t, queued: true, ...(t.startsWith('/') ? { command: true } : {}), ...pics } }]);
      return;
    }
    const item = userItem(c, t, isoNow(), pics);
    if (imageFiles.length) c.userImages.set(item.id, imageFiles);
    chatEmit(sess, [{ op: 'put', item }]);
    setTimeout(() => runCommand(sess, t || 'картинка'), 700 + randomInt(0, 600));
  }, 300);
}

/**
 * Esc, only while Claude works (T-079, as the real server): before Claude said a word the message goes back into the
 * input — `del` with `back`, the board puts it into its field; else the turn stops — the text being printed stays as it
 * was, running calls fail, a note says so.
 */
function chatEsc(sess) {
  if (sess.info.state !== 'running') return;
  for (const t of sess.timers) clearTimeout(t);
  sess.timers.clear();
  stopLoop(sess);
  const c = chatOf(sess);
  const last = c.items.at(-1);
  if (last?.kind === 'user' && !last.queued && !last.command && !c.queue.length) {
    chatEmit(sess, [{ op: 'del', id: last.id, back: true }]);
    termWrite(sess, enc(`\r\n${PROMPT}${last.text.replace(/\r?\n/g, ' ')}`));
    setState(sess, 'waiting');
    return;
  }
  const ops = [];
  for (const x of c.items) {
    if (x.kind === 'text' && x.live) ops.push({ op: 'put', item: { id: chatId(c), at: x.at, kind: 'text', text: x.text }, replace: x.id });
    if (x.kind === 'tool' && x.status === 'running') ops.push({ op: 'put', item: { ...x, status: 'error', result: 'Прервано' } });
  }
  for (const q of c.queue.splice(0)) ops.push({ op: 'del', id: q.id });
  ops.push({ op: 'put', item: noteItem(c, 'interrupted', 'Остановлено') });
  chatEmit(sess, ops);
  termWrite(sess, enc(`\r\n\x1b[2m⎿  Interrupted · What should Claude do instead?\x1b[0m${PROMPT}`));
  setState(sess, 'waiting');
}

/** The words of the real server for a late answer (src/server/chat/asks.ts `ASK_CLOSED`, `ASK_GONE`). */
const ASK_CLOSED = {
  question: { answered: 'на этот вопрос уже ответили', terminal: 'вопрос ушёл в терминал — ответь там (кнопка «Терминал»)' },
  plan: { approved: 'план уже утвердили', rejected: 'план уже вернули на доработку', terminal: 'план ушёл в терминал — ответь там (кнопка «Терминал»)' },
};
const ASK_GONE = { question: 'вопрос уже закрыт: Claude Code его больше не ждёт', plan: 'план уже закрыт: Claude Code его больше не ждёт' };

/** POST …/answer: the first answer counts; a later one, or one for an ask that is gone → 409 (the real server's words). */
function chatAnswer(sess, body) {
  const c = chatOf(sess);
  c.closedAsks ??= new Map();
  const ask = typeof body.ask === 'string' ? body.ask : '';
  if (!ask) return [400, { error: 'ответ: не указан вопрос (поле ask)' }];
  const item = c.items.find((x) => (x.kind === 'question' || x.kind === 'plan') && x.ask === ask);
  if (!item) {
    const closed = c.closedAsks.get(ask);
    return [409, { error: closed ? ASK_CLOSED[closed.kind][closed.why] ?? ASK_GONE[closed.kind] : ASK_GONE.question }];
  }
  const { ask: _held, ...rest } = item;
  const close = (why) => c.closedAsks.set(ask, { kind: item.kind, why });
  if (body.terminal === true) {
    close('terminal');
    // Claude Code shows its own window: the person answers in the terminal (runCommand → `needs_input`)
    chatEmit(sess, [{ op: 'put', item: rest }]);
    sess.chatTerminalAsk = item.id;
    const words = item.kind === 'plan' ? 'Would you like to proceed? 1. Yes  2. No, keep planning' : item.questions.map((q) => `${q.question} ${q.options.map((o, i) => `${i + 1}. ${o.label}`).join('  ')}`).join('\r\n');
    termWrite(sess, enc(`\r\n\x1b[33m?\x1b[0m ${words}\r\n${PROMPT}`));
    setState(sess, 'needs_input', { last_message: item.kind === 'plan' ? 'Утвердить план?' : item.questions[0]?.question ?? '' });
    return [204];
  }
  if (item.kind === 'question') {
    if (!body.answers || typeof body.answers !== 'object' || Array.isArray(body.answers)) return [400, { error: 'ответ на вопрос: нужно поле answers — вопрос → ответ' }];
    const answers = Object.fromEntries(Object.entries(body.answers).filter(([, v]) => typeof v === 'string' && v.trim()));
    const missing = item.questions.find((q) => !answers[q.question]);
    if (missing) return [400, { error: `нет ответа на вопрос «${missing.question}» — ответь на все вопросы` }];
    close('answered');
    chatEmit(sess, [{ op: 'put', item: { ...rest, answers } }]);
    think(sess, ['● Продолжаю с ответами'], `Принял: ${Object.values(answers).join('; ') || 'без ответа'}. Продолжаю.`);
    return [204];
  }
  if (typeof body.approve !== 'boolean') return [400, { error: 'ответ на план: поле approve — true (утвердить) или false (вернуть на доработку)' }];
  close(body.approve ? 'approved' : 'rejected');
  const feedback = typeof body.feedback === 'string' ? body.feedback.trim() : '';
  chatEmit(sess, [{ op: 'put', item: { ...rest, outcome: body.approve ? 'approved' : 'rejected', ...(body.approve ? {} : { feedback }) } }, ...(body.approve ? [{ op: 'meta', mode: 'default' }] : [])]);
  if (body.approve) think(sess, ['● Начинаю по плану', '● Read src/server/http.ts'], 'План утверждён, начал с `src/server/http.ts`.');
  else think(sess, ['● Переделываю план'], `Понял: ${feedback || 'без пояснений'}. Переделываю план.`);
  return [204];
}

/** The person answered in the terminal what the chat let go there: the item shows it. */
function chatTerminalAnswered(sess, cmd) {
  const c = sess.chat;
  const id = sess.chatTerminalAsk;
  sess.chatTerminalAsk = null;
  const item = c && id ? c.items.find((x) => x.id === id) : null;
  if (!item) return;
  if (item.kind === 'plan') chatEmit(sess, [{ op: 'put', item: { ...item, outcome: /^(1|y|да)/i.test(cmd) ? 'approved' : 'rejected' } }]);
  else chatEmit(sess, [{ op: 'put', item: { ...item, answers: Object.fromEntries(item.questions.map((q) => [q.question, cmd || '(пусто)'])) } }]);
}

/** Background agents started by the fake pty (`agents`): in the list and as rows of the conversation. */
function startAgents(sess, descriptions) {
  const c = chatOf(sess);
  return descriptions.map((description) => {
    const id = randomBytes(5).toString('hex');
    const agent = { id, tool_use: `toolu_${id}`, description, type: 'general-purpose', state: 'running', started: isoNow(), background: true, steps: 0, last: 'начинает' };
    chatEmit(sess, [{ op: 'put', item: { id: agent.tool_use, at: agent.started, kind: 'agent', agent: id, description, type: agent.type, background: true, status: 'running' } }, { op: 'agent', agent }]);
    return agent;
  });
}
function endAgent(sess, agent, result) {
  const c = chatOf(sess);
  const done = { ...agent, state: 'done', ended: isoNow(), steps: 5, last: undefined, result };
  const row = c.items.find((x) => x.id === agent.tool_use);
  chatEmit(sess, [{ op: 'agent', agent: done }, ...(row ? [{ op: 'put', item: { ...row, status: 'ok' } }] : [])]);
}

/** The conversation of an agent (its journal): 20 items; a running one — as far as it got. */
function agentConversation(agent) {
  const at = (i) => new Date((Date.parse(agent.started) || Date.now()) + i * 3000).toISOString();
  const files = ['src/server/app.ts', 'src/server/ws.ts', 'src/server/sessions.ts', 'src/cache.ts', 'src/shared/api.ts', 'ui/src/api.ts'];
  const items = [{ id: `${agent.id}-0`, at: at(0), kind: 'user', text: `${agent.description}. Верни файлы и строки, ничего не меняй.` }];
  const n = agent.state === 'running' ? Math.min(agent.steps, 40) : 17;
  for (let i = 1; i <= n; i++) {
    const f = files[i % files.length];
    if (i % 4 === 1) items.push({ id: `${agent.id}-${i}`, at: at(i), kind: 'text', text: `Смотрю \`${f}\` — там вызовы \`api.get\`.` });
    else if (i % 4 === 2) items.push({ id: `${agent.id}-${i}`, at: at(i), kind: 'tool', name: 'Grep', title: `"api.get(" в ${f}`, status: 'ok', result: `${f}:${10 + i}:  const r = await api.get(url);`, ms: 30 + i });
    else if (i % 4 === 3) items.push({ id: `${agent.id}-${i}`, at: at(i), kind: 'tool', name: 'Read', title: f, status: 'ok', result: `export async function load() {\n  return api.get('/users');\n}`, ms: 8 });
    else items.push({ id: `${agent.id}-${i}`, at: at(i), kind: 'tool', name: 'Bash', title: `rg -n "fetch\\(" ${f}`, status: i === 8 && agent.state === 'failed' ? 'error' : 'ok', result: i === 8 && agent.state === 'failed' ? 'rg: нет доступа к сети' : '(пусто)', ms: 120 });
  }
  if (agent.state === 'running') items.push({ id: `${agent.id}-live`, at: isoNow(), kind: 'text', text: `Шаг ${agent.steps}: ${agent.last ?? '…'}`, live: true });
  else items.push({ id: `${agent.id}-end`, at: agent.ended ?? isoNow(), kind: 'text', text: agent.result ?? 'Агент остановлен.' });
  return { items: items.slice(-20), more: items.length > 20 };
}

/** What a session's chat starts with when the demo did not seed it: its first message and Claude's last words. */
function startConversation(sess) {
  const c = sess.chat;
  // --chat-file (T-208): a real conversation's items, as the server's parser gave them
  if (sess.chatItems) {
    c.items = sess.chatItems.slice();
    return;
  }
  if (CHAT_MODE === 'long' && sess.info.task === 'T-002') return fillLong(c);
  const first = sess.info.task ? `/qed-task ${sess.info.task}` : null;
  if (first) c.items.push(userItem(c, first, sess.info.started));
  const last = stripAnsi(sess.info.last_message ?? '').trim();
  if (last) c.items.push(textItem(c, last, sess.info.updated));
}

/** --chat long: 1500 items of every kind for T-002 (the speed of the view, loading older pages). */
function fillLong(c) {
  const N = 1500;
  const t0 = Date.now() - N * 20_000;
  const at = (i) => new Date(t0 + i * 20_000).toISOString();
  const tools = [
    ['Read', 'src/cache.ts', { result: 'export const TTL_MS = 60_000;' }],
    ['Grep', '"TTL" в src', { result: 'src/cache.ts:3:export const TTL_MS = 60_000;' }],
    ['Bash', 'npm test', { result: '✓ 7 passed' }],
    ['Edit', 'src/cache.ts', { diff: { path: 'src/cache.ts', removed: 'const TTL_MS = 0;', added: 'const TTL_MS = 60_000;' } }],
    ['Glob', 'src/**/*.ts', { result: 'src/cache.ts\nsrc/server/app.ts' }],
  ];
  for (let i = 0; i < N; i++) {
    const k = i % 10;
    const id = `long-${i}`;
    if (k === 0) c.items.push({ id, at: at(i), kind: 'user', text: `Сообщение ${i / 10 + 1}: проверь шаг ${i}` });
    else if (k === 1 || k === 7) c.items.push({ id, at: at(i), kind: 'text', text: `Ответ ${i}: **шаг ${i}** — смотрю \`src/cache.ts:${i % 90 + 1}\`.\n- пункт один\n- пункт два` });
    else if (k === 9 && i % 100 === 99) c.items.push({ id, at: at(i), kind: 'note', note: 'compact', text: 'Разговор сжат' });
    else {
      const [name, title, extra] = tools[i % tools.length];
      c.items.push({ id: `toolu_long_${i}`, at: at(i), kind: 'tool', name, title, status: i % 37 === 0 ? 'error' : 'ok', ms: 20 + (i % 50), ...extra });
    }
  }
}

// ---- the demo (--chat demo): T-002 talks, T-006 works with a live stream, a chat waits for its plan to be approved ----
function stopLoop(sess) {
  sess.loop = false;
  for (const t of sess.loopTimers ?? []) clearTimeout(t);
  sess.loopTimers?.clear();
}
function stopChatTimers(sess) {
  stopLoop(sess);
  if (sess.agentTimer) clearInterval(sess.agentTimer);
  sess.agentTimer = null;
}
function loopAfter(sess, ms, fn) {
  sess.loopTimers ??= new Set();
  const t = setTimeout(() => {
    sess.loopTimers.delete(t);
    if (sess.loop && isLiveInfo(sess.info)) fn();
  }, ms);
  sess.loopTimers.add(t);
}

const BIG_TEST_OUTPUT = (() => {
  const lines = ['> qed@0.1.0 test', '> vitest run', '', ' RUN  v5.0.5 C:/Users/dev/qed', ''];
  for (let i = 1; i <= 90; i++) lines.push(` ✓ src/${['cache', 'server/app', 'server/ws', 'shared/store'][i % 4]}.test.ts > случай ${i}: ${i % 3 ? 'ответ из кэша' : 'срок истёк — новый запрос'} ${2 + (i % 17)}ms`);
  lines.push('', ' Test Files  4 passed (4)', '      Tests  90 passed (90)', '   Duration  8.40s');
  return lines.join('\n');
})();

/** T-002 «Кэш ответов API»: every kind of item, four agents (one works on), a question waiting for the board. */
function demoTaskChat(sess) {
  const c = chatOf(sess);
  c.items = [];
  c.agents = [];
  let m = 46;
  const at = () => isoAgo((m -= 1.3));
  const push = (item) => c.items.push(item);
  push(userItem(c, '/qed-task T-002', at()));
  push(textItem(c, 'Подтянул анализы: нет.\n\n**Делаем:** кэш ответов внешнего API, чтобы повторные запросы не ходили в сеть.\n**Уже решено:** кэш в памяти процесса — D-2026-10-19-T004.\n**Под вопросом:** сколько держать ответ — 60 с или до вебхука.\n**Начну с:** `src/cache.ts` — обёртка над `fetch` со сроком.\n**Затронет:** все вызовы `api.get` в `src/server/app.ts:42`.', at()));
  push(toolItem(c, 'Read', 'src/cache.ts', { detail: 'C:\\Users\\dev\\qed\\src\\cache.ts', result: "export const TTL_MS = 0;\n\nexport async function cached(key, load) {\n  return load();\n}", ms: 12 }, at()));
  push(toolItem(c, 'Grep', '"api.get(" в src', { detail: 'pattern: api.get(\npath: src\noutput_mode: content', result: 'src/server/app.ts:42:  const user = await api.get(`/users/${id}`);\nsrc/server/app.ts:88:  const orders = await api.get(`/orders?user=${id}`);\nsrc/server/sync.ts:17:  const prices = await api.get(\'/prices\');', ms: 41 }, at()));
  push(toolItem(c, 'Glob', 'src/**/*.test.ts', { result: 'src/server/app.test.ts\nsrc/server/ws.test.ts\nsrc/shared/store.test.ts', ms: 9 }, at()));
  const demoPics = MOCK_FILES.filter((f) => f.kind === 'image').map((f) => ({ bytes: fs.readFileSync(f.path), type: MOCK_FILE_TYPE[path.extname(f.path)] ?? 'image/png' }));
  const picMsg = userItem(
    c,
    'Давай так:\n1. кэш в Map, ключ — метод + адрес\n2. держать 60 с\n3. тест на истечение срока\n\nи не трогай src/shared',
    at(),
    demoPics.length ? { images: demoPics.length } : {},
  );
  if (demoPics.length) c.userImages.set(picMsg.id, demoPics);
  push(picMsg);
  push(textItem(c, '## План\n\n1. `src/cache.ts` — `Map<string, Entry>`, срок 60 с.\n2. `src/server/app.ts:42` — вызов через кэш.\n3. Тест: срок истёк → новый запрос.\n\n| Что | Где | Строк |\n|---|---|---|\n| кэш | `src/cache.ts` | ~40 |\n| вызов | `src/server/app.ts:42` | 3 |\n| тест | `src/cache.test.ts` | ~30 |\n\n```ts\nexport async function cached<T>(key: string, load: () => Promise<T>): Promise<T> {\n  const hit = store.get(key);\n  if (hit && Date.now() - hit.at < TTL_MS) return hit.value as T;\n  const value = await load();\n  store.set(key, { at: Date.now(), value });\n  return value;\n}\n```\n\nПодробности — в [разборе](.qed/analysis/T-004.md).', at()));
  push(toolItem(c, 'Edit', 'src/cache.ts', { diff: { path: 'src/cache.ts', removed: 'export const TTL_MS = 0;\n\nexport async function cached(key, load) {\n  return load();\n}', added: 'export const TTL_MS = 60_000;\nconst store = new Map<string, { at: number; value: unknown }>();\n\nexport async function cached<T>(key: string, load: () => Promise<T>): Promise<T> {\n  const hit = store.get(key);\n  if (hit && Date.now() - hit.at < TTL_MS) return hit.value as T;\n  const value = await load();\n  store.set(key, { at: Date.now(), value });\n  return value;\n}' }, ms: 28 }, at()));
  push(toolItem(c, 'Write', 'src/cache.test.ts', { diff: { path: 'src/cache.test.ts', removed: '', added: "import { describe, expect, it, vi } from 'vitest';\nimport { cached, TTL_MS } from './cache';\n\ndescribe('cached', () => {\n  it('после срока — новый запрос', async () => {\n    vi.useFakeTimers();\n    const load = vi.fn(async () => 1);\n    await cached('k', load);\n    vi.advanceTimersByTime(TTL_MS);\n    await cached('k', load);\n    expect(load).toHaveBeenCalledTimes(2);\n  });\n});" }, ms: 15 }, at()));
  push(toolItem(c, 'Edit', 'src/server/app.ts', { diff: { path: 'src/server/app.ts', removed: '  const user = await api.get(`/users/${id}`);', added: '  const user = await cached(`GET /users/${id}`, () => api.get(`/users/${id}`));' }, ms: 22 }, at()));
  push(toolItem(c, 'Bash', 'npm run typecheck', { status: 'error', detail: 'npm run typecheck\n(проверка типов всего проекта)', result: "src/cache.ts:6:22 - error TS2322: Type 'unknown' is not assignable to type 'T'.\n\n6   if (hit && Date.now() - hit.at < TTL_MS) return hit.value;\n                       ~~~~~~~~~\n\nFound 1 error in src/cache.ts:6", ms: 4210 }, at()));
  push(textItem(c, 'Типы не сошлись: `hit.value` — `unknown`. Поправлю приведение в `src/cache.ts:6`.', at()));
  // T-206: the files Claude named in its answer, as the real server finds them on the disk (src/server/chat/files.ts)
  push({ ...textItem(c, 'Сделал таблицу замеров и снял экран с записью — открой прямо отсюда:', at()), files: MOCK_FILES.map((f) => ({ ...f })) });
  push(toolItem(c, 'Edit', 'src/cache.ts', { diff: { path: 'src/cache.ts', removed: '  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;', added: '  if (hit && Date.now() - hit.at < TTL_MS) return hit.value as T;' }, ms: 19 }, at()));
  push(toolItem(c, 'Bash', 'npm test', { detail: 'npm test\n(все тесты проекта, ~8 с)', result: clip(BIG_TEST_OUTPUT), ms: 8400 }, at()));
  // T-221: files Claude sent with SendUserFile — buttons under the call's row
  push(toolItem(c, 'SendUserFile', 'Значок доски и итог замеров', { result: '2 files delivered to user.', files: MOCK_SENT_FILES.map((f) => ({ ...f })), ms: 40 }, at()));
  // T-309: documents and data of every format the viewer draws
  push(toolItem(c, 'SendUserFile', 'Документы квартала', { result: '4 files delivered to user.', files: MOCK_SENT_DOCS.map((f) => ({ ...f })), ms: 40 }, at()));
  push(toolItem(c, 'SendUserFile', 'База, архив и заметки', { result: '5 files delivered to user.', files: MOCK_SENT_DATA.map((f) => ({ ...f })), ms: 40 }, at()));
  push(toolItem(c, 'mcp__codex__codex', 'ревью src/cache.ts', { result: 'Замечаний два: срок считать от ответа, а не от запроса; ключ без заголовка Authorization смешает пользователей.', ms: 31_200 }, at()));
  push(noteItem(c, 'compact', 'Разговор сжат', at()));
  push(userItem(c, '/model opus', at()));
  push(noteItem(c, 'command', 'Set model to Opus 5.5 (claude-opus-5-5)', at()));
  push(userItem(c, 'Проверь, где ещё ходят в API мимо кэша — запусти агентов', at()));
  const agents = [
    { id: 'a1f3c9e2b7', description: 'Найти вызовы API мимо кэша', type: 'Explore', state: 'running', background: true, steps: 3, last: 'Grep "fetch(" в src/server' },
    { id: 'b28d41aa06', description: 'Прогнать тесты сервера', type: 'general-purpose', state: 'done', background: true, steps: 6, result: 'Тесты сервера зелёные: 42 из 42. Медленный — `ws.test.ts` (3,1 с).' },
    { id: 'c90e7713f4', description: 'Проверить сброс по вебхуку', type: 'general-purpose', state: 'done', background: false, steps: 9, result: '## Сброс по вебхуку\n\nВебхук приходит в `src/server/hooks.ts:31` и сейчас кэш **не** сбрасывает.\n\n- нужно звать `invalidate(key)` после проверки подписи;\n- ключи заказов — `GET /orders?user=<id>`.' },
    { id: 'd51b0c88e3', description: 'Замерить задержку API', type: 'general-purpose', state: 'failed', background: true, steps: 4, result: 'Ошибка: нет доступа к сети из песочницы агента.' },
  ];
  for (const a of agents) {
    const started = at();
    const agent = { id: a.id, tool_use: `toolu_${a.id}`, description: a.description, type: a.type, state: a.state, started, background: a.background, steps: a.steps, ...(a.last ? { last: a.last } : {}), ...(a.result ? { result: a.result } : {}), ...(a.state !== 'running' ? { ended: isoAgo(m - 0.5) } : {}) };
    c.agents.push(agent);
    push({ id: agent.tool_use, at: started, kind: 'agent', agent: a.id, description: a.description, type: a.type, background: a.background, status: a.state === 'running' ? 'running' : a.state === 'failed' ? 'error' : 'ok' });
  }
  push(textItem(c, 'Запустил четырёх агентов: один ещё ищет, двое вернулись, замер упал — у агента нет сети. Итоги — в списке агентов.', at()));
  push(userItem(c, 'стоп, подожди', at()));
  push(noteItem(c, 'interrupted', 'Остановлено', at()));
  push(userItem(c, 'Продолжай, но сначала спроси, сколько держать кэш', at()));
  push({
    id: `toolu_${randomBytes(9).toString('hex')}`,
    at: at(),
    kind: 'question',
    ask: `ask-${randomUUID()}`,
    questions: [
      { question: 'Сколько держать ответ в кэше?', header: 'Срок', multiSelect: false, options: [{ label: '60 с', description: 'как в плане; вебхук сбросит раньше' }, { label: '5 мин', description: 'меньше запросов к API' }, { label: 'До вебхука', description: 'без срока, только сброс по событию' }] },
      { question: 'Какие запросы кэшировать?', header: 'Что', multiSelect: true, options: [{ label: 'GET /users', description: 'профили, меняются редко' }, { label: 'GET /orders', description: 'заказы' }, { label: 'GET /prices', description: 'цены, меняются часто' }] },
    ],
  });
  // the agent at work: a step every 2 s, what it does now changes
  const doing = ['Grep "fetch(" в src/server', 'Read src/server/sync.ts', 'Grep "axios" в src', 'Read src/server/hooks.ts', 'Bash rg -n "api\\." src'];
  sess.agentTimer = setInterval(() => {
    if (!isLiveInfo(sess.info)) return stopChatTimers(sess);
    const a = c.agents.find((x) => x.id === 'a1f3c9e2b7');
    if (!a || a.state !== 'running') return;
    chatEmit(sess, [{ op: 'agent', agent: { ...a, steps: a.steps + 1, last: doing[(a.steps + 1) % doing.length] } }]);
  }, 2000);
}

/** The text and the calls of T-006's endless turn: the text grows every 1.5 s, then a call runs 2 s. */
const LOOP_TEXTS = [
  ['Смотрю, где терминал теряет вывод.', 'Кольцо вывода — 200 КБ на сессию,', 'снимок экрана строится из зеркала.', 'Проверю, что пишется между снимком и потоком.'],
  ['Нашёл место: `src/server/ws.ts:118` шлёт поток', 'до того, как доска получила снимок.', 'Поставлю порядок: сначала снимок, потом поток.'],
  ['Порядок поправлен.', 'Прогоняю тесты сервера —', 'жду, что `ws.test.ts` пройдёт без потерь.'],
];
const LOOP_TOOLS = [
  { name: 'Read', title: 'src/server/mirror.ts', out: 'export class Mirror {\n  snapshot(): Buffer { … }\n}' },
  { name: 'Grep', title: '"scrollback" в src/server', out: 'src/server/ws.ts:118:  send(c, { type: \'term-scrollback\', … });\nsrc/server/pty.ts:64:  ring.push(chunk);' },
  { name: 'Bash', title: 'npx vitest run src/server/ws.test.ts', out: ' ✓ src/server/ws.test.ts (14 tests) 3.1s\n\n Test Files  1 passed (1)\n      Tests  14 passed (14)' },
];

/**
 * T-141: a model of a provider is a profile of the chat's menu by itself — the id as src/shared/api.ts
 * `providerModelProfileId` makes it (FNV-1a of the model's id); the person's own profiles are looked at first.
 */
function findProfile(id) {
  const own = profiles.find((x) => x.id === id);
  if (own || !id) return own ?? null;
  for (const pv of providers) {
    if (pv.format !== 'anthropic' || !pv.key_hint) continue;
    for (const pm of pv.models) {
      let h = 0x811c9dc5;
      for (let i = 0; i < pm.id.length; i++) {
        h ^= pm.id.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
      }
      if (`m-${pv.id}-${h.toString(16).padStart(8, '0')}` === id) return { id, name: pm.name, model: pm.id, prompt: '', provider: pv.id };
    }
  }
  return null;
}

/**
 * T-134: one more answer of a session on a profile with a provider — its tokens grow (`meta.usage`, the whole value),
 * the chat recounts the money. A session on Claude's own model: nothing.
 */
function bumpUsage(sess) {
  const prof = findProfile(sess.info.profile);
  const c = sess.chat;
  if (!prof?.provider || !c) return;
  const r = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
  const usage = {};
  for (const [k, t] of Object.entries(c.usage ?? {})) usage[k] = { ...t };
  const t = usage[prof.model] ?? { input: 0, output: 0, cache_read: 0, cache_write: 0, requests: 0 };
  usage[prof.model] = { input: t.input + r(300, 900), output: t.output + r(100, 400), cache_read: t.cache_read + r(12000, 18000), cache_write: t.cache_write, requests: t.requests + 1 };
  chatEmit(sess, [{ op: 'meta', usage }]);
}

function liveLoop(sess) {
  const c = chatOf(sess);
  let k = 0;
  const cycle = () => {
    const parts = LOOP_TEXTS[k % LOOP_TEXTS.length];
    const tool = LOOP_TOOLS[k % LOOP_TOOLS.length];
    k++;
    const live = `live:${chatId(c, 'm')}`;
    let i = 0;
    const grow = () => {
      i++;
      // as the real server: the first batch — the item whole, the next ones — only what was added (`append`)
      chatEmit(sess, [i === 1 ? { op: 'put', item: { id: live, at: isoNow(), kind: 'text', text: parts[0], live: true } } : { op: 'append', id: live, text: `\n${parts[i - 1]}` }]);
      if (i < parts.length) return loopAfter(sess, 1500, grow);
      loopAfter(sess, 1500, () => {
        chatEmit(sess, [{ op: 'put', item: textItem(c, parts.join('\n')), replace: live }]);
        bumpUsage(sess);
        const call = toolItem(c, tool.name, tool.title, { status: 'running' });
        chatEmit(sess, [{ op: 'put', item: call }]);
        termWrite(sess, enc(`\x1b[36m●\x1b[0m ${tool.name} \x1b[2m${tool.title}\x1b[0m\r\n`));
        loopAfter(sess, 2000, () => {
          chatEmit(sess, [{ op: 'put', item: { ...call, status: 'ok', result: tool.out, ms: 2000 } }]);
          bumpUsage(sess);
          // a message the person sent meanwhile waited in Claude Code's queue: it goes in between the calls, and the
          // turn goes on with it
          const q = c.queue.shift();
          if (q) {
            stopLoop(sess);
            chatEmit(sess, [{ op: 'put', item: userItem(c, q.text, isoNow(), q.pics), replace: q.id }]);
            return runCommand(sess, q.text || 'картинка');
          }
          loopAfter(sess, 3000, cycle);
        });
      });
    };
    grow();
  };
  sess.loop = true;
  loopAfter(sess, 1500, cycle);
}

/** --chat demo: T-002 talks (a question waits), T-006 works with a live stream, a chat waits for its plan. */
function addChatDemo() {
  const t2 = [...state.sessions.values()].find((s) => s.info.task === 'T-002' && shown(s.project));
  if (t2) demoTaskChat(t2);
  const at = (min) => nowIso(new Date(Date.now() - min * 60_000));
  // T-134: T-006 runs on the profile of OpenRouter's DeepSeek V4.1 Flash — the chat shows the money of its tokens
  const onProvider = profiles.some((x) => x.id === PROVIDER_PROFILE);
  const t6 = seedSession('T-006', 'running', at(12), { last_message: 'Ищу, где терминал теряет вывод.', ...(onProvider ? { profile: PROVIDER_PROFILE } : {}) }, '\x1b[1;36m▌\x1b[0m \x1b[1mClaude Code\x1b[0m v2.1.310 \x1b[2m· T-006 Разобрать, почему терминал теряет вывод\x1b[0m\r\n');
  Object.assign(t6, { pending: null, resume: null });
  const c6 = chatOf(t6);
  c6.items = [];
  if (onProvider) {
    c6.model = 'deepseek/deepseek-v4.1-flash-1017';
    c6.usage = { 'deepseek/deepseek-v4.1-flash-1017': { input: 18400, output: 5210, cache_read: 412300, cache_write: 0, requests: 23 } };
  }
  let m = 12;
  const at6 = () => isoAgo((m -= 1.5));
  c6.items.push(userItem(c6, '/qed-task T-006', at6()));
  c6.items.push(textItem(c6, 'Подтянул анализы: нет.\n\n**Делаем:** разбор, почему терминал теряет вывод после переподключения.\n**Начну с:** `src/server/ws.ts` — порядок снимка и потока.', at6()));
  c6.items.push(toolItem(c6, 'Read', 'src/server/ws.ts', { result: 'case \'attach\': {\n  …\n  attach(c, m.session);\n}', ms: 10 }, at6()));
  c6.items.push(toolItem(c6, 'TodoWrite', 'план разбора: 3 пункта', { result: '1. порядок снимка и потока\n2. кольцо вывода\n3. тест на потерю', ms: 2 }, at6()));
  liveLoop(t6);
  const chat = seedSession(null, 'waiting', at(6), { chat: true, chat_title: 'Проверка версии доски при входе', last_message: 'План готов — утвердить?' }, '\x1b[1;36m▌\x1b[0m \x1b[1mClaude Code\x1b[0m v2.1.310 \x1b[2m· чат без задачи\x1b[0m\r\n');
  Object.assign(chat, { pending: null, resume: null });
  const cc = chatOf(chat);
  cc.items = [];
  cc.mode = 'plan';
  m = 6;
  const atc = () => isoAgo((m -= 1));
  cc.items.push(userItem(cc, 'Как устроен вход устройств? Составь план, как добавить проверку версии доски', atc()));
  cc.items.push(toolItem(cc, 'Read', 'src/server/remote/devices.ts', { result: 'export function paired(device) { … }', ms: 14 }, atc()));
  cc.items.push(toolItem(cc, 'Grep', '"version" в src/server', { result: 'src/server/http.ts:212:  version: VERSION,', ms: 33 }, atc()));
  cc.items.push(textItem(cc, 'Вход устройств: телефон → VPS → `127.0.0.1:42443`, доступ — по cookie `__Host-qed`, сокет закрывается кодом 4401 при отзыве.', atc()));
  cc.items.push({
    id: `toolu_${randomBytes(9).toString('hex')}`,
    at: atc(),
    kind: 'plan',
    ask: `ask-${randomUUID()}`,
    plan: '## План: проверка версии доски\n\n1. Сервер уже отдаёт версию в `GET /api/health`.\n2. Доска сравнивает свою версию с версией сервера после каждого первого `state`.\n3. Разные — полоса «Доска устарела — обнови страницу».\n\nФайлы: `src/server/http.ts`, `ui/src/boot.ts`, `ui/src/components/Header.tsx`.\n\n**Риск:** доска из кэша браузера старше сервера на одну сборку — полоса покажется один раз.',
  });
}

// ---------- the text of a task (`qed new` / `qed edit`): the rules of src/shared/schema.ts -----------------------------
/** src/shared/api.ts TASK_TEXT_MAX; LIMITS.titleChars of src/shared/schema.ts */
const TASK_TEXT_MAX = 10_000;
const TITLE_CHARS = 60;
const STATUS_WORDS = { backlog: 'в очереди', doing: 'в работе', done: 'готова', dropped: 'отменена' };
const PHRASE_BOUNDARY_RE = /(?<keep>[?!])\s|:\s|;\s|,\s|\s[—–-]\s|\.\s(?=[\p{Lu}\d«"(])/gu;
const TRAILING_PUNCT_RE = /[\s,.;:—–-]+$/u;
/** a code block by the rules of the CLI (src/context/common.ts): only ``` opens and closes one */
const FENCE_LINE_RE = /^\s*```/;

/** `titleFromText`: the first non-empty line, ≤ 60 — a longer one cut at its last phrase boundary in the second half, else at a space. */
function titleFromText(text) {
  const first = text.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? '';
  if (first.length <= TITLE_CHARS) return first.replace(TRAILING_PUNCT_RE, '') || first;
  let cut = -1;
  for (const m of first.matchAll(PHRASE_BOUNDARY_RE)) {
    const end = m.index + (m.groups?.keep ? 1 : 0);
    if (end > TITLE_CHARS) break;
    if (end >= TITLE_CHARS / 2) cut = end;
  }
  if (cut < 0) {
    const window = first.slice(0, TITLE_CHARS + 1);
    for (let i = window.length - 1; i >= TITLE_CHARS / 2; i--) {
      if (/\s/.test(window[i])) {
        cut = i;
        break;
      }
    }
  }
  const head = cut > 0 ? first.slice(0, cut) : first.slice(0, TITLE_CHARS);
  return head.replace(TRAILING_PUNCT_RE, '') || head;
}

/** `textProblems`: a `#` / `##` line outside a code block splits the card; an unclosed block swallows the next sections. */
function textProblems(text) {
  const out = [];
  let inFence = false;
  for (const line of text.split('\n')) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && /^#{1,2}\s/.test(line)) out.push(`строка «${line.slice(0, 40)}»: заголовок уровня 1–2 разобьёт карточку на секции — используй ### или список`);
  }
  if (inFence) out.push('незакрытый блок кода ``` — закрой его');
  return out;
}

/** [heading, end) of `## <title>` in the lines of a body — `sectionSpan` of src/context/common.ts; null — no such section. */
function sectionSpan(lines, title) {
  let inFence = false;
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (FENCE_LINE_RE.test(lines[i])) inFence = !inFence;
    if (inFence) continue;
    const h = /^##\s+(.+?)\s*$/.exec(lines[i]);
    if (!h) continue;
    if (start < 0) {
      if (h[1].trim().toLowerCase() === title.toLowerCase()) start = i;
    } else return [start, i];
  }
  return start < 0 ? null : [start, lines.length];
}
/** `body` with `## <title>` holding `content` (the section goes on top when the card has none). */
function withSection(body, title, content) {
  const lines = body.replace(/\r\n?/g, '\n').split('\n');
  const span = sectionSpan(lines, title);
  if (!span) return `## ${title}\n${content}\n\n${body.replace(/^\s+/, '')}`;
  return [...lines.slice(0, span[0] + 1), ...content.split('\n'), '', ...lines.slice(span[1])].join('\n');
}
/** Index of the first `## ` line outside code blocks (lines.length — none): a card without «Задача» starts with its text. */
function preambleEnd(lines) {
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*```/.test(lines[i])) inFence = !inFence;
    if (!inFence && /^##\s/.test(lines[i])) return i;
  }
  return lines.length;
}
/** `taskTextOf` of src/context/edit.ts: «Задача» as the card holds it; a card without it — the text before its first `## `. */
function taskTextOf(body) {
  // `sectionText` splits by CR?LF; the text before the first `## ` is read with line ends made LF first — as the CLI does
  const own = body.split(/\r?\n/);
  const span = sectionSpan(own, 'Задача');
  if (span) return own.slice(span[0] + 1, span[1]).join('\n').trim();
  const lines = body.replace(/\r\n?/g, '\n').split('\n');
  return lines.slice(0, preambleEnd(lines)).join('\n').trim();
}
/** `withTaskText`: «Задача» = `text`; a card without the section gets it on top, in place of the text before its first `## `. */
function withTaskText(body, text) {
  const lines = body.replace(/\r\n?/g, '\n').split('\n');
  if (sectionSpan(lines, 'Задача')) return withSection(body, 'Задача', text);
  const rest = lines.slice(preambleEnd(lines)).join('\n').replace(/^\s+/, '');
  return `## Задача\n${text}\n${rest ? `\n${rest}` : ''}`;
}

/** The fake AI title: the first sentence of the text, capitalised, ≤ 50 characters (cut at a word). */
function aiTitle(text) {
  const first = text.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  let s = first.replace(/^(?:[-*+]|\d+[.)]|#{1,6})\s+/u, '').split(/(?<=[.!?…])\s+/u)[0].replace(/[\s.!?…,;:—–-]+$/u, '');
  if (s.length > 50) s = s.slice(0, 51).replace(/\s+\S*$/u, '').replace(TRAILING_PUNCT_RE, '');
  return s ? s[0].toUpperCase() + s.slice(1) : '';
}

// ---------- linking (fake claude -p) ----------------------------------------------------
/** A title that asks to find out, compare or choose: the fake linking calls such a task an analysis. */
const ANALYSIS_TITLE_RE = /^(сравнить|выбрать|разобрать|выяснить|понять|оценить|исследовать)(?!\p{L})|анализ/iu;

function startLinking(t) {
  state.linking.add(t.id);
  setTimeout(() => {
    state.linking.delete(t.id);
    if (!state.tasks.has(t.id)) return;
    if (/fail|ошиб/i.test(t.title)) {
      t.linked = false;
      t.updated = nowIso();
      sendTask(t);
      broadcast({ type: 'link-result', task: t.id, ok: false, error: 'Claude не ответил за 90 с' });
      toast('warn', `${t.id}: связи не определены`);
      return;
    }
    // like `pickTitle` of `qed link`: a title still taken from the first line of the text gets the AI's own; a title a
    // person wrote stays
    const text = taskTextOf(t.body);
    if (text && t.title === titleFromText(text)) {
      const named = aiTitle(text);
      if (named) t.title = named;
    }
    const others = [...state.tasks.values()].filter((x) => x.id !== t.id && x.status !== 'dropped');
    // an analysis holds no task (SPEC §«Команды CLI» `link`): never a parent, at most a related one
    const holders = others.filter((x) => x.kind !== 'analysis');
    const doing = holders.filter((x) => x.status === 'doing');
    const parent = (doing[doing.length - 1] ?? holders[holders.length - 1] ?? null)?.id ?? null;
    const related = others.filter((x) => x.id !== parent).slice(-1).map((x) => x.id);
    const words = t.title.toLowerCase();
    const tags = new Set(t.tags);
    if (/кэш|cache/.test(words)) tags.add('кэш');
    if (/api/.test(words)) tags.add('api');
    if (/ui|интерфейс|экран/.test(words)) tags.add('интерфейс');
    t.parent = parent;
    t.related = related;
    t.tags = [...tags];
    // the kind comes with the answer; a kind chosen by hand stays (`kind_manual`)
    if (!t.kind_manual) {
      if (ANALYSIS_TITLE_RE.test(t.title)) t.kind = 'analysis';
      else delete t.kind;
    }
    // closed analyses with a shared tag; like `mergeBuildsOn`: a first search keeps every earlier entry, a repeated one
    // replaces its own and keeps the hand-added
    const fresh = [...state.records.values()]
      .filter((r) => r.task !== t.id && r.status === 'accepted' && analysisFileOf(r.files) && r.tags.some((g) => tags.has(g)))
      .slice(-2)
      .map((r) => ({ decision: r.id, reason: 'тот же вопрос уже разобран → опираться на выбор' }));
    const kept = (t.builds_on ?? []).filter((b) => !t.linked || b.manual);
    const buildsOn = [...kept, ...fresh.filter((f) => !kept.some((b) => b.decision === f.decision))];
    if (buildsOn.length) t.builds_on = buildsOn;
    else delete t.builds_on;
    t.linked = true;
    t.updated = nowIso();
    // like `qed link`: reasons in the card header (link_reasons), «## Связи» = Russian text with titles (SPEC §«Карточка задачи»)
    t.link_reasons = Object.fromEntries([...(parent ? [[parent, 'та же область → продолжение']] : []), ...related.map((r) => [r, 'общие файлы → проверять вместе'])]);
    const ref = (id) => `${id} «${state.tasks.get(id)?.title ?? ''}»`;
    const lines = [parent && `- входит в ${ref(parent)} — ${t.link_reasons[parent]}`, ...related.map((r) => `- связана с ${ref(r)} — ${t.link_reasons[r]}`)].filter(Boolean).join('\n');
    t.body = t.body.replace(/## Связи\n[\s\S]*?(?=\n## )/, `## Связи\n${lines || '- связей нет'}\n`);
    sendTask(t);
    broadcast({ type: 'link-result', task: t.id, ok: true });
    toast('info', `${t.id}: связи расставлены`);
  }, 1500);
}

function nextTaskId() {
  let max = 0;
  for (const id of state.tasks.keys()) max = Math.max(max, Number(id.slice(2)) || 0);
  return `T-${String(max + 1).padStart(3, '0')}`;
}

function createTask(text, tags = [], noAi = false) {
  const id = nextTaskId();
  const firstLine = text.split('\n')[0].trim();
  const title = firstLine.length > 80 ? firstLine.slice(0, 77) + '…' : firstLine;
  const t = {
    id,
    title,
    status: 'backlog',
    created: nowIso(),
    updated: nowIso(),
    parent: null,
    depends_on: [],
    related: [],
    tags: [...tags],
    files: [],
    decisions: [],
    sessions: [],
    linked: false,
    merge: 'none',
    body: `## Задача\n${text.trim()}\n\n## Связи\n\n## Критерии готовности\n- [ ] \n\n## Заметки\n`,
    path: state.repo ? path.join(state.repo.root, '.qed', 'tasks', `${id}.md`) : '',
  };
  state.tasks.set(id, t);
  sendTask(t);
  if (!noAi) startLinking(t);
  return t;
}

// ---------- task actions (mini store) --------------------------------------------------
function patchTask(t, body) {
  const action = body.action;
  const msgs = [];
  const note = (s) => (t.body = t.body.replace(/## Заметки\n?/, `## Заметки\n- ${s}\n`));
  switch (action) {
    case 'start': {
      if (t.status !== 'backlog') return [409, { task: t, messages: [`${t.id}: переход ${t.status} → doing недопустим`] }];
      const open = t.depends_on.filter((d) => state.tasks.get(d)?.status !== 'done');
      if (open.length && !body.force) return [409, { task: t, messages: [`${t.id}: открыты зависимости ${open.join(', ')} — закрой их или запусти с force`] }];
      if (open.length) note(`старт с --force при открытых ${open.join(', ')}: ${body.reason ?? 'без причины'}`);
      t.status = 'doing';
      break;
    }
    case 'pause':
      if (t.status !== 'doing') return [409, { task: t, messages: [`${t.id}: пауза возможна только из doing`] }];
      t.status = 'backlog';
      break;
    case 'drop':
      if (t.status === 'dropped') return [409, { task: t, messages: [`${t.id}: уже отменена`] }];
      note(`отменена: ${body.reason ?? 'без причины'}`);
      t.status = 'dropped';
      break;
    case 'done': {
      // «Влить ветку»: a repeated `qed done` of a closed task merges the branch that did not merge (SPEC §«Параллельная работа»)
      if (t.status === 'done' && t.merge === 'pending') {
        t.merge = 'none';
        msgs.push(`${t.id} «${t.title}»: ветка влита`);
        break;
      }
      if (t.status !== 'doing') return [409, { task: t, messages: [`${t.id}: завершить можно только из doing`] }];
      const recs = [...state.records.values()].filter((r) => r.task === t.id);
      const ok = recs.filter((r) => r.status !== 'draft');
      if (!ok.length) {
        for (const r of recs) {
          msgs.push(`${r.id}: status draft — допиши запись или удали её`);
          if (!/##\s+Доказательства\s*\n\s*(?:<!--[\s\S]*?-->)?\s*\S/.test(r.body)) msgs.push(`${r.id}: раздел «Доказательства» пуст — нужна ≥1 строка test:/code:/doc:`);
        }
        if (!recs.length) msgs.push(`${t.id}: нет ни одной записи решения — выполни /done в сессии (qed draft → validate → done)`);
        msgs.push(`${t.id}: для статуса done нужна ≥1 запись со status ≠ draft`);
        if (msgs.length < 3) msgs.push(`${t.id}: класс записи не ниже детектированного (qed class → 1)`);
        return [409, { task: t, messages: msgs.slice(0, 4) }];
      }
      t.status = 'done';
      t.decisions = [...new Set([...t.decisions, ...ok.map((r) => r.id)])];
      t.files = [...new Set([...t.files, ...ok.flatMap((r) => r.files)])];
      msgs.push(`коммит ${t.id}: ${t.title} [${ok.map((r) => r.id).join(' ')}]`);
      break;
    }
    case 'retry-link':
      startLinking(t);
      break;
    case 'accept': {
      const rid = typeof body.record === 'string' ? body.record.trim() : '';
      if (!rid) return [400, { error: 'record обязателен для accept' }];
      const r = state.records.get(rid);
      if (!r) return [404, { error: `запись ${rid} не найдена` }];
      if (r.task !== t.id) return [409, { task: t, messages: [`${rid}: запись относится к ${r.task}, не к ${t.id}`] }];
      if (r.status === 'draft') return [409, { task: t, messages: [`${rid}: черновик принять нельзя — сначала допиши запись`] }];
      r.human_reviewed = true;
      broadcast({ type: 'record', record: recordSummary(r) });
      msgs.push(`${rid}: проверено человеком`);
      break;
    }
    case 'kind': {
      // `qed kind T-… <kind>`: chosen by hand, a later link search keeps it
      if (body.kind !== 'task' && body.kind !== 'analysis') return [400, { error: `вид задачи ${JSON.stringify(body.kind)} — нужен task или analysis` }];
      if (t.status !== 'backlog' && t.status !== 'doing') return [409, { task: t, messages: [`${t.id} «${t.title}»: вид меняют только у задачи в очереди или в работе`] }];
      if (body.kind === 'analysis') t.kind = 'analysis';
      else delete t.kind;
      t.kind_manual = true;
      msgs.push(`${t.id} «${t.title}»: вид — ${body.kind === 'analysis' ? 'анализ' : 'реализация'}`);
      break;
    }
    case 'undefer': {
      // `qed defer T-… --off` (T-202): the start time goes, the card stays in the queue
      delete t.start_at;
      msgs.push(`${t.id} «${t.title}»: запуск по времени убран — задача в очереди как обычная`);
      break;
    }
    case 'unuse': {
      // `qed unuse T-… D-…`
      const rid = typeof body.record === 'string' ? body.record.trim() : '';
      if (!rid) return [400, { error: 'record обязателен для unuse' }];
      const list = t.builds_on ?? [];
      if (!list.some((b) => b.decision === rid)) return [409, { task: t, messages: [`${t.id} «${t.title}» не опирается на ${rid} — убирать нечего`] }];
      const left = list.filter((b) => b.decision !== rid);
      if (left.length) t.builds_on = left;
      else delete t.builds_on;
      msgs.push(`${t.id} «${t.title}» больше не опирается на ${rid}`);
      break;
    }
    case 'edit': {
      // `qed edit T-… --no-ai` behind PATCH (src/server/app.ts `editTask`): a malformed text → 400, a refusal by the
      // rules → 409 — the words of the server (`requestText`) and of the CLI (src/context/edit.ts)
      const text = typeof body.text === 'string' ? body.text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim() : '';
      if (!text) return [400, { error: 'текст задачи пустой' }];
      if (text.length > TASK_TEXT_MAX) return [400, { error: 'текст задачи длиннее 10 000 символов' }];
      if (text.includes('\0')) return [400, { error: 'в тексте задачи нулевой символ — убери его' }];
      // `base` — the text the editor started from (`qed edit --base-sha`); absent or null — no check
      if (body.base !== undefined && body.base !== null && typeof body.base !== 'string') return [400, { error: 'исходный текст правки (поле base) — не строка' }];
      const ref = `${t.id} «${t.title}»`;
      if (state.linking.has(t.id)) return [409, { task: t, messages: [`${ref}: связи ещё ищутся — изменить текст можно, когда поиск закончится`] }];
      if (t.status !== 'backlog') {
        const where = `${ref} ${STATUS_WORDS[t.status] ?? t.status} — текст меняют, только пока задача в очереди`;
        return [409, { task: t, messages: [t.status === 'doing' ? `${where} → дополни описание в её сессии (qed describe ${t.id} --append)` : where] }];
      }
      const plain = (s) => s.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
      if (typeof body.base === 'string' && plain(body.base) !== plain(taskTextOf(t.body))) return [409, { task: t, messages: [`${ref}: текст задачи изменили, пока его правили → открой правку заново`] }];
      const problems = textProblems(text);
      if (problems.length) return [409, { task: t, messages: problems }];
      if (taskTextOf(t.body) === text) return [409, { task: t, messages: [`${ref}: текст не изменился — сохранять нечего`] }];
      // `editedCard`: the title from the first line; a card a search linked loses what that search found — links, tags,
      // reasons, contradictions, its own `builds_on` entries, a kind it gave — and is `linked: false` again; a person's
      // choices stay (`builds_on` added by hand, a kind chosen by hand); a card no search linked keeps its links
      t.title = titleFromText(text);
      t.body = withTaskText(t.body, text);
      if (t.linked) {
        const manual = (t.builds_on ?? []).filter((b) => b.manual);
        t.body = withSection(t.body, 'Связи', manual.length ? manual.map((b) => `- опирается на ${b.decision}${b.reason ? ` — ${b.reason}` : ''}`).join('\n') : '- связей нет');
        t.parent = null;
        t.depends_on = [];
        t.related = [];
        t.tags = [];
        delete t.link_reasons;
        delete t.link_conflicts;
        if (manual.length) t.builds_on = manual;
        else delete t.builds_on;
        if (!t.kind_manual) delete t.kind;
        t.linked = false;
      }
      t.updated = nowIso();
      sendTask(t);
      // like the server: the link search starts before the answer, and every board sees «ищу связи…» (the state)
      startLinking(t);
      broadcast({ type: 'state', state: appState() });
      return [200, { task: t, messages: [`${t.id} «${t.title}»: текст изменён`] }];
    }
    default:
      return [400, { error: `неизвестное действие ${action}` }];
  }
  t.updated = nowIso();
  sendTask(t);
  return [200, { task: t, messages: msgs }];
}

// ---------- synthetic data (--tasks N) -------------------------------------------------------
function generateTasks(n) {
  const rnd = mulberry32(SEED);
  // kinds and `builds_on` draw from their own sequence, so they do not shift the other draws of a seed (the board still
  // differs from the one before analyses: the demo tasks T-004…T-006 join the pool of parents)
  const rk = mulberry32(SEED + 101);
  const analysisRecs = [...state.records.values()].filter((r) => r.status === 'accepted' && analysisFileOf(r.files)).map((r) => r.id);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  // an analysis holds no task (SPEC §«Команды CLI» `link`): a parent or dependency drawn on one is dropped (the draw stays in sequence)
  const holds = (x) => (x && state.tasks.get(x)?.kind !== 'analysis' ? x : null);
  const TAGS = ['cache', 'api', 'ui', 'storage', 'auth', 'perf', 'infra', 'tests', 'docs', 'webhook'];
  const VERBS = ['Кэш', 'Индекс', 'Миграция', 'Рефакторинг', 'Логирование', 'Валидация', 'Экспорт', 'Импорт', 'Метрики', 'Ретраи'];
  const OBJS = ['ответов API', 'сессий', 'записей решений', 'обработчиков Claude Code', 'рабочих копий', 'настроек', 'графа задач', 'терминала', 'поиска', 'уведомлений'];
  const ids = [...state.tasks.keys()];
  for (let i = 0; i < n; i++) {
    const id = nextTaskId();
    const r = rnd();
    const status = r < 0.5 ? 'backlog' : r < 0.72 ? 'doing' : r < 0.95 ? 'done' : 'dropped';
    let title = `${pick(VERBS)} ${pick(OBJS)}`;
    if (rnd() < 0.08) title = `${title} — очень длинный заголовок, который не помещается в одну строку карточки и должен аккуратно обрезаться многоточием без переполнения колонки доски`;
    const parent = holds(ids.length && rnd() < 0.7 ? pick(ids) : null);
    const dep = holds(ids.length && rnd() < 0.25 ? pick(ids) : null);
    const depends_on = dep ? [dep] : [];
    const related = ids.length && rnd() < 0.3 ? [pick(ids)] : [];
    const tags = [...new Set([pick(TAGS), rnd() < 0.5 ? pick(TAGS) : null].filter(Boolean))];
    const day = 1 + Math.floor(rnd() * 20);
    const t = {
      id,
      title,
      status,
      created: `2026-10-${pad(day)}T10:00:00+03:00`,
      updated: `2026-10-${pad(day)}T${pad(10 + Math.floor(rnd() * 9))}:${pad(Math.floor(rnd() * 60))}:00+03:00`,
      parent,
      depends_on,
      related,
      tags,
      files: [],
      decisions: [],
      sessions: [],
      linked: rnd() > 0.1,
      merge: status === 'doing' && rnd() < 0.1 ? 'pending' : 'none',
      ...(parent ? { link_reasons: { [parent]: 'сгенерировано → для плотности доски' } } : {}),
      body: `## Задача\n${title}: сгенерированная задача №${i + 1} для проверки плотности доски.\n\n## Связи\n${parent ? `- входит в ${parent} — сгенерировано → для плотности доски` : '- связей нет'}\n\n## Критерии готовности\n- [ ] критерий один\n- [x] критерий два\n\n## Заметки\n`,
      path: '',
    };
    const analysis = rk() < 0.15;
    if (analysis) t.kind = 'analysis';
    if (analysisRecs.length && rk() < 0.25) t.builds_on = [{ decision: analysisRecs[Math.floor(rk() * analysisRecs.length)], reason: 'сгенерировано → опирается на разбор' }];
    state.tasks.set(id, t);
    ids.push(id);
    const nrec = status === 'done' ? 1 + Math.floor(rnd() * 3) : status === 'doing' && rnd() < 0.5 ? 1 : 0;
    for (let k = 0; k < nrec; k++) {
      const rid = `D-2026-10-${pad(day)}-${id.replace('-', '')}${k ? `-${k + 1}` : ''}`;
      const cls = Math.floor(rnd() * 3);
      const rec = {
        id: rid,
        task: id,
        date: `2026-10-${pad(day)}`,
        title: `${pick(['JSON-файл', 'Map с TTL', 'Один процесс', 'Очередь в памяти', 'Ленивая загрузка'])} вместо ${pick(['SQLite', 'Redis', 'воркера', 'второго сервиса'])}`,
        class: cls,
        status: status === 'done' ? pick(['accepted', 'accepted', 'provisional', 'superseded']) : 'draft',
        supersedes: [],
        files: [pick(['src/cache.ts', 'src/server/pty.ts', 'src/shared/store.ts'])],
        tags,
        reusable: rnd() < 0.2,
        revisit_when: cls ? 'появится второй процесс' : '',
        model: 'claude-fable-5-1',
        confidence: pick(['low', 'medium', 'high']),
        human_reviewed: rnd() < 0.3,
        body: `## Проблема\nСгенерированная проблема для ${id}.\n\n## Альтернативы\n### Вариант А\nотвергнута: дорого.\nопровергло бы: дешёвый вариант.\n\n### Вариант Б\nотвергнута: сложно.\nопровергло бы: простая реализация.\n\n## Решение\nВыбрали простой вариант, потому что он обратим и проверяется тестом.\n\n## Что опровергнет решение\nЗамер, где промахи выше 80 %.\n\n## Доказательства\ntest: npm test → exit 0 · 7 passed\ncode: src/cache.ts:12@HEAD\n\n## Не проверено\nПоведение при больших ответах.\n`,
        path: '',
      };
      // an analysis keeps its write-up among the record's files (that is what marks an analysis record)
      if (analysis) rec.files = [`.qed/analysis/${id}.md`];
      state.records.set(rid, rec);
      if (rec.status !== 'draft') t.decisions.push(rid);
      if (analysis && rec.status === 'accepted') analysisRecs.push(rid);
    }
    if (status === 'doing' && rnd() < 0.6) {
      const sid = randomUUID();
      const st = pick(['running', 'waiting', 'background', 'needs_input', 'crashed', 'ended', 'waiting']);
      const sess = {
        info: {
          session_id: sid,
          task: id,
          state: st,
          started: t.updated,
          updated: t.updated,
          cwd: state.repo.root,
          pid: 20000 + i,
          cols: 120,
          rows: 30,
          worktree: rnd() < 0.5,
          last_message: pick([
            'Тесты зелёные, жду тебя: запускать qed done?',
            '\x1b[32m✓\x1b[0m 12 passed\n\x1b[2mжду подтверждения\x1b[0m на правку package.json',
            'Нужно разрешение на Bash: rm -rf dist',
            'Готово. Осталось: обновить README и прогнать e2e. Очень длинное сообщение, которое должно обрезаться в одну строку на карточке и не ломать раскладку колонки даже при 300 символах текста подряд без переносов, потому что CSS text-overflow так работает',
          ]),
          ...(st === 'crashed' ? { ended: t.updated, end_reason: 'exit 137', exit_code: 137 } : {}),
          ...(st === 'ended' ? { ended: t.updated, end_reason: 'exit', exit_code: 0 } : {}),
        },
        project: current(),
        chunks: [],
        size: 0,
        attached: new Set(),
        timers: new Set(),
        line: '',
      };
      state.sessions.set(sid, sess);
      t.sessions.push(sid);
      termWrite(sess, enc(`\x1b[2m(восстановленный буфер сессии ${sid.slice(0, 8)}; состояние ${st})\x1b[0m\r\n`));
      if (st === 'crashed') termWrite(sess, enc('\x1b[31mFATAL: out of memory\x1b[0m\r\n'));
      else termWrite(sess, enc(PROMPT));
    }
  }
}

// ---------- other models: Codex and Antigravity (T-072, SPEC §«Интерфейс» «Другие модели») --------------------------------
const HELPER_IDS = ['codex', 'antigravity'];
const HELPER_NAME = { codex: 'Codex', antigravity: 'Antigravity' };
const HELPER_USABLE = ['ready', 'api-key'];
const HELPER_VERSION = { codex: '0.154.0', antigravity: '1.4.7' };
const HELPER_ACCOUNT = 'helper@example.com';
/** what `agy models` lists (the first — the strongest, the one the second opinion runs while none is chosen) */
const AG_MODELS = ['gemini-3.8-flash-high', 'gemini-3.1-pro-high', 'claude-opus-4-6-thinking', 'gpt-5.6-sol'];
const HELPER_NO_LOGIN = { codex: 'вход не найден → войди и нажми «Проверить снова»', antigravity: 'agy не вошёл в аккаунт Google' };
const HELPER_INSTALL = { codex: 'поставь Codex CLI: npm install -g @openai/codex', antigravity: 'поставь Antigravity CLI — команда agy должна запускаться в терминале' };
const LOGIN_MS = 15 * 60_000;

let helperScenario = HELPERS_AT_START;
/** HelperInfo of src/shared/api.ts, HELPER_IDS order — the settings of the server, one for every project */
let helpers = [];
/** per helper: the login check's answer in this scenario («Подключить», «Проверить снова») and its pending timers */
const helperRun = { codex: { connect: null, login: null }, antigravity: { connect: null, login: null } };

const helperOf = (id) => helpers.find((h) => h.id === id);
const usableHelper = (h) => h.enabled && HELPER_USABLE.includes(h.state);

/** What a login check finds in the scenario: a login (ready), none, an API key (Codex), a refusal by country (agy). */
function checkedState(id) {
  if (helperScenario === 'nologin' || (helperScenario === 'login' && id === 'codex')) return 'no-login';
  if (helperScenario === 'apikey') return id === 'codex' ? 'api-key' : 'blocked';
  return 'ready';
}

/** A helper after a check that found `st`: its plan, account, models (agy) or the problem line. */
function checkedHelper(h, st) {
  const out = { id: h.id, state: st, enabled: true, version: HELPER_VERSION[h.id], plan: '', account: '', checked_at: nowIso() };
  if (h.id === 'antigravity') out.model = h.model ?? null;
  if (st === 'ready') {
    out.plan = h.id === 'codex' ? 'plus' : 'standard-tier';
    out.account = HELPER_ACCOUNT;
    if (h.id === 'antigravity') out.models = [...AG_MODELS];
  } else if (st === 'api-key') out.account = '';
  else if (st === 'no-login') out.problem = HELPER_NO_LOGIN[h.id];
  else if (st === 'blocked') out.problem = 'Google ответил UNSUPPORTED_LOCATION';
  return out;
}

function helperScenarioList(name) {
  const missing = (id) => ({ id, state: 'missing', enabled: false, version: '', plan: '', account: '', checked_at: null, ...(id === 'antigravity' ? { model: null } : {}) });
  const off = (id) => ({ id, state: 'off', enabled: false, version: HELPER_VERSION[id], plan: '', account: '', checked_at: null, ...(id === 'antigravity' ? { model: null } : {}) });
  const as = (id, st, extra = {}) => ({ ...checkedHelper({ id, model: null }, st), ...extra });
  switch (name) {
    case 'off':
      return [off('codex'), off('antigravity')];
    case 'codex':
      return [as('codex', 'ready'), off('antigravity')];
    case 'both':
    case 'high':
      return [as('codex', 'ready'), as('antigravity', 'ready')];
    case 'nologin':
      return [as('codex', 'no-login'), as('antigravity', 'no-login')];
    case 'apikey':
      return [as('codex', 'api-key'), as('antigravity', 'blocked')];
    case 'checking':
      return [as('codex', 'checking', { checked_at: null }), as('antigravity', 'checking', { checked_at: null })];
    case 'failed':
      return [as('codex', 'failed', { problem: 'codex не ответил за 10 с → проверь, что он запускается в терминале' }), as('antigravity', 'ready')];
    case 'login':
      return [as('codex', 'no-login', { login: { url: 'https://auth.openai.com/codex/device', code: 'K7QF-2M9D', expires_at: new Date(Date.now() + LOGIN_MS).toISOString() } }), off('antigravity')];
    default:
      return [missing('codex'), missing('antigravity')];
  }
}

function clearHelperTimers(id) {
  for (const k of ['connect', 'login']) {
    if (helperRun[id][k]) clearTimeout(helperRun[id][k]);
    helperRun[id][k] = null;
  }
}

function setHelperScenario(name) {
  for (const id of HELPER_IDS) clearHelperTimers(id);
  helperScenario = name;
  helpers = helperScenarioList(name);
}
setHelperScenario(HELPERS_AT_START);

/** The limits of the connected models as the server reads them (times relative to now, as `mockLimits`). */
function helperLimitsResponse() {
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const min = 60_000;
  const h = 60 * min;
  const d = 24 * h;
  const high = helperScenario === 'high';
  const win = (kind, group, used, resetsIn) => ({ kind, group, used, resets_at: resetsIn == null ? null : iso(now + resetsIn) });
  const out = [];
  for (const x of helpers) {
    if (!usableHelper(x)) continue;
    if (x.id === 'codex') {
      if (x.state === 'api-key') out.push({ id: 'codex', windows: [], fetched_at: null, problem: 'api-key' });
      else out.push({ id: 'codex', windows: [win('five_hour', '', high ? 82 : 55, 2 * h + 10 * min), win('seven_day', '', high ? 64 : 9, 4 * d + 3 * h)], fetched_at: iso(now - 20_000) });
    } else {
      const windows = [win('five_hour', 'Gemini', high ? 20 : 12, 3 * h + 40 * min), win('five_hour', 'Claude и GPT', high ? 93 : 34, h + 5 * min), win('seven_day', 'Claude и GPT', high ? 71 : 41, 5 * d)];
      out.push(high ? { id: 'antigravity', windows, fetched_at: iso(now - 47 * min), problem: 'stale-login' } : { id: 'antigravity', windows, fetched_at: iso(now - 20_000) });
    }
  }
  return { helpers: out };
}

/** Every board learns the helpers and their limits (as the real server does after a change). */
function sendHelpers() {
  if (OLD_SERVER) return;
  broadcast({ type: 'helpers', helpers: helpers.map((x) => ({ ...x })) });
  broadcast({ type: 'helper-limits', limits: helperLimitsResponse() });
}

function replaceHelper(next) {
  helpers = helpers.map((x) => (x.id === next.id ? next : x));
  return next;
}

/** «Подключить» / «Проверить снова»: enabled, `checking` now, the check's answer 1.2 s later. */
function connectHelper(h) {
  clearHelperTimers(h.id);
  const { problem: _p, login: _l, ...rest } = h;
  const now = replaceHelper({ ...rest, enabled: true, state: 'checking' });
  sendHelpers();
  helperRun[h.id].connect = setTimeout(() => {
    helperRun[h.id].connect = null;
    const cur = helperOf(h.id);
    if (!cur || !cur.enabled) return;
    replaceHelper(checkedHelper(cur, checkedState(h.id)));
    log(`helper ${h.id}: ${helperOf(h.id).state}`);
    sendHelpers();
  }, 1200);
  return now;
}

// ---------- the voice input of the chat (T-105): the shape of src/server/voice/routes.ts ----------

// ---------- model providers (T-134): GET/POST /api/providers and the routes of one provider ------------------------------
/** a server before the providers: every /api/providers* → 404, and a profile takes no provider */
const PROVIDERS_OFF = OLD_SERVER || PROVIDERS_MODE === 'old';
/** `ProvidersResponse.proxy`: the proxy of the voice input in one line, no password; null — none set */
const PROVIDER_PROXY = arg('--provider-proxy', '') === 'none' ? null : 'HTTP 192.0.2.17:8080, с логином';
/** src/shared/api.ts THINK_LEVELS, MODEL_FIELDS, PRICE_CURRENCIES and the limits; labels.ts THINK_LEVEL_LABEL, PROVIDER_FORMAT_LABEL */
const THINK_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const THINK_WORDS = { off: 'без размышлений', minimal: 'минимальная', low: 'низкая', medium: 'средняя', high: 'высокая', xhigh: 'очень высокая', max: 'максимальная' };
const MODEL_FIELDS = ['name', 'context', 'output', 'price', 'levels', 'default_level'];
const PRICE_CURRENCIES = ['USD', 'RUB', 'CNY'];
const FORMAT_WORDS = { anthropic: 'формат Anthropic', 'openai-chat': 'формат OpenAI Chat', 'openai-responses': 'формат OpenAI Responses' };
const PROVIDER_EXTRA_MAX = 8000;
const PROVIDERS_MAX = 20;
const PROVIDER_MODELS_MAX = 50;
const PROVIDER_NAME_MAX = 60;

const agoIso = (min) => nowIso(new Date(Date.now() - min * 60_000));
const pprice = (input, output, cache_read = null, cache_write = null) => ({ input, output, cache_read, cache_write });
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => JSON.parse(JSON.stringify(v));
const plural3 = (n, [one, few, many]) => {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b === 1) return one;
  if (b >= 2 && b <= 4) return few;
  return many;
};
const randomProviderId = () => Array.from({ length: 8 }, () => 'abcdefghijklmnopqrstuvwxyz0123456789'[randomInt(36)]).join('');
const hostOf = (base) => {
  try {
    return new URL(base).hostname.replace(/^(www|api)\./, '');
  } catch {
    return base;
  }
};

/**
 * A model of a provider as the real server keeps it; `found` — what the levels found (the list, models.dev, the
 * documentation), hidden from the answers: «вернуть автоматическое» (`reset`) takes a field back from it.
 */
function pmodel(id, name, context, output, price, levels, default_level, src, extra = {}) {
  const sources = typeof src === 'string' ? Object.fromEntries(MODEL_FIELDS.map((f) => [f, src])) : { ...src };
  return {
    id,
    name,
    context,
    output,
    price,
    levels,
    default_level,
    sources,
    edited: [],
    ...extra,
    found: { name, context, output, price: { ...price }, levels: [...levels], default_level, sources: { ...sources } },
  };
}

function mkProvider(o) {
  return {
    id: o.id,
    name: o.name,
    base_url: o.base_url,
    service: o.service ?? null,
    format: o.format ?? 'anthropic',
    key_hint: o.key_hint ?? null,
    ...(o.keys ? { keys: o.keys } : {}),
    ...(o.pool ? { pool: o.pool } : {}),
    currency: o.currency ?? 'USD',
    proxy: o.proxy ?? false,
    sticky: o.sticky ?? false,
    strict: o.strict ?? false,
    body: o.body ?? {},
    headers: o.headers ?? {},
    models: o.models ?? [],
    missing: o.missing ?? [],
    notes: o.notes ?? [],
    checked_at: o.checked_at ?? null,
    ...(o.error ? { error: o.error } : {}),
  };
}

/** T-417: mock in-memory runtime snapshots for token pool testing in browser & showcase. */
const mockPoolRuntime = new Map();
function ensureMockRuntime(pv) {
  let rt = mockPoolRuntime.get(pv.id);
  const metas = pv.keys ?? (pv.key_hint ? [{ id: 'default', label: 'Основной', hint: pv.key_hint, enabled: true, added_at: pv.checked_at ?? nowIso(), legacy: true }] : []);
  if (!rt) {
    rt = {
      provider: pv.id,
      active_key: metas.find((k) => k.enabled)?.id ?? null,
      keys: metas.map((k, i) => ({
        id: k.id,
        status: !k.enabled ? 'disabled' : i === 0 ? 'active' : 'ready',
        cooldown_until: null,
        last_error: null,
        last_error_status: null,
        last_used_at: null,
        requests: 0,
        errors: 0,
        in_flight: 0,
      })),
      events: [],
    };
    mockPoolRuntime.set(pv.id, rt);
  }
  const byId = new Map(rt.keys.map((x) => [x.id, x]));
  const mode = pv.pool?.mode ?? 'failover';
  const active = mode === 'failover' ? (metas.find((k) => k.id === rt.active_key && k.enabled)?.id ?? metas.find((k) => k.enabled)?.id ?? null) : null;
  rt.active_key = active;
  rt.keys = metas.map((k) => {
    const prev = byId.get(k.id);
    if (!k.enabled) return { ...(prev ?? { cooldown_until: null, last_error: null, last_error_status: null, last_used_at: null, requests: 0, errors: 0, in_flight: 0 }), id: k.id, status: 'disabled' };
    if (prev && (prev.status === 'cooldown' || prev.status === 'exhausted' || prev.status === 'invalid')) return prev;
    return { ...(prev ?? { cooldown_until: null, last_error: null, last_error_status: null, last_used_at: null, requests: 0, errors: 0, in_flight: 0 }), id: k.id, status: k.id === active ? 'active' : 'ready' };
  });
  return clone(rt);
}

/** `--providers some`: OpenRouter, DeepSeek, Mistral (format OpenAI Chat), ProxyAPI (prices and levels missing) */
const providers =
  PROVIDERS_MODE !== 'some'
    ? []
    : (() => {
        const qwen = pmodel('qwen/qwen3.6-coder', 'Qwen3.6 Coder', 262144, 65536, pprice(0.25, 1.0), ['off', 'high'], 'off', 'list', {
          check: { at: agoIso(118), ok: true, levels: [{ level: 'off', ok: true }, { level: 'high', ok: true }], cache: { read: 0, total: 8800 } },
        });
        // set by hand: the service's list had the prices of another vendor
        qwen.price = pprice(0.22, 0.95, 0.022);
        qwen.sources.price = 'manual';
        qwen.edited = ['price'];
        return [
          mkProvider({
            id: 'or7k2m9q',
            name: 'OpenRouter',
            base_url: 'https://openrouter.ai/api',
            service: 'openrouter',
            key_hint: 'sk-or-v1-…a1b2',
            keys: [
              { id: 'k1a1b2', label: 'Основной', hint: 'sk-or-v1-…a1b2', enabled: true, added_at: agoIso(300), legacy: true },
              { id: 'k2c3d4', label: 'Рабочий', hint: 'sk-or-v1-…c3d4', enabled: true, added_at: agoIso(240) },
              { id: 'k3e5f6', label: 'Резерв', hint: 'sk-or-v1-…e5f6', enabled: true, added_at: agoIso(180) },
              { id: 'k4g7h8', label: 'Запасной', hint: 'sk-or-v1-…g7h8', enabled: false, added_at: agoIso(90) },
            ],
            pool: { mode: 'failover', return_to_primary: false, fallback_on_error: true },
            sticky: true,
            body: { provider: { order: ['wafer'], allow_fallbacks: false } },
            notes: ['скидка за кэш — только у поставщиков, которые его держат', 'бесплатные модели (:free) отвечают медленнее'],
            checked_at: agoIso(120),
            models: [
              pmodel(
                'deepseek/deepseek-v4.1-flash-1017',
                'DeepSeek V4.1 Flash',
                1048576,
                393216,
                pprice(0.15, 0.6, 0.003),
                ['off', 'low', 'high', 'max'],
                'high',
                { name: 'list', context: 'list', output: 'list', price: 'list', levels: 'models.dev', default_level: 'service' },
                {
                  check: {
                    at: agoIso(120),
                    ok: true,
                    levels: [
                      { level: 'off', ok: true },
                      { level: 'low', ok: true },
                      { level: 'max', ok: true },
                    ],
                    cache: { read: 9850, total: 9920 },
                  },
                },
              ),
              qwen,
              pmodel('moonshotai/kimi-k2.5', 'Kimi K2.5', 262144, 32768, pprice(0.6, 2.5, 0.15), ['low', 'medium', 'high'], 'medium', {
                name: 'list',
                context: 'list',
                output: 'list',
                price: 'list',
                levels: 'docs',
                default_level: 'docs',
              }),
              pmodel('z-ai/glm-5', 'GLM-5', 204800, 131072, pprice(0.5, 1.9), [], null, 'list', {
                check: { at: agoIso(117), ok: false, error: 'сервис ответил 400: поле thinking не принято → включи «Строгий режим»', levels: [] },
              }),
            ],
          }),
          mkProvider({
            id: 'ds3n8x1v',
            name: 'DeepSeek',
            base_url: 'https://api.deepseek.com/anthropic',
            service: 'deepseek',
            key_hint: 'sk-…9f3e',
            currency: 'CNY',
            notes: ['кэш — сам, на 24 часа; скидка 90 %'],
            checked_at: agoIso(24 * 60),
            error: 'последняя проверка: сервис не ответил за 30 с → проверь сеть или повтори позже',
            models: [
              pmodel('deepseek-v4-flash', 'DeepSeek V4 Flash', 1048576, 393216, pprice(1, 4, 0.1), ['off', 'high', 'max'], 'high', 'service', {
                check: {
                  at: agoIso(24 * 60),
                  ok: true,
                  levels: [
                    { level: 'off', ok: true },
                    { level: 'high', ok: true },
                    { level: 'max', ok: true },
                  ],
                  cache: { read: 12000, total: 12100 },
                },
              }),
              pmodel('deepseek-v4-pro', 'DeepSeek V4 Pro', 1048576, 393216, pprice(4, 16, 0.4), ['off', 'high', 'max'], 'max', 'service'),
            ],
          }),
          mkProvider({
            id: 'ms5b2c7d',
            name: 'Mistral',
            base_url: 'https://api.mistral.ai/v1',
            service: 'mistral',
            format: 'openai-chat',
            key_hint: 'mst-…77c1',
            notes: ['адреса формата Anthropic у сервиса нет'],
            checked_at: agoIso(180),
            models: [pmodel('mistral-large-3', 'Mistral Large 3', 131072, 32768, pprice(2, 6), [], null, 'service')],
          }),
          mkProvider({
            id: 'og9x4m2p',
            name: 'OpenCode Go',
            base_url: 'https://opencode.ai/inference/go/anthropic',
            service: 'opencode-go',
            format: 'anthropic',
            key_hint: 'oc_sk_…1001',
            keys: Array.from({ length: 12 }, (_, idx) => ({
              id: `go${String(idx + 1).padStart(2, '0')}`,
              label: `Аккаунт ${idx + 1}`,
              hint: `oc_sk_…${String(1001 + idx)}`,
              enabled: idx !== 11,
              added_at: agoIso(500 - idx * 20),
            })),
            pool: { mode: 'session', return_to_primary: false, fallback_on_error: true },
            sticky: true,
            notes: ['обязательная метка сессии x-opencode-session ставится автоматически'],
            checked_at: agoIso(15),
            models: [
              pmodel('deepseek-v4.1-flash', 'DeepSeek V4.1 Flash', 1048576, 131072, pprice(0, 0), ['off', 'high'], 'high', 'service'),
              pmodel('glm-5', 'GLM-5', 204800, 131072, pprice(0, 0), ['off', 'high'], 'high', 'service'),
            ],
          }),
          mkProvider({
            id: 'px4h6j2k',
            name: 'ProxyAPI',
            base_url: 'https://api.proxyapi.ru/anthropic',
            key_hint: 'sk-…41de',
            currency: 'RUB',
            missing: ['цены', 'уровни размышлений'],
            checked_at: agoIso(10),
            models: [pmodel('claude-sonnet-5-5', 'claude-sonnet-5-5', 200000, null, pprice(null, null), [], null, { name: 'list', context: 'list' })],
          }),
        ];
      })();

/** OpenRouter's own four, as its list gives them (Kimi's levels came from the documentation, not from the list) */
const OR_OWN = [
  { id: 'deepseek/deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash', context: 1048576, output: 393216, price: pprice(0.15, 0.6, 0.003), levels: ['off', 'low', 'high', 'max'] },
  { id: 'qwen/qwen3.6-coder', name: 'Qwen3.6 Coder', context: 262144, output: 65536, price: pprice(0.25, 1.0), levels: ['off', 'high'] },
  { id: 'moonshotai/kimi-k2.5', name: 'Kimi K2.5', context: 262144, output: 32768, price: pprice(0.6, 2.5, 0.15), levels: [] },
  { id: 'z-ai/glm-5', name: 'GLM-5', context: 204800, output: 131072, price: pprice(0.5, 1.9), levels: [] },
];
const OR_FAMILIES = [
  ['deepseek', 'DeepSeek', ['deepseek-v4-flash', 'deepseek-v4-pro', 'deepseek-v3.2', 'deepseek-r2', 'deepseek-prover-v3']],
  ['qwen', 'Qwen', ['qwen3.6-max', 'qwen3.6-plus', 'qwen3.5-235b-a22b', 'qwen3.5-32b', 'qwen3-vl-72b']],
  ['moonshotai', 'MoonshotAI', ['kimi-k2', 'kimi-k2-thinking', 'kimi-dev-72b', 'kimi-vl']],
  ['z-ai', 'Z.AI', ['glm-5-air', 'glm-4.7', 'glm-4.6v', 'glm-z1']],
  ['openai', 'OpenAI', ['gpt-5.5', 'gpt-5.5-mini', 'gpt-5.1-codex', 'o5-mini', 'gpt-oss-120b']],
  ['google', 'Google', ['gemini-3.8-flash', 'gemini-3.1-pro', 'gemma-4-27b', 'gemini-3.5-flash-lite']],
  ['anthropic', 'Anthropic', ['claude-opus-5.5', 'claude-sonnet-5.5', 'claude-haiku-5.5', 'claude-opus-4.8']],
  ['x-ai', 'xAI', ['grok-5', 'grok-5-mini', 'grok-code-fast-2', 'grok-4.5']],
  ['mistralai', 'Mistral', ['mistral-large-3', 'mistral-medium-3.2', 'devstral-2', 'codestral-2', 'ministral-14b']],
  ['meta-llama', 'Meta', ['llama-5-maverick', 'llama-5-scout', 'llama-4.1-70b', 'llama-guard-5']],
  ['minimax', 'MiniMax', ['minimax-m3', 'minimax-m2.5', 'minimax-text-02']],
  ['nousresearch', 'Nous', ['hermes-5-405b', 'hermes-5-70b', 'deephermes-3']],
  ['cohere', 'Cohere', ['command-a-2', 'command-r7b']],
  ['microsoft', 'Microsoft', ['phi-5', 'phi-5-mini', 'mai-ds-r2']],
  ['amazon', 'Amazon', ['nova-2-pro', 'nova-2-lite']],
];
const OR_VARIANTS = [
  ['', ''],
  ['-preview', ' Preview'],
  ['-20260915', ' 2026-09-15'],
  ['-20260701', ' 2026-07-01'],
  ['-thinking', ' Thinking'],
];
function hash32(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}
const prettyWord = (w) => (/^(gpt|glm|vl|ds|mai|oss|o\d|r\d|z\d|k\d)$/.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1));
/** a model of OpenRouter's list: the window, the output, the prices and the levels made up from its id, the same each run */
function genModel(id, name) {
  const h = hash32(id);
  const free = id.endsWith(':free');
  const think = /thinking|r2|o5|z1/.test(id);
  const input = [0.05, 0.1, 0.15, 0.3, 0.6, 1.25, 3, 5][(h >>> 5) % 8];
  return {
    id,
    name,
    context: [131072, 200000, 262144, 1048576][h % 4],
    output: [32768, 65536, 131072][(h >>> 3) % 3],
    price: free ? pprice(0, 0) : pprice(input, +(input * 4).toFixed(3), (h >>> 9) % 3 ? +(input / 10).toFixed(4) : null),
    levels: think ? ['low', 'medium', 'high'] : [[], ['off', 'high'], ['low', 'medium', 'high'], ['off', 'low', 'medium', 'high', 'xhigh']][(h >>> 11) % 4],
  };
}
let orCatalog = null;
/** ~320 models: the four added, every family in five versions, every second family also `:free` */
function openRouterCatalog() {
  if (orCatalog) return orCatalog;
  const out = OR_OWN.map(clone);
  const seen = new Set(out.map((m) => m.id));
  OR_FAMILIES.forEach(([vendor, vendorName, families]) => {
    families.forEach((fam, fi) => {
      const pretty = fam.split('-').map(prettyWord).join(' ');
      const variants = fi % 2 ? [...OR_VARIANTS, [':free', ' (free)']] : OR_VARIANTS;
      for (const [suffix, word] of variants) {
        const id = `${vendor}/${fam}${suffix}`;
        if (seen.has(id)) continue;
        seen.add(id);
        out.push(genModel(id, `${vendorName}: ${pretty}${word}`));
      }
    });
  });
  orCatalog = out;
  return out;
}
const OTHER_CATALOGS = {
  ds3n8x1v: [
    { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', context: 1048576, output: 393216, price: pprice(1, 4, 0.1), levels: ['off', 'high', 'max'] },
    { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', context: 1048576, output: 393216, price: pprice(4, 16, 0.4), levels: ['off', 'high', 'max'] },
    { id: 'deepseek-v4-lite', name: 'DeepSeek V4 Lite', context: 262144, output: 65536, price: pprice(0.5, 2, 0.05), levels: ['off', 'high'] },
  ],
  ms5b2c7d: [
    { id: 'mistral-large-3', name: 'Mistral Large 3', context: 131072, output: 32768, price: pprice(2, 6), levels: [] },
    { id: 'mistral-medium-3.2', name: 'Mistral Medium 3.2', context: 131072, output: 32768, price: pprice(0.4, 2), levels: [] },
    { id: 'devstral-2', name: 'Devstral 2', context: 262144, output: 65536, price: pprice(0.4, 2), levels: [] },
    { id: 'codestral-2', name: 'Codestral 2', context: 262144, output: 32768, price: pprice(0.3, 0.9), levels: [] },
  ],
  px4h6j2k: ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5', 'claude-opus-4-8', 'claude-sonnet-4-6', 'claude-fable-5-1'].map((id) => ({
    id,
    name: id,
    context: 200000,
    output: null,
    price: pprice(null, null),
    levels: [],
  })),
};
/** The service's list for «Добавить модель»; a provider connected in this run — 128 names, nothing else known. */
function catalogOf(p) {
  if (p.service === 'openrouter') return openRouterCatalog();
  if (OTHER_CATALOGS[p.id]) return OTHER_CATALOGS[p.id];
  return openRouterCatalog()
    .slice(0, 128)
    .map((m) => ({ ...m, price: pprice(null, null), levels: [] }));
}

/** What the board gets: no `found` (in the provider before «Пояснить нейронке» neither), no shared objects. */
const bare = (models) => models.map(({ found: _found, ...m }) => m);
const providerView = (p) =>
  clone({ ...p, models: bare(p.models), ...(p.pending ? { pending: { ...p.pending, before: p.pending.before ? { ...p.pending.before, models: bare(p.pending.before.models) } : null } } : {}) });

/**
 * «Пояснить нейронке» (T-143): a run «thinks» 6 s; words with «fail» or «нет такого» fail, else the provider asked about
 * gets the strict mode and the low level, or a new OpenRouter comes with one model on Wafer — `pending` either way, a
 * toast at the end (the real server: the boards' toast and the phone's notice).
 */
const aiRuns = new Map();
const aiAnswer = () => ({ setups: [...aiRuns.values()].map((r) => clone(r.job)) });
function startAi(b) {
  const target = typeof b.provider === 'string' ? providers.find((x) => x.id === b.provider) : null;
  const job = { id: randomProviderId(), text: b.text.trim(), state: 'running', started: nowIso(), lines: ['нейросеть ищет сервис и его параметры — это несколько минут; окно настроек можно закрыть'], provider: target?.id ?? null };
  const run = { job, timer: null };
  aiRuns.set(job.id, run);
  run.timer = setTimeout(() => {
    run.timer = null;
    if (job.state !== 'running') return;
    job.finished = nowIso();
    if (/fail|нет такого/i.test(job.text)) {
      job.state = 'failed';
      job.lines = ['нейросеть не нашла такой сервис → поясни иначе: название сервиса и его сайт'];
      toast('warn', `Нейросеть не настроила провайдера: ${job.lines[0]}`);
      return;
    }
    // T-182: «Тебе» apart from «Итог», short lines
    const todo = ['пополни баланс: на ключе меньше $50'];
    const lines = [
      'взяла поставщика Wafer без запасных, как ты просил',
      'формат Anthropic: https://openrouter.ai/api',
      'ключ подошёл, на нём осталось $47.51 из $50.00',
      'поставщики deepseek/deepseek-v4.1-flash: wafer/mxfp4',
      'модели: deepseek/deepseek-v4.1-flash',
    ];
    let prov = target && providers.includes(target) ? target : null;
    if (prov) {
      const before = clone(prov.pending ? prov.pending.before : prov);
      delete before.pending;
      prov.strict = true;
      for (const m of prov.models)
        if (m.levels.includes('low') && !m.edited.includes('default_level')) {
          m.default_level = 'low';
          m.sources.default_level = 'docs';
        }
      prov.pending = { at: nowIso(), lines, todo, before };
    } else {
      prov = mkProvider({
        id: randomProviderId(),
        name: /openrouter/i.test(job.text) ? 'OpenRouter' : 'Новый сервис',
        base_url: 'https://openrouter.ai/api',
        service: 'openrouter',
        key_hint: typeof b.key === 'string' && b.key.trim() ? `${b.key.trim().slice(0, 3)}…${b.key.trim().slice(-4)}` : null,
        models: [
          pmodel('deepseek/deepseek-v4.1-flash', 'DeepSeek V4.1 Flash', 1048576, 393216, pprice(0.15, 0.6, 0.003), ['off', 'low', 'high', 'max'], 'high', { name: 'list', context: 'list', output: 'list', price: 'list', levels: 'docs', default_level: 'docs' }, { route: { order: ['wafer/mxfp4'], fallbacks: false } }),
        ],
        notes: ['Скидка за кэш — только у поставщиков, которые его держат.'],
        checked_at: nowIso(),
      });
      prov.pending = { at: nowIso(), lines, todo, before: null };
      providers.push(prov);
    }
    job.state = 'done';
    job.lines = [...todo, ...lines];
    job.provider = prov.id;
    toast('info', `Нейросеть настроила «${prov.name}» → проверь его в «Провайдеры моделей» и сохрани`);
    log('ai', prov.name, 'настроен');
  }, 6000);
  return job;
}
const providersAnswer = () => {
  const runtime = {};
  for (const pv of providers) runtime[pv.id] = ensureMockRuntime(pv);
  return { providers: providers.map(providerView), proxy: PROVIDER_PROXY, runtime };
};
if (PROVIDERS_MODE === 'some') {
  mockPoolRuntime.set('or7k2m9q', {
    provider: 'or7k2m9q',
    active_key: 'k1a1b2',
    keys: [
      { id: 'k1a1b2', status: 'active', cooldown_until: null, last_error: null, last_error_status: null, last_used_at: agoIso(2), requests: 48, errors: 0, in_flight: 0, remaining_usd: 14.5 },
      { id: 'k2c3d4', status: 'ready', cooldown_until: null, last_error: null, last_error_status: null, last_used_at: agoIso(30), requests: 12, errors: 0, in_flight: 0, remaining_usd: 8.2 },
      { id: 'k3e5f6', status: 'cooldown', cooldown_until: new Date(Date.now() + 4 * 60_000).toISOString(), last_error: 'лимит запросов (429)', last_error_status: 429, last_used_at: agoIso(1), requests: 9, errors: 1, in_flight: 0 },
      { id: 'k4g7h8', status: 'disabled', cooldown_until: null, last_error: null, last_error_status: null, last_used_at: null, requests: 0, errors: 0, in_flight: 0 },
    ],
    events: [{ at: agoIso(1), kind: 'switch', from_key: 'k3e5f6', to_key: 'k1a1b2', status: 429, reason: 'лимит запросов (429)' }],
  });
  mockPoolRuntime.set('og9x4m2p', {
    provider: 'og9x4m2p',
    active_key: null,
    keys: Array.from({ length: 12 }, (_, idx) => {
      const id = `go${String(idx + 1).padStart(2, '0')}`;
      if (idx === 11) return { id, status: 'disabled', cooldown_until: null, last_error: null, last_error_status: null, last_used_at: null, requests: 0, errors: 0, in_flight: 0 };
      if (idx === 3) return { id, status: 'exhausted', cooldown_until: new Date(Date.now() + 85 * 60_000).toISOString(), last_error: 'исчерпано окно подписки', last_error_status: 429, last_used_at: agoIso(5), requests: 44, errors: 1, in_flight: 0, usage: [{ kind: 'five_hour', used: 100, resets_at: new Date(Date.now() + 85 * 60_000).toISOString(), status: 'rate-limited' }, { kind: 'weekly', used: 62, resets_at: null, status: 'ok' }] };
      if (idx === 4) return { id, status: 'invalid', cooldown_until: null, last_error: 'ключ не принят (401)', last_error_status: 401, last_used_at: agoIso(12), requests: 3, errors: 1, in_flight: 0 };
      return { id, status: 'ready', cooldown_until: null, last_error: null, last_error_status: null, last_used_at: idx < 2 ? agoIso(1) : null, requests: idx < 2 ? 18 : 0, errors: 0, in_flight: 0, sessions: idx < 2 ? 2 : 0, usage: [{ kind: 'five_hour', used: (idx * 13) % 75, resets_at: null, status: 'ok' }, { kind: 'weekly', used: (idx * 9 + 10) % 60, resets_at: null, status: 'ok' }] };
    }),
    events: [
      { at: agoIso(5), kind: 'exhausted', from_key: 'go04', status: 429, reason: 'Аккаунт 4: исчерпано окно подписки' },
      { at: agoIso(12), kind: 'invalid', from_key: 'go05', status: 401, reason: 'Аккаунт 5: ключ не принят (401)' },
    ],
  });
}

/** `set` of a model checked as the real server does it: { set } normalized, or { error } in words. */
function modelSet(set, m) {
  if (!isObj(set)) return { error: 'поля модели: нужен объект → обнови окно настроек' };
  const out = {};
  for (const [f, v] of Object.entries(set)) {
    if (!MODEL_FIELDS.includes(f)) return { error: `поле «${f}» не правится → обнови окно настроек` };
    if (f === 'name') {
      const n = typeof v === 'string' ? v.trim() : '';
      if (!n || n.length > PROVIDER_NAME_MAX) return { error: `название: от 1 до ${PROVIDER_NAME_MAX} знаков → впиши другое` };
      out.name = n;
    } else if (f === 'context' || f === 'output') {
      if (v !== null && !(Number.isInteger(v) && v > 0)) return { error: `${f === 'context' ? 'окно' : 'выход'}: целое число токенов больше нуля → например 200000 (пусто — не известно)` };
      out[f] = v;
    } else if (f === 'price') {
      const keys = ['input', 'output', 'cache_read', 'cache_write'];
      if (!isObj(v) || !keys.every((k) => k in v && (v[k] === null || (typeof v[k] === 'number' && Number.isFinite(v[k]) && v[k] >= 0))))
        return { error: 'цены: четыре числа не меньше нуля за 1M токенов — вход, выход, из кэша, запись в кэш (пусто — не известно)' };
      out.price = pprice(v.input, v.output, v.cache_read, v.cache_write);
    } else if (f === 'levels') {
      if (!Array.isArray(v) || !v.every((l) => THINK_LEVELS.includes(l))) return { error: `уровни размышлений: только из списка — ${THINK_LEVELS.map((l) => THINK_WORDS[l]).join(', ')}` };
      out.levels = THINK_LEVELS.filter((l) => v.includes(l));
    } else if (f === 'default_level') {
      if (v !== null && !THINK_LEVELS.includes(v)) return { error: 'уровень по умолчанию: такого уровня нет → выбери из уровней модели' };
      out.default_level = v;
    }
  }
  const levels = out.levels ?? m.levels;
  if (out.default_level != null && !levels.includes(out.default_level)) return { error: 'уровень по умолчанию: его нет среди уровней модели → отметь его в уровнях или выбери другой' };
  return { set: out };
}
/** a level the model no longer has is no default */
function fixDefault(m) {
  if (m.default_level != null && !m.levels.includes(m.default_level)) m.default_level = null;
}
function applySet(m, set) {
  for (const [f, v] of Object.entries(set)) {
    m[f] = clone(v);
    m.sources[f] = 'manual';
  }
  m.edited = MODEL_FIELDS.filter((f) => m.edited.includes(f) || f in set);
  fixDefault(m);
}
/** «вернуть автоматическое»: what the levels found, its source too */
function resetField(m, f) {
  m[f] = clone(m.found[f]);
  m.edited = m.edited.filter((x) => x !== f);
  if (m.found.sources[f]) m.sources[f] = m.found.sources[f];
  else delete m.sources[f];
}

/** «Разобрать документацию»: provider id → the last job and its timers */
const docsJobs = new Map();
function stopDocsTimers(run) {
  for (const t of run.timers) clearTimeout(t);
  run.timers.clear();
}
function startDocs(p) {
  const run = { job: { provider: p.id, state: 'running', started: nowIso(), lines: [] }, timers: new Set() };
  docsJobs.set(p.id, run);
  const at = (ms, fn) => {
    const t = setTimeout(() => {
      run.timers.delete(t);
      if (run.job.state === 'running') fn();
    }, ms);
    run.timers.add(t);
  };
  const end = (state, line) => {
    stopDocsTimers(run);
    run.job.state = state;
    run.job.finished = nowIso();
    if (line) run.job.lines.push(line);
    log('docs', p.name, state);
  };
  const host = hostOf(p.base_url);
  at(1500, () => run.job.lines.push(`Ищу документацию ${host}…`));
  if (/fail/.test(p.base_url)) {
    at(4000, () => end('failed', 'документация не нашлась: сайт не ответил → впиши поля вручную'));
    return run.job;
  }
  if (!p.missing.length) {
    at(3000, () => end('done', 'Документация не добавила нового'));
    return run.job;
  }
  at(4000, () => run.job.lines.push(`Нашёл страницу цен: ${host}/pricing`));
  at(7000, () => {
    const n = p.models.length;
    run.job.lines.push(n ? `Цены ${n} ${n % 10 === 1 && n % 100 !== 11 ? 'модели' : 'моделей'} — из документации` : 'Цены нашлись — встанут моделям при добавлении');
  });
  at(8500, () => run.job.lines.push(`Уровни размышлений: ${['low', 'medium', 'high'].map((l) => THINK_WORDS[l]).join(', ')} — из документации`));
  at(10000, () => {
    const fill = { price: pprice(300, 1500, 30, 375), output: 64000, levels: ['low', 'medium', 'high'], default_level: 'high' };
    for (const m of p.models) {
      for (const [f, v] of Object.entries(fill)) {
        m.found[f] = clone(v);
        m.found.sources[f] = 'docs';
        if (m.edited.includes(f)) continue;
        m[f] = clone(v);
        m.sources[f] = 'docs';
      }
      fixDefault(m);
    }
    p.missing = [];
    end('done');
  });
  return run.job;
}

/** The answer of a provider route; false — not one of them. */
async function providerRoute(req, res, url) {
  const p = url.pathname;
  const m = req.method;
  if (!p.startsWith('/api/providers')) return false;
  if (PROVIDERS_OFF) return json(res, 404, { error: `нет маршрута ${m} ${p}` }), true;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const refuse = (code, error) => (json(res, code, { error }), true);
  if (p === '/api/providers') {
    if (m === 'GET') return json(res, 200, providersAnswer()), true;
    if (m !== 'POST') return refuse(405, 'только GET или POST');
    // «Подключить»: the form is checked at once, the service — in ~2.5 s (the real server: up to ~30 s)
    const b = await readBody(req);
    const base = typeof b.base_url === 'string' ? b.base_url.trim() : '';
    let host = '';
    try {
      const u = new URL(base);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('not http');
      host = u.hostname;
    } catch {
      return refuse(400, 'адрес: нужен адрес API сервиса → например https://openrouter.ai/api');
    }
    const key = typeof b.key === 'string' ? b.key.trim() : '';
    if (!key) return refuse(400, 'ключ: пустой → вставь ключ из кабинета сервиса');
    if (b.proxy === true && !PROVIDER_PROXY) return refuse(400, 'прокси не задан → задай его в «Сервер и сеть»');
    if (providers.length >= PROVIDERS_MAX) return refuse(409, `провайдеров уже ${PROVIDERS_MAX} → удали ненужного`);
    await wait(2500);
    if (/bad/.test(key)) return refuse(400, 'сервис не принял ключ (401) → скопируй ключ заново в кабинете сервиса');
    if (/down/.test(base)) return refuse(502, 'сервис не ответил за 30 с → проверь адрес или включи прокси');
    const format = /openai/i.test(base) || /\/v1\/?$/.test(base) ? 'openai-chat' : 'anthropic';
    const prov = mkProvider({
      id: randomProviderId(),
      name: host.replace(/^(www|api)\./, ''),
      base_url: base.replace(/\/+$/, ''),
      format,
      key_hint: `${key.slice(0, 3)}…${key.slice(-4)}`,
      currency: /\.ru$/.test(host) ? 'RUB' : 'USD',
      proxy: b.proxy === true,
      missing: ['цены', 'уровни размышлений'],
      checked_at: nowIso(),
    });
    providers.push(prov);
    log('provider', 'подключён', prov.name, format);
    const lines = [format === 'anthropic' ? 'отвечает, формат Anthropic' : 'формат OpenAI Chat — нужен переходник', '128 моделей в списке сервиса', 'цены и уровни не нашлись — их можно разобрать по документации'];
    return json(res, 200, { provider: providerView(prov), lines }), true;
  }
  if (p === '/api/providers/ai') {
    if (m === 'GET') return json(res, 200, aiAnswer()), true;
    if (m !== 'POST') return refuse(405, 'только GET или POST');
    const b = await readBody(req);
    const text = typeof b.text === 'string' ? b.text.trim() : '';
    if (!text) return refuse(400, 'пояснения нет → напиши или надиктуй, какой сервис и какие модели нужны');
    if (typeof b.provider === 'string' && !providers.some((x) => x.id === b.provider)) return refuse(404, 'провайдера нет — его удалили, обнови окно настроек');
    if (typeof b.provider === 'string' && [...aiRuns.values()].some((r) => r.job.state === 'running' && r.job.provider === b.provider)) return refuse(409, 'нейросеть его уже настраивает → дождись её или останови');
    return json(res, 202, clone(startAi(b))), true;
  }
  const ai = /^\/api\/providers\/ai\/([a-z0-9]+)$/.exec(p);
  if (ai) {
    if (m !== 'DELETE') return refuse(405, 'только DELETE');
    const run = aiRuns.get(ai[1]);
    if (!run) return refuse(404, 'такой настройки нейросетью нет — обнови окно настроек');
    if (run.job.state === 'running') {
      clearTimeout(run.timer);
      Object.assign(run.job, { state: 'stopped', finished: nowIso(), lines: ['настройка остановлена'] });
    } else aiRuns.delete(ai[1]);
    return json(res, 200, aiAnswer()), true;
  }
  const mm = /^\/api\/providers\/([^/]+)(?:\/(check|catalog|models|docs|endpoints|pending|keys(?:\/(check|reset|status))?))?$/.exec(p);
  if (!mm) return refuse(404, `маршрут ${m} ${p} не найден`);
  const pv = providers.find((x) => x.id === decodeURIComponent(mm[1]));
  if (!pv) return refuse(404, 'провайдера нет — его удалили, открой настройки заново');
  const sub = mm[2];
  const keySub = mm[3];

  if (!sub) {
    if (m === 'DELETE') {
      const on = profiles.find((x) => x.provider === pv.id);
      if (on) return refuse(409, `на этом провайдере профиль «${on.name}» → сначала смени модель профиля или удали его`);
      const run = docsJobs.get(pv.id);
      if (run) stopDocsTimers(run);
      docsJobs.delete(pv.id);
      providers.splice(providers.indexOf(pv), 1);
      log('provider', 'удалён', pv.name);
      return json(res, 200, providersAnswer()), true;
    }
    if (m !== 'PATCH') return refuse(405, 'только PATCH или DELETE');
    const b = await readBody(req);
    if (!isObj(b)) return refuse(400, 'изменение: нужен объект → обнови окно настроек');
    // every field checked before any is changed: a refusal changes nothing
    const next = {};
    if ('name' in b) {
      const n = typeof b.name === 'string' ? b.name.trim() : '';
      if (!n || n.length > PROVIDER_NAME_MAX) return refuse(400, `название: от 1 до ${PROVIDER_NAME_MAX} знаков → впиши другое`);
      next.name = n;
    }
    if ('key' in b) {
      const k = typeof b.key === 'string' ? b.key.trim() : '';
      if (!k) return refuse(400, 'ключ: пустой → вставь ключ из кабинета сервиса');
      next.key_hint = `${k.slice(0, 3)}…${k.slice(-4)}`;
    }
    if ('currency' in b) {
      if (!PRICE_CURRENCIES.includes(b.currency)) return refuse(400, `валюта: одна из ${PRICE_CURRENCIES.join(', ')} → выбери из списка`);
      next.currency = b.currency;
    }
    const SWITCH_WORDS = { proxy: 'через прокси', sticky: 'держать сессию у одного поставщика', strict: 'строгий режим' };
    for (const f of ['proxy', 'sticky', 'strict']) {
      if (!(f in b)) continue;
      if (typeof b[f] !== 'boolean') return refuse(400, `«${SWITCH_WORDS[f]}»: только вкл или выкл → обнови окно настроек`);
      next[f] = b[f];
    }
    if (next.proxy === true && !PROVIDER_PROXY) return refuse(400, 'прокси не задан → задай его в «Сервер и сеть»');
    if ('body' in b) {
      if (!isObj(b.body)) return refuse(400, 'свои параметры запроса: тело — объект JSON в фигурных скобках → например {"provider":{"order":["wafer"]}}');
      if (JSON.stringify(b.body).length > PROVIDER_EXTRA_MAX) return refuse(400, `свои параметры запроса: тело длиннее ${PROVIDER_EXTRA_MAX} знаков → сократи`);
      next.body = clone(b.body);
    }
    if ('headers' in b) {
      if (!isObj(b.headers) || !Object.values(b.headers).every((v) => typeof v === 'string')) return refuse(400, 'заголовки: объект JSON со строками → например {"X-Title":"QED"}');
      if (JSON.stringify(b.headers).length > PROVIDER_EXTRA_MAX) return refuse(400, `заголовки длиннее ${PROVIDER_EXTRA_MAX} знаков → сократи`);
      next.headers = clone(b.headers);
    }
    if ('base_url' in b && typeof b.base_url === 'string' && b.base_url.trim()) {
      next.base_url = b.base_url.trim().replace(/\/+$/, '');
    }
    if ('format' in b && ['anthropic', 'openai-chat', 'openai-responses'].includes(b.format)) {
      next.format = b.format;
    }
    if ('pool' in b && isObj(b.pool)) {
      next.pool = { mode: 'failover', return_to_primary: false, fallback_on_error: true, ...(pv.pool ?? {}), ...b.pool };
    }
    if (LATENCY_MS) await wait(LATENCY_MS);
    Object.assign(pv, next);
    log('provider', 'изменён', pv.name, Object.keys(next).join(', '));
    return json(res, 200, providerView(pv)), true;
  }

  if (sub && sub.startsWith('keys')) {
    const syncHint = () => {
      const list = pv.keys ?? [];
      pv.key_hint = list.find((k) => k.enabled)?.hint ?? null;
    };
    const ensureList = () => {
      if (!pv.keys) {
        pv.keys = pv.key_hint ? [{ id: 'default', label: 'Основной', hint: pv.key_hint, enabled: true, added_at: pv.checked_at ?? nowIso(), legacy: true }] : [];
      }
      return pv.keys;
    };
    if (keySub === 'status') {
      if (m !== 'GET') return refuse(405, 'только GET');
      return json(res, 200, ensureMockRuntime(pv)), true;
    }
    if (keySub === 'reset') {
      if (m !== 'POST') return refuse(405, 'только POST');
      const b = await readBody(req);
      const rt = ensureMockRuntime(pv);
      for (const k of rt.keys) {
        if (b.key && k.id !== b.key) continue;
        if (k.status === 'cooldown' || k.status === 'exhausted' || k.status === 'invalid') {
          k.status = 'ready';
          k.cooldown_until = null;
          k.last_error = null;
          k.last_error_status = null;
        }
      }
      mockPoolRuntime.set(pv.id, rt);
      return json(res, 200, { runtime: ensureMockRuntime(pv) }), true;
    }
    if (keySub === 'check') {
      if (m !== 'POST') return refuse(405, 'только POST');
      const b = await readBody(req);
      await wait(400);
      const rt = ensureMockRuntime(pv);
      const targets = ensureList().filter((k) => (b.key ? k.id === b.key : k.enabled));
      const results = targets.map((k) => {
        const entry = rt.keys.find((x) => x.id === k.id);
        const ok = k.id !== 'go05';
        if (entry) {
          entry.status = ok ? (k.id === rt.active_key ? 'active' : 'ready') : 'invalid';
          entry.cooldown_until = null;
          entry.last_error = ok ? null : 'ключ не принят (401)';
          entry.last_error_status = ok ? null : 401;
        }
        return { id: k.id, ok, status: entry?.status ?? 'ready', message: ok ? 'отвечает' : 'ключ не принят (401)' };
      });
      mockPoolRuntime.set(pv.id, rt);
      return json(res, 200, { provider: providerView(pv), results, runtime: ensureMockRuntime(pv) }), true;
    }
    if (m === 'POST') {
      const b = await readBody(req);
      const list = ensureList();
      const rawItems = [];
      if (typeof b.bulk === 'string') {
        for (const line of b.bulk.split(/\r?\n/)) {
          const t = line.trim();
          if (!t) continue;
          const sep = t.includes('|') ? '|' : t.includes(':') && !t.startsWith('http') ? ':' : null;
          if (sep) {
            const i = t.indexOf(sep);
            rawItems.push({ label: t.slice(0, i).trim(), key: t.slice(i + 1).trim() });
          } else rawItems.push({ label: '', key: t });
        }
      } else if (Array.isArray(b.items)) {
        for (const it of b.items) if (isObj(it) && typeof it.key === 'string') rawItems.push({ label: typeof it.label === 'string' ? it.label.trim() : '', key: it.key.trim() });
      }
      let added = 0;
      let skipped_duplicates = 0;
      const errors = [];
      for (const it of rawItems) {
        if (!it.key || it.key.length < 4) {
          errors.push('короткий ключ');
          continue;
        }
        const hint = `${it.key.slice(0, Math.min(6, Math.max(3, it.key.length - 4)))}…${it.key.slice(-4)}`;
        if (list.some((x) => x.hint === hint && it.key.length < 16)) {
          skipped_duplicates++;
          continue;
        }
        list.push({ id: randomProviderId(), label: it.label || `Ключ ${list.length + 1}`, hint, enabled: true, added_at: nowIso() });
        added++;
      }
      syncHint();
      ensureMockRuntime(pv);
      return json(res, 200, { provider: providerView(pv), added, skipped_duplicates, errors }), true;
    }
    if (m === 'PATCH') {
      const b = await readBody(req);
      const list = ensureList();
      if (Array.isArray(b.order)) {
        const byId = new Map(list.map((k) => [k.id, k]));
        pv.keys = b.order.map((id) => byId.get(id)).filter(Boolean);
        for (const k of list) if (!pv.keys.includes(k)) pv.keys.push(k);
      } else if (typeof b.id === 'string') {
        const k = list.find((x) => x.id === b.id);
        if (!k) return refuse(404, 'ключ не найден');
        if (typeof b.label === 'string') k.label = b.label.trim();
        if (typeof b.enabled === 'boolean') k.enabled = b.enabled;
        if (typeof b.key === 'string' && b.key.trim()) k.hint = `${b.key.trim().slice(0, 3)}…${b.key.trim().slice(-4)}`;
        if (b.active === true) {
          const rt = ensureMockRuntime(pv);
          rt.active_key = k.id;
          mockPoolRuntime.set(pv.id, rt);
        }
      }
      syncHint();
      ensureMockRuntime(pv);
      return json(res, 200, providerView(pv)), true;
    }
    if (m === 'DELETE') {
      const kid = url.searchParams.get('key');
      const list = ensureList();
      const idx = list.findIndex((k) => k.id === kid);
      if (idx < 0) return refuse(404, 'ключ не найден');
      list.splice(idx, 1);
      syncHint();
      ensureMockRuntime(pv);
      return json(res, 200, providerView(pv)), true;
    }
    return refuse(405, 'метод не поддерживается');
  }

  if (sub === 'check') {
    if (m !== 'POST') return refuse(405, 'только POST');
    const b = await readBody(req);
    if (b.model == null || b.model === '') {
      // the connection: the format, the list, the fields of the added models (those set by hand kept)
      await wait(1500);
      pv.checked_at = nowIso();
      if (/down/.test(pv.base_url)) {
        pv.error = 'сервис не ответил за 30 с → проверь сеть или повтори позже';
        return json(res, 200, { provider: providerView(pv), lines: ['сервис не ответил за 30 с'] }), true;
      }
      delete pv.error;
      const n = catalogOf(pv).length;
      const lines = [
        pv.format === 'anthropic' ? 'отвечает, формат Anthropic' : `отвечает, ${FORMAT_WORDS[pv.format] ?? 'формат не известен'} — сессии на нём ждут переходника`,
        `${n} ${plural3(n, ['модель', 'модели', 'моделей'])} в списке сервиса`,
        'поля добавленных моделей обновлены, вписанные вручную не тронуты',
      ];
      return json(res, 200, { provider: providerView(pv), lines }), true;
    }
    const pm = pv.models.find((x) => x.id === b.model);
    if (!pm) return refuse(404, 'модели нет у провайдера — её убрали → обнови окно настроек');
    // the model: a short request per level, two same long ones for the cache — fractions of a cent
    await wait(3000);
    let lines;
    if (/glm/.test(pm.id)) {
      const error = 'сервис ответил 400: поле thinking не принято → включи «Строгий режим»';
      pm.check = { at: nowIso(), ok: false, error, levels: [] };
      lines = [`${pm.name} не ответила: ${error}`];
    } else {
      const want = pm.levels.length ? [pm.levels.find((l) => l !== 'off') ?? pm.levels[0], pm.levels.at(-1), ...(pm.levels.includes('off') ? ['off'] : [])] : [];
      const tried = THINK_LEVELS.filter((l) => want.includes(l));
      const total = 9900;
      const read = /^qwen\//.test(pm.id) ? 0 : 9801;
      pm.check = { at: nowIso(), ok: true, levels: tried.map((level) => ({ level, ok: true })), cache: { read, total } };
      // what the documentation gave is confirmed by the answers
      for (const f of MODEL_FIELDS) {
        if (pm.sources[f] === 'docs') pm.sources[f] = 'service';
        if (pm.found.sources[f] === 'docs') pm.found.sources[f] = 'service';
      }
      lines = [
        `${pm.name} ответила`,
        ...(tried.length ? [`уровни: ${tried.map((l) => THINK_WORDS[l]).join(', ')} — ответили`] : []),
        read ? `кэш: ${Math.round((read / total) * 100)} % входа из кэша` : 'кэш не сработал',
      ];
    }
    log('provider', 'проверка', pv.name, pm.id);
    return json(res, 200, { provider: providerView(pv), lines }), true;
  }

  if (sub === 'catalog') {
    if (m !== 'GET') return refuse(405, 'только GET');
    await wait(600);
    // a service that gives no list (the address has «nolist»): only an id by hand
    if (/nolist/.test(pv.base_url)) return refuse(502, 'сервис не отдал список моделей (502) → впиши id модели вручную');
    return json(res, 200, { models: clone(catalogOf(pv)), fetched_at: nowIso(), source: 'список сервиса и models.dev' }), true;
  }

  if (sub === 'models') {
    if (m === 'DELETE') {
      // an id has «/» and «:» — it comes in the query, never in the path
      const id = url.searchParams.get('model');
      if (!id) return refuse(400, 'модель: не указана → обнови окно настроек');
      const at = pv.models.findIndex((x) => x.id === id);
      if (at < 0) return refuse(404, 'модели нет у провайдера — её уже убрали');
      const on = profiles.find((x) => x.provider === pv.id && x.model === id);
      if (on) return refuse(409, `на этой модели профиль «${on.name}» → сначала смени модель профиля`);
      pv.models.splice(at, 1);
      log('provider', pv.name, 'модель убрана', id);
      return json(res, 200, providerView(pv)), true;
    }
    if (m !== 'POST' && m !== 'PATCH') return refuse(405, 'только POST, PATCH или DELETE');
    const b = await readBody(req);
    const id = typeof b.model === 'string' ? b.model : '';
    if (m === 'POST') {
      // a model the list does not have is taken by hand (the real server: any id of this form), its fields empty
      if (!/^[A-Za-z0-9~][\w.:@/+~-]{0,159}$/.test(id)) return refuse(400, `модель: «${id}» не похожа на id модели → впиши id, как его пишет сервис`);
      const cm = catalogOf(pv).find((x) => x.id === id) ?? { id, name: id, context: null, output: null, price: { input: null, output: null, cache_read: null, cache_write: null }, levels: [] };
      if (pv.models.some((x) => x.id === id)) return refuse(409, 'модель уже добавлена');
      if (pv.models.length >= PROVIDER_MODELS_MAX) return refuse(409, `у провайдера уже ${PROVIDER_MODELS_MAX} моделей → убери ненужные`);
      const def = cm.levels.at(-1) ?? null;
      const src = catalogOf(pv).some((x) => x.id === id) ? { name: 'list' } : {};
      if (cm.context != null) src.context = 'list';
      if (cm.output != null) src.output = 'list';
      if (Object.values(cm.price).some((v) => v != null)) src.price = 'list';
      if (cm.levels.length) src.levels = 'list';
      if (def) src.default_level = 'list';
      const pm = pmodel(cm.id, cm.name, cm.context, cm.output, clone(cm.price), [...cm.levels], def, src);
      if (b.set !== undefined) {
        const r = modelSet(b.set, pm);
        if (r.error) return refuse(400, r.error);
        applySet(pm, r.set);
      }
      pv.models.push(pm);
      log('provider', pv.name, 'модель добавлена', id);
      return json(res, 200, providerView(pv)), true;
    }
    const pm = pv.models.find((x) => x.id === id);
    if (!pm) return refuse(404, 'модели нет у провайдера — её убрали → обнови окно настроек');
    let set = null;
    if (b.set !== undefined) {
      const r = modelSet(b.set, pm);
      if (r.error) return refuse(400, r.error);
      set = r.set;
    }
    if (b.reset !== undefined && (!Array.isArray(b.reset) || !b.reset.every((f) => MODEL_FIELDS.includes(f)))) return refuse(400, 'вернуть автоматическое: только поля модели → обнови окно настроек');
    if (set) applySet(pm, set);
    for (const f of b.reset ?? []) resetField(pm, f);
    // T-141: the suppliers of the model — kept as the real server keeps them (the fields that follow them are not counted here)
    if (b.route !== undefined) {
      if (b.route === null) delete pm.route;
      else if (!b.route || !Array.isArray(b.route.order)) return refuse(400, 'route — { order: [поставщики], fallbacks } или null');
      else pm.route = { order: [...b.route.order], fallbacks: b.route.fallbacks === true };
    }
    fixDefault(pm);
    log('provider', pv.name, 'модель изменена', id, Object.keys(set ?? {}).join(','), (b.reset ?? []).join(','));
    return json(res, 200, providerView(pv)), true;
  }

  // T-141: the suppliers of a model of OpenRouter — the real answer's shape: six of them, one failing, one without tools
  if (sub === 'endpoints') {
    if (m !== 'GET') return refuse(405, 'только GET');
    if (pv.service !== 'openrouter') return refuse(404, `у ${pv.name} нет выбора поставщиков модели`);
    const model = url.searchParams.get('model') ?? '';
    const ep = (tag, name, quantization, input, output, cache, context, out, o = {}) => ({
      tag, name, quantization, context, output: out, price: { input, output, cache_read: cache, cache_write: null }, uptime: 100, down: false, tools: true, reasoning: true, cache: cache != null, ...o,
    });
    const endpoints = [
      ep('open-inference/fp4', 'OpenInference', 'fp4', 0.0155, 0.144, 0.013, 1048576, 943718),
      ep('wafer/us', 'Wafer', 'mxfp4', 0.038, 0.5, 0.005, 1048576, 943718),
      ep('wafer/mxfp4', 'Wafer', 'mxfp4', 0.066, 0.5, 0.0065, 1048576, 943718),
      ep('deepinfra/fp8/flex', 'DeepInfra', 'fp8', 0.0784, 0.2352, 0.0024, 1048576, 131072, { uptime: 96.7 }),
      ep('decart/fp4', 'Decart', 'fp4', 0.123, 0.492, 0.0025, 1048576, 262144, { uptime: 0, down: true }),
      ep('plain', 'Plain Inference', null, 0.14, 0.55, null, 131072, 32768, { tools: false }),
      ep('deepseek', 'DeepSeek', null, 0.15, 0.6, 0.003, 1048576, 393216),
    ];
    return json(res, 200, { model, endpoints, fetched_at: nowIso() }), true;
  }

  if (sub === 'pending') {
    if (m !== 'POST') return refuse(405, 'только POST');
    const b = await readBody(req);
    if (typeof b.keep !== 'boolean') return refuse(400, 'keep — true или false');
    if (pv.pending) {
      if (b.keep) delete pv.pending;
      else if (!pv.pending.before) providers.splice(providers.indexOf(pv), 1);
      else {
        const before = clone(pv.pending.before);
        for (const k of Object.keys(pv)) delete pv[k];
        Object.assign(pv, before);
      }
      log('ai', pv.name, b.keep ? 'сохранён' : 'возвращён');
    }
    return json(res, 200, providersAnswer()), true;
  }

  // sub === 'docs': «Разобрать документацию»
  const run = docsJobs.get(pv.id);
  if (m === 'POST') {
    if (run?.job.state === 'running') return refuse(409, 'разбор уже идёт → дождись конца или останови');
    const job = startDocs(pv);
    log('docs', pv.name, 'начат');
    return json(res, 202, clone(job)), true;
  }
  if (m !== 'GET' && m !== 'DELETE') return refuse(405, 'только POST, GET или DELETE');
  if (!run) return refuse(404, 'разбор не запускался');
  if (m === 'DELETE' && run.job.state === 'running') {
    stopDocsTimers(run);
    run.job.state = 'stopped';
    run.job.finished = nowIso();
    run.job.lines.push('остановлено с доски');
    log('docs', pv.name, 'остановлен');
  }
  return json(res, 200, clone(run.job)), true;
}

/** `--voice off`: no OpenRouter key yet (the microphone asks for one); otherwise a key is set */
const VOICE_OFF = arg('--voice') === 'off';
const VOICE_MS = Number(arg('--voice-ms', '900')) || 900;
/** the recognitions asked with an id (T-166), and the counts GET /mock/voice reports */
const voiceAsked = new Map();
const voiceCount = { asks: 0, heard: 0 };
/** the sockets of the transcribe requests going: POST /mock/voice-drop breaks them */
const voiceSockets = new Set();
/** `--voice-codex none|api-key` (T-169): the login of Codex the `codex` engine reads; by default a ChatGPT Plus login */
const VOICE_CODEX = arg('--voice-codex', 'ready');
const voice = {
  key: VOICE_OFF ? null : 'sk-or-v1-…cdef',
  model: null,
  default_model: 'openai/gpt-4o-mini-transcribe',
  network_mode: 'direct',
  network_scope: 'shared',
  network_agents: { claude: 'direct', codex: 'direct', antigravity: 'direct' },
  proxy: null,
  engine: arg('--voice-engine', 'openrouter'),
  codex: VOICE_CODEX === 'ready' ? { login: 'ready', plan: 'plus', email: 'me@example.com' } : { login: VOICE_CODEX, plan: '', email: '' },
  hotkey: 'Alt+KeyQ',
  archive: { enabled: false, max_mb: 500, count: 0, bytes: 0 },
};
const CODEX_NOT_READY =
  VOICE_CODEX === 'api-key'
    ? 'Codex вошёл по ключу API, а распознаванию нужен вход ChatGPT → войди в Codex через ChatGPT: Настройки → Другие модели'
    : 'Codex не вошёл в ChatGPT → войди в Codex: Настройки → Другие модели';
const VOICE_MODELS = [
  { id: 'openai/gpt-4o-mini-transcribe', name: 'OpenAI: GPT-4o Mini Transcribe' },
  { id: 'openai/gpt-4o-transcribe', name: 'OpenAI: GPT-4o Transcribe' },
  { id: 'openai/whisper-large-v3-turbo', name: 'OpenAI: Whisper Large V3 Turbo' },
  { id: 'google/gemini-3.5-transcribe', name: 'Google: Gemini 3.5 Transcribe' },
  { id: 'elevenlabs/scribe-v2', name: 'ElevenLabs: Scribe v2' },
];

/** A pasted line as the real parser would see it, roughly: «bad» in it — not a proxy; «down» — a proxy that is down. */
function mockProxy(line) {
  const t = String(line ?? '').trim();
  if (!t || /bad/.test(t)) return null;
  const kind = /^socks5/i.test(t) ? 'socks5' : /^socks4/i.test(t) ? 'socks4' : /^https:/i.test(t) ? 'https' : /^http:/i.test(t) ? 'http' : null;
  const m = /(\d{1,3}(?:\.\d{1,3}){3}|[a-z0-9.-]+\.[a-z]{2,})[:\s|;]+(\d{1,5})/i.exec(t);
  if (!m) return null;
  return { kind, host: m[1], port: Number(m[2]), login: /@|:[^:]+:[^:]+$/.test(t.replace(/^[a-z0-9]+:\/\//i, '')) };
}

async function voiceRoute(req, res, url) {
  const p = url.pathname;
  const m = req.method;
  if (!p.startsWith('/api/voice')) return false;
  if (OLD_SERVER) return json(res, 404, { error: `нет маршрута ${m} ${p}` }), true;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  if (p === '/api/voice') {
    if (m === 'GET') return json(res, 200, voice), true;
    if (m !== 'PATCH') return json(res, 405, { error: 'только GET или PATCH' }), true;
    const b = await readBody(req);
    if ('key' in b) voice.key = b.key ? `${String(b.key).slice(0, 9)}…${String(b.key).slice(-4)}` : null;
    if ('model' in b) voice.model = b.model || null;
    if ('hotkey' in b) voice.hotkey = b.hotkey === null || b.hotkey === '' || b.hotkey === 'off' ? null : String(b.hotkey);
    if ('archive' in b && b.archive && typeof b.archive === 'object') {
      if (typeof b.archive.enabled === 'boolean') voice.archive.enabled = b.archive.enabled;
      if (typeof b.archive.max_mb === 'number' && Number.isInteger(b.archive.max_mb) && b.archive.max_mb >= 50 && b.archive.max_mb <= 10240) {
        voice.archive.max_mb = b.archive.max_mb;
      }
    }
    if ('engine' in b) {
      if (b.engine !== 'openrouter' && b.engine !== 'codex') return json(res, 400, { error: `распознавание ${JSON.stringify(b.engine)} — нужно одно из: openrouter, codex` }), true;
      voice.engine = b.engine;
    }
    if ('proxy' in b) {
      if (!b.proxy) {
        voice.proxy = null;
        voice.network_mode = 'direct';
        voice.network_agents = { claude: 'direct', codex: 'direct', antigravity: 'direct' };
      } else {
        const px = mockProxy(b.proxy);
        if (!px) return json(res, 400, { error: 'прокси: строка не похожа на прокси → нужен адрес и порт, например 1.2.3.4:8080' }), true;
        voice.proxy = { ...px, kind: px.kind ?? b.proxy_kind ?? null };
        if (voice.network_mode === 'direct' && !('network_mode' in b)) voice.network_mode = 'strict-proxy';
      }
    }
    if ('network_mode' in b) {
      if (!['direct', 'prefer-proxy', 'strict-proxy'].includes(b.network_mode)) return json(res, 400, { error: 'выбери режим подключения к сети' }), true;
      if (b.network_mode !== 'direct' && !voice.proxy) return json(res, 400, { error: 'сначала добавь адрес прокси в настройках сети' }), true;
      voice.network_mode = b.network_mode;
    }
    if ('network_scope' in b) {
      if (!['shared', 'split'].includes(b.network_scope)) return json(res, 400, { error: 'выбери общий или раздельный маршрут сети' }), true;
      voice.network_scope = b.network_scope;
    }
    if ('network_agents' in b && b.network_agents && typeof b.network_agents === 'object') {
      for (const [k, v] of Object.entries(b.network_agents)) {
        if (!['claude', 'codex', 'antigravity'].includes(k) || !['direct', 'proxy'].includes(v)) continue;
        if (v === 'proxy' && !voice.proxy) return json(res, 400, { error: 'сначала добавь адрес прокси в настройках сети' }), true;
        voice.network_agents[k] = v;
      }
    }
    return json(res, 200, voice), true;
  }
  if (p === '/api/voice/archive') {
    if (m === 'GET') return json(res, 200, { count: voice.archive.count, bytes: voice.archive.bytes, dir: 'C:\\Users\\dev\\.qed\\voice-archive' }), true;
    if (m === 'DELETE') {
      voice.archive.count = 0;
      voice.archive.bytes = 0;
      return json(res, 200, { count: 0, bytes: 0, dir: 'C:\\Users\\dev\\.qed\\voice-archive' }), true;
    }
    return json(res, 405, { error: 'только GET или DELETE' }), true;
  }
  if (p === '/api/voice/archive/save') {
    if (m !== 'POST') return json(res, 405, { error: 'только POST' }), true;
    return json(res, 200, { saved: voice.archive.enabled, count: voice.archive.count, bytes: voice.archive.bytes }), true;
  }
  if (p === '/api/voice/check') {
    if (m !== 'POST') return json(res, 405, { error: 'только POST' }), true;
    const b = await readBody(req);
    await wait(700);
    if (b.engine === 'codex') {
      await wait(250);
      return json(res, 200, voice.codex.login === 'ready' ? { proxy: null, ok: true, latency_ms: 950 } : { proxy: null, ok: false, latency_ms: null, error: CODEX_NOT_READY }), true;
    }
    let proxy = voice.proxy;
    if ('proxy' in b) {
      if (!b.proxy) proxy = null;
      else {
        proxy = mockProxy(b.proxy);
        if (!proxy) return json(res, 400, { error: 'прокси: строка не похожа на прокси → нужен адрес и порт, например 1.2.3.4:8080 или socks5://proxy.example.org:1080' }), true;
        if (/down/.test(b.proxy)) return json(res, 200, { proxy, ok: false, latency_ms: null, error: 'прокси не принимает соединения — не запущен или не тот порт (ECONNREFUSED)' }), true;
        proxy = { ...proxy, kind: proxy.kind ?? 'socks5' };
      }
    }
    const key = 'key' in b ? b.key : voice.key;
    const out = { proxy, ok: true, latency_ms: proxy ? 340 : 120 };
    if (key) out.key = /bad/.test(key) ? { ok: false, error: 'OpenRouter не принял ключ → скопируй его заново на openrouter.ai/keys' } : { ok: true };
    return json(res, 200, out), true;
  }
  if (p === '/api/voice/models') {
    await wait(400);
    return json(res, 200, { models: VOICE_MODELS }), true;
  }
  if (p === '/api/voice/transcribe') {
    if (m !== 'POST') return json(res, 405, { error: 'только POST' }), true;
    let size = 0;
    for await (const c of req) size += c.length;
    if (voice.engine === 'codex' && voice.codex.login !== 'ready') return json(res, 409, { error: CODEX_NOT_READY }), true;
    if (voice.engine !== 'codex' && !voice.key) return json(res, 409, { error: 'голосовой ввод не настроен → вставь ключ OpenRouter: Настройки → Голосовой ввод' }), true;
    voiceCount.asks++;
    voiceSockets.add(req.socket);
    res.on('close', () => voiceSockets.delete(req.socket));
    const id = url.searchParams.get('id');
    const hear = async () => {
      voiceCount.heard++;
      await wait(VOICE_MS);
      if (size < 100) return { status: 502, body: { error: 'OpenRouter не справился (503): upstream timeout → повтори позже' } };
      return { status: 200, body: { text: 'Проверь, пожалуйста, что голосовой ввод вставляет текст в поле чата.' } };
    };
    let answer = id ? voiceAsked.get(id) : undefined;
    if (!answer) {
      answer = hear();
      if (id) voiceAsked.set(id, answer);
    }
    const r = await answer;
    if (r.status !== 200 && id) voiceAsked.delete(id);
    return json(res, r.status, r.body), true;
  }
  return json(res, 404, { error: `маршрут ${m} ${p} не найден` }), true;
}

/** The answer of a helper route; null — not one of them. `--old-server`: none. */
async function helperRoute(req, res, url) {
  const p = url.pathname;
  const m = req.method;
  if (!p.startsWith('/api/helpers')) return false;
  if (OLD_SERVER) return json(res, 404, { error: `нет маршрута ${m} ${p}` }), true;
  if (p === '/api/helpers') {
    if (m !== 'GET') return json(res, 405, { error: 'только GET' }), true;
    return json(res, 200, { helpers: helpers.map((x) => ({ ...x })) }), true;
  }
  if (p === '/api/helpers/limits') {
    if (m !== 'GET') return json(res, 405, { error: 'только GET' }), true;
    return json(res, 200, helperLimitsResponse()), true;
  }
  let mm = /^\/api\/helpers\/([^/]+)\/login$/.exec(p);
  if (mm) {
    if (mm[1] !== 'codex') return json(res, 404, { error: `нет маршрута ${m} ${p}` }), true;
    const h = helperOf('codex');
    if (m === 'DELETE') {
      if (helperRun.codex.login) clearTimeout(helperRun.codex.login);
      helperRun.codex.login = null;
      const { login: _l, ...rest } = h;
      replaceHelper(rest);
      sendHelpers();
      return json(res, 200, rest), true;
    }
    if (m !== 'POST') return json(res, 405, { error: 'только POST и DELETE' }), true;
    if (h.state === 'missing') return json(res, 409, { error: 'Codex не установлен', details: [`Codex не установлен → ${HELPER_INSTALL.codex}`] }), true;
    const body = await readBody(req);
    const device = body.device === true;
    const login = { url: device ? 'https://auth.openai.com/codex/device' : 'https://auth.openai.com/oauth/authorize?client_id=mock', ...(device ? { code: 'K7QF-2M9D' } : {}), expires_at: new Date(Date.now() + LOGIN_MS).toISOString() };
    if (helperRun.codex.login) clearTimeout(helperRun.codex.login);
    const next = replaceHelper({ ...h, enabled: true, login });
    sendHelpers();
    helperRun.codex.login = setTimeout(() => {
      helperRun.codex.login = null;
      const cur = helperOf('codex');
      if (!cur?.login) return;
      replaceHelper(checkedHelper(cur, 'ready'));
      log('helper codex: вход через доску прошёл');
      sendHelpers();
    }, 8000);
    return json(res, 200, next), true;
  }
  mm = /^\/api\/helpers\/([^/]+)\/connect$/.exec(p);
  if (mm) {
    if (m !== 'POST') return json(res, 405, { error: 'только POST' }), true;
    const h = helperOf(mm[1]);
    if (!h) return json(res, 404, { error: `нет такой модели: ${mm[1]}` }), true;
    if (h.state === 'missing') return json(res, 409, { error: `${HELPER_NAME[h.id]} не установлен`, details: [`${HELPER_NAME[h.id]} не установлен → ${HELPER_INSTALL[h.id]}`] }), true;
    return json(res, 200, connectHelper(h)), true;
  }
  mm = /^\/api\/helpers\/([^/]+)$/.exec(p);
  if (mm) {
    if (m !== 'PATCH') return json(res, 405, { error: 'только PATCH' }), true;
    const h = helperOf(mm[1]);
    if (!h) return json(res, 404, { error: `нет такой модели: ${mm[1]}` }), true;
    const body = await readBody(req);
    if ('model' in body) {
      if (h.id === 'codex') return json(res, 400, { error: 'у Codex модель берётся из его config.toml' }), true;
      if (body.model !== null && typeof body.model !== 'string') return json(res, 400, { error: 'модель: нужна строка или null (самая сильная)' }), true;
      if (typeof body.model === 'string' && h.models && !h.models.includes(body.model)) return json(res, 400, { error: `модели ${body.model} нет в списке agy models` }), true;
    }
    if ('enabled' in body && typeof body.enabled !== 'boolean') return json(res, 400, { error: 'enabled: нужно true или false' }), true;
    let next = { ...h };
    if ('model' in body) next.model = body.model;
    if (body.enabled === false) {
      clearHelperTimers(h.id);
      const { login: _l, problem: _p, ...rest } = next;
      next = { ...rest, enabled: false, state: h.state === 'missing' ? 'missing' : 'off', plan: '', account: '' };
    }
    replaceHelper(next);
    if (body.enabled === true && !h.enabled) {
      if (h.state === 'missing') return json(res, 409, { error: `${HELPER_NAME[h.id]} не установлен`, details: [`${HELPER_NAME[h.id]} не установлен → ${HELPER_INSTALL[h.id]}`] }), true;
      return json(res, 200, connectHelper(next)), true;
    }
    sendHelpers();
    log(`helper ${h.id}:`, JSON.stringify(body));
    return json(res, 200, next), true;
  }
  return false;
}

// ---------- live-subagent review mock (T-395): POST / DELETE /api/tasks/:id/review ----------
const reviewTimers = new Map();
const reviewKey = (p, task) => `${p.repo.root}|${task}`;
function clearReviewTimers(p, task) {
  const set = reviewTimers.get(reviewKey(p, task));
  if (set) for (const t of set) clearTimeout(t);
  reviewTimers.delete(reviewKey(p, task));
}
function liveSessionOf(p, task) {
  let best = null;
  for (const s of state.sessions.values()) {
    if (s.project !== p || s.info.task !== task || !isLiveInfo(s.info)) continue;
    if (!best || s.info.updated > best.info.updated) best = s;
  }
  return best;
}
function startReview(p, t, agents) {
  const chosen = Array.isArray(agents) && agents.length ? agents : HELPER_IDS.map(helperOf).filter((h) => h && h.enabled && usableHelper(h)).map((h) => h.id);
  if (!chosen.length) return [409, { error: 'в настройках «Ревью» не включена ни одна модель' }];
  const sess = liveSessionOf(p, t.id);
  if (!sess) return [409, { error: `у задачи ${t.id} нет открытой сессии` }];
  if (sess.info.review?.state === 'running') return [409, { error: `ревью задачи ${t.id} уже идёт` }];
  clearReviewTimers(p, t.id);
  const busy = ['starting', 'running', 'background', 'limit', 'needs_input'].includes(sess.info.state);
  const nextState = busy ? 'queued' : 'running';
  sess.info.review = { state: nextState, agents: chosen };
  broadcast({ type: 'session', session: sess.info });
  if (nextState === 'running') {
    const timer = setTimeout(() => {
      delete sess.info.review;
      broadcast({ type: 'session', session: sess.info });
    }, 8000);
    reviewTimers.set(reviewKey(p, t.id), new Set([timer]));
  }
  return [202, { state: nextState, agents: chosen }];
}
function stopReview(p, task) {
  clearReviewTimers(p, task);
  const sess = liveSessionOf(p, task);
  if (sess?.info.review) {
    delete sess.info.review;
    broadcast({ type: 'session', session: sess.info });
  }
  return [200, { ok: true }];
}

/**
 * --real (T-208): the projects of the stand — the real folder's cards and records under REAL_PROJECTS roots, each with
 * REAL_LIVE live sessions (tasks in work first, then the newest of the queue and of the closed ones taken into work), chats from --chat-file and
 * terminals with TERM_LINES lines of history. The first project is the open one.
 */
function addRealProjects() {
  let chats = [];
  if (CHAT_FILE) {
    try {
      chats = JSON.parse(fs.readFileSync(CHAT_FILE, 'utf8')).filter((x) => Array.isArray(x) && x.length);
    } catch (e) {
      log(`--chat-file не прочитан: ${e.message}`);
    }
  }
  let nChat = 0;
  const screen = (title) => {
    const lines = [`\x1b[1;36m▌\x1b[0m \x1b[1mClaude Code\x1b[0m v2.1.316 \x1b[2m· ${title}\x1b[0m`];
    for (let i = 0; i < TERM_LINES; i++)
      lines.push(i % 7 === 0 ? `\x1b[32m●\x1b[0m Read(\x1b[1msrc/server/app.ts\x1b[0m) \x1b[2m⎿ ${120 + i} строк\x1b[0m` : `  ${'шаг '.repeat(1 + (i % 9))}\x1b[33m${i}\x1b[0m — строка истории терминала для замера`);
    return lines.join('\r\n') + '\r\n';
  };
  const roots = Array.from({ length: REAL_PROJECTS }, (_, i) => (i === 0 ? REAL_DIR : `${REAL_DIR}-${i + 1}`));
  for (const root of roots.slice().reverse()) {
    loadRepo(REAL_DIR, root);
    const p = current();
    const doing = [...p.tasks.values()].filter((t) => t.status === 'doing');
    const queue = [...p.tasks.values()].filter((t) => t.status === 'backlog').reverse();
    const done = [...p.tasks.values()].filter((t) => t.status === 'done').reverse();
    const picked = [...doing, ...queue, ...done].slice(0, REAL_LIVE);
    picked.forEach((t, i) => {
      t.status = 'doing';
      const st = ['waiting', 'running', 'background', 'waiting'][i % 4];
      const sess = seedSession(t.id, st, isoAgo(60 - i * 5), { last_message: `Работаю над «${t.title}»: шаг ${i + 1}.` }, screen(`${t.id} ${t.title}`));
      if (chats.length) sess.chatItems = chats[nChat++ % chats.length];
      if (TERM_STREAM && st === 'running') streamTerm(sess, `${t.id} ${t.title}`);
    });
  }
  use(projects.get(REAL_DIR));
  state.recent = [...roots, ...state.recent.filter((r) => !roots.includes(r))].slice(0, 8);
}

/** --term-stream: the output of a working Claude Code into the session's terminal, forever (see TERM_STREAM). */
function streamTerm(sess, title) {
  const history = [];
  for (let i = 0; i < Math.max(TERM_LINES, 40); i++) history.push(i % 7 === 0 ? `\x1b[32m●\x1b[0m Read(\x1b[1msrc/server/app.ts\x1b[0m) \x1b[2m⎿ ${120 + i} строк\x1b[0m` : `  ${'шаг '.repeat(1 + (i % 9))}\x1b[33m${i}\x1b[0m — строка вывода Claude Code`);
  let tick = 0;
  const spin = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
  if (TERM_STREAM === 'fullscreen') termWrite(sess, enc('\x1b[?1049h\x1b[H\x1b[2J' + history.slice(-28).join('\r\n')));
  const timer = setInterval(() => {
    if (!isLiveInfo(sess.info)) return clearInterval(timer);
    tick++;
    const status = `\x1b[38;5;174m${spin[tick % spin.length]}\x1b[0m Работаю… \x1b[2m(${tick} с · ↓ ${tick * 37} токенов · esc — прервать)\x1b[0m`;
    if (TERM_STREAM === 'fullscreen') {
      // the rows under the transcript redrawn in place
      termWrite(sess, enc(`\x1b[27;1H\x1b[2K${status}\x1b[29;1H\x1b[2K\x1b[2m›\x1b[0m `));
      if (tick % 10 === 0) termWrite(sess, enc(`\x1b[1;26r\x1b[26;1H\r\n${history[tick % history.length]}\x1b[r`));
      return;
    }
    if (tick % 20 === 0) {
      // the renderer lost track of the screen: clear it and print the whole output again
      history.push(`\x1b[36m●\x1b[0m Ответ ${tick}: ${'слово '.repeat(12)}`);
      termWrite(sess, enc('\x1b[2J\x1b[3J\x1b[H' + history.join('\r\n') + '\r\n' + status + '\r\n\x1b[2m›\x1b[0m '));
      return;
    }
    // its live part: up over the two lines, erase down, draw them again
    termWrite(sess, enc(`\x1b[1A\r\x1b[J${status}\r\n\x1b[2m›\x1b[0m `));
  }, 150);
  timer.unref?.();
}

// ---------- boot ----------------------------------------------------------------------------
if (REAL_DIR) addRealProjects();
else if (!NO_REPO) {
  loadRepo(FIXTURE_ROOT);
  // T-002 is `doing` with a session in the fixture → make it live (waiting) so the board shows an indicator
  const t2 = state.tasks.get('T-002');
  if (t2) {
    const sid = t2.sessions[0] ?? randomUUID();
    const sess = {
      info: { session_id: sid, task: 'T-002', state: 'waiting', started: t2.updated, updated: t2.updated, cwd: FIXTURE_ROOT, pid: 4242, cols: 120, rows: 30, worktree: false, last_message: 'Кэш в Map с TTL 60 с написан, тесты зелёные (6 passed). Жду тебя: писать запись решения через /done?' },
      project: current(),
      chunks: [], size: 0, attached: new Set(), timers: new Set(), line: '',
    };
    state.sessions.set(sid, sess);
    termWrite(sess, enc('\x1b[1;36m▌\x1b[0m \x1b[1mClaude Code\x1b[0m v2.1.306 \x1b[2m· T-002 Кэш ответов API\x1b[0m\r\n\x1b[2m(буфер восстановлен сервером)\x1b[0m\r\n\x1b[32m✓\x1b[0m npm test \x1b[2m→ exit 0 · 6 passed\x1b[0m\r\n\x1b[1mЖду тебя: писать запись решения через /done?\x1b[0m\r\n' + PROMPT));
  }
  if (CHAT_MODE === 'demo') addChatDemo();
  if (EXTRA_TASKS > 0) generateTasks(EXTRA_TASKS);
  if (AWAY_DEMO) addAwayDemo();
}

/** A session the open project starts with (no fake flow until typed into); its terminal shows `screen`. */
function seedSession(task, st, started, extra, screen) {
  const sid = randomUUID();
  const sess = {
    info: { session_id: sid, task, state: st, started, updated: started, cwd: state.repo.root, pid: 30000 + state.sessions.size, cols: 120, rows: 30, worktree: false, ...(onCodex(task) ? { agent: 'codex', codex_model: 'gpt-6-astra' } : {}), ...extra },
    project: current(),
    chunks: [],
    size: 0,
    attached: new Set(),
    timers: new Set(),
    line: '',
  };
  state.sessions.set(sid, sess);
  const t = task ? state.tasks.get(task) : null;
  if (t) t.sessions = [...t.sessions, sid];
  termWrite(sess, enc(screen + PROMPT));
  return sess;
}

/**
 * --away (T-030): two more projects where Claude works while the fixture is on the board — shop-api waits for an answer
 * (its T-004 and a chat), photo-sorter works on its T-006: the dot on the project button, «Открытые», rows of another
 * project in «Ждут тебя».
 */
function addAwayDemo() {
  const home = current();
  const at = (min) => nowIso(new Date(Date.now() - min * 60_000));
  loadRepo(FIXTURE_ROOT, 'C:\\Users\\dev\\shop-api');
  const t4 = state.tasks.get('T-004');
  if (t4) Object.assign(t4, { title: 'Импорт статей', status: 'doing', merge: 'none' });
  seedSession('T-004', 'waiting', at(40), { last_message: 'Импорт готов к разбору. Тебе: брать PDF целиком или только аннотации?', last_ask: 'Тебе: брать PDF целиком или только аннотации?' }, '\x1b[1;36m▌\x1b[0m \x1b[1mClaude Code\x1b[0m v2.1.306 \x1b[2m· T-004 Импорт статей\x1b[0m\r\n\x1b[1mТебе: брать PDF целиком или только аннотации?\x1b[0m\r\n');
  seedSession(null, 'needs_input', at(25), { chat: true, last_message: 'Нужно разрешение: Bash npm run fetch' }, '\x1b[1;36m▌\x1b[0m \x1b[1mClaude Code\x1b[0m v2.1.306 \x1b[2m· чат без задачи\x1b[0m\r\n\x1b[33m?\x1b[0m Разрешить Bash: \x1b[1mnpm run fetch\x1b[0m  \x1b[2m[y/n]\x1b[0m \r\n');
  loadRepo(FIXTURE_ROOT, 'C:\\Users\\dev\\photo-sorter');
  const t6 = state.tasks.get('T-006');
  if (t6) t6.title = 'Перенос сносок в конец главы';
  seedSession('T-006', 'running', at(10), { last_message: 'Переношу сноски: глава 3 из 12.' }, '\x1b[1;36m▌\x1b[0m \x1b[1mClaude Code\x1b[0m v2.1.306 \x1b[2m· T-006 Перенос сносок\x1b[0m\r\n\x1b[36m●\x1b[0m глава 3 из 12\r\n');
  use(home);
  state.recent = [home.repo.root, ...state.recent.filter((r) => r !== home.repo.root)].slice(0, 8);
}

/**
 * Opens `target` as the open project and broadcasts the state: the project's own data when the mock had it open before —
 * its sessions went on running meanwhile (T-030, as the real server: a switch ends nothing), else a fresh copy of the
 * fixture under that root.
 */
function openFolder(target) {
  const known = projects.get(target);
  if (known) {
    use(known);
    state.recent = [target, ...state.recent.filter((r) => r !== target)].slice(0, 8);
  } else loadRepo(FIXTURE_ROOT, target);
  broadcast({ type: 'state', state: appState() });
}

// ---------- http ----------------------------------------------------------------------------
function json(res, code, body) {
  const s = JSON.stringify(body);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(s) });
  res.end(s);
}
function readBody(req, limit = 1e6) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(new Error('invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

// ---------- Claude limits (GET /api/limits) ----------------------------------------
/** Scenario: `?usage=<name>` of the page that asks (Referer — one mock serves every screenshot), else --limits. */
function limitsScenario(req) {
  try {
    const ref = req.headers.referer ? new URL(req.headers.referer).searchParams.get('usage') : null;
    if (ref) return ref;
  } catch {
    /* no referer */
  }
  return LIMITS;
}
function mockLimits(name) {
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const min = 60_000;
  const h = 60 * min;
  const d = 24 * h;
  const win = (kind, used, resetsIn) => ({ kind, used, resets_at: resetsIn == null ? null : iso(now + resetsIn) });
  // the week of one model family (Anthropic's `limits[]` weekly_scoped → kind seven_day_model)
  const model = (name, used, resetsIn) => ({ ...win('seven_day_model', used, resetsIn), model: name });
  const fresh = iso(now - 20_000);
  switch (name) {
    case 'high':
      return { windows: [win('five_hour', 82, 47 * min), win('seven_day', 64, 2 * d + 5 * h), model('Fable', 31, 2 * d + 5 * h)], fetched_at: fresh };
    case 'full':
      return { windows: [win('five_hour', 100, 72 * min), win('seven_day', 93, 19 * h), model('Fable', 40, 19 * h)], fetched_at: fresh };
    case 'idle':
      return { windows: [win('five_hour', 0, null), win('seven_day', 3, 6 * d + 20 * h)], fetched_at: fresh };
    case 'stale':
      return { windows: [win('five_hour', 41, 25 * min), win('seven_day', 18, 3 * d)], fetched_at: iso(now - 2 * h - 14 * min), problem: 'expired' };
    case 'stale-high':
      return { windows: [win('five_hour', 86, 40 * min), win('seven_day', 72, 2 * d)], fetched_at: iso(now - 9 * min), problem: 'offline' };
    case 'passed':
      // read before the 5-hour window reset: its 95 % is no longer true
      return { windows: [win('five_hour', 95, -55 * min), win('seven_day', 47, 4 * d)], fetched_at: iso(now - 70 * min), problem: 'expired' };
    case 'model':
      return { windows: [win('five_hour', 22, 3 * h), win('seven_day', 41, 4 * d), model('Fable', 78, 4 * d)], fetched_at: fresh };
    case 'offline':
      return { windows: [win('five_hour', 34, 2 * h + 10 * min), win('seven_day', 12, 3 * d + 4 * h)], fetched_at: iso(now - 6 * min), problem: 'offline' };
    case 'nologin':
      return { windows: [], fetched_at: null, problem: 'no-login' };
    default:
      return { windows: [win('five_hour', 34, 2 * h + 10 * min), win('seven_day', 12, 3 * d + 4 * h), model('Fable', 6, 3 * d + 4 * h)], fetched_at: fresh };
  }
}

// ---------- the server process: GET /api/health, POST /api/shutdown (src/server/http.ts) ------------------------------
const liveSessions = () => [...state.sessions.values()].filter((s) => !['ended', 'crashed'].includes(s.info.state));
let stopping = false;

/** After the 202 is out — as `startServer`'s close(): the sockets first, then the sessions, then the port. */
function goQuiet() {
  log(`выключение по запросу: закрываю сессии (живых: ${liveSessions().length})`);
  for (const ws of clients) ws.terminate();
  clients.clear();
  for (const s of liveSessions()) killSession(s, 'server shutdown');
  server.closeAllConnections?.();
  server.close(() => {
    if (!RESTART_AFTER_MS) {
      log('сервер остановлен');
      process.exit(0);
    }
    log(`сервер остановлен; снова запущу через ${RESTART_AFTER_MS} мс`);
    setTimeout(() => {
      stopping = false;
      server.listen(PORT, '127.0.0.1', () => log(`mock снова на http://127.0.0.1:${PORT}`));
    }, RESTART_AFTER_MS);
  });
}

// ---------- access from other devices (T-034): the PC's status, pairing, the device listener ---------------------------
const REMOTE_URL = 'https://qed.example.com';
const isoIn = (ms) => new Date(Date.now() + ms).toISOString();
const remoteCheck = (kind, state, text, hint = '') => ({ kind, state, text, hint });
const CAA_RECORDS = [
  { host: 'qed', flags: 0, tag: 'issue', value: 'letsencrypt.org; validationmethods=dns-01' },
  { host: 'qed', flags: 0, tag: 'issuewild', value: ';' },
];

/** The RemoteStatus of a scenario (src/shared/api.ts); the actions below change it in place. */
function remoteScenario(name) {
  const devices = [
    { id: 'dev-iphone', name: 'iPhone · приложение', added: isoIn(-2 * 86_400_000), last_seen: isoIn(-20_000), online: true, push: true },
    { id: 'dev-mac', name: 'Mac · Safari', added: isoIn(-5 * 86_400_000), last_seen: isoIn(-2 * 3_600_000), online: false, push: false },
  ];
  const ok = {
    configured: true,
    mode: 'vps-ssh',
    url: REMOTE_URL,
    domain: 'qed.example.com',
    zone: 'example.com',
    checks: [
      remoteCheck('tunnel', 'ok', 'Канал до VPS: работает'),
      remoteCheck('dns', 'ok', 'Адрес: qed.example.com ведёт на VPS'),
      remoteCheck('cert', 'ok', 'Сертификат: действует до 21.01'),
      remoteCheck('caa', 'ok', 'Защита адреса: записи CAA на месте'),
      remoteCheck('path', 'ok', 'Вход снаружи: https://qed.example.com открывается'),
    ],
    dns_key: true,
    dns_provider: 'namesilo',
    cert: { state: 'valid', not_after: isoIn(89 * 86_400_000), renew_at: isoIn(59 * 86_400_000), step: null, problem: null },
    // the records go to the board only while the person has to add them (src/server/remote/service.ts)
    caa: [],
    devices,
    pairing: null,
  };
  switch (name) {
    case 'pairing':
      return { ...ok, pairing: { code: '482913', url: `${REMOTE_URL}/#pair=482913`, expires_at: isoIn(9 * 60_000 + 41_000), requests: [{ id: 'req-1', name: 'iPhone · Safari', at: isoIn(-15_000), check: '4821' }], failures: 1 } };
    case 'setup':
      return {
        ...ok,
        checks: [
          remoteCheck('tunnel', 'ok', 'Канал до VPS: работает'),
          remoteCheck('dns', 'fail', 'Адрес: qed.example.com не найден в DNS', 'сохрани ключ NameSilo или Cloudflare — QED поставит запись сам'),
          remoteCheck('cert', 'off', 'Сертификат: нет', 'сохрани ключ NameSilo или Cloudflare — QED получит сертификат сам'),
          remoteCheck('caa', 'off', 'Защита адреса: появится после первого сертификата'),
          remoteCheck('path', 'off', 'Вход снаружи: проверю, когда будет сертификат'),
        ],
        dns_key: false,
        dns_provider: null,
        cert: { state: 'none', not_after: null, renew_at: null, step: null, problem: null },
        devices: [],
      };
    case 'caa':
      return { ...ok, checks: ok.checks.map((c) => (c.kind === 'caa' ? remoteCheck('caa', 'warn', 'Защита адреса: записей CAA нет', 'добавь в NameSilo две записи CAA — они ниже') : c)), caa: CAA_RECORDS };
    case 'cloudflare':
      return {
        ...ok,
        dns_provider: 'cloudflare',
        checks: ok.checks.map((c) =>
          c.kind === 'caa'
            ? remoteCheck('caa', 'warn', 'Защита адреса: Cloudflare добавил свои записи CAA — сертификат на адрес может получить не только этот ПК', 'выключи Universal SSL: Cloudflare → SSL/TLS → Edge Certificates; сайты этой зоны через Cloudflare потеряют https')
            : c,
        ),
      };
    case 'off':
      return { ...ok, mode: 'local', configured: false, url: null, domain: null, zone: null, checks: [], dns_key: false, dns_provider: null, cert: { state: 'none', not_after: null, renew_at: null, step: null, problem: null }, caa: [], devices: [] };
    default:
      return ok;
  }
}
const remote = remoteScenario(REMOTE);
const sendRemote = () => broadcast({ type: 'remote', remote });
/** the fake device that claims a pairing window 3 s after the PC opened it */
let fakeClaim = null;

function openPairing(code = String(randomInt(0, 1_000_000)).padStart(6, '0')) {
  remote.pairing = { code, url: `${REMOTE_URL}/#pair=${code}`, expires_at: isoIn(10 * 60_000), requests: [], failures: 0 };
  clearTimeout(fakeClaim);
  fakeClaim = setTimeout(() => {
    if (!remote.pairing) return;
    remote.pairing.requests.push({ id: `req-${randomUUID().slice(0, 8)}`, name: 'iPhone · Safari', at: new Date().toISOString(), check: checkDigits(randomBytes(24).toString('base64url')) });
    sendRemote();
  }, 3000);
}

function setChecksAfterKey() {
  remote.checks = remote.checks.map((c) => (c.kind === 'dns' ? remoteCheck('dns', 'ok', 'Адрес: qed.example.com ведёт на VPS') : c));
}

/** The registrars as src/shared/labels.ts names them, and how long each publishes a record (DNS_PUBLISH_TIME). */
const DNS_PROVIDER_MOCK = { namesilo: { label: 'NameSilo', publish: 'до 15 мин' }, cloudflare: { label: 'Cloudflare', publish: 'до 5 мин' } };

/** «Получить сейчас» / a new key: the certificate goes through the real steps' words, a few seconds each. */
function issueCert() {
  const p = DNS_PROVIDER_MOCK[remote.dns_provider];
  if (!p) return;
  const steps = [`проверяю адрес в ${p.label}`, 'ставлю запись в DNS', `жду, пока ${p.label} опубликует запись — ${p.publish}`, 'Let’s Encrypt проверяет', 'получаю сертификат'];
  const had = remote.cert.state === 'valid';
  let i = 0;
  const next = () => {
    if (i < steps.length) {
      remote.cert = { ...remote.cert, state: had ? 'renewing' : 'issuing', step: steps[i++] };
      remote.checks = remote.checks.map((c) => (c.kind === 'cert' ? remoteCheck('cert', 'wait', `Сертификат: ${remote.cert.step}`) : c));
      sendRemote();
      setTimeout(next, 1500);
      return;
    }
    remote.cert = { state: 'valid', not_after: isoIn(90 * 86_400_000), renew_at: isoIn(60 * 86_400_000), step: null, problem: null };
    remote.checks = remote.checks.map((c) => (c.kind === 'cert' ? remoteCheck('cert', 'ok', 'Сертификат: действует, продлится сам') : c.kind === 'path' ? remoteCheck('path', 'ok', 'Вход снаружи: https://qed.example.com открывается') : c));
    sendRemote();
  };
  next();
}

/** PAIR_CHECK_DIGITS (4) digits of a claim's secret — as the real server (src/server/remote/devices.ts `checkDigits`). */
function checkDigits(request) {
  return String(createHash('sha256').update(`qed-pair-check:${request}`).digest().readUInt32BE(0) % 10_000).padStart(4, '0');
}

/** The VAPID public key of the mock: a real P-256 point (a browser refuses anything else in pushManager.subscribe). */
const VAPID_PUBLIC = (() => {
  const jwk = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'jwk' });
  return Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64url');
})();

// the device listener (--device): who is paired, the pairing window, the claims
const DEVICE_COOKIE_MOCK = 'qed-mock-device';
const mockDevices = new Map(); // secret → device
const defaultDevice = {
  id: 'dev-android',
  name: 'Android · Chrome',
  added: isoIn(-86_400_000),
  last_seen: new Date().toISOString(),
  online: true,
  push: false,
  permissions: { board: true, files: false, commands: false, settings: process.argv.includes('--device-settings') },
};
let defaultRevoked = DEVICE_MODE !== 'paired';
const devicePairing = { code: PAIR_CODE, open: true, failures: 0, lastClaim: 0, expires: Date.now() + 10 * 60_000 };
const claims = new Map(); // request secret → { state, name, device?, secret? }

function cookieOf(req, name) {
  const m = new RegExp(`(?:^|;\\s*)${name}=([^;]*)`).exec(req.headers.cookie || '');
  return m ? decodeURIComponent(m[1]) : null;
}
/** The device a request comes from; null — no access. */
function deviceOf(req) {
  if (!defaultRevoked) return defaultDevice;
  const secret = cookieOf(req, DEVICE_COOKIE_MOCK);
  return (secret && mockDevices.get(secret)) || null;
}
function decideClaim(secretOfClaim, approve) {
  const c = claims.get(secretOfClaim);
  if (!c || c.state !== 'waiting') return false;
  if (approve) {
    const secret = randomBytes(24).toString('base64url');
    c.device = { id: `dev-${randomUUID().slice(0, 8)}`, name: c.name, added: new Date().toISOString(), last_seen: null, online: false, push: false };
    c.secret = secret;
    mockDevices.set(secret, c.device);
    c.state = 'approved';
    devicePairing.open = false;
  } else c.state = 'rejected';
  log(`привязка ${approve ? 'разрешена' : 'отклонена'}: ${c.name}`);
  return true;
}
/** The PC revokes every device (and the default one): their sockets close with WS_CLOSE_UNPAIRED (4401). */
function revokeDevices() {
  defaultRevoked = true;
  mockDevices.clear();
  for (const ws of clients) ws.close(4401, 'unpaired');
}

/** Routes of the access from other devices; true — answered. */
async function remoteRoute(req, res, url) {
  const p = url.pathname;
  const m = req.method;
  if (DEVICE_MODE) return deviceRoute(req, res, url);
  if (REMOTE === 'old' && (p === '/api/me' || p.startsWith('/api/remote'))) return json(res, 404, { error: `нет маршрута ${m} ${p}` }), true;
  if (p.startsWith('/api/pair/') || p === '/api/push') return json(res, 400, { error: 'это маршрут других устройств — на ПК его нет', code: 'device-only' }), true;
  if (m === 'GET' && p === '/api/me') return json(res, 200, { where: 'pc', remote_url: remote.configured ? REMOTE_URL : null }), true;
  if (!p.startsWith('/api/remote')) return false;
  if (remote.pairing && Date.parse(remote.pairing.expires_at) <= Date.now()) remote.pairing = null;
  if (m === 'GET' && p === '/api/remote') return json(res, 200, remote), true;
  if (!remote.configured) return json(res, 409, { error: 'доступ с других устройств не настроен (qed remote vps)' }), true;
  if (p === '/api/remote/dns-key') {
    if (m === 'PUT') {
      const body = await readBody(req);
      const key = typeof body.key === 'string' ? body.key.trim() : '';
      const provider = body.provider;
      if (!Object.hasOwn(DNS_PROVIDER_MOCK, provider)) return json(res, 400, { error: 'такого регистратора QED не знает → выбери NameSilo или Cloudflare' }), true;
      await new Promise((r) => setTimeout(r, 700)); // the real server asks the registrar
      if (!key || /bad|плох/i.test(key)) {
        const error =
          provider === 'cloudflare'
            ? 'Cloudflare не принял ключ → создай новый токен: Cloudflare → My Profile → API Tokens → Create Token → шаблон «Edit zone DNS»'
            : 'NameSilo не принял ключ — проверь его: NameSilo → API Manager';
        return json(res, 400, { error }), true;
      }
      remote.dns_key = true;
      remote.dns_provider = provider;
      setChecksAfterKey();
      if (remote.cert.state !== 'valid') setTimeout(issueCert, 300);
    } else if (m === 'DELETE') {
      remote.dns_key = false;
      remote.dns_provider = null;
    }
    sendRemote();
    return json(res, 200, remote), true;
  }
  if (m === 'POST' && p === '/api/remote/cert') {
    if (!remote.dns_key) return json(res, 409, { error: 'сертификат не запрошен: сначала сохрани ключ NameSilo или Cloudflare — без него сертификат не получить' }), true;
    setTimeout(issueCert, 200);
    return json(res, 200, remote), true;
  }
  if (m === 'POST' && p === '/api/remote/check') {
    await new Promise((r) => setTimeout(r, 600));
    return json(res, 200, remote), true;
  }
  if (p === '/api/remote/pairing') {
    if (m === 'POST' && !remote.pairing) openPairing();
    if (m === 'DELETE') {
      clearTimeout(fakeClaim);
      remote.pairing = null;
    }
    sendRemote();
    return json(res, 200, remote), true;
  }
  if (m === 'POST' && p === '/api/remote/pairing/decide') {
    const body = await readBody(req);
    const r = remote.pairing?.requests.find((x) => x.id === body.request);
    if (!r) return json(res, 404, { error: 'заявки уже нет — устройство начнёт привязку заново' }), true;
    if (body.approve === true) {
      remote.devices = [...remote.devices, { id: `dev-${randomUUID().slice(0, 8)}`, name: r.name, added: new Date().toISOString(), last_seen: new Date().toISOString(), online: true, push: false }];
      clearTimeout(fakeClaim);
      remote.pairing = null;
    } else remote.pairing.requests = remote.pairing.requests.filter((x) => x !== r);
    sendRemote();
    return json(res, 200, remote), true;
  }
  const dm = /^\/api\/remote\/devices\/([^/]+)$/.exec(p);
  if (m === 'DELETE' && dm) {
    remote.devices = remote.devices.filter((d) => d.id !== decodeURIComponent(dm[1]));
    sendRemote();
    return json(res, 200, remote), true;
  }
  if (m === 'PATCH' && dm) {
    const device = remote.devices.find((d) => d.id === decodeURIComponent(dm[1]));
    if (!device) return json(res, 404, { error: 'нет такого устройства' }), true;
    const patch = await readBody(req);
    if (!patch || !Object.keys(patch).length || Object.entries(patch).some(([k, v]) => !['board', 'files', 'commands', 'settings'].includes(k) || typeof v !== 'boolean'))
      return json(res, 400, { error: 'проверь права устройства' }), true;
    device.permissions = { board: true, files: false, commands: false, settings: false, ...device.permissions, ...patch };
    if (!device.permissions.board) device.push = false;
    sendRemote();
    return json(res, 200, remote), true;
  }
  return json(res, 404, { error: `нет маршрута ${m} ${p}` }), true;
}

/** The device listener: no login for /api/me, /api/pair/*, /api/ping and the mock's own; 401 'unpaired' for the rest. */
async function deviceRoute(req, res, url) {
  const p = url.pathname;
  const m = req.method;
  if (p.startsWith('/mock/')) {
    if (m === 'POST' && p === '/mock/pair/decide') {
      const approve = url.searchParams.get('approve') !== '0';
      const waiting = [...claims.entries()].filter(([, c]) => c.state === 'waiting');
      for (const [s] of waiting) decideClaim(s, approve);
      return json(res, 200, { decided: waiting.length, approve }), true;
    }
    if (m === 'POST' && p === '/mock/pair/open') {
      Object.assign(devicePairing, { open: true, failures: 0, expires: Date.now() + 10 * 60_000 });
      return json(res, 200, { code: devicePairing.code }), true;
    }
    if (m === 'POST' && p === '/mock/revoke') {
      revokeDevices();
      return json(res, 200, { ok: true }), true;
    }
    return json(res, 404, { error: 'нет такого' }), true;
  }
  if (!p.startsWith('/api/')) return false;
  const dev = deviceOf(req);
  if (p === '/api/me') {
    if (m === 'DELETE') {
      if (!dev) return json(res, 401, { error: 'устройство не привязано', code: 'unpaired' }), true;
      if (dev === defaultDevice) defaultRevoked = true;
      else mockDevices.delete(cookieOf(req, DEVICE_COOKIE_MOCK));
      setTimeout(() => {
        for (const ws of clients) ws.close(4401, 'unpaired');
      }, 50);
      res.writeHead(204, { 'set-cookie': `${DEVICE_COOKIE_MOCK}=; Path=/; Max-Age=0` });
      res.end();
      return true;
    }
    if (!dev) return json(res, 401, { error: 'это устройство не привязано к доске', code: 'unpaired' }), true;
    return json(res, 200, { where: 'device', device: dev, remote_url: REMOTE_URL }), true;
  }
  if (m === 'GET' && p === '/api/ping') return json(res, 200, { app: 'qed', n: url.searchParams.get('n') || '' }), true;
  if (m === 'POST' && p === '/api/pair/claim') {
    const body = await readBody(req);
    const now = Date.now();
    if (now - devicePairing.lastClaim < 1000) return json(res, 429, { error: 'слишком часто — подожди секунду' }), true;
    devicePairing.lastClaim = now;
    if (!devicePairing.open || now > devicePairing.expires)
      return json(res, 403, { error: 'привязка не включена — на ПК: Настройки → Доступ с других устройств → «Привязать устройство»' }), true;
    const code = String(body.code ?? '').replace(/\s+/g, '');
    if (code !== devicePairing.code) {
      devicePairing.failures++;
      if (devicePairing.failures >= 5) {
        devicePairing.open = false;
        return json(res, 429, { error: 'слишком много неверных кодов — начни привязку на ПК заново', code: 'too-many' }), true;
      }
      return json(res, 400, { error: 'неверный код — проверь цифры на экране ПК' }), true;
    }
    const name = String(body.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 40) || 'Устройство';
    const request = randomBytes(24).toString('base64url');
    claims.set(request, { state: 'waiting', name });
    log(`заявка на привязку: ${name}`);
    if (PAIR_RESULT !== 'wait') {
      setTimeout(() => {
        const c = claims.get(request);
        if (!c || c.state !== 'waiting') return;
        if (PAIR_RESULT === 'expired') c.state = 'expired';
        else decideClaim(request, PAIR_RESULT !== 'rejected');
      }, PAIR_DECIDE_MS);
    }
    return json(res, 200, { request, check: checkDigits(request) }), true;
  }
  if (m === 'GET' && p === '/api/pair/status') {
    const c = claims.get(url.searchParams.get('request') || '');
    if (!c) return json(res, 404, { error: 'заявка не найдена' }), true;
    if (c.state === 'approved') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'set-cookie': `${DEVICE_COOKIE_MOCK}=${encodeURIComponent(c.secret)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=34560000` });
      res.end(JSON.stringify({ state: 'approved', device: c.device }));
      return true;
    }
    return json(res, 200, { state: c.state }), true;
  }
  if (!dev) return json(res, 401, { error: 'это устройство не привязано к доске', code: 'unpaired' }), true;
  if (p === '/api/push') {
    if (m === 'GET') return json(res, 200, { public_key: VAPID_PUBLIC }), true;
    if (m === 'PUT') {
      const body = await readBody(req);
      if (!body.endpoint || !body.keys?.p256dh || !body.keys?.auth) return json(res, 400, { error: 'подписка без ключей' }), true;
      dev.push = true;
      log(`уведомления включены: ${dev.name} → ${String(body.endpoint).slice(0, 40)}…`);
    } else if (m === 'DELETE') dev.push = false;
    res.writeHead(204);
    res.end();
    return true;
  }
  if (p === '/api/shutdown' || p === '/api/repos/pick' || p.startsWith('/api/remote')) return json(res, 403, { error: 'это можно только на ПК', code: 'pc-only' }), true;
  if (
    m !== 'GET' &&
    m !== 'HEAD' &&
    (p === '/api/settings' ||
      p === '/api/update' ||
      p === '/api/helpers' ||
      p.startsWith('/api/helpers/') ||
      p === '/api/providers' ||
      p.startsWith('/api/providers/') ||
      ((p === '/api/voice' || p.startsWith('/api/voice/')) && p !== '/api/voice/transcribe') ||
      p === '/api/roles' ||
      p.startsWith('/api/roles/') ||
      p === '/api/profiles' ||
      p.startsWith('/api/profiles/')) &&
    dev.permissions?.settings !== true
  )
    return json(res, 403, { error: 'это можно только на ПК', code: 'pc-only' }), true;
  return false;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const p = url.pathname;
  const m = req.method;
  try {
    // the voice input's requests and recognitions (T-166)
    if (m === 'GET' && p === '/mock/voice') return json(res, 200, voiceCount);
    if (m === 'POST' && p === '/mock/voice-drop') {
      const n = voiceSockets.size;
      for (const sock of voiceSockets) sock.destroy();
      voiceSockets.clear();
      return json(res, 200, { dropped: n });
    }
    // checks of the chat (T-053): a dropped connection, a missed change
    if (m === 'POST' && p === '/mock/drop') {
      const n = clients.size;
      for (const ws of clients) ws.terminate();
      log(`соединения сброшены: ${n}`);
      return json(res, 200, { dropped: n });
    }
    if (m === 'POST' && p === '/mock/chat-gap') {
      const id = url.searchParams.get('session');
      const task = url.searchParams.get('task');
      const s = id ? state.sessions.get(id) : [...state.sessions.values()].find((x) => x.info.task === task && isLiveInfo(x.info));
      if (!s || NO_CHAT) return json(res, 404, { error: 'сессия не найдена' });
      chatOf(s).skip++;
      return json(res, 200, { session: s.info.session_id, skip: s.chat.skip });
    }
    // T-072: the scenarios of Codex / Antigravity and of a task's second opinion, switched while the boards are open
    if (m === 'POST' && p === '/mock/helpers') {
      const name = url.searchParams.get('s') || '';
      if (!HELPER_SCENARIOS.includes(name)) return json(res, 400, { error: `сценарий: один из ${HELPER_SCENARIOS.join(', ')}` });
      setHelperScenario(name);
      sendHelpers();
      log(`helpers: ${name}`);
      return json(res, 200, { helpers });
    }
    if (await remoteRoute(req, res, url)) return;
    if (await helperRoute(req, res, url)) return;
    if (await voiceRoute(req, res, url)) return;
    if (await providerRoute(req, res, url)) return;
    if (!OLD_SERVER && m === 'GET' && p === '/api/health') {
      const live = liveSessions();
      return json(res, 200, { app: 'qed', version: '0.0.0-mock', pid: process.pid, live: live.length, waiting: live.filter((s) => ['waiting', 'needs_input'].includes(s.info.state)).length });
    }
    if (!OLD_SERVER && p === '/api/shutdown') {
      if (m !== 'POST') return json(res, 405, { error: 'только POST' });
      if (stopping) return json(res, 409, { error: 'сервер уже выключается' });
      stopping = true;
      res.once('finish', () => setImmediate(goQuiet));
      return json(res, 202, { ok: true, live: liveSessions().length });
    }
    if (m === 'GET' && p === '/api/state') return json(res, 200, appState(url.searchParams.get('records') === '1'));
    if (m === 'GET' && p === '/api/repos') return json(res, 200, { recent: state.recent, current: state.repo ? state.repo.root : null });
    if (p === '/api/projects' && (m === 'GET' || m === 'PATCH')) {
      if (m === 'PATCH') {
        const body = await readBody(req);
        const abs = (v) => typeof v === 'string' && /^([A-Za-z]:[\\/]|\/)/.test(v.trim());
        if (body.pinned !== undefined && (!Array.isArray(body.pinned) || !body.pinned.every(abs))) return json(res, 400, { error: 'проекты: pinned — список папок проектов' });
        if (body.name !== undefined && (!body.name || !abs(body.name.root) || (body.name.name !== null && typeof body.name.name !== 'string'))) return json(res, 400, { error: 'проекты: name — объект { root, name }' });
        if (LATENCY_MS) await new Promise((r) => setTimeout(r, LATENCY_MS));
        if (body.pinned) projectPrefs.pinned = body.pinned.filter((r, i, a) => a.findIndex((x) => prefKey(x) === prefKey(r)) === i);
        if (body.name) {
          const { root } = body.name;
          const n = (body.name.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
          projectPrefs.names = Object.fromEntries(Object.entries(projectPrefs.names).filter(([r]) => prefKey(r) !== prefKey(root)));
          if (n && n !== String(root).split(/[\\/]/).filter(Boolean).pop()) projectPrefs.names[root] = n;
        }
        log('projects', JSON.stringify(projectPrefs));
        broadcast({ type: 'state', state: appState() });
      }
      return json(res, 200, { pinned: [...projectPrefs.pinned], names: { ...projectPrefs.names } });
    }
    if (!OLD_SERVER && p === '/api/session-order' && (m === 'GET' || m === 'PATCH')) {
      if (m === 'PATCH') {
        const body = await readBody(req);
        const abs = (v) => typeof v === 'string' && /^([A-Za-z]:[\\/]|\/)/.test(v.trim());
        if (body.group !== null && !abs(body.group)) return json(res, 400, { error: 'порядок сессий: group — полный путь к папке проекта или null (без проекта)' });
        if (!Array.isArray(body.ids) || !body.ids.every((x) => typeof x === 'string' && x.trim())) return json(res, 400, { error: 'порядок сессий: ids — непустые строки с номерами сессий' });
        if (LATENCY_MS) await new Promise((r) => setTimeout(r, LATENCY_MS));
        setMockSessionOrder(orderGroupKeyOf(body.group), body.ids);
        const snap = sessionOrderSnapshot();
        log('session-order', JSON.stringify(snap));
        broadcast({ type: 'session-order', order: snap });
      }
      return json(res, 200, sessionOrderSnapshot());
    }
    if (m === 'GET' && p === '/api/limits') return json(res, 200, mockLimits(limitsScenario(req)));
    if (m === 'GET' && p === '/api/chats') return json(res, 200, { chats: listPastChats() });
    if (p === '/api/settings' && (m === 'GET' || m === 'PATCH')) {
      if (m === 'PATCH') {
        const body = await readBody(req);
        for (const [k, v] of Object.entries(body)) {
          if (k === 'chat_effort' || k === 'link_effort') {
            if (v !== null && !EFFORTS.includes(v)) return json(res, 400, { error: `настройки: глубина размышлений ${JSON.stringify(v)} — нужна одна из: ${EFFORTS.join(', ')} (null — не выбрана)` });
          } else if (k === 'link_profile' || k === 'chat_profile') {
            if (v !== null && (typeof v !== 'string' || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(v))) return json(res, 400, { error: `настройки: профиль ${JSON.stringify(v)} — нужен номер профиля или модели провайдера (null — не выбран)` });
          } else if (k === 'link_model' || k === 'chat_model') {
            if (v !== null && (typeof v !== 'string' || !/^[A-Za-z0-9][\w.:@/[\]-]*$/.test(v))) return json(res, 400, { error: `настройки: модель ${JSON.stringify(v)} — нужно имя модели Claude Code одним словом (null — не выбрана)` });
            // like the real server: checked whenever the list was read
            if (v !== null && (MODELS === 'ok' || MODELS === 'slow') && !mockModels().some((x) => x.value === v)) return json(res, 400, { error: `настройки: модели ${v} нет в списке Claude Code — выбери из списка` });
          } else if (k === 'limit_sleep' || k === 'idle_sleep' || k === 'draft_sync' || k === 'chat_loose' || k === 'claude_notify' || k === 'long_paste_file') {
            if (typeof v !== 'boolean') return json(res, 400, { error: `настройки: ${k} ${JSON.stringify(v)} — нужно true или false` });
          } else if (k === 'idle_sleep_minutes') {
            if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 10080) return json(res, 400, { error: `настройки: время простоя ${JSON.stringify(v)} — нужно целое число минут от 1 до 10080` });
          } else if (k === 'long_paste_threshold') {
            if (typeof v !== 'number' || !Number.isInteger(v) || v < 100 || v > 50000) return json(res, 400, { error: `настройки: порог длинной вставки ${JSON.stringify(v)} — нужно целое число символов от 100 до 50000` });
          } else if (k === 'subagent_max_per_parent') {
            if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 50) return json(res, 400, { error: `настройки: лимит субагентов на чат ${JSON.stringify(v)} — нужно целое число от 1 до 50` });
          } else if (k === 'long_paste_mode') {
            if (v !== 'file' && v !== 'inline') return json(res, 400, { error: `настройки: режим длинной вставки ${JSON.stringify(v)} — нужен file или inline` });
          } else if (k === 'chat_agent') {
            if (v !== 'claude' && v !== 'codex') return json(res, 400, { error: `настройки: агент ${JSON.stringify(v)} — нужен claude или codex` });
          } else if (k === 'codex_model') {
            if (v !== null && (CODEX !== 'ok' || !CODEX_MODELS.some((x) => x.value === v))) return json(res, 400, { error: `настройки: модели ${v} нет в списке Codex — выбери из списка` });
          } else if (k === 'codex_effort') {
            if (v !== null && !CODEX_EFFORTS.includes(v)) return json(res, 400, { error: `настройки: глубина Codex ${JSON.stringify(v)} — нужна одна из: ${CODEX_EFFORTS.join(', ')} (null — не выбрана)` });
          } else if (k === 'limits_dynamic') {
            if (typeof v !== 'boolean') return json(res, 400, { error: `настройки: limits_dynamic — нужно true или false` });
          } else if (k === 'limits_agent') {
            if (v !== null && !['claude', 'codex', 'antigravity'].includes(v)) return json(res, 400, { error: `настройки: неверный агент ${JSON.stringify(v)}` });
          } else if (k === 'limits_hidden_agents') {
            if (!Array.isArray(v) || v.some((a) => !['claude', 'codex', 'antigravity'].includes(a))) return json(res, 400, { error: 'настройки: неверный список скрытых агентов' });
          } else if (k === 'limits_hidden_windows' || k === 'limits_header_windows') {
            if (!v || typeof v !== 'object' || Array.isArray(v)) return json(res, 400, { error: `настройки: ${k} — нужен объект` });
          } else return json(res, 400, { error: `настройки: неизвестная настройка ${k}` });
        }
        if (LATENCY_MS) await new Promise((r) => setTimeout(r, LATENCY_MS));
        for (const k of ['chat_effort', 'link_model', 'link_effort', 'link_profile', 'chat_model', 'chat_profile', 'limit_sleep', 'idle_sleep', 'idle_sleep_minutes', 'chat_loose', 'claude_notify', 'long_paste_file', 'long_paste_threshold', 'long_paste_mode', 'subagent_max_per_parent', 'chat_agent', 'codex_model', 'codex_effort', 'limits_dynamic', 'limits_agent', 'limits_hidden_agents', 'limits_hidden_windows', 'limits_header_windows']) if (k in body) boardSettings[k] = body[k];
        // T-211: a model clears the profile of its pair and back, as the real server does
        for (const [m, pr] of [['link_model', 'link_profile'], ['chat_model', 'chat_profile']]) {
          if (body[m] != null && !(pr in body)) boardSettings[pr] = null;
          if (body[pr] != null && !(m in body)) boardSettings[m] = null;
        }
        // T-148: every board learns it at once; off — the drafts are forgotten
        if ('draft_sync' in body && body.draft_sync !== boardSettings.draft_sync) {
          boardSettings.draft_sync = body.draft_sync;
          if (!body.draft_sync) drafts.clear();
          broadcast(draftsMessage());
        }
        log('settings', JSON.stringify(boardSettings));
      }
      const resp = {
        settings: { ...boardSettings },
        inherited_effort: INHERITED_EFFORT,
        link_inherited: LINK_INHERITED,
        effective_projects_dir: '~/Projects',
        effective_artifacts_dir: '~/qed-files',
        ...(OLD_SERVER ? {} : { session_agents: ['claude', 'codex', 'antigravity'] }),
      };
      if (m === 'PATCH') broadcast({ type: 'settings', settings: resp });
      return json(res, 200, resp);
    }
    // T-329: a picture attached by the person to a chat message (`GET|HEAD /api/sessions/:id/image?item=&index=`)
    if ((m === 'GET' || m === 'HEAD') && /^\/api\/sessions\/[^/]+\/image$/.test(p)) {
      const sid = decodeURIComponent(p.slice('/api/sessions/'.length, -'/image'.length));
      const item = url.searchParams.get('item') ?? '';
      const rawIdx = url.searchParams.get('index') ?? '';
      if (!item) return json(res, 400, { error: 'какое сообщение — нужен ?item=' });
      if (!/^\d+$/.test(rawIdx)) return json(res, 400, { error: 'номер картинки — целое число от 0' });
      const idx = Number(rawIdx);
      const sess = [...state.sessions.values()].find((x) => x.info.session_id === sid);
      const list = sess?.chat?.userImages?.get(item);
      const img = list?.[idx];
      if (!img) return json(res, 404, { error: 'этой картинки в чате нет' });
      const etag = `"${createHash('sha1').update(img.bytes).digest('hex').slice(0, 16)}"`;
      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', 'private, max-age=86400');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304);
        return res.end();
      }
      res.writeHead(200, { 'Content-Type': img.type, 'Content-Length': String(img.bytes.length) });
      if (m === 'HEAD') return res.end();
      return res.end(img.bytes);
    }
    // T-206: a file Claude named — only the demo's files; Range as the real server answers it (a video seeks)
    if ((m === 'GET' || m === 'HEAD') && /^\/api\/sessions\/[^/]+\/file$/.test(p)) {
      const want = url.searchParams.get('path') ?? '';
      const f = [...MOCK_FILES, ...MOCK_SENT_FILES, ...MOCK_SENT_DOCS, ...MOCK_SENT_DATA].find((x) => x.path === want);
      if (!f) return json(res, 404, { error: 'этого файла в чате нет' });
      const st = fs.statSync(f.path);
      const size = st.size;
      res.setHeader('ETag', mockEtag(st));
      res.setHeader('Cache-Control', 'private, no-cache');
      const r = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
      const start = r && r[1] ? Number(r[1]) : 0;
      const end = r && r[2] ? Math.min(Number(r[2]), size - 1) : size - 1;
      const name = encodeURIComponent(f.name);
      const head = { 'Content-Type': MOCK_FILE_TYPE[path.extname(f.path)] ?? 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Content-Length': String(end - start + 1), 'Content-Disposition': `${url.searchParams.get('download') === '1' || f.kind === 'file' ? 'attachment' : 'inline'}; filename*=UTF-8''${name}` };
      if (f.kind === 'page') head['Content-Security-Policy'] = "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals; frame-ancestors 'none'";
      if (r && start >= size) return (res.writeHead(416, { 'Content-Range': `bytes */${size}` }), res.end());
      res.writeHead(r ? 206 : 200, r ? { ...head, 'Content-Range': `bytes ${start}-${end}/${size}` } : head);
      if (m === 'HEAD') return res.end();
      fs.createReadStream(f.path, { start, end }).pipe(res);
      return;
    }
    // T-309: the viewer saves an edited file (a copy in the folder of this run) — If-Match as the real server checks it
    if (m === 'PUT' && /^\/api\/sessions\/[^/]+\/file$/.test(p)) {
      const want = url.searchParams.get('path') ?? '';
      const f = [...MOCK_FILES, ...MOCK_SENT_FILES, ...MOCK_SENT_DOCS, ...MOCK_SENT_DATA].find((x) => x.path === want);
      if (!f) return json(res, 404, { error: 'этого файла в чате нет' });
      const chunks = [];
      for await (const c of req) chunks.push(c);
      if (req.headers['if-match'] !== mockEtag(fs.statSync(f.path))) return json(res, 409, { error: 'файл изменился на диске, пока ты его правил — открой его заново', code: 'changed' });
      fs.writeFileSync(f.path, Buffer.concat(chunks));
      const st = fs.statSync(f.path);
      log('file/save', f.path, st.size);
      return json(res, 200, { etag: mockEtag(st), size: st.size });
    }
    // T-309: a SQLite base of the chat — its tables and a page of rows, or a query's rows (read only)
    if ((m === 'GET' || m === 'POST') && /^\/api\/sessions\/[^/]+\/file\/db$/.test(p)) {
      const body = m === 'POST' ? await readBody(req) : {};
      const want = m === 'POST' ? body.path : url.searchParams.get('path') ?? '';
      const f = MOCK_SENT_DATA.find((x) => x.path === want);
      if (!f) return json(res, 404, { error: 'этого файла в чате нет' });
      return mockDb(res, f.path, m === 'POST' ? { sql: String(body.sql ?? '') } : { table: url.searchParams.get('table') || undefined, offset: Number(url.searchParams.get('offset') || 0), limit: Number(url.searchParams.get('limit') || 500) });
    }
    if (m === 'POST' && /^\/api\/sessions\/[^/]+\/file\/ticket$/.test(p)) {
      const body = await readBody(req);
      const f = [...MOCK_FILES, ...MOCK_SENT_FILES, ...MOCK_SENT_DOCS, ...MOCK_SENT_DATA].find((x) => x.path === body.path);
      if (!f) return json(res, 404, { error: 'этого файла в чате нет' });
      return json(res, 200, { ticket: 'mock-file-ticket', expires_at: new Date(Date.now() + 300_000).toISOString() });
    }
    if (m === 'POST' && /^\/api\/sessions\/[^/]+\/file\/open$/.test(p)) {
      const body = await readBody(req);
      log('file/open', body.path);
      res.writeHead(204);
      return res.end();
    }
    // what Claude Code takes after «/» (T-078): the same rows for every session, the first read of the run ~0.5 s
    const cmdsOf = /^\/api\/sessions\/[^/]+\/commands$/.exec(p);
    if (m === 'GET' && cmdsOf) {
      if (NO_CHAT) return json(res, 404, { error: 'не найдено' });
      if (!commandsRead) await new Promise((r) => setTimeout(r, 500));
      commandsRead = true;
      return json(res, 200, { commands: mockCommands(), fetched_at: new Date().toISOString() });
    }
    // T-229: Codex's models, as the real server answers them from `model/list` (src/server/codex/models.ts)
    if (m === 'GET' && p === '/api/codex/models') {
      if (CODEX === 'old') return json(res, 404, { error: `нет маршрута ${m} ${p}` });
      if (CODEX === 'none') return json(res, 200, { models: [], fetched_at: null, problem: 'no-login' });
      return json(res, 200, { models: CODEX_MODELS, fetched_at: new Date().toISOString() });
    }
    if (m === 'GET' && p === '/api/models') {
      if (MODELS === 'slow') await new Promise((r) => setTimeout(r, 1500));
      if (MODELS === 'none') return json(res, 200, { models: [], fetched_at: null, problem: 'no-claude' });
      if (MODELS === 'old') return json(res, 200, { models: [], fetched_at: null, problem: 'old-claude' });
      if (MODELS === 'fail') return json(res, 200, { models: [], fetched_at: null, problem: 'timeout' });
      return json(res, 200, { models: mockModels(), fetched_at: new Date().toISOString() });
    }
    // T-293: the agent roles, as the real server answers them (src/server/roles.ts); the rules come after a pause
    if (p === '/api/roles/log' && m === 'GET') return json(res, 200, { entries: roleLog(), file: ROLE_LOG });
    if (p === '/api/roles/rules' && m === 'POST') {
      const body = await readBody(req);
      await new Promise((r) => setTimeout(r, 1500));
      const about = typeof body.about === 'string' && body.about.trim() ? body.about.trim() : 'работа роли';
      return json(res, 200, { when: `Задача прямо про это: ${about}; больше трёх файлов этой части.`, not: 'Одна правка по готовому правилу; соседние части без этой работы.', handoff: 'Цель, файлы этой части, ограничения проекта и в каком виде вернуть ответ.', by: 'Claude Code · opus' });
    }
    if (p === '/api/roles' && m === 'GET') return json(res, 200, rolesAnswer());
    const roleOf = /^\/api\/roles\/([^/]+)$/.exec(p);
    if ((p === '/api/roles' && m === 'POST') || (roleOf && (m === 'PUT' || m === 'DELETE'))) {
      const at = roleOf ? roles.findIndex((x) => x.id === decodeURIComponent(roleOf[1])) : -1;
      if (roleOf && at < 0) return json(res, 404, { error: 'роли нет — её удалили, обнови окно настроек' });
      if (m === 'DELETE') {
        if (roles[at].preset) roles[at] = { ...roles[at], enabled: false };
        else roles.splice(at, 1);
        return json(res, 200, rolesAnswer());
      }
      const body = await readBody(req);
      if (typeof body.name !== 'string' || !body.name.trim()) return json(res, 400, { error: 'роль: нужно название роли' });
      if (body.enabled === true && !(typeof body.when === 'string' && body.when.trim())) return json(res, 400, { error: 'роль: включённой роли нужно «Когда звать» → напиши его или сгенерируй' });
      if (roleOf) roles[at] = { ...body, id: roles[at].id, ...(roles[at].preset ? { preset: roles[at].preset } : {}) };
      else roles.push({ ...body, id: Math.random().toString(16).slice(2, 10) });
      return json(res, 200, rolesAnswer());
    }
    // T-081: the model profiles, as the real server answers them (src/server/profiles.ts)
    if (p === '/api/profiles' && m === 'GET') return json(res, 200, profilesAnswer());
    const profOf = /^\/api\/profiles\/([^/]+)$/.exec(p);
    if ((p === '/api/profiles' && m === 'POST') || (profOf && (m === 'PUT' || m === 'DELETE'))) {
      const at = profOf ? profiles.findIndex((x) => x.id === decodeURIComponent(profOf[1])) : -1;
      if (profOf && at < 0) return json(res, 404, { error: 'профиля нет — его удалили, обнови окно настроек' });
      if (m === 'DELETE') {
        log('profile', 'удалён', profiles[at].name);
        profiles.splice(at, 1);
        return json(res, 200, profilesAnswer());
      }
      const body = await readBody(req);
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name) return json(res, 400, { error: 'профиль: нужно название профиля' });
      // T-134: a model of a provider (`provider`) and the thinking level (`level`); null or absent — none
      const prov = body.provider == null || PROVIDERS_OFF ? null : providers.find((x) => x.id === body.provider);
      if (body.provider != null && !PROVIDERS_OFF && !prov) return json(res, 400, { error: 'профиль: такого провайдера нет — его удалили → выбери модель заново' });
      let levels = EFFORTS;
      if (prov) {
        if (prov.format !== 'anthropic') return json(res, 400, { error: `провайдер «${prov.name}» — ${FORMAT_WORDS[prov.format] ?? 'формат не известен'}: сессии на нём ждут переходника → выбери модель провайдера формата Anthropic` });
        const pm = prov.models.find((x) => x.id === body.model);
        if (!pm) return json(res, 400, { error: `модели ${body.model} нет у провайдера «${prov.name}» → добавь её в «Провайдеры моделей»` });
        levels = pm.levels;
      } else if (typeof body.model !== 'string' || !mockModels().some((x) => x.value === body.model)) return json(res, 400, { error: `профиль: модели ${body.model} нет в списке Claude Code — выбери из списка` });
      if (body.level != null && !levels.includes(body.level)) return json(res, 400, { error: `уровень размышлений: у модели ${body.model} его нет → выбери из её уровней` });
      if (typeof body.prompt !== 'string') return json(res, 400, { error: 'профиль: инструкции должны быть текстом (пусто — без них)' });
      if (LATENCY_MS) await new Promise((r) => setTimeout(r, LATENCY_MS));
      const entry = {
        id: profOf ? profiles[at].id : Math.random().toString(16).slice(2, 10),
        name,
        model: body.model,
        prompt: body.prompt,
        ...(prov ? { provider: prov.id } : {}),
        ...(body.level != null ? { level: body.level } : {}),
      };
      if (profOf) profiles[at] = entry;
      else profiles.push(entry);
      log('profile', profOf ? 'изменён' : 'добавлен', name, body.model);
      return json(res, 200, profilesAnswer());
    }
    if (m === 'POST' && p === '/api/repos/pick') {
      if (PICK_CANCEL) return json(res, 200, { path: null, inited: false });
      if (PICK_ERROR) return json(res, 200, { path: null, inited: false, error: 'диалог выбора папки не открылся: PowerShell недоступен' });
      const inited = !state.repo; // pretend the first pick of the run created .qed/
      openFolder(FIXTURE_ROOT);
      return json(res, 200, { path: FIXTURE_ROOT, inited });
    }
    if (m === 'POST' && p === '/api/repos') {
      const body = await readBody(req);
      const target = typeof body.path === 'string' ? body.path.trim() : '';
      if (!target) return json(res, 400, { error: 'path обязателен' });
      const noQed = NO_QED_RE.test(target);
      if (noQed && body.init !== true) return json(res, 400, { error: `в ${target} нет .qed/ — папку нужно подключить к QED (init)`, details: ['POST /api/repos { path, init: true }'] });
      openFolder(target);
      return json(res, 200, { repo: state.repo, inited: noQed });
    }
    if (!state.repo) return json(res, 409, { error: 'проект не открыт', details: ['POST /api/repos { path }'] });

    if (m === 'POST' && p === '/api/tasks') {
      const body = await readBody(req, 30e6);
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!text) return json(res, 400, { error: 'текст задачи пуст' });
      // T-094: the real server's words (src/server/chat/images.ts `decodeImages`, fix «убери лишние»)
      const raw = body.images ?? [];
      if (!Array.isArray(raw) || raw.some((x) => typeof x !== 'string')) return json(res, 400, { error: 'картинки: нужен список строк base64 (поле images)' });
      if (raw.length > 8) return json(res, 400, { error: 'картинок больше 8 — убери лишние' });
      const pics = raw.map((x) => Buffer.from(x, 'base64'));
      const bad = pics.findIndex((b) => !mockImageExt(b));
      if (bad >= 0) return json(res, 400, { error: `картинка ${bad + 1}: это не png, jpeg, gif или webp` });
      const t = createTask(text, Array.isArray(body.tags) ? body.tags : [], body.noAi === true);
      if (!pics.length) return json(res, 201, { task: t });
      const list = pics.map((b, i) => ({ name: `${i + 1}.${mockImageExt(b)}`, type: MOCK_IMAGE_TYPE[mockImageExt(b)], bytes: b }));
      (state.images ??= new Map()).set(t.id, list);
      broadcast({ type: 'task-images', task: t.id, files: list.map((x) => x.name) });
      return json(res, 201, { task: t, images: list.map((x) => x.name) });
    }
    let pic = /^\/api\/tasks\/([^/]+)\/images\/([^/]+)$/.exec(p);
    if (m === 'GET' && pic) {
      const img = (state.images?.get(decodeURIComponent(pic[1])) ?? []).find((x) => x.name === decodeURIComponent(pic[2]));
      if (!img) return json(res, 404, { error: 'картинки нет' });
      res.writeHead(200, { 'content-type': img.type, 'content-length': img.bytes.length, 'cache-control': 'private, max-age=604800' });
      return res.end(img.bytes);
    }
    let mm = /^\/api\/tasks\/([^/]+)\/link$/.exec(p);
    if (m === 'POST' && mm) {
      const t = state.tasks.get(mm[1]);
      if (!t) return json(res, 404, { error: `задача ${mm[1]} не найдена` });
      startLinking(t);
      return json(res, 202, { task: t });
    }
    // T-395: «Ревью» / «Остановить»
    mm = /^\/api\/tasks\/([^/]+)\/review$/.exec(p);
    if (mm && !OLD_SERVER && (m === 'POST' || m === 'DELETE')) {
      const t = state.tasks.get(decodeURIComponent(mm[1]));
      if (!t) return json(res, 404, { error: `задача ${mm[1]} не найдена` });
      if (m === 'DELETE') {
        const [code, out] = stopReview(current(), t.id);
        return json(res, code, out);
      }
      const body = await readBody(req);
      if (t.status !== 'doing') return json(res, 409, { error: 'ревью — только у задачи в работе', details: ['ревью — только у задачи в работе'] });
      const [code, out] = startReview(current(), t, body?.agents);
      return json(res, code, out);
    }
    mm = /^\/api\/tasks\/([^/]+)$/.exec(p);
    if (m === 'PATCH' && mm) {
      const t = state.tasks.get(mm[1]);
      if (!t) return json(res, 404, { error: `задача ${mm[1]} не найдена` });
      const body = await readBody(req);
      if (LATENCY_MS) await new Promise((r) => setTimeout(r, LATENCY_MS));
      const [code, out] = patchTask(t, body);
      return json(res, code, out);
    }
    // T-111: «Удалить задачу» — its sessions close and go, the card leaves every board (`task-removed`)
    if (m === 'DELETE' && mm) {
      const t = state.tasks.get(mm[1]);
      if (!t) return json(res, 404, { error: `задача ${mm[1]} не найдена` });
      const ref = `${t.id} «${t.title}»`;
      if (t.status !== 'backlog' && t.status !== 'doing') return json(res, 409, { error: `${ref} ${STATUS_WORDS[t.status]} — удалить можно только задачу из очереди или в работе` });
      if (LATENCY_MS) await new Promise((r) => setTimeout(r, LATENCY_MS));
      for (const [sid, s] of [...state.sessions]) {
        if (s.info.task !== t.id) continue;
        killSession(s);
        state.sessions.delete(sid);
        broadcast({ type: 'session-removed', id: sid });
      }
      state.tasks.delete(t.id);
      broadcast({ type: 'task-removed', id: t.id });
      return json(res, 200, { id: t.id, messages: [`${ref} удалена насовсем`] });
    }
    mm = /^\/api\/records\/([^/]+)$/.exec(p);
    if (m === 'GET' && mm) {
      const r = state.records.get(mm[1]);
      if (!r) return json(res, 404, { error: `запись ${mm[1]} не найдена` });
      return json(res, 200, { record: r });
    }
    if (m === 'POST' && p === '/api/sessions') {
      const body = await readBody(req);
      if (body.task === null && typeof body.resume === 'string') {
        // T-060: a past chat continued under its own id (a live one — as it is)
        const id = body.resume.toLowerCase();
        const had = state.sessions.get(id);
        if (had && !['ended', 'crashed'].includes(had.info.state)) return json(res, 200, { session: had.info });
        const past = pastChats.get(id) || (had && !had.info.task ? { session_id: id, title: had.info.chat_title || '', started: had.info.started, used: had.info.updated } : null);
        if (!past) return json(res, 404, { error: 'чат без задачи: чат не найден — у Claude Code нет его журнала в папке проекта' });
        return json(res, 201, { session: spawnChat(body.cols, body.rows, undefined, past).info });
      }
      // T-200: `loose` — without a project; none said — a new chat by the setting
      const loose = body.task === null && (typeof body.loose === 'boolean' ? body.loose : boardSettings.chat_loose);
      const agent = body.agent === 'claude' || body.agent === 'codex' || body.agent === 'antigravity' ? body.agent : undefined;
      if (body.task === null) return json(res, 201, { session: spawnChat(body.cols, body.rows, typeof body.prompt === 'string' ? body.prompt : undefined, undefined, loose, agent).info });
      const t = state.tasks.get(body.task);
      if (!t) return json(res, 404, { error: `задача ${body.task} не найдена` });
      const live = liveSessionFor(t.id);
      if (live && !['ended', 'crashed'].includes(live.info.state)) return json(res, 200, { session: live.info });
      const s = spawnSession(t.id, body.cols, body.rows, typeof body.prompt === 'string' ? body.prompt : undefined);
      return json(res, 201, { session: s.info });
    }
    mm = /^\/api\/sessions\/([^/]+)$/.exec(p);
    if (m === 'DELETE' && mm) {
      const s = state.sessions.get(mm[1]);
      if (!s) return json(res, 404, { error: 'сессия не найдена' });
      killSession(s);
      return json(res, 200, { session: s.info });
    }
    mm = /^\/api\/sessions\/([^/]+)\/resize$/.exec(p);
    if (m === 'POST' && mm) {
      const s = state.sessions.get(mm[1]);
      if (!s) return json(res, 404, { error: 'сессия не найдена' });
      const body = await readBody(req);
      s.info = { ...s.info, cols: Number(body.cols) || s.info.cols, rows: Number(body.rows) || s.info.rows };
      return json(res, 200, { session: s.info });
    }
    // T-078, T-212: the rewind to before a message of the person (it and all after it go) or to an item of Claude's (all
    // after it goes) — the real server starts Claude Code again on the cut conversation (a few seconds)
    mm = /^\/api\/sessions\/([^/]+)\/rewind$/.exec(p);
    if (m === 'POST' && mm) {
      if (NO_CHAT) return json(res, 404, { error: `нет маршрута ${m} ${p}` });
      const s = state.sessions.get(decodeURIComponent(mm[1]));
      if (!s) return json(res, 404, { error: 'сессия не найдена — возможно, уже закрыта' });
      const body = await readBody(req);
      if (typeof body.to !== 'string' || !body.to) return json(res, 400, { error: 'откат: не указано сообщение (поле to)' });
      if (!isLiveInfo(s.info)) return json(res, 409, { error: 'сессия не принимает сообщения: процесс Claude не запущен или уже вышел' });
      if (s.info.state === 'running') return json(res, 409, { error: 'Claude сейчас работает → дождись конца хода или останови его' });
      const c = chatOf(s);
      const at = c.items.findIndex((i) => i.id === body.to && !i.queued && i.kind !== 'note');
      if (at < 0) return json(res, 409, { error: 'этого сообщения уже нет в разговоре → выбери другое' });
      const msg = c.items[at];
      const person = msg.kind === 'user';
      if (!person && body.files === true) return json(res, 400, { error: 'откат: файлы возвращаются только к сообщению человека → откати без файлов' });
      await new Promise((r) => setTimeout(r, 2500));
      chatEmit(s, c.items.slice(person ? at : at + 1).map((i) => ({ op: 'del', id: i.id })));
      log('rewind', s.info.session_id.slice(0, 8), 'to', msg.kind, JSON.stringify((msg.text ?? msg.title ?? '').slice(0, 40)));
      return json(res, 200, { text: person ? msg.text : '', files: person && body.files === true });
    }
    // T-200: a chat into another project or out of every one — the real server moves its journal and starts Claude Code there
    mm = /^\/api\/sessions\/([^/]+)\/move$/.exec(p);
    if (m === 'POST' && mm) {
      const s = state.sessions.get(decodeURIComponent(mm[1]));
      if (!s) return json(res, 404, { error: 'чат не найден — возможно, его уже закрыли' });
      const body = await readBody(req);
      const who = `${s.project === LOOSE ? 'без проекта · ' : shown(s.project) ? '' : `${s.project.repo.name} · `}чат без задачи`;
      if (s.info.task) return json(res, 409, { error: `${who}: это сессия задачи — переносятся только чаты без задачи` });
      if (body.to !== null && typeof body.to !== 'string') return json(res, 400, { error: 'to — путь к папке проекта строкой или null (без проекта)' });
      const to = body.to === null ? LOOSE : [...projects.values()].find((x) => prefKey(x.repo.root) === prefKey(body.to));
      if (!to) return json(res, 400, { error: `папка не подключена к QED: нет .qed/ ни в ней, ни выше — ${body.to}` });
      const fromKey = orderGroupKeyOf(s.project);
      const toKey = orderGroupKeyOf(to);
      if (to === s.project) {
        // T-205: back on its own place — the waiting move is called off
        if (s.info.move) {
          const prevKey = orderGroupKeyOf(s.info.move.to);
          const { move: _m, ...keep } = s.info;
          s.info = keep;
          moveMockSessionOrder(s.info.session_id, prevKey, fromKey, body, to);
          broadcast({ type: 'state', state: appState() });
        } else if (body.index !== undefined || body.order !== undefined) {
          moveMockSessionOrder(s.info.session_id, fromKey, fromKey, body, to);
          broadcast({ type: 'session-order', order: sessionOrderSnapshot() });
        }
        return json(res, 200, { session: s.info });
      }
      if (s.info.move) {
        const prevKey = orderGroupKeyOf(s.info.move.to);
        if (prevKey !== fromKey && prevKey !== toKey && sessionOrder[prevKey]) {
          const rest = sessionOrder[prevKey].filter((x) => x !== s.info.session_id);
          if (rest.length) sessionOrder[prevKey] = rest;
          else delete sessionOrder[prevKey];
        }
      }
      moveMockSessionOrder(s.info.session_id, fromKey, toKey, body, to);
      const live = isLiveInfo(s.info);
      // T-205: Claude works — the row stands in the new place at once, the chat goes over once Claude waits
      if (live && s.info.state !== 'waiting' && s.info.state !== 'limit') {
        s.info = { ...s.info, move: { to: to === LOOSE ? null : to.repo.root, name: to === LOOSE ? 'без проекта' : to.repo.name } };
        broadcast({ type: 'state', state: appState() });
        return json(res, 200, { session: s.info });
      }
      moveNow(s, to);
      return json(res, 200, { session: s.info });
    }
    // T-229: a session on Codex takes another model or level for its next turns — nothing restarts
    mm = /^\/api\/sessions\/([^/]+)\/codex$/.exec(p);
    if (m === 'POST' && mm) {
      const s = state.sessions.get(decodeURIComponent(mm[1]));
      if (!s) return json(res, 404, { error: 'сессия не найдена — возможно, уже закрыта' });
      if (s.info.agent !== 'codex') return json(res, 409, { error: 'сессия идёт на Claude Code → модель меняется в меню модели чата' });
      const body = await readBody(req);
      if (body.model != null && !CODEX_MODELS.some((x) => x.value === body.model)) return json(res, 400, { error: `модели ${body.model} нет в списке Codex — выбери из списка` });
      if (body.effort != null && !CODEX_EFFORTS.includes(body.effort)) return json(res, 400, { error: `глубина Codex ${JSON.stringify(body.effort)} — нужна одна из: ${CODEX_EFFORTS.join(', ')}` });
      const info = { ...s.info };
      for (const [k, f] of [['model', 'codex_model'], ['effort', 'codex_effort']]) {
        if (!(k in body)) continue;
        if (body[k] === null) delete info[f];
        else info[f] = body[k];
      }
      s.info = info;
      sendSession(s);
      log('codex', s.info.session_id.slice(0, 8), JSON.stringify(body));
      return json(res, 200, { session: s.info });
    }
    // T-081: the conversation goes on with another profile — the real server closes Claude Code and starts it again
    mm = /^\/api\/sessions\/([^/]+)\/profile$/.exec(p);
    if (m === 'POST' && mm) {
      const s = state.sessions.get(decodeURIComponent(mm[1]));
      if (!s) return json(res, 404, { error: 'сессия не найдена — возможно, уже закрыта' });
      const body = await readBody(req);
      if (!isLiveInfo(s.info)) return json(res, 409, { error: 'сессия закрыта или открыта не доской — профиль меняется у живой сессии доски' });
      if (s.info.state !== 'waiting' && s.info.state !== 'limit') return json(res, 409, { error: 'Claude работает → дождись ответа или останови его, потом меняй профиль' });
      const want = body.profile;
      if (want !== null && !findProfile(want)) return json(res, 404, { error: 'профиля нет — его удалили в настройках' });
      if ((s.info.profile ?? null) === want) return json(res, 200, { session: s.info });
      const { profile: _gone, ...rest } = s.info;
      s.info = { ...rest, ...(want ? { profile: want } : {}), prompt_fresh: true };
      setState(s, 'starting');
      await new Promise((r) => setTimeout(r, 1200));
      termWrite(s, enc('\x1b[2J\x1b[H' + `Claude Code продолжает разговор ${want ? `с профилем «${findProfile(want).name}»` : 'без профиля'}\r\n`));
      // T-134: a profile on a provider — the journal names the provider's model from the next answer; the usage stays
      const onProvider = want ? findProfile(want) : null;
      if (onProvider?.provider && !NO_CHAT) chatEmit(s, [{ op: 'meta', model: onProvider.model }]);
      setState(s, 'waiting');
      log('profile', s.info.session_id.slice(0, 8), want ?? 'без профиля', body.model ?? '');
      return json(res, 200, { session: s.info });
    }
    // T-053: a message or Esc from the chat; the answer to a question or the plan the hook holds
    mm = /^\/api\/sessions\/([^/]+)\/(chat|answer)$/.exec(p);
    if (m === 'POST' && mm) {
      if (NO_CHAT) return json(res, 404, { error: `нет маршрута ${m} ${p}` });
      const s = state.sessions.get(decodeURIComponent(mm[1]));
      if (!s) return json(res, 404, { error: 'сессия не найдена — возможно, уже закрыта' });
      // a message with pictures in base64 (T-064): the real server takes 28 MB
      const body = await readBody(req, 28 * 1024 * 1024);
      if (LATENCY_MS) await new Promise((r) => setTimeout(r, LATENCY_MS));
      // the real server's words (src/server/chat/input.ts, images.ts, app.ts `chatSendRequest`)
      if (!isLiveInfo(s.info)) return json(res, 409, { error: 'сессия не принимает сообщения: процесс Claude не запущен или уже вышел' });
      if (mm[2] === 'answer') {
        const [code, out] = chatAnswer(s, body);
        if (code === 204) {
          res.writeHead(204);
          return res.end();
        }
        return json(res, code, out);
      }
      if (body.key !== undefined && body.key !== 'esc') return json(res, 400, { error: 'клавиша: бывает только esc' });
      if (body.key !== undefined && (body.text !== undefined || body.images !== undefined)) return json(res, 400, { error: 'сообщение: либо text и images, либо key — не вместе' });
      const images = body.images ?? [];
      if (!Array.isArray(images) || images.some((x) => typeof x !== 'string')) return json(res, 400, { error: 'картинки: нужен список строк base64 (поле images)' });
      if (images.length > 8) return json(res, 400, { error: 'картинок больше 8 — отправь их частями' });
      if (body.text === undefined && images.length) body.text = '';
      if (body.key === undefined && typeof body.text !== 'string') return json(res, 400, { error: 'сообщение: не указан текст (поле text)' });
      if (typeof body.text === 'string' && body.text.length > CHAT_SEND_MAX) return json(res, 400, { error: 'сообщение длиннее 100 000 символов' });
      if (body.key === undefined && !body.text.trim() && !images.length) return json(res, 400, { error: 'сообщение пустое' });
      if (body.key === 'esc') chatEsc(s);
      else if (s.info.state === 'needs_input') return json(res, 409, { error: 'Claude Code показывает окно в терминале — ответь там (кнопка «Терминал»)' });
      else chatSend(s, body.text, images);
      res.writeHead(204);
      return res.end();
    }
    if (m === 'POST' && p === '/hook') {
      const body = await readBody(req);
      const s = state.sessions.get(body.session_id);
      if (s && body.state) setState(s, body.state, body.last_message ? { last_message: body.last_message } : {});
      return json(res, 200, { ok: true });
    }
    if (p === '/') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('QED mock backend. UI: npm run dev:ui → http://127.0.0.1:5173\n');
    }
    return json(res, 404, { error: `нет маршрута ${m} ${p}` });
  } catch (e) {
    return json(res, 500, { error: String(e?.message ?? e) });
  }
});

// ---------- ws ------------------------------------------------------------------------------
// --deflate (T-208): frames from 1 KB compressed, as the device listener of the real server sends them (src/server/ws.ts)
const wss = new WebSocketServer({ noServer: true, perMessageDeflate: argv.includes('--deflate') ? { threshold: 1024 } : false });
server.on('upgrade', (req, socket, head) => {
  if (new URL(req.url, 'http://127.0.0.1').pathname !== '/ws') return socket.destroy();
  // the device listener refuses a device without access at the upgrade (the browser sees a plain close, 1006)
  if (DEVICE_MODE && !deviceOf(req)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});
wss.on('connection', (ws) => {
  clients.add(ws);
  const attachedHere = new Set();
  /** the chats this connection opened (T-053) */
  const chatsHere = new Set();
  ws.send(JSON.stringify({ type: 'state', state: appState() }));
  ws.send(JSON.stringify(draftsMessage()));
  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return ws.send(JSON.stringify({ type: 'error', message: 'невалидный JSON' }));
    }
    const sess = state.sessions.get(msg.session);
    switch (msg.type) {
      case 'attach':
        if (!sess) return ws.send(JSON.stringify({ type: 'error', message: `сессия ${msg.session} не найдена` }));
        sess.attached.add(ws);
        attachedHere.add(sess);
        ws.send(JSON.stringify({ type: 'term-scrollback', session: sess.info.session_id, data: Buffer.concat(sess.chunks).toString('base64') }));
        break;
      case 'detach':
        if (sess) {
          sess.attached.delete(ws);
          attachedHere.delete(sess);
        }
        break;
      case 'input':
        if (sess && typeof msg.data === 'string') ptyInput(sess, msg.data);
        break;
      case 'resize': {
        const was = sess && `${sess.info.cols}x${sess.info.rows}`;
        if (sess) sess.info = { ...sess.info, cols: Number(msg.cols) || sess.info.cols, rows: Number(msg.rows) || sess.info.rows };
        // T-034: as the real server (S1), a new size of the pty goes to every board — one that shows the terminal at
        // another size takes it back only when its person types («who types, that one's size», ui/design/phone.md §«Размер pty»)
        if (sess && was !== `${sess.info.cols}x${sess.info.rows}`) sendSession(sess);
        break;
      }
      // T-034: the board's heartbeat and whether it is looked at (the real server skips notifications then)
      case 'ping':
        ws.send(JSON.stringify({ type: 'pong' }));
        break;
      case 'presence':
        break;
      // T-148 + T-406: a draft (text + optional pasted text files) goes to the other boards, its own board gets the ack (src/server/ws.ts)
      case 'draft':
        if (boardSettings.draft_sync && sess && typeof msg.text === 'string') {
          const pastes = Array.isArray(msg.pastes) && msg.pastes.length > 0 ? msg.pastes : undefined;
          drafts.set(msg.session, msg.text);
          const frame = JSON.stringify({ type: 'draft', session: msg.session, text: msg.text, ...(pastes ? { pastes } : {}) });
          for (const c of clients) if (c !== ws && c.readyState === 1) c.send(frame);
        }
        ws.send(JSON.stringify({ type: 'draft-ack', session: msg.session }));
        break;
      // ---- T-053: the chat of a session ----
      case 'chat-open':
      case 'chat-close':
      case 'chat-more':
      case 'chat-agent': {
        // a server before T-053 knows none of them: the real server's words (src/server/ws.ts `validate`)
        if (NO_CHAT) return ws.send(JSON.stringify({ type: 'error', message: `неизвестный тип сообщения «${msg.type}»` }));
        if (!sess) {
          if (msg.type === 'chat-close') return;
          return ws.send(JSON.stringify({ type: 'error', message: 'чат не открыт: сессия не найдена — возможно, уже закрыта' }));
        }
        const c = chatOf(sess);
        const id = sess.info.session_id;
        if (msg.type === 'chat-close') {
          c.subs.delete(ws);
          chatsHere.delete(sess);
        } else if (msg.type === 'chat-open') {
          c.subs.add(ws);
          chatsHere.add(sess);
          const since = Number.isInteger(msg.since) ? msg.since : null;
          // what the board missed, while the ring still has it; nothing when it has everything; else a snapshot
          if (since !== null && since <= c.seq && (since === c.seq || (c.ring.length && c.ring[0].seq <= since + 1))) {
            for (const r of c.ring) if (r.seq > since) ws.send(JSON.stringify({ type: 'chat-ops', session: id, seq: r.seq, ops: r.ops }));
          } else ws.send(JSON.stringify({ type: 'chat', snapshot: chatSnapshot(sess) }));
        } else if (msg.type === 'chat-more') {
          const at = c.items.findIndex((x) => x.id === msg.before);
          const from = Math.max(0, at - CHAT_PAGE);
          ws.send(JSON.stringify({ type: 'chat-older', session: id, before: msg.before, items: at > 0 ? c.items.slice(from, at) : [], more: at > 0 && from > 0 }));
        } else {
          const agent = c.agents.find((a) => a.id === msg.agent);
          const conv = agent ? agentConversation(agent) : { items: [], more: false };
          ws.send(JSON.stringify({ type: 'chat-agent', session: id, agent: msg.agent, items: conv.items, more: conv.more }));
        }
        break;
      }
      default:
        ws.send(JSON.stringify({ type: 'error', message: `неизвестный тип ${msg.type}` }));
    }
  });
  ws.on('close', () => {
    clients.delete(ws);
    for (const s of attachedHere) s.attached.delete(ws);
    for (const s of chatsHere) s.chat?.subs.delete(ws);
  });
});

server.listen(PORT, '127.0.0.1', () => {
  log(`mock на http://127.0.0.1:${PORT} · repo=${state.repo ? state.repo.name : 'нет'} · задач ${state.tasks.size} · записей ${state.records.size} · сессий ${state.sessions.size}`);
  log('в терминале: любой текст + Enter → «думает» и ждёт; needs → needs_input; agents → background; crash → crashed; exit → ended; /qed-done T-NNN → запись + done');
});
