/**
 * The agent roles in the instructions of a Codex or Antigravity thread (T-293): there they live through the agent's
 * compaction; a live child subagent gets none.
 */
import { describe, expect, it } from 'vitest';
import { LARGE_OUTPUT_READ_RULE, QED_BOARD_SUBAGENT_RULE, QED_SUBAGENT_RULE } from '../shared/api.js';
import { systemPrompt } from './agy/launch.js';
import { threadParams } from './codex/launch.js';

const ROLES = '# Роли агентов (настройки доски QED)\n- «Дизайнер (UI/UX)» — по теме';

describe('the roles in the thread’s instructions (T-293)', () => {
  it('Codex: after the QED subagent rule, style and profile; a child gets none', () => {
    const main = threadParams({ cwd: 'C:/r', answer_style: 'default' }, undefined, undefined, 'Профиль: кратко', ROLES);
    expect(main.developerInstructions).toBe(`${QED_BOARD_SUBAGENT_RULE}\n\n${LARGE_OUTPUT_READ_RULE}\n\nДополнительные инструкции профиля (QED):\nПрофиль: кратко\n\n${ROLES}`);
    const mainOff = threadParams({ cwd: 'C:/r', answer_style: 'default' }, undefined, undefined, 'Профиль: кратко', ROLES, undefined, undefined, false, false);
    expect(mainOff.developerInstructions).toBe(`${QED_SUBAGENT_RULE}\n\n${LARGE_OUTPUT_READ_RULE}\n\nДополнительные инструкции профиля (QED):\nПрофиль: кратко\n\n${ROLES}`);
    const child = threadParams({ cwd: 'C:/r', answer_style: 'default', parent_session: 'p' }, undefined, 'read-only', undefined, ROLES);
    expect(child.developerInstructions).toBe(LARGE_OUTPUT_READ_RULE);
    expect(child.developerInstructions).not.toContain('Роли агентов');
    expect(threadParams({ cwd: 'C:/r', answer_style: 'default' }).developerInstructions).toBe(`${QED_BOARD_SUBAGENT_RULE}\n\n${LARGE_OUTPUT_READ_RULE}`);
  });

  it('Antigravity: the last part of the added system prompt; a child gets none', () => {
    const main = systemPrompt({ cwd: 'C:/no-such-folder', answer_style: 'default' }, undefined, { rolesPrompt: ROLES });
    expect(main.endsWith(`\n\n${ROLES}`)).toBe(true);
    const child = systemPrompt({ cwd: 'C:/no-such-folder', answer_style: 'default', parent_session: 'p' }, undefined, { rolesPrompt: ROLES });
    expect(child).not.toContain('Роли агентов');
  });
});
