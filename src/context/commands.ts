/**
 * context module — register CLI commands (SPEC §«Команды CLI» "context"):
 * link, edit, related, check, hook <event>, promote, recover, use, unuse, chat-notes, plan, fixing, overlaps.
 * Implementations are imported lazily inside each action so `qed hook …` starts fast.
 */
import type { Command } from 'commander';

export function register(program: Command): void {
  program
    .command('link <task>')
    .description('поиск связей задачи через агента из настроек доски (Claude, Codex или Antigravity): входит в, зависит от, связана с, противоречия решениям, теги')
    .option('--json', 'вывод JSON')
    .action(async (task: string, opts: { json?: boolean }) => {
      const m = await import('./link.js');
      await m.linkCommand(program, task, opts);
    });

  program
    .command('edit <task> [text]')
    .description('переписать текст задачи в очереди: название — заново из первой строки, связи — новым поиском (как у новой задачи)')
    .option('--stdin', 'новый текст из stdin (UTF-8; основной путь для длинного текста)')
    .option('--no-ai', 'не искать связи сразу (их найдёт qed link)')
    .option('--base-sha <hex>', 'sha256 текста, с которого начали правку: если текст задачи с тех пор другой — отказ (доска так не затирает чужую правку)')
    .option('--json', 'вывод JSON')
    .action(async (task: string, text: string | undefined, opts: { stdin?: boolean; ai: boolean; baseSha?: string; json?: boolean }) => {
      const m = await import('./edit.js');
      await m.editCommand(program, task, text, opts);
    });

  program
    .command('related [task]')
    .description('подборка прошлых решений для задачи или по словам текста')
    .option('--text <text>', 'искать по словам текста вместо задачи')
    .option('--json', 'вывод JSON')
    .action(async (task: string | undefined, opts: { text?: string; json?: boolean }) => {
      const m = await import('./related.js');
      await m.relatedCommand(program, task, opts);
    });

  program
    .command('check')
    .description('проверка .qed/: противоречия, висячие ссылки, циклы, задачи в работе без движения, невлитые ветки (с --stale — ещё устаревшие записи по git)')
    .option('--stale', 'проверить устаревшие записи по истории git (медленно на больших проектах)')
    .option('--json', 'вывод JSON')
    .action(async (opts: { stale?: boolean; json?: boolean }) => {
      const m = await import('./check.js');
      await m.checkCommand(program, opts);
    });

  program
    .command('hook <event>')
    .description(
      'обработчик событий Claude Code: session-start | user-prompt-submit | stop | stop-failure | notification | session-end (JSON события в stdin); agents — строки панели агентов от subagentStatusLine; status — живые лимиты от statusLine; agent-call — вызов агента без имени и с правилом об итоге текстом (PreToolUse Agent)',
    )
    .action(async (event: string) => {
      // every 5 s per session while Claude Code shows agents: its own small module, without the imports of the hooks
      if (event === 'agents') {
        const m = await import('./agents.js');
        await m.agentsCommand();
        return;
      }
      // on assistant messages (300 ms debounce): live rate_limits from statusLine, own tiny module
      if (event === 'status') {
        const m = await import('./status.js');
        await m.statusCommand();
        return;
      }
      // before every Agent call of every session: as small
      if (event === 'agent-call') {
        const m = await import('./agentcall.js');
        await m.agentCallCommand();
        return;
      }
      const m = await import('./hook.js');
      await m.hookCommand(event);
    });

  program
    .command('promote <task>')
    .description('записи задачи «для других проектов» → общий журнал ~/.qed/log.md и память проекта Claude Code')
    .option('--json', 'вывод JSON')
    .action(async (task: string, opts: { json?: boolean }) => {
      const m = await import('./promote.js');
      await m.promoteCommand(program, task, opts);
    });

  program
    .command('recover [task]')
    .description('восстановить запись решения для задач в работе, чья сессия закончилась (возобновить сессию, иначе черновик)')
    .option('--json', 'вывод JSON')
    .action(async (task: string | undefined, opts: { json?: boolean }) => {
      const m = await import('./recover.js');
      await m.recoverCommand(program, task, opts);
    });

  program
    .command('use <task> <record>')
    .description('задача опирается на запись решения (обычно закрытого анализа): связь «опирается на», выбранная вручную')
    .option('--reason <text>', 'почему задача опирается на запись — одна строка до 80 символов')
    .option('--json', 'вывод JSON')
    .action(async (task: string, record: string, opts: { reason?: string; json?: boolean }) => {
      const m = await import('./use.js');
      await m.useCommand(program, task, record, opts);
    });

  program
    .command('unuse <task> <record>')
    .description('задача больше не опирается на запись решения')
    .option('--json', 'вывод JSON')
    .action(async (task: string, record: string, opts: { json?: boolean }) => {
      const m = await import('./use.js');
      await m.unuseCommand(program, task, record, opts);
    });

  program
    .command('chat-title', { hidden: true })
    .action(async () => {
      const m = await import('./chattitle.js');
      await m.chatTitleCommand(program);
    });
  // «Сгенерировать условия» of a role in the board's settings (T-293): the board's background model, JSON in and out
  program
    .command('role-rules', { hidden: true })
    .action(async () => {
      const m = await import('./rolerules.js');
      await m.roleRulesCommand(program);
    });
  program
    .command('chat-notes <session>')
    .description('выписать важное из закрытого чата без задачи в память проекта, о котором он: строками вне задач в оглавление решений (нет .qed — создать)')
    .option('--journal <path>', 'журнал чата (по умолчанию — журнал Claude Code для папки сессии, у чата на Codex или Antigravity — файл его разговора)')
    .addOption(program.createOption('--title <text>').hideHelp())
    .option('--dry-run', 'только показать выводы и куда они пойдут, ничего не записывать')
    .option('--json', 'вывод JSON')
    .action(async (session: string, opts: { journal?: string; title?: string; dryRun?: boolean; json?: boolean }) => {
      const m = await import('./chatnotes.js');
      await m.chatNotesCommand(program, session, opts);
    });
  program
    .command('plan <task> [text]')
    .description('записка планов задачи в работе: что делает сессия и какие файлы трогает — её видят доска и сессии соседей; ответ — с кем пересекается')
    .option('--stdin', 'текст записки из stdin (UTF-8)')
    .option('--files <files>', 'файлы или папки, которые задача будет править, через запятую')
    .option('--off', 'убрать записку')
    .option('--json', 'вывод JSON')
    .action(async (task: string, text: string | undefined, opts: { stdin?: boolean; files?: string; off?: boolean; json?: boolean }) => {
      const m = await import('./coord.js');
      await m.planCommand(program, task, text, opts);
    });

  program
    .command('fixing <task> <what>')
    .description('отметка «чиню тест X»: упавший общий тест чинит одна сессия, другие берут её починку')
    .option('--fixed', 'починка закоммичена: соседи возьмут коммит (по умолчанию — HEAD задачи)')
    .option('--commit <sha>', 'с --fixed: коммит починки')
    .option('--minutes <n>', 'сколько минут держать отметку (по умолчанию 60)')
    .option('--off', 'снять свою отметку')
    .option('--force', 'чинить, хотя основная ветка этот тест уже меняла')
    .option('--json', 'вывод JSON')
    .action(async (task: string, what: string, opts: { fixed?: boolean; commit?: string; off?: boolean; minutes?: string; force?: boolean; json?: boolean }) => {
      const m = await import('./coord.js');
      await m.fixingCommand(program, task, what, opts);
    });

  program
    .command('overlaps')
    .description('сверка веток задач в работе: что правит каждая, где две правят одно место, где основная ветка задела их файлы (запускает доска)')
    .option('--json', 'вывод JSON')
    .action(async (opts: { json?: boolean }) => {
      const m = await import('./coord.js');
      await m.overlapsCommand(program, opts);
    });
}
