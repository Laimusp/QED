/**
 * core module — register CLI commands (SPEC §«Команды CLI» "core"):
 * init, new, start, pause, drop, describe, note, kind, accept, class, draft, validate, done, release, index, log
 * Implementation modules are imported lazily inside actions.
 */
import { Option, type Command } from 'commander';

const JSON_HELP = 'вывести только JSON (в stdout больше ничего)';
const TASK_ARG = 'номер задачи, например T-042';
const KIND_HELP = 'analysis — анализ (выяснить, сравнить, выбрать; код не меняется), task — реализация';

export function register(program: Command): void {
  program
    .command('init')
    .description('подключить папку к QED: создать .qed/ (config.yaml, tasks/, decisions/, INDEX.md) и строки в .gitignore; можно запускать повторно')
    .option('--json', JSON_HELP)
    .action(async (opts: { json?: boolean }) => {
      const m = await import('./init.js');
      const { emit } = await import('./common.js');
      const root = m.resolveInitRoot(program.opts().repo as string | undefined);
      const r = m.init(root);
      emit(
        {
          json: r,
          lines: [
            `${r.created ? '.qed/ создан' : '.qed/ уже есть'}: ${r.root}`,
            `.gitignore: ${r.gitignore ? 'дополнен' : 'без изменений'}`,
            `INDEX.md: ${r.index ? 'создан' : 'уже есть'}`,
          ],
          warnings: r.git ? [] : ['внимание: папка не репозиторий git — qed done не сможет делать коммиты и вливать ветки'],
        },
        !!opts.json,
      );
    });

  program
    .command('new')
    .argument('[text]', `текст задачи; первая строка станет названием (до 60 символов); длинный текст — через --stdin`)
    .description(
      'новая задача в очереди, затем поиск её связей с другими задачами (qed link); из сессии, открытой доской, связи ищет сервер доски — как у задачи из поля доски',
    )
    .option('--stdin', 'текст задачи из stdin (UTF-8; основной путь для длинного текста)')
    .option('--tags <list>', 'теги через запятую')
    .option('--parent <id>', 'задача, в которую входит новая')
    .option('--depends <ids>', 'задачи, от которых она зависит, через запятую')
    .option('--related <ids>', 'связанные задачи через запятую (не больше 3)')
    .option('--builds-on <records>', 'записи решений, на которые она опирается, через запятую (не больше 3), — как qed use')
    .option('--criteria <list>', 'критерии готовности через «;» (каждый станет строкой «- [ ] …»)')
    .option('--kind <kind>', `вид задачи: ${KIND_HELP}; выбор человека поиск связей не меняет (без флага вид выберет поиск связей)`)
    .option('--at <время>', 'отложенная задача: время в часовом поясе доски, когда доска сама запустит её («завтра 10:00», «10.11 10:00», «через 2 часа»); её сессия ничего не спросит')
    .option('--no-ai', 'не искать связи (без qed link)')
    .option('--json', JSON_HELP)
    .action(
      async (
        text: string | undefined,
        opts: { stdin?: boolean; tags?: string; parent?: string; depends?: string; related?: string; buildsOn?: string; criteria?: string; kind?: string; at?: string; ai: boolean; json?: boolean },
      ) => {
        const m = await import('./new.js');
        const { readStdinText, splitCriteria } = await import('./describe.js');
        const { emit, mainCheckoutOf, refuse, resolveRoot, splitList, titleLookup } = await import('./common.js');
        if (text !== undefined && opts.stdin) refuse(!!opts.json, ['укажи одно: текст задачи или --stdin']);
        // a task made from a session in a worktree belongs to the whole project: its card goes to the main checkout
        const caller = resolveRoot(program);
        const root = mainCheckoutOf(caller);
        const r = await m.createTask(root, opts.stdin ? readStdinText() : text ?? '', {
          tags: splitList(opts.tags),
          parent: opts.parent,
          depends: splitList(opts.depends),
          related: splitList(opts.related),
          buildsOn: splitList(opts.buildsOn),
          criteria: opts.criteria === undefined ? undefined : splitCriteria(opts.criteria),
          kind: opts.kind,
          at: opts.at,
          callerRoot: caller,
          ai: opts.ai,
          json: opts.json,
          boardPort: m.boardPort(),
        });
        // the card in git at once (T-204): an uncommitted one would hold a branch that touches it
        const { commitTaskCard } = await import('../shared/mainlock.js');
        commitTaskCard(root, r.task.id, r.task.title, 'новая задача');
        const { lines, warnings } = m.newOutput(r, titleLookup(root), r.task.link_conflicts?.length ? m.outputRecords(root) : []);
        emit({ json: r.task, lines, warnings }, !!opts.json);
      },
    );

  program
    .command('start')
    .argument('<task>', TASK_ARG)
    .description('начать задачу: из очереди в работу; отказ, если не закрыты задачи, от которых она зависит')
    .option('--session <id>', 'идентификатор сессии (по умолчанию — из env CLAUDE_CODE_SESSION_ID)')
    .option('--force', 'начать, хотя задачи, от которых она зависит, не закрыты (факт пишется в «Заметки»)')
    .option('--now', 'сразу в работу по слову пользователя: как --force, и сессия задачи на старте ничего не спрашивает (факт пишется в «Заметки»; так начинает qed open --now)')
    .addOption(new Option('--timer', 'запуск отложенной задачи по времени (так её начинает сервер доски): как --now, время запуска с карточки уходит, в «Заметки» — факт').hideHelp())
    .option('--base <task>', 'записать, с чьей ветки начата работа. При закрытии доска дождётся взятых коммитов (так начинает qed open --base)')
    .option('--json', JSON_HELP)
    .action(async (task: string, opts: { session?: string; force?: boolean; now?: boolean; timer?: boolean; base?: string; json?: boolean }) => {
      const m = await import('./fsm.js');
      const { assertTaskId, emit, resolveRoot, rootForTask } = await import('./common.js');
      const { TASK_STATUS_LABEL, taskRef } = await import('../shared/labels.js');
      const { callerOf, strayedText } = await import('./place.js');
      const root = resolveRoot(program);
      // who runs it (T-225): a chat's or another task's terminal of the board gets a refusal and `qed open`
      const r = m.start(root, assertTaskId(task), { ...opts, caller: callerOf(process.env, process.cwd()) });
      const { commitTaskCard } = await import('../shared/mainlock.js');
      commitTaskCard(rootForTask(root, r.task.id), r.task.id, r.task.title, TASK_STATUS_LABEL.doing);
      const lines = [`${taskRef(r.task.id, r.task.title)} → ${TASK_STATUS_LABEL.doing}`];
      if (r.session) lines.push(`сессия: ${r.session}`);
      if (r.forced.length) lines.push(m.forcedText(r.forced, true));
      if (r.startAt !== undefined) lines.push(opts.timer ? m.timerFact(r.startAt, Date.now()) : 'запуск по времени снят: задача начата вручную');
      emit({ json: r.task, lines, warnings: r.strayed ? [strayedText(r.strayed)] : [] }, !!opts.json);
    });

  program
    .command('defer')
    .argument('<task>', TASK_ARG)
    .argument('[время]', 'время запуска в часовом поясе доски: «завтра 10:00», «10.11 10:00», «2026-11-10 10:00», «через 2 часа»')
    .description('отложенная задача: доска сама запустит задачу из очереди в названное время в часовом поясе доски; --off — убрать запуск по времени')
    .option('--off', 'убрать запуск по времени: задача остаётся в очереди как обычная')
    .option('--json', JSON_HELP)
    .action(async (task: string, at: string | undefined, opts: { off?: boolean; json?: boolean }) => {
      const m = await import('./defer.js');
      const { assertTaskId, emit, resolveRoot, rootForTask } = await import('./common.js');
      const id = assertTaskId(task);
      const root = rootForTask(resolveRoot(program), id);
      const r = m.defer(root, id, { at, off: opts.off, json: opts.json });
      if (r.changed) {
        const { commitTaskCard } = await import('../shared/mainlock.js');
        const { TASK_FIELD_LABEL } = await import('../shared/labels.js');
        commitTaskCard(root, id, r.task.title, r.task.start_at ? TASK_FIELD_LABEL.start_at : 'запуск по времени убран');
      }
      emit({ json: r.task, lines: m.deferLines(r) }, !!opts.json);
    });

  program
    .command('pause')
    .argument('<task>', TASK_ARG)
    .description('поставить на паузу: вернуть задачу из работы в очередь')
    .option('--json', JSON_HELP)
    .action(async (task: string, opts: { json?: boolean }) => {
      const m = await import('./fsm.js');
      const { assertTaskId, emit, resolveRoot, rootForTask } = await import('./common.js');
      const { TASK_STATUS_LABEL, taskRef } = await import('../shared/labels.js');
      const root = resolveRoot(program);
      const t = m.pause(root, assertTaskId(task), opts);
      const { commitTaskCard } = await import('../shared/mainlock.js');
      commitTaskCard(rootForTask(root, t.id), t.id, t.title, TASK_STATUS_LABEL[t.status]);
      emit({ json: t, lines: [`${taskRef(t.id, t.title)} → ${TASK_STATUS_LABEL[t.status]}`] }, !!opts.json);
    });

  program
    .command('drop')
    .argument('<task>', TASK_ARG)
    .description('отменить задачу (из любого статуса); причина пишется в «Заметки»')
    .option('--reason <text>', 'причина отмены')
    .option('--json', JSON_HELP)
    .action(async (task: string, opts: { reason?: string; json?: boolean }) => {
      const m = await import('./fsm.js');
      const { assertTaskId, emit, resolveRoot, rootForTask } = await import('./common.js');
      const { TASK_STATUS_LABEL, taskRef } = await import('../shared/labels.js');
      const root = resolveRoot(program);
      const t = m.drop(root, assertTaskId(task), opts.reason ?? '', opts);
      const { commitTaskCard } = await import('../shared/mainlock.js');
      commitTaskCard(rootForTask(root, t.id), t.id, t.title, TASK_STATUS_LABEL[t.status]);
      emit({ json: t, lines: [`${taskRef(t.id, t.title)} → ${TASK_STATUS_LABEL[t.status]}`] }, !!opts.json);
    });

  program
    .command('delete')
    .argument('<task>', TASK_ARG)
    .description('удалить задачу из очереди или из работы насовсем: карточку, рабочую копию с веткой, файлы её сессий, её связи у других карточек')
    .option('--json', JSON_HELP)
    .action(async (task: string, opts: { json?: boolean }) => {
      const m = await import('./delete.js');
      const { assertTaskId, emit, resolveRoot } = await import('./common.js');
      const r = m.deleteTask(resolveRoot(program), assertTaskId(task), opts);
      emit({ json: r, lines: m.renderDelete(r), warnings: r.warnings }, !!opts.json);
    });

  program
    .command('describe')
    .argument('<task>', TASK_ARG)
    .description('описание в «Задача» и критерии в «Критерии готовности» карточки (замена; --append — дописать); текст из --text или --stdin')
    .option('--text <text>', 'текст описания')
    .option('--stdin', 'текст описания из stdin (UTF-8; основной путь для длинного текста)')
    .option('--criteria <list>', 'критерии готовности через «;» (каждый станет строкой «- [ ] …»)')
    .option('--append', 'дописать абзац или пункты, а не заменить')
    .option('--json', JSON_HELP)
    .action(async (task: string, opts: { text?: string; stdin?: boolean; criteria?: string; append?: boolean; json?: boolean }) => {
      const m = await import('./describe.js');
      const { assertTaskId, emit, plural, refuse, resolveRoot, rootForTask } = await import('./common.js');
      const id = assertTaskId(task);
      const root = rootForTask(resolveRoot(program), id);
      if (opts.text !== undefined && opts.stdin) refuse(!!opts.json, ['укажи одно: --text или --stdin']);
      const text = opts.stdin ? m.readStdinText() : opts.text;
      const criteria = opts.criteria === undefined ? undefined : m.splitCriteria(opts.criteria);
      const r = m.describe(root, id, { text, criteria, append: !!opts.append, json: opts.json });
      const { commitTaskCard } = await import('../shared/mainlock.js');
      commitTaskCard(root, id, r.task.title, 'описание');
      emit(
        {
          json: { task: r.task, lines: r.lines, criteria: r.criteria },
          lines: [`${id}: описание записано (${plural(r.lines, 'строка', 'строки', 'строк')}, ${plural(r.criteria, 'критерий', 'критерия', 'критериев')})`],
        },
        !!opts.json,
      );
    });

  program
    .command('note')
    .argument('<task>', TASK_ARG)
    .description('абзац с датой и временем в «Заметки» карточки; текст из --text или --stdin')
    .option('--text <text>', 'текст заметки')
    .option('--stdin', 'текст заметки из stdin (UTF-8)')
    .option('--json', JSON_HELP)
    .action(async (task: string, opts: { text?: string; stdin?: boolean; json?: boolean }) => {
      const m = await import('./describe.js');
      const { assertTaskId, emit, plural, refuse, resolveRoot, rootForTask } = await import('./common.js');
      const id = assertTaskId(task);
      const root = rootForTask(resolveRoot(program), id);
      if (opts.text !== undefined && opts.stdin) refuse(!!opts.json, ['укажи одно: --text или --stdin']);
      if (opts.text === undefined && !opts.stdin) refuse(!!opts.json, ['нечего записывать: укажи --text или --stdin']);
      const r = m.note(root, id, opts.stdin ? m.readStdinText() : opts.text!, { json: opts.json });
      const { commitTaskCard } = await import('../shared/mainlock.js');
      commitTaskCard(root, id, r.task.title, 'заметка');
      emit({ json: { task: r.task, note: r.note, lines: r.lines }, lines: [`${id}: заметка записана (${plural(r.lines, 'строка', 'строки', 'строк')})`] }, !!opts.json);
    });

  program
    .command('answer')
    .argument('<task>', TASK_ARG)
    .description('«Ответ агента» карточки — что агент последним сказал человеку (qed done пишет его сам); текст из --text или --stdin')
    .option('--text <text>', 'текст ответа')
    .option('--stdin', 'текст ответа из stdin (UTF-8)')
    .option('--json', JSON_HELP)
    .action(async (task: string, opts: { text?: string; stdin?: boolean; json?: boolean }) => {
      const m = await import('./answer.js');
      const { readStdinText } = await import('./describe.js');
      const { assertTaskId, emit, plural, refuse, resolveRoot } = await import('./common.js');
      const { taskRef } = await import('../shared/labels.js');
      const id = assertTaskId(task);
      const root = m.answerRoot(resolveRoot(program), id);
      if (opts.text !== undefined && opts.stdin) refuse(!!opts.json, ['укажи одно: --text или --stdin']);
      if (opts.text === undefined && !opts.stdin) refuse(!!opts.json, ['нечего записывать: укажи --text или --stdin']);
      const r = m.setAnswer(root, id, opts.stdin ? readStdinText() : opts.text!, { json: opts.json });
      const { commitTaskCard } = await import('../shared/mainlock.js');
      commitTaskCard(root, id, r.task.title, 'ответ агента');
      emit({ json: { task: r.task, lines: r.lines }, lines: [`${taskRef(id, r.task.title)}: ответ агента записан в карточку (${plural(r.lines, 'строка', 'строки', 'строк')})`] }, !!opts.json);
    });

  program
    .command('kind')
    .argument('<task>', TASK_ARG)
    .argument('<kind>', 'analysis (анализ) или task (реализация)')
    .description(`вид задачи: ${KIND_HELP}; выбор человека поиск связей не меняет`)
    .option('--json', JSON_HELP)
    .action(async (task: string, kind: string, opts: { json?: boolean }) => {
      const m = await import('./kind.js');
      const { assertTaskId, emit, resolveRoot, rootForTask } = await import('./common.js');
      const id = assertTaskId(task);
      const root = rootForTask(resolveRoot(program), id);
      const r = m.setKind(root, id, kind, { json: opts.json });
      if (r.changed) {
        const { commitTaskCard } = await import('../shared/mainlock.js');
        const { TASK_FIELD_LABEL, TASK_KIND_LABEL } = await import('../shared/labels.js');
        const { taskKind } = await import('../shared/schema.js');
        commitTaskCard(root, id, r.task.title, `${TASK_FIELD_LABEL.kind} — ${TASK_KIND_LABEL[taskKind(r.task)]}`);
      }
      emit({ json: r.task, lines: [m.kindLine(r.task)] }, !!opts.json);
    });

  program
    .command('accept')
    .argument('<record>', 'номер записи решения, например D-2026-10-21-T042')
    .description('отметить, что человек просмотрел запись решения (поле human_reviewed)')
    .option('--json', JSON_HELP)
    .action(async (record: string, opts: { json?: boolean }) => {
      const m = await import('./fsm.js');
      const { assertRecordId, emit, resolveRoot } = await import('./common.js');
      const { REVIEWED_LABEL, taskRef } = await import('../shared/labels.js');
      const root = resolveRoot(program);
      const { record: r, warning } = m.acceptShared(root, assertRecordId(record), { json: opts.json });
      emit({ json: r, lines: [`${taskRef(r.id, r.title)}: запись отмечена — ${REVIEWED_LABEL}`], warnings: warning ? [warning] : [] }, !!opts.json);
    });

  program
    .command('class')
    .argument('[task]', `${TASK_ARG}; с ней — изменения в её рабочей копии, если она есть`)
    .description('класс решения по изменениям в git и шаблонам путей из config.yaml')
    .option('--json', JSON_HELP)
    .action(async (task: string | undefined, opts: { json?: boolean }) => {
      const m = await import('./classify.js');
      const { assertTaskId, emit, resolveRoot, rootForTask } = await import('./common.js');
      const { readTask } = await import('../shared/store.js');
      const root = resolveRoot(program);
      let where = root;
      let taskId: string | null = null;
      if (task) {
        taskId = assertTaskId(task);
        readTask(root, taskId); // must exist
        where = rootForTask(root, taskId);
      }
      const r = m.classify(where);
      const lines = [`класс ${r.class}`, ...r.triggers.map((f) => `файл-причина: ${f}`), `изменённых файлов: ${r.files.length}`];
      emit({ json: { ...r, task: taskId, root: where }, lines }, !!opts.json);
    });

  program
    .command('draft')
    .argument('<task>', TASK_ARG)
    .description('черновик записи решения нужного класса (подсказки в <!-- -->); печатает путь к файлу')
    .option('--class <n>', 'класс не ниже этого (0, 1 или 2); итог — больший из --class и класса по изменениям')
    .option('--json', JSON_HELP)
    .action(async (task: string, opts: { class?: string; json?: boolean }) => {
      const m = await import('./draft.js');
      const { assertTaskId, emit, fileList, resolveRoot, rootForTask } = await import('./common.js');
      const root = rootForTask(resolveRoot(program), assertTaskId(task));
      let cls: number | undefined;
      if (opts.class !== undefined) {
        cls = Number(opts.class);
        if (!Number.isInteger(cls) || cls < 0 || cls > 2) throw new Error(`--class ${opts.class}: класс бывает 0, 1 или 2`);
      }
      const r = m.draft(root, assertTaskId(task), { class: cls, json: opts.json });
      const why = r.triggers.length ? ` (файлы-причины: ${fileList(r.triggers)})` : '';
      const lines = [r.record.path, `класс ${r.record.class}; по изменениям ${r.detected}${why}`];
      emit({ json: { id: r.record.id, path: r.record.path, class: r.record.class, task: r.record.task, detected: r.detected, triggers: r.triggers }, lines }, !!opts.json);
    });

  program
    .command('validate')
    .argument('<target>', 'номер записи (D-…), путь к файлу записи или номер задачи (T-…) — тогда все её записи')
    .description('проверить запись решения; нарушения — списком в stderr, код выхода 1')
    .option('--run', 'перезапустить команды из строк test:, проверить файлы из строк code: и doc:')
    .option('--json', JSON_HELP)
    .action(async (target: string, opts: { run?: boolean; json?: boolean }) => {
      const m = await import('./validate.js');
      const { emit, refuse, resolveRoot, rootForTask, titleLookup } = await import('./common.js');
      const { TASK_ID_RE } = await import('../shared/schema.js');
      const { taskRef } = await import('../shared/labels.js');
      const id = target.trim();
      let root = resolveRoot(program);
      if (TASK_ID_RE.test(id)) root = rootForTask(root, id);
      const results = m.validateTargets(root, target, !!opts.run);
      if (results.length === 0)
        refuse(!!opts.json, [`у задачи ${taskRef(id, titleLookup(root)(id))} нет записей решения (создать черновик — qed draft ${id})`], { records: [] });
      const lines = m.flattenViolations(results);
      if (lines.length) refuse(!!opts.json, lines, { records: results });
      emit({ json: { ok: true, records: results }, lines: results.map((r) => `${r.id}: нарушений нет`), warnings: m.flattenWarnings(results) }, !!opts.json);
    });

  program
    .command('prove-resolution <task> <key>')
    .description('проверить поведение спорной замены на результате слияния и при контрольном удалении')
    .option('--show', 'показать обе стороны, общий исходный текст и результат для этой замены')
    .option('--check <command>', 'разрешённая команда проверки проекта')
    .option('--control <commit>', 'коммит с контрольным удалением только в спорном участке')
    .option('--failure <text>', 'сообщение проверки о потере именно нужного поведения')
    .option('--json', JSON_HELP)
    .action(async (task: string, key: string, opts: Partial<import('./resolution-proof.js').ProofOptions> & { show?: boolean; json?: boolean }) => {
      const { proveResolution, shownResolution } = await import('./resolution-proof.js');
      const { assertTaskId, emit, mainCheckoutOf, refuse, resolveRoot } = await import('./common.js');
      const { ValidationFailure } = await import('../cli.js');
      const main = mainCheckoutOf(resolveRoot(program));
      const id = assertTaskId(task);
      if (opts.show) {
        const c = shownResolution(main, id, key, !!opts.json);
        emit({ json: c, lines: [`${c.file}:${c.start + 1} — коммит ${c.at}`, 'Исходный текст', ...c.base, 'Первая сторона', ...c.ours, 'Вторая сторона', ...c.theirs, 'Результат', ...c.result].map((l) => l.trimEnd()) }, !!opts.json);
        return;
      }
      if (!opts.control || !opts.check || !opts.failure) return refuse(!!opts.json, ['укажи проверку, контрольный коммит и строку отказа (--check, --control, --failure)']);
      try {
        proveResolution(main, id, key, { control: opts.control, check: opts.check, failure: opts.failure });
      } catch (e) {
        if (opts.json && e instanceof ValidationFailure) refuse(true, e.lines);
        throw e;
      }
      emit({ json: { ok: true, key }, lines: ['проверка поведения сохранена для этой замены'] }, !!opts.json);
    });

  program
    .command('close-request <task>')
    .description('сохранить просьбу закрыть задачу и узнать, что продолжить в её сессии')
    .option('--begin', 'сессия принимает закрытие')
    .option('--after <task>', 'задача, чьи правки нужны для продолжения')
    .option('--commit <hash>', 'нужный коммит основы')
    .option('--resume <text>', 'что сессии доделать после основы')
    .option('--resumed', 'сессия выполнила сохранённое продолжение')
    .addOption(new Option('--request-generation <id>').hideHelp())
    .addOption(new Option('--request-token <token>').hideHelp())
    .option('--with-release', 'вернуть обычную выкладку проекта')
    .option('--skip-release', 'пользователь попросил закрыть без выкладки')
    .option('--already-released', 'пользователь уже выложил вручную')
    .addOption(new Option('--direct').hideHelp())
    .addOption(new Option('--busy-session').hideHelp())
    .addOption(new Option('--live-sessions <ids>').hideHelp())
    .addOption(new Option('--poll').hideHelp())
    .addOption(new Option('--session <id>').hideHelp())
    .addOption(new Option('--sent <token>').hideHelp())
    .addOption(new Option('--retry <token>').hideHelp())
    .addOption(new Option('--error <text>').hideHelp())
    .option('--json', JSON_HELP)
    .action(async (task: string, opts: import('./close-request.js').CloseOptions) => {
      const { closeRequest } = await import('./close-request.js');
      const { assertTaskId, resolveRoot, emit } = await import('./common.js');
      const r = closeRequest(resolveRoot(program), assertTaskId(task), opts);
      emit({ json: r, lines: r.message ? [r.message] : [] }, !!opts.json);
    });

  program
    .command('session-finish', { hidden: true })
    .argument('<task>', TASK_ARG)
    .option('--tidy', 'убрать влитую рабочую копию после выхода сессии')
    .option('--json', JSON_HELP)
    .action(async (task: string, opts: { tidy?: boolean; json?: boolean }) => {
      const { finishSession } = await import('./done.js');
      const { assertTaskId, emit, mainCheckoutOf, resolveRoot } = await import('./common.js');
      const result = finishSession(mainCheckoutOf(resolveRoot(program)), assertTaskId(task), !!opts.tidy);
      emit({ json: result, lines: [result.settled ? 'сессию можно закрыть' : 'сессия ещё нужна'] }, !!opts.json);
    });

  program
    .command('done')
    .argument('<task>', TASK_ARG)
    .description(
      'закрыть задачу: проверка записей и класса, статусы, коммит, слияние ветки рабочей копии, INDEX.md, журнал решений (из основной папки при живой рабочей копии .qed/wt/<task> работает в ней)',
    )
    .option('--no-commit', 'без коммита и слияния')
    .option('--no-merge', 'не вливать ветку рабочей копии в основную папку проекта')
    .option('--no-release', 'не выкладывать проект после слияния — «закрой без выкладки» (раздел release в config.yaml)')
    .option('--already-released', 'проект уже выложен вручную — «уже залил»: команда выкладки не запускается, карточка — «выложено вручную» (только со слов пользователя)')
    .addOption(new Option('--defer-release', 'не выкладывать здесь, а вернуть в JSON, откуда выкладывать (release_from): так зовёт сервер доски').hideHelp())
    .addOption(
      new Option('--keep-lock', 'с --defer-release: замок слияния остаётся за выкладкой — её ключ в release_from.lock (qed release run --lock): так зовёт сервер доски').hideHelp(),
    )
    .option('--resolved <причина>', 'подписать все показанные спорные замены от лица сессии с короткой причиной, почему обе стороны сохранены')
    .option('--dropped-ok', 'выбор пользователя при несовместимых требованиях (для одной показанной замены)')
    .option('--accept-loss <key>', 'сохранить выбор пользователя при несовместимых требованиях для указанной замены')
    .addOption(new Option('--request-token <token>').hideHelp())
    .addOption(new Option('--request-generation <id>').hideHelp())
    .option('--json', JSON_HELP)
    .action(async (task: string, opts: { commit: boolean; merge: boolean; release: boolean; alreadyReleased?: boolean; deferRelease?: boolean; keepLock?: boolean; resolved?: string; droppedOk?: boolean; acceptLoss?: string; requestToken?: string; requestGeneration?: string; json?: boolean }) => {
      const m = await import('./done.js');
      const lock = await import('./merge.js');
      const { assertTaskId, emit, refuse, resolveRoot, rootForTask } = await import('./common.js');
      const id = assertTaskId(task);
      const json = !!opts.json;
      if (opts.alreadyReleased && opts.release === false)
        refuse(json, ['укажи одно: без выкладки (--no-release) или проект уже выложен вручную (--already-released)']);
      if (opts.resolved !== undefined && (opts.acceptLoss || opts.droppedOk))
        refuse(json, ['укажи одно: подпись сессии (--resolved) или выбор владельца (--accept-loss / --dropped-ok)']);
      /** the person's words about the release: it does not run after the merge, now or later (T-138, T-192) */
      let said: 'skip' | 'manual' | undefined = opts.release === false ? 'skip' : opts.alreadyReleased ? 'manual' : undefined;
      const root = rootForTask(resolveRoot(program), id);
      const { clearActiveMerge, mainCheckoutOf, readTask } = await import('../shared/store.js');
      const { acceptClose, readClose, beginClose, endClose, cancelClose } = await import('./close-request.js');
      const main = mainCheckoutOf(root);
      const card = readTask(root, id);
      if (!opts.commit || !opts.merge) cancelClose(main, id);
      const reserved = opts.requestGeneration || opts.requestToken;
      const request = reserved ? readClose(main, id)
        : opts.commit && opts.merge && (card.status === 'doing' || card.status === 'done') ? acceptClose(main, card, 'direct', said) : null;
      if ((request && !beginClose(main, id, opts.requestGeneration ?? request.generation, opts.requestToken)) || (!request && reserved)) {
        const message = 'просьба уже обрабатывается или снята';
        emit({ json: { task: card, release_from: null, merge: { mode: 'waiting', reason: 'busy', message } }, lines: [message] }, json);
        return;
      }
      if (request?.release === 'manual' || request?.release === 'skip') said ??= request.release;
      let blocked: string | undefined;
      const session = (process.env.QED_SESSION || process.env.CLAUDE_CODE_SESSION_ID || '').trim() || undefined;
      // the release follows the merge with no other closing in between (T-162): here, or in the server's `qed release run`
      const keepLock = !said && (!opts.deferRelease || !!opts.keepLock);
      try {
        if (opts.acceptLoss) (await import('./resolution-proof.js')).acceptLoss(main, id, [opts.acceptLoss], json);
        const r = m.done(root, id, { commit: opts.commit, merge: opts.merge, json: opts.json, droppedOk: opts.droppedOk, resolved: opts.resolved, keepLock, requestGeneration: request?.generation });
        const { lines, warnings, releaseFrom, ...rest } = r;
        if (r.merge.mode === 'pending' && ['conflict', 'failed'].includes(r.merge.state)) blocked = r.merge.message;
        if (!releaseFrom && said) {
          // the branch not merged now: the words wait for the merge that comes later (T-138, T-192)
          const rel = await import('./release.js');
          const { mainCheckoutOf } = await import('./common.js');
          const kept = said === 'skip' ? rel.keepSkip(mainCheckoutOf(root), id) : rel.keepManual(mainCheckoutOf(root), id);
          const release = kept && { status: kept.status, run: kept.run, log: null, tail: [] };
          emit({ json: { ...rest, release_from: null, release }, lines: [...lines, ...(kept?.lines ?? [])], warnings }, json);
          return;
        }
        if (!releaseFrom || (opts.deferRelease && !said)) {
          const target = releaseFrom && readClose(main, id)?.move?.commit;
          const handed = releaseFrom && opts.keepLock ? lock.handOffMergeLock(releaseFrom.root) : null;
          emit({ json: { ...rest, release_from: releaseFrom && { ...releaseFrom, ...(target ? { commit: target } : {}), ...(handed ? { lock: handed } : {}) }, release: null }, lines, warnings }, json);
          return;
        }
        // the closing is told first: a long release follows, its steps as they come
        if (!json) emit({ json: null, lines, warnings }, false);
        const rel = await import('./release.js');
        const out =
          said === 'skip'
            ? rel.skipRelease(releaseFrom.root, id, releaseFrom.base)
            : said === 'manual'
              ? rel.manualRelease(releaseFrom.root, id, releaseFrom.base)
              : await rel.runRelease(releaseFrom.root, id, { base: releaseFrom.base, echo: json ? undefined : (l) => process.stdout.write(`${l}\n`) });
        const release = { status: out.status, run: out.run, log: out.log, tail: out.tail };
        emit({ json: { ...rest, release_from: releaseFrom, release, warnings: [...warnings, ...out.warnings] }, lines: out.lines, warnings: json ? [...warnings, ...out.warnings] : out.warnings }, json);
      } catch (e) {
        if (!(e as Error).message.includes(lock.LOCK_BUSY)) blocked = (e as Error).message;
        throw e;
      } finally {
        clearActiveMerge(main);
        lock.letGoKeptMergeLocks();
        if (request) endClose(main, id, request.generation, blocked, session);
      }
    });

  program
    .command('merge', { hidden: true })
    .argument('<tasks...>', 'номера закрытых задач, чьи ветки ждут очереди, — старшие первыми')
    .description('влить ветки закрытых задач пачкой: одна цепочка слияний и одна проверка на всех; не вошедшие и упавшая пачка — по одной (так зовёт очередь доски)')
    .addOption(new Option('--keep-lock', 'влита — замок слияния остаётся за выкладкой: её ключ в release_from.lock (qed release run --lock)').hideHelp())
    .option('--json', JSON_HELP)
    .action(async (tasks: string[], opts: { keepLock?: boolean; json?: boolean }) => {
      const m = await import('./done.js');
      const lock = await import('./merge.js');
      const { assertTaskId, emit, resolveRoot } = await import('./common.js');
      const { clearActiveMerge, mainCheckoutOf } = await import('../shared/store.js');
      const ids = tasks.map(assertTaskId);
      const main = mainCheckoutOf(resolveRoot(program));
      try {
        const r = m.mergeWaiting(main, ids, { keepLock: !!opts.keepLock });
        const { lines, warnings, releaseFrom, ...rest } = r;
        const { readClose } = await import('./close-request.js');
        const target = releaseFrom && r.merged.map((t) => readClose(releaseFrom.root, t.id)?.move?.commit).find(Boolean);
        const handed = releaseFrom && opts.keepLock ? lock.handOffMergeLock(releaseFrom.root) : null;
        emit({ json: { ...rest, release_from: releaseFrom && { ...releaseFrom, ...(target ? { commit: target } : {}), ...(handed ? { lock: handed } : {}) }, warnings }, lines, warnings }, !!opts.json);
      } finally {
        clearActiveMerge(main);
        lock.letGoKeptMergeLocks();
      }
    });

  const release = program
    .command('release')
    .description('выкладка проекта после «Готово» (раздел release в .qed/config.yaml): show — показать, set — записать, run — выложить сейчас');

  release
    .command('show')
    .argument('[task]', 'номер задачи — сверить её правки: нужна ли им выкладка и спрашивать ли, что делает «Готово»')
    .description('что делает «Готово» в этом проекте после слияния; с номером задачи — нужна ли её правкам выкладка')
    .option('--json', JSON_HELP)
    .action(async (task: string | undefined, opts: { json?: boolean }) => {
      const rel = await import('./release.js');
      const { assertTaskId, emit, mainCheckoutOf, resolveRoot, rootForTask } = await import('./common.js');
      const { RELEASE_MANUAL_LABEL, RELEASE_STATUS_LABEL } = await import('../shared/labels.js');
      const here = resolveRoot(program);
      const id = task === undefined ? undefined : assertTaskId(task);
      const root = id ? rootForTask(here, id) : here;
      const c = rel.checkRelease(root, id, mainCheckoutOf(root));
      const lines = [c.line];
      if (c.mode === 'command') lines.push(`команда: ${c.command}`, `без выкладки, если изменились только: ${c.skip.join(', ') || '—'}`, `время на выкладку: до ${c.timeout_sec} с`);
      if (id) lines.push(c.needed ? `правки задачи ${id} требуют выкладки` : `правкам задачи ${id} выкладка не нужна`);
      if (c.ask) lines.push('первый «Готово» тут: спроси, что делать после слияния, и запиши ответ (qed release set)');
      if (c.last)
        lines.push(
          `последняя выкладка задачи: ${c.last.manual ? RELEASE_MANUAL_LABEL : RELEASE_STATUS_LABEL[c.last.status]}${c.last.step ? ` — ${c.last.step}` : ''}${c.last.reason ? `: ${c.last.reason}` : ''}`,
        );
      emit({ json: c, lines }, !!opts.json);
    });

  release
    .command('set')
    .description('записать выкладку проекта: команду и что она делает или «только слияние»; в основной папке — сразу коммитом')
    .option('--command <command>', 'команда выкладки — обычно скрипт проекта в git, например "node scripts/release.mjs"')
    .option('--summary <text>', 'что делает выкладка — одна строка для доски («сборка, тесты, установка»)')
    .option('--merge-only', '«только слияние»: после «Готово» ничего не выкладывать и больше не спрашивать')
    .option('--skip <list>', 'шаблоны путей через «;»: правки только в таких файлах выкладки не требуют (по умолчанию .qed/**; docs/**; *.md)')
    .option('--timeout <sec>', 'сколько секунд ждать команду (10–540)')
    .option('--files <list>', 'файлы скрипта через запятую — в основной папке уходят в один коммит с config.yaml')
    .option('--json', JSON_HELP)
    .action(async (opts: { command?: string; summary?: string; mergeOnly?: boolean; skip?: string; timeout?: string; files?: string; json?: boolean }) => {
      const rel = await import('./release.js');
      const { emit, refuse, resolveRoot, splitList } = await import('./common.js');
      const json = !!opts.json;
      const timeoutSec = opts.timeout === undefined ? undefined : Number(opts.timeout);
      if (timeoutSec !== undefined && !Number.isInteger(timeoutSec)) refuse(json, [`«${opts.timeout}» — не число секунд → укажи целое число от 10 до 540 (--timeout 300)`]);
      const r = rel.setRelease(
        resolveRoot(program),
        {
          mergeOnly: opts.mergeOnly,
          command: opts.command,
          summary: opts.summary,
          skip: opts.skip === undefined ? undefined : opts.skip.split(';'),
          timeoutSec,
          files: splitList(opts.files),
        },
        { json },
      );
      emit({ json: r, lines: r.lines }, json);
    });

  release
    .command('run')
    .argument('<task>', TASK_ARG)
    .description('выложить проект сейчас — повторить выкладку после закрытия задачи (в основной папке, под замком слияния)')
    .option('--base <commit>', 'с какого коммита основной ветки считать правки (по умолчанию — с того же, что упавшая выкладка задачи; иначе выкладывается всё)')
    .addOption(new Option('--merge-base <commit>', 'HEAD основной папки до слияния задачи — как у qed done: упавшая раньше выкладка задачи расширяет правки до своего начала, «закрой без выкладки» держится').hideHelp())
    .addOption(new Option('--also <tasks>', 'другие задачи пачки через запятую (qed merge): одна выкладка на всех, итог — каждой').hideHelp())
    .addOption(new Option('--recover-close <commit>').hideHelp())
    .addOption(new Option('--lock <token>', 'ключ замка слияния, который слияние оставило выкладке (release_from.lock): выкладка берёт замок без зазора').hideHelp())
    .option('--json', JSON_HELP)
    .action(async (task: string, opts: { base?: string; mergeBase?: string; also?: string; lock?: string; recoverClose?: string; json?: boolean }) => {
      const rel = await import('./release.js');
      const { assertTaskId, emit, mainCheckoutOf, refuse, resolveRoot, splitList } = await import('./common.js');
      const json = !!opts.json;
      const mainRoot = mainCheckoutOf(resolveRoot(program));
      // the lock the merge left for this release: taken over first, so that a refusal below lets it go at once (T-162)
      const held = opts.lock ? rel.takeOverForRelease(mainRoot, opts.lock) : null;
      try {
        const id = assertTaskId(task);
        const also = splitList(opts.also).map(assertTaskId);
        for (const t of [id, ...also]) rel.assertReleasable(mainRoot, t, json);
        const out = await rel.runRelease(mainRoot, id, {
          base: (opts.base ?? opts.mergeBase ?? '').trim(),
          exactBase: opts.base !== undefined,
          recover: opts.recoverClose,
          // the board's release after a merge passes the HEAD before it; a release asked for by name runs whatever was said
          ignoreAsked: opts.mergeBase === undefined,
          also,
          echo: json ? undefined : (l) => process.stdout.write(`${l}\n`),
        });
        const result = { status: out.status, run: out.run, log: out.log, tail: out.tail };
        if (out.status === 'failed') {
          if (!json) emit({ json: null, lines: out.lines }, false);
          refuse(json, out.warnings, { release: result });
        }
        emit({ json: result, lines: out.lines }, json);
      } finally {
        held?.();
      }
    });

  release
    .command('manual')
    .argument('<task>', TASK_ARG)
    .description(
      'проект уже выложен вручную, мимо команды выкладки — «уже залил» после закрытия задачи (только со слов пользователя): карточка «выложено вручную» вместо «не выложено», доска не выкладывает её снова после «Разрешить»',
    )
    .option('--json', JSON_HELP)
    .action(async (task: string, opts: { json?: boolean }) => {
      const rel = await import('./release.js');
      const { assertTaskId, emit, mainCheckoutOf, resolveRoot } = await import('./common.js');
      const json = !!opts.json;
      const id = assertTaskId(task);
      const mainRoot = mainCheckoutOf(resolveRoot(program));
      rel.assertReleasable(mainRoot, id, json, `закрой её с этими словами (qed done ${id} --already-released)`);
      const out = rel.markManual(mainRoot, id, json);
      emit({ json: { status: out.status, run: out.run, log: null, tail: [] }, lines: out.lines }, json);
    });

  program
    .command('index')
    .description('перестроить .qed/INDEX.md — оглавление решений: строка на запись (что выбрали и что следует), пометки замены и пересмотра, строки работы вне задач')
    .option('--json', JSON_HELP)
    .action(async (opts: { json?: boolean }) => {
      const m = await import('./index.js');
      const { emit, plural, resolveRoot } = await import('./common.js');
      const root = resolveRoot(program);
      const r = m.writeIndex(root);
      const outside = r.log.length ? `, вне задач: ${r.log.length}` : '';
      const lines = [`INDEX.md обновлён: ${plural(r.entries.length, 'запись', 'записи', 'записей')}${outside}`];
      if (r.revised.length) lines.push(`раздел «Пересмотрено» обновлён: ${r.revised.join(', ')}`);
      emit({ json: r, lines }, !!opts.json);
    });

  program
    .command('log')
    .argument('[text]', 'что изменилось вне задач, одной строкой (до 300 символов)')
    .description('записать работу вне задач строкой в оглавление решений (.qed/log.md и INDEX.md, сразу коммитом этих файлов)')
    .option('--stdin', 'текст из stdin (UTF-8)')
    .option('--files <list>', 'ключевые файлы через запятую (не больше 5)')
    .option('--batch', 'несколько строк одним коммитом: JSON из stdin вида [{"text": "…", "files": ["…"]}]; строка, которая уже есть, пропускается')
    .option('--message <text>', 'с --batch: текст коммита')
    .option('--json', JSON_HELP)
    .action(async (text: string | undefined, opts: { stdin?: boolean; files?: string; batch?: boolean; message?: string; json?: boolean }) => {
      const m = await import('./log.js');
      const { readStdinText } = await import('./describe.js');
      const { emit, refuse, resolveRoot, splitList } = await import('./common.js');
      if (opts.batch) {
        if (text !== undefined || opts.stdin || opts.files) refuse(!!opts.json, ['с --batch строки и файлы идут только JSON из stdin']);
        let raw: unknown;
        try {
          raw = JSON.parse(readStdinText());
        } catch {
          refuse(!!opts.json, ['на входе не JSON — нужен список вида [{"text": "…", "files": ["…"]}]']);
        }
        const r = m.addLogBatch(resolveRoot(program), raw, { json: opts.json, message: opts.message });
        const lines = [
          ...r.written.map((e) => `строка вне задач записана: ${e.text}`),
          ...r.repeats.map((e) => `строка уже есть, пропущена: ${e.text}`),
          r.commit ? `коммит: ${r.commit.slice(0, 7)}` : r.written.length ? 'коммит: пропущен — папка не репозиторий git' : 'новых строк нет — ничего не записано',
        ];
        emit({ json: r, lines }, !!opts.json);
        return;
      }
      if (text !== undefined && opts.stdin) refuse(!!opts.json, ['укажи одно: текст или --stdin']);
      const body = opts.stdin ? readStdinText() : text ?? '';
      const files = opts.files ? splitList(opts.files) : [];
      if (files.length > 5) refuse(!!opts.json, [`файлов ${files.length} — оставь до 5 ключевых (--files)`]);
      const r = m.addLog(resolveRoot(program), body, files, { json: opts.json });
      const lines = [`строка вне задач записана: ${r.entry.text}`, r.commit ? `коммит: ${r.commit.slice(0, 7)}` : 'коммит: пропущен — папка не репозиторий git'];
      emit({ json: r, lines }, !!opts.json);
    });
}
