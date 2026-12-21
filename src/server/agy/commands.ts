/**
 * What the chat of a session on Antigravity offers after «/» (T-250, GET /api/sessions/:id/commands): the commands QED
 * does itself (a new conversation, the model, the terminal) and what agy tells it takes (`available_commands_update`:
 * its own commands — /compact, /goal, /plan… — and the skills of its profile: QED's /qed-task, /qed-done… and the
 * owner's). agy runs a command or a skill named so in the text of a prompt.
 */
import type { CommandsResponse, SlashCommand } from '../../shared/api.js';
import type { AgySession } from './session.js';

export const AGY_CHAT_COMMANDS: readonly SlashCommand[] = [
  { name: 'new', description: 'новый разговор в этой же сессии', hint: '', aliases: ['clear'], builtin: true },
  { name: 'model', description: 'модель и уровень размышлений следующих ходов', hint: '<модель> [уровень]', aliases: [], builtin: true },
  { name: 'terminal', description: 'открыть терминал Antigravity на этом разговоре', hint: '', aliases: [], builtin: true },
];

/** agy's own commands (not skills) that the board knows as built-in ones. */
const AGY_BUILTIN = new Set(['compact', 'goal', 'schedule', 'browser', 'plan', 'grill-me', 'teamwork', 'learn', 'boost', 'swarm']);

export function agyCommands(session: AgySession | undefined): CommandsResponse {
  const own = new Set(AGY_CHAT_COMMANDS.flatMap((c) => [c.name, ...c.aliases]));
  const told = session?.slashCommands() ?? [];
  const commands: SlashCommand[] = [
    ...AGY_CHAT_COMMANDS,
    ...told.filter((c) => !own.has(c.name)).map((c) => ({ name: c.name, description: c.description, hint: c.hint, aliases: [], builtin: AGY_BUILTIN.has(c.name) })),
  ];
  return { commands, fetched_at: new Date().toISOString() };
}
