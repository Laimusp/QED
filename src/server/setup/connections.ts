import { DEFAULT_HOST, DEFAULT_PORT, NETWORK_MODES } from '../../shared/api.js';
import { NETWORK_MODE_LABEL } from '../../shared/labels.js';
import { REMOTE_MODE_LABEL } from '../../shared/remote-labels.js';
import { parseRemote, REMOTE_LISTEN, type RemoteHttps } from '../../shared/remote.js';
import { networkFromRaw } from '../voice/network.js';
import { parseProxy, proxyLine } from '../voice/proxy.js';
import { refuse, type Questions } from './questions.js';
import type { SetupOptions } from './setup.js';

type Raw = Record<string, unknown>;

export async function chooseNetwork(q: Questions, o: SetupOptions, raw: Raw) {
  const saved = networkFromRaw(raw);
  if (raw.network !== undefined && (!raw.network || typeof raw.network !== 'object' || Array.isArray(raw.network)))
    refuse('Настройки сети повреждены → проверь поле network в settings.json');
  const previous = raw.network as Raw | undefined;
  const mode = await q.choice('Подключение к сервисам', o.network, o.proxy === undefined ? saved.mode : 'strict-proxy', NETWORK_MODES, {
    ...NETWORK_MODE_LABEL, 'prefer-proxy': NETWORK_MODE_LABEL['prefer-proxy'] + ' — при отказе напрямую',
  });
  let proxy = previous?.proxy;
  // A pre-network installation may have credentials. Keep the saved line intact and out of the prompt.
  if (!previous && saved.proxy) proxy = (raw.openrouter as Raw).proxy;
  if (mode === 'direct') {
    if (o.proxy !== undefined) refuse('Для прокси выбери подключение через него (--network strict-proxy или prefer-proxy)');
  } else {
    const input = await q.text('Прокси без имени и пароля, например http://127.0.0.1:8080' + (saved.proxy ? ' [Enter — оставить прежний]' : ''), o.proxy);
    if (input || o.proxy !== undefined) {
      const parsed = parseProxy(input);
      if (!/^(?:https?|socks[45]):\/\/(?:[a-z0-9._-]+|\[[0-9a-f:]+\]):\d{1,5}\/?$/i.test(input) || 'error' in parsed || parsed.proxy.user)
        refuse('Укажи протокол, адрес и порт прокси без пароля, например http://127.0.0.1:8080. Пароль задай в настройках доски');
      proxy = proxyLine(parsed.proxy);
    } else if (!saved.proxy) refuse('Адрес прокси не задан → укажи его (--proxy) или выбери прямое подключение');
  }
  return { ...previous, mode, ...(proxy !== undefined ? { proxy } : {}) };
}

function validated(raw: Raw): RemoteHttps | null {
  try {
    return parseRemote(raw);
  } catch (e) {
    const hint = e instanceof TypeError ? 'проверь адрес HTTPS' : (e as Error).message;
    return refuse(`Не удалось настроить вход с устройств → ${hint}`);
  }
}

export async function chooseRemote(q: Questions, o: SetupOptions, raw: Raw) {
  const current = o.mode === 'local' ? null : validated(raw);
  const modes: (keyof typeof REMOTE_MODE_LABEL)[] = ['local', 'reverse-proxy', 'byo-tls'];
  if (current?.mode === 'vps-ssh') modes.push('vps-ssh');
  else if (o.mode === 'vps-ssh') refuse('Для доступа через VPS сначала настрой канал (qed remote vps --help)');
  const mode = await q.choice('Где открывать доску', o.mode, current?.mode ?? 'local', modes, REMOTE_MODE_LABEL);
  const next = { ...raw, mode };
  if (mode === 'local' || mode === 'vps-ssh') {
    if ([o.publicUrl, o.host, o.listen, o.cert, o.key].some((v) => v !== undefined))
      refuse('Для отдельного входа с устройств выбери свой сервер или сертификат (--mode reverse-proxy или byo-tls)');
    return { raw: next, mode, config: validated(next) };
  }

  const prior = current?.mode === mode ? current : null;
  if (q.ask && mode === 'reverse-proxy') q.say('Прокси должен сохранять Host и WebSocket. Укажи только доверенный адрес входа, канал до него работает без шифрования.');
  const public_url = await q.text('Публичный адрес HTTPS без пути, например https://board.example.org', o.publicUrl, prior?.public_url);
  const host = await q.text('IP-адрес входа с устройств', o.host, prior?.host ?? DEFAULT_HOST);
  const port = await q.text('Отдельный порт входа с устройств', o.listen, String(prior?.listen ?? REMOTE_LISTEN));
  if (!/^\d{1,5}$/.test(port) || Number(port) === DEFAULT_PORT) refuse(`Укажи отдельный порт от 1 до 65535, кроме ${DEFAULT_PORT} (--listen)`);
  const value: Raw = { ...next, public_url, host, listen: Number(port) };
  if (mode === 'byo-tls') {
    value.cert = await q.text('Полный путь к сертификату PEM', o.cert, prior?.cert);
    value.key = await q.text('Полный путь к файлу закрытого ключа PEM', o.key, prior?.key);
  } else {
    if (o.cert !== undefined || o.key !== undefined) refuse('Для своего сертификата выбери соответствующий режим (--mode byo-tls)');
    delete value.cert;
    delete value.key;
  }
  const config = validated(value)!;
  value.public_url = config.public_url;
  return { raw: value, mode, config };
}
