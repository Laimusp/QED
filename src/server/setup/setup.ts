/** First-run configuration belongs to this PC (QED_HOME), independent of the current project. */
import { AGENT_KINDS, ANSWER_STYLES, type AgentKind, type BoardSettings } from '../../shared/api.js';
import { AGENT_LABEL, ANSWER_STYLE_HINT, ANSWER_STYLE_LABEL, NETWORK_MODE_LABEL } from '../../shared/labels.js';
import { REMOTE_MODE_LABEL } from '../../shared/remote-labels.js';
import { remoteOrigin, remotePath } from '../../shared/remote.js';
import { settingsFromRaw, settingsPath, validTimeZone } from '../../shared/settings.js';
import { locateHelper } from '../helpers/proc.js';
import { chooseNetwork, chooseRemote } from './connections.js';
import { change, readSetupFile, saveSetup } from './files.js';
import { Questions, refuse, terminal } from './questions.js';

export interface SetupOptions {
  agent?: string;
  permissions?: string;
  style?: string;
  timeZone?: string;
  mode?: string;
  publicUrl?: string;
  host?: string;
  listen?: string;
  cert?: string;
  key?: string;
  network?: string;
  proxy?: string;
  notifications?: string;
  yes?: boolean;
  dryRun?: boolean;
  json?: boolean;
}

const CONSENT = { off: 'Запретить', on: 'Разрешить' };

async function programs(): Promise<Record<AgentKind, string | null>> {
  const paths = await Promise.all(AGENT_KINDS.map(async (id) => [id, await locateHelper(id).catch(() => null)] as const));
  return Object.fromEntries(paths) as Record<AgentKind, string | null>;
}

async function chooseBoard(q: Questions, o: SetupOptions, current: BoardSettings, fresh: boolean) {
  const paths = await programs();
  const installed = AGENT_KINDS.filter((id) => paths[id]);
  if (q.ask) {
    q.say('Настройка QED для всех проектов на этом компьютере');
    q.say('Enter оставляет вариант в скобках. До подтверждения записи не будет.');
    for (const id of AGENT_KINDS) q.say(`${AGENT_LABEL[id]} — ${paths[id] ?? 'программа не найдена'}`);
  }
  const main = fresh && !paths[current.chat_agent] && installed.length ? installed[0] : current.chat_agent;
  const chat_agent = await q.choice('Основной агент', o.agent, main, AGENT_KINDS, AGENT_LABEL);
  const agent_permissions = await q.choice('Дать агентам полный доступ без подтверждения команд?', o.permissions,
    current.agent_permissions ?? 'safe', ['safe', 'full'], { safe: CONSENT.off, full: CONSENT.on });
  const styles = { ...ANSWER_STYLE_LABEL };
  for (const style of ANSWER_STYLES) styles[style] += ` — ${ANSWER_STYLE_HINT[style]}`;
  const answer_style = await q.choice('Стиль ответов', o.style, current.answer_style, ANSWER_STYLES, styles);
  const zone = await q.text('Часовой пояс задач (system — как на компьютере, либо имя IANA, например Asia/Tokyo)', o.timeZone, current.time_zone ?? 'system');
  if (zone !== 'system' && !validTimeZone(zone)) refuse('Неизвестный часовой пояс → укажи имя IANA или system (--time-zone)');
  const time_zone = zone === 'system' ? null : zone;
  return { chat_agent, agent_permissions, answer_style, time_zone, found: !!paths[chat_agent] };
}

export async function setup(o: SetupOptions, q: Questions): Promise<void> {
  const settings = readSetupFile(settingsPath());
  const remote = readSetupFile(remotePath('setup'));
  const current = settingsFromRaw(settings.raw);
  const fresh = Object.keys(settings.raw).length === 0;
  const { found, ...board } = await chooseBoard(q, o, current, fresh);
  const access = await chooseRemote(q, o, remote.raw);
  const network = await chooseNetwork(q, o, settings.raw);
  const notifications = await q.choice('Может ли агент отправлять сообщения на привязанные устройства?', o.notifications,
    !fresh && current.claude_notify ? 'on' : 'off', ['off', 'on'], CONSENT);
  const claude_notify = notifications === 'on';

  const updated: Record<string, unknown> = { ...settings.raw, ...board, claude_notify, network };
  // Migrate the old proxy once, like the network settings on the board. Do not retain duplicate credentials.
  if (settings.raw.network === undefined && network.proxy && updated.openrouter && typeof updated.openrouter === 'object' && !Array.isArray(updated.openrouter)) {
    const { proxy: _moved, ...rest } = updated.openrouter as Record<string, unknown>;
    if (Object.keys(rest).length) updated.openrouter = rest;
    else delete updated.openrouter;
  }
  const next = change(settings, updated);
  const listener = change(remote, access.raw);
  const changed = next.changed || listener.changed;
  const { mode, config } = access;
  const publicUrl = config ? remoteOrigin(config) : null;
  const agent = AGENT_LABEL[board.chat_agent];
  const zone = board.time_zone ?? `как на компьютере (${Intl.DateTimeFormat().resolvedOptions().timeZone})`;
  if (!o.json) {
    q.say(`\nОсновной агент — ${agent}`);
    if (!found) q.say(`Программа ${agent} не найдена → установи её до начала работы или выбери другого агента`);
    q.say(`Полный доступ агентов — ${board.agent_permissions === 'full' ? 'включён' : 'выключен'}`);
    if (board.agent_permissions === 'full') q.say('Агенты смогут менять файлы и выполнять команды без подтверждения.');
    q.say(`Стиль ответов — ${ANSWER_STYLE_LABEL[board.answer_style]}`);
    q.say(`Часовой пояс задач — ${zone}`);
    q.say(`Доступ — ${REMOTE_MODE_LABEL[mode]}`);
    if (config) {
      q.say(`Адрес для привязанных устройств — ${publicUrl}`);
      if (config.host) q.say(`Вход с устройств — ${config.host}, порт ${config.listen}`);
      if (mode === 'reverse-proxy') q.say('Передавай запросы через свой сервер только на порт входа с устройств. Не открывай порт местного управления.');
    }
    q.say(`Подключение к сервисам — ${NETWORK_MODE_LABEL[network.mode]}`);
    if (o.proxy) q.say(`Прокси — ${o.proxy.trim()}`); // validated, credential-free input only
    if (network.mode === 'prefer-proxy') q.say('Если прокси недоступен, QED может подключиться напрямую.');
    q.say(`Сообщения агента на устройства — ${claude_notify ? 'разрешены' : 'запрещены'}`);
    if (claude_notify) q.say('На каждом устройстве нужно отдельно разрешить уведомления.');
  }
  if (q.ask && changed && !/^([дy]|да|yes)$/i.test(await q.ask('Сохранить настройки? [нет]'))) {
    q.say('Настройки оставлены без изменений');
    return;
  }
  if (!o.dryRun) saveSetup(next, listener);
  if (o.json) {
    // Whitelist the fields. In particular neither an existing proxy login nor TLS key paths belong here.
    q.say(JSON.stringify({
      saved: !o.dryRun && changed, changed, agent_found: found,
      settings: { ...board, claude_notify, network: { mode: network.mode, proxy_configured: !!network.proxy } },
      remote: { mode, public_url: publicUrl, host: config?.host, listen: config?.listen },
    }));
  } else if (o.dryRun) q.say('Пробный просмотр, настройки не записаны');
  else {
    q.say(changed ? 'Настройки сохранены' : 'Настройки не изменились');
    if (listener.changed) q.say('Если доска уже открыта, перезапусти сервер QED.');
    q.say('Открыть доску — qed serve --open');
  }
}

export async function runSetup(o: SetupOptions): Promise<void> {
  if (o.json && !o.yes && !o.dryRun) refuse('Для JSON выбери просмотр (--dry-run) или сохранение (--yes)');
  const input = o.yes || o.dryRun ? undefined : terminal();
  try {
    await setup(o, new Questions(input?.ask, (line) => console.log(line)));
  } finally {
    input?.close();
  }
}
