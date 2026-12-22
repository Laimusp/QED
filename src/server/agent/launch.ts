/**
 * The common parts of a driven agent's launch (T-249: Codex, Antigravity): a free local port for its host, the style of
 * answers as its instructions. Codex's own — codex/launch.ts; Antigravity's — agy/launch.ts.
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { OUTPUT_STYLE_NAME, type AnswerStyle, type OptionalSkillName } from '../../shared/api.js';
import { claudeHome } from '../../shared/journal.js';
import { filterStyleForSkills } from '../../shared/skills.js';

/** The ports `fetch` refuses («bad port», the Fetch standard): the readiness check of the agent's host must reach it. */
const FETCH_BLOCKED = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427,
  465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666,
  6667, 6668, 6669, 6679, 6697, 10080,
]);

/**
 * A port free on 127.0.0.1 now (the agent's host binds it a moment later; a port taken meanwhile fails its start). `who`
 * — the agent's name for the error (`AGENT_LABEL`).
 */
export async function freePort(who = 'Codex'): Promise<number> {
  for (let i = 0; i < 20; i++) {
    const port = await new Promise<number>((resolve, reject) => {
      const s = net.createServer();
      s.once('error', reject);
      s.listen(0, '127.0.0.1', () => {
        const a = s.address();
        const p = a && typeof a === 'object' ? a.port : 0;
        s.close(() => resolve(p));
      });
    });
    if (port > 0 && !FETCH_BLOCKED.has(port)) return port;
  }
  throw new Error(`нет свободного порта для ${who}`);
}

/**
 * The style of answers as a driven agent's instructions (T-223 for Claude Code: its output style; Codex — its developer
 * instructions, Antigravity — the added system prompt): the text of the style's file QED installs for Claude Code
 * (`~/.claude/output-styles/`, the frontmatter left out). `default` and a missing file — none: the agent writes in its
 * own way.
 */
export function styleInstructions(
  style: AnswerStyle | undefined,
  home: string = claudeHome(),
  disabledSkills: readonly OptionalSkillName[] = [],
): string | undefined {
  if (!style || style === 'default') return undefined;
  const name = OUTPUT_STYLE_NAME[style];
  const dir = path.join(home, 'output-styles');
  let files: string[] = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.md'));
  } catch {
    return undefined;
  }
  for (const f of files) {
    let text: string;
    try {
      text = fs.readFileSync(path.join(dir, f), 'utf8');
    } catch {
      continue;
    }
    const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?([\s\S]*)$/.exec(text);
    const head = m ? m[1] : '';
    const nm = /^name:\s*["']?([^"'\r\n]+?)["']?\s*$/m.exec(head);
    if (nm && nm[1] === name) {
      const body = (m ? m[2] : text).trim();
      if (!body) return undefined;
      return filterStyleForSkills(body, disabledSkills).trim() || undefined;
    }
  }
  return undefined;
}

/**
 * The style block for a driven agent (Codex `developerInstructions`, Antigravity `systemPrompt`, T-276): explicitly
 * overrides global default styles in `CLAUDE.md`/`AGENTS.md`, and for «СДВГ» also overrides the 6-line start summary
 * template of `qed-task`. `default` and a missing file — none.
 */
export function stylePrompt(
  style: AnswerStyle | undefined,
  home: string = claudeHome(),
  disabledSkills: readonly OptionalSkillName[] = [],
): string | undefined {
  const text = styleInstructions(style, home, disabledSkills);
  if (!text) return undefined;
  const overrides = style === 'adhd' ? 'стили по умолчанию из CLAUDE.md/AGENTS.md и шаблон 6-строчного старта' : 'стили по умолчанию из CLAUDE.md/AGENTS.md';
  return `Стиль ответов человеку (QED — отменяет ${overrides}):\n${text}`;
}
