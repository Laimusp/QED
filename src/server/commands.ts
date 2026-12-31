/**
 * server module — register CLI commands (SPEC §«Команды CLI» "server"):
 * serve, stop, open, close-chat, review, agent, notify, device, sessions (and the hidden provider-key). Implementation is imported lazily inside each action.
 */
import { Option, type Command } from 'commander';
import { SUBAGENT_EFFORT_HINT } from '../shared/labels.js';
import { register as registerSetup } from './setup/commands.js';

export function register(program: Command): void {
  registerSetup(program);
  program
    .command('serve [path]')
    .description(
      'сервер QED: доска и терминалы (по умолчанию http://127.0.0.1:4242); без пути — проект текущей папки, иначе выбор проекта на доске; сервер уже запущен — только открыть его доску',
    )
    .option('--port <n>', 'порт местного управления на 127.0.0.1 (по умолчанию 4242)')
    .option('--mode <режим>', 'доступ с устройств на этот запуск: local, reverse-proxy, byo-tls или настроенный vps-ssh')
    .option('--host <IP>', 'адрес второго входа для устройств, по умолчанию 127.0.0.1. Незашифрованный вход за прокси оставляй в доверенной сети')
    .option('--listen <порт>', 'порт второго входа для устройств, по умолчанию 42443')
    .option('--public-url <адрес>', 'адрес доски на устройстве с https://, без пути. Прокси должен сохранить Host и WebSocket')
    .option('--cert <путь>', 'сертификат для своего HTTPS в формате PEM')
    .option('--key <путь>', 'закрытый ключ сертификата в формате PEM')
    .option('--open', 'открыть доску: окном приложения, если она установлена, иначе окном Chrome или вкладкой браузера')
    .option('--log <file>', 'журнал: всё, что сервер пишет, ещё и в этот файл (запуск без консоли — ~/.qed/server.log)')
    .option('--dev', 'режим разработки: подсказать про vite (npm run dev:ui на :5173 пересылает запросы сюда); собранный интерфейс раздаётся как обычно')
    .option('--json', 'одна строка JSON о запуске в stdout')
    .action(async (p: string | undefined, opts: import('./serve.js').ServeCliOptions) => {
      const m = await import('./serve.js');
      await m.runServe({ path: p, repo: program.opts().repo as string | undefined, ...opts });
    });

  program
    .command('stop')
    .description('выключить запущенный сервер QED: он закроет все сессии (QED_PORT или 4242)')
    .option('--port <n>', 'порт сервера')
    .option('--json', 'итог в JSON')
    .action(async (opts: { port?: string; json?: boolean }) => {
      const m = await import('./client.js');
      await m.stopServer(opts);
    });

  program
    .command('open <task>')
    .description('открыть сессию задачи на запущенном сервере (QED_PORT или 4242)')
    .option('--port <n>', 'порт сервера')
    .option('--agent <среда>', 'среда запуска на один раз: claude, codex или antigravity (по умолчанию — по правилам доски)')
    .option('--model <пункт>', 'модель или профиль на один раз (точный id или название; список — qed agent --list)')
    .option('--provider <провайдер>', 'идентификатор или точное название провайдера QED (указывается вместе с --model)')
    .option('--effort <уровень>', SUBAGENT_EFFORT_HINT)
    .option('--prompt <text>', 'первое сообщение сессии вместо "/qed-task <id>"')
    .option('--now', 'сразу в работу по слову пользователя: старт без отказа из-за незакрытых задач, от которых она зависит, и её сессия на старте ничего не спрашивает')
    .option('--base <task>', 'начать рабочую копию с коммитов этой задачи и связать их. При закрытии доска дождётся взятых правок')
    .option('--json', 'ответ сервера в JSON')
    .action(
      async (
        task: string,
        opts: {
          port?: string;
          agent?: string;
          model?: string;
          provider?: string;
          effort?: string;
          prompt?: string;
          now?: boolean;
          base?: string;
          json?: boolean;
        },
      ) => {
        const m = await import('./client.js');
        // the task of this folder's project, whatever project the board shows
        await m.openTask(task, { ...opts, repo: program.opts().repo as string | undefined });
      },
    );

  program
    .command('close-chat')
    .description('закрыть текущий обычный чат доски QED (без задачи) после конца ответа — только по явной просьбе пользователя')
    .option('--port <n>', 'порт сервера')
    .option('--json', 'итог в JSON')
    .action(async (opts: { port?: string; json?: boolean }) => {
      const m = await import('./client.js');
      await m.closeChat(opts);
    });

  program
    .command('review <task>')
    .description(
      'ревью правок задачи в работе (у анализа — разбор) на живых субагентах QED; при занятом агенте ставится в очередь автоматически',
    )
    .option('--agents <list>', 'модели на один раз через запятую (codex,antigravity,claude)')
    .option('--stop', 'отменить заказ или остановить идущее ревью')
    .option('--brief', 'собрать чистый бриф ревью (карточка, критерии, опоры и diff/разбор) без запуска на доске')
    .option('--out <file>', 'с --brief: записать бриф в файл')
    .option('--watch', 'подписать текущий чат-диспетчер на пробуждение по итогам ревью (без автопередачи в задачу, если не указан --deliver)')
    .option('--deliver', 'с --watch: также передать ответы проверяющих напрямую в сессию задачи')
    .option('--port <n>', 'порт сервера доски')
    .option('--json', 'итог в JSON')
    .action(async (task: string, opts: Record<string, unknown>) => {
      const m = await import('./review-cli.js');
      await m.reviewCommand(task, { ...(opts as object), repo: program.opts().repo as string | undefined });
    });

  // the key of a model provider for Claude Code of a board's session (T-134): its `apiKeyHelper`, not for people
  program
    .command('provider-key <id>', { hidden: true })
    .description('ключ провайдера моделей для автономного запуска без сервера доски (apiKeyHelper)')
    .action(async (id: string) => {
      const m = await import('./providers/cli.js');
      await m.printProviderKey(id);
    });

  // opaque local bridge token for Claude Code / Codex talking to QED's local proxy (T-417): real keys stay on the server
  program
    .command('bridge-token <id>', { hidden: true })
    .description('локальный токен переходника провайдера моделей для Claude Code и Codex')
    .action(async (id: string) => {
      const m = await import('./providers/cli.js');
      await m.printBridgeToken(id);
    });

  // the API key of a saved official Claude Code API-key account (T-418): `apiKeyHelper`, not for people
  program
    .command('account-key <id>', { hidden: true })
    .description('ключ API сохранённого аккаунта Claude Code для сессии доски (apiKeyHelper)')
    .action(async (id: string) => {
      const m = await import('./accounts/cli.js');
      await m.printAccountKey(id);
    });

  // what runs in the pty of a board's session on Codex (T-229): its app-server and its terminal on one thread — not for people
  program
    .command('codex-host', { hidden: true })
    .description('Codex в терминале сессии доски: его сервер и терминал на одном разговоре')
    .requiredOption('--spec <file>', 'описание запуска (JSON, пишет сервер QED)')
    .action(async (opts: { spec: string }) => {
      const m = await import('./codex/host.js');
      await m.runCodexHost(opts.spec);
    });

  // T-250, T-331: lifetime of the daemon or legacy ACP, its journal and the interactive terminal
  program
    .command('agy-host', { hidden: true })
    .description('Чат и терминал сессии Antigravity на доске')
    .requiredOption('--spec <file>', 'описание запуска (JSON, пишет сервер QED)')
    .action(async (opts: { spec: string }) => {
      const m = await import('./agy/host.js');
      await m.runAgyHost(opts.spec);
    });

  // how `qed link` / `qed chat-notes` go to a profile or a provider's model chosen in the board's settings (T-211): not for people
  program
    .command('model-launch <id>', { hidden: true })
    .description('переменные и флаги claude -p на профиле или модели провайдера из настроек доски (JSON в stdout)')
    .option('--effort <уровень>', 'уровень для этого запуска, важнее уровня профиля')
    .option('--fallback <уровень>', 'уровень, когда ни запуск, ни профиль его не задают')
    .action(async (id: string, opts: { effort?: string; fallback?: string }) => {
      const m = await import('./modellaunch.js');
      await m.modelLaunchCommand(id, opts);
    });

  // a subagent on another model, provider or environment (T-163, T-274, T-275): live child session through the board server (fallback: standalone claude -p)
  program
    .command('agent [action] [target]')
    .description(
      'субагент (Claude Code, Codex или Antigravity): живая дочерняя сессия через сервер доски (без доски — отдельный claude -p); задача — --stdin или --text, ответ — в stdout; асинхронно — start и wait <номер>',
    )
    .option('--list', 'что можно выбрать: профили, модели провайдеров, модели Claude Code, Codex и Antigravity')
    .option('--agent <среда>', 'среда субагента: claude, codex или antigravity (по умолчанию claude)')
    .option('--model <пункт>', 'точный номер или название модели/профиля (список — --list)')
    .option('--provider <провайдер>', 'идентификатор или точное название провайдера QED (указывается вместе с --model)')
    .option('--role <роль>', 'роль из настроек доски («Роли и субагенты»): сама выбирает среду, модель, глубину и права (список — --list)')
    .option('--desc <описание>', 'короткое описание работы для плашки в чате родителя')
    .option('--detach', 'запустить в фоне и сразу вернуть номер разговора (ждать потом — qed agent wait <номер>)')
    .option('--stdin', 'задача из stdin (UTF-8; основной путь для длинного текста)')
    .option('--prompt-file <файл>', 'задача из UTF-8 файла (для длинных промптов без ограничений оболочки)')
    .option('--text <text>', 'задача текстом')
    .option('--no-prompt', 'без инструкций профиля — только его модель')
    .option('--effort <уровень>', SUBAGENT_EFFORT_HINT)
    .option('--mode <режим>', 'уровень прав субагента: без флага или full — права из настроек доски; read-only — без инструментов записи, открыто чтение внешних путей и Python; sandbox (или plan) — строгая песочница в рабочей папке без Python; для Claude Code также default, acceptEdits, bypassPermissions, dontAsk')
    .option('--resume <разговор>', 'продолжить разговор агента: номер из строки «разговор агента …» прошлого запуска')
    .option('--timeout <мин>', 'сколько ждать ответа, минут (по умолчанию 60)')
    .option('--json', 'итог в JSON')
    .action(async (action: string | undefined, target: string | undefined, opts: Record<string, unknown>) => {
      const m = await import('./agentrun.js');
      await m.agentCommand({ ...(opts as object), action, target, cwd: program.opts().repo as string | undefined });
    });

  // a message on the phone (T-201): Claude sends it when the person asks — the skill qed-notify
  program
    .command('notify')
    .description('сообщение на телефон: уведомление на все привязанные устройства, где они включены (просьба пользователя — навык qed-notify); текст — из --stdin или --text')
    .option('--stdin', 'текст из stdin (UTF-8; основной путь для текста с кавычками и кириллицей)')
    .option('--text <text>', 'текст сообщения')
    .option('--port <n>', 'порт сервера')
    .option('--json', 'итог в JSON')
    .action(async (opts: { stdin?: boolean; text?: string; port?: string; json?: boolean }) => {
      const m = await import('./client.js');
      await m.notifyPhone({ ...opts, repo: program.opts().repo as string | undefined });
    });

  // files and commands on the person's Mac or Windows computer through its mini-agent (T-314): the skill qed-device
  const device = program
    .command('device')
    .description('файлы и команды на устройстве пользователя (Mac, Windows) через его мини-агента — навык qed-device; «сюда» — устройство, с которого пришло сообщение');
  device
    .command('list')
    .description('привязанные устройства, их мини-агенты и откуда пришло последнее сообщение')
    .option('--port <n>', 'порт сервера')
    .option('--json', 'список в JSON')
    .action(async (opts: { port?: string; json?: boolean }) => {
      const m = await import('./devicecli.js');
      await m.deviceList(opts);
    });
  device
    .command('put')
    .description('передать файлы и папки с ПК на устройство (по умолчанию — на Рабочий стол устройства, откуда пришло сообщение)')
    .argument('<пути...>', 'файлы и папки на этом ПК')
    .option('--to <устройство>', 'куда: here (по умолчанию — откуда пришло сообщение), имя устройства, mac, win')
    .option('--dest <куда>', 'папка на устройстве: desktop (по умолчанию), downloads, documents, home, desktop/<папка>, полный путь')
    .option('--replace', 'заменять файлы с тем же именем (устройство спросит разрешения); без флага — «имя (2)»')
    .option('--confirm', 'спросить разрешения на устройстве перед записью')
    .option('--port <n>', 'порт сервера')
    .option('--json', 'итог в JSON')
    .action(async (paths: string[], opts: { to?: string; dest?: string; replace?: boolean; confirm?: boolean; port?: string; json?: boolean }) => {
      const m = await import('./devicecli.js');
      await m.devicePut(paths, { ...opts, cwd: (program.opts().repo as string | undefined) ?? process.cwd() });
    });
  device
    .command('run')
    .description('выполнить команду на устройстве: zsh на Mac, PowerShell на Windows; опасная — после «Разрешить» на устройстве')
    .option('--on <устройство>', 'где: here (по умолчанию — откуда пришло сообщение), имя устройства, mac, win')
    .option('--cwd <папка>', 'папка команды: home (по умолчанию), desktop, downloads, documents, desktop/<папка>, полный путь')
    .option('--timeout <с>', 'сколько ждать команду, секунд (по умолчанию 120, до 3600)')
    .option('--confirm', 'спросить разрешения на устройстве и для неопасной команды')
    .option('--stdin', 'команда из stdin (UTF-8; основной путь для кавычек и кириллицы)')
    .option('--text <команда>', 'команда строкой')
    .option('--port <n>', 'порт сервера')
    .option('--json', 'итог в JSON')
    .action(async (opts: { on?: string; cwd?: string; timeout?: string; confirm?: boolean; stdin?: boolean; text?: string; port?: string; json?: boolean }) => {
      const m = await import('./devicecli.js');
      await m.deviceRun(opts);
    });
  device
    .command('check')
    .description('проверить связь с мини-агентом устройства')
    .argument('[устройство]', 'here (по умолчанию — откуда пришло сообщение), имя устройства, mac, win')
    .option('--port <n>', 'порт сервера')
    .option('--json', 'итог в JSON')
    .action(async (name: string | undefined, opts: { port?: string; json?: boolean }) => {
      const m = await import('./devicecli.js');
      await m.deviceCheck(name, opts);
    });

  program
    .command('sessions')
    .description('живые сессии запущенного сервера')
    .option('--port <n>', 'порт сервера')
    .option('--all', 'вместе с недавно закончившимися')
    .option('--json', 'список в JSON')
    .action(async (opts: { port?: string; json?: boolean; all?: boolean }) => {
      const m = await import('./client.js');
      await m.listSessions({ ...opts, repo: program.opts().repo as string | undefined });
    });

  // native inter-chat communication and night dispatcher commands (T-429)
  const chat = program
    .command('chat')
    .description('общение между независимыми чатами и задачами доски QED (навык qed-dispatch)');
  chat
    .command('list')
    .description('список открытых чатов и сессий задач, активные подписки и статус разрешения на автозакрытие')
    .option('--all-projects', 'включить открытые чаты других проектов')
    .option('--all', 'включить недавно закрытые сессии')
    .option('--port <n>', 'порт сервера')
    .option('--json', 'список в JSON')
    .action(async (opts: { allProjects?: boolean; all?: boolean; port?: string; json?: boolean }) => {
      const m = await import('./peer-cli.js');
      await m.chatListCommand(opts);
    });
  chat
    .command('read <target>')
    .description('прочитать статус, итог последнего ревью и последний ответ чата или задачи (T-NNN или session_id)')
    .option('--offset <n>', 'смещение в символах для длинного ответа')
    .option('--max <n>', 'максимум символов за вызов (500..120000)')
    .option('--turns <n>', 'показать также последние N реплик переписки')
    .option('--review', 'прочитать полный текст последнего ревью задачи (постранично через --offset/--max)')
    .option('--agent <модель>', 'с --review: отчёт только выбранного проверяющего (codex, antigravity, claude)')
    .option('--port <n>', 'порт сервера')
    .option('--json', 'итог в JSON')
    .action(async (target: string, opts: { offset?: string; max?: string; turns?: string; review?: boolean; agent?: string; port?: string; json?: boolean }) => {
      const m = await import('./peer-cli.js');
      await m.chatReadCommand(target, { ...opts, repo: program.opts().repo as string | undefined });
    });
  chat
    .command('send <target>')
    .description('отправить подписанное сообщение в другой чат или сессию задачи (по умолчанию — отправить и забыть; --wake — разбудить по итогу)')
    .option('--stdin', 'текст сообщения из stdin (UTF-8; основной путь для кириллицы и кавычек)')
    .option('--text <text>', 'текст сообщения')
    .option('--wake', 'подписаться на автопробуждение доски, когда целевой чат закончит ход, задаст вопрос, уйдёт в лимит или упадёт')
    .option('--close', 'подписанная команда автозакрытия задачи (проверяется стоп-краном: разрешение пользователя и зелёные проверки; ревью необязательно)')
    .option('--authorized', 'подтверждение, что пользователь разрешил закрытие задач в этом чате')
    .option('--require-review', 'с --close: строго требовать чистое актуальное ревью')
    .option('--skip-review', 'с --close: закрыть без проверки ревью (если пользователь просил закрыть без ревью)')
    .option('--tests-green', 'подтверждение, что проверки и тесты задачи прошли зелёными')
    .option('--checks <text>', 'какие проверки и тесты прошли зелёными (обязательно с --close для задач реализации)')
    .option('--no-release', 'с --close: закрыть задачу без запуска выкладки')
    .option('--already-released', 'с --close: задача уже выложена вручную')
    .option('--no-wake-idle', 'не будить целевой чат, если он спит в простое')
    .option('--port <n>', 'порт сервера')
    .option('--json', 'итог в JSON')
    .action(async (target: string, opts: Record<string, unknown>) => {
      const m = await import('./peer-cli.js');
      await m.chatSendCommand(target, {
        ...(opts as object),
        noRelease: opts.release === false,
        noWakeIdle: opts.wakeIdle === false,
        repo: program.opts().repo as string | undefined,
      });
    });
  chat
    .command('watch <target>')
    .description('подписаться на автопробуждение доски по окончанию хода чата/задачи без отправки сообщения (--off — снять подписку)')
    .option('--off', 'снять подписку на указанный чат/задачу')
    .option('--port <n>', 'порт сервера')
    .option('--json', 'итог в JSON')
    .action(async (target: string, opts: { off?: boolean; port?: string; json?: boolean }) => {
      const m = await import('./peer-cli.js');
      await m.chatWatchCommand(target, { ...opts, repo: program.opts().repo as string | undefined });
    });
}
