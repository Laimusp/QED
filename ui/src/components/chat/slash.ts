/**
 * The list under a typed «/» (T-078): Claude Code's commands for the session's folder (`CommandsResponse`), found by
 * what follows the slash — the name first, then another name of it, then a part of the name, then its words.
 */
import type { SlashCommand } from '@shared/api';

/** What follows «/» while the field holds one word starting with it; null — no list (other text, a space, `//`). */
export function slashQuery(text: string): string | null {
  const m = /^\/([^\s/]*)$/.exec(text);
  return m ? m[1] : null;
}

const byName = (a: SlashCommand, b: SlashCommand) => a.name.localeCompare(b.name);

/** How well a command fits what was typed (lowercase): 0 — its very name … 5 — its words; -1 — not at all. */
function rank(c: SlashCommand, s: string): number {
  const name = c.name.toLowerCase();
  if (name === s) return 0;
  if (name.startsWith(s)) return 1;
  if (c.aliases.some((a) => a.toLowerCase().startsWith(s))) return 2;
  // a part of the name: `review` → `code-review`, `deep` → `anthropic-skills:deep-research`
  if (name.split(/[-:_.]/).some((p) => p.startsWith(s))) return 3;
  if (name.includes(s)) return 4;
  // a word or two of the description finds a skill whose name one does not remember; one or two letters would find all
  if (s.length >= 3 && c.description.toLowerCase().includes(s)) return 5;
  return -1;
}

/** The commands for what follows «/»: the best fit first, then by name; nothing typed — all, by name. */
export function matchCommands(list: readonly SlashCommand[], query: string): SlashCommand[] {
  const s = query.toLowerCase();
  if (!s) return [...list].sort(byName);
  return list
    .map((c) => ({ c, r: rank(c, s) }))
    .filter((x) => x.r >= 0)
    .sort((a, b) => a.r - b.r || byName(a.c, b.c))
    .map((x) => x.c);
}

/**
 * The command cannot go without something after its name: what its hint says is left once the optional parts go —
 * `[…]` (nested too) and `<optional …>`. `<model>`, `key=value`, `consent | revoke` — needed; `[name]` — not.
 */
export function needsArgs(hint: string): boolean {
  let rest = hint;
  for (let prev = ''; prev !== rest; ) {
    prev = rest;
    rest = rest.replace(/\[[^[\]]*\]/g, ' ');
  }
  return rest.replace(/<\s*optional\b[^>]*>/gi, ' ').trim() !== '';
}

/**
 * A choice of the list: Enter or a tap — the command goes at once unless it needs something after its name (then its
 * name and a space wait in the field); Tab — always into the field, to type the rest.
 */
export function chosen(c: SlashCommand, how: 'enter' | 'tab'): { text: string; send: boolean } {
  return how === 'enter' && !needsArgs(c.hint) ? { text: `/${c.name}`, send: true } : { text: `/${c.name} `, send: false };
}
