/**
 * What the chat of a session on Codex offers after «/» (T-229, GET /api/sessions/:id/commands): the commands the
 * server does through the app-server (session.ts `command`) and the skills Codex sees in the session's folder
 * (`skills/list` — QED's own, the person's, the project's, Codex's system ones). A skill goes as a skill of the turn.
 */
import type { CommandsResponse, SlashCommand } from '../../shared/api.js';
import type { CodexSession } from './session.js';

/** The commands of the chat a session on Codex takes (what Codex's own terminal does with them). */
export const CODEX_CHAT_COMMANDS: readonly SlashCommand[] = [
  { name: 'compact', description: 'сжать разговор: Codex перескажет его коротко и продолжит с пересказа', hint: '', aliases: [], builtin: true },
  { name: 'model', description: 'модель и глубина следующих ходов', hint: '<модель> [глубина]', aliases: [], builtin: true },
  { name: 'new', description: 'новый разговор в этом же терминале', hint: '', aliases: ['clear'], builtin: true },
  { name: 'review', description: 'Codex смотрит незакоммиченные правки; со словами — то, что в них сказано', hint: '[что смотреть]', aliases: [], builtin: true },
];

export async function codexCommands(session: CodexSession | undefined): Promise<CommandsResponse> {
  const skills = session ? await session.skillList() : [];
  const own = new Set(CODEX_CHAT_COMMANDS.map((c) => c.name));
  const commands: SlashCommand[] = [...CODEX_CHAT_COMMANDS, ...skills.filter((s) => !own.has(s.name)).map((s) => ({ name: s.name, description: s.description, hint: '', aliases: [], builtin: false }))];
  return { commands, fetched_at: new Date().toISOString() };
}
