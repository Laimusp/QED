import { describe, expect, it } from 'vitest';
import { AGENT_CAPS, AGENT_KINDS, agentOf, capsOf, isDrivenAgent, type AgentKind } from '../../shared/api.js';
import { AGENT_LABEL, AGENT_WHO, LINK_AGENT_LABEL, agentRunningLabel, apiErrorText, sessionStateLabel } from '../../shared/labels.js';
import { agyConversationDb, agyMainGeminiDir, agyMainHome, agyTranscript } from '../../shared/agypaths.js';
import { agentNotReady, CODEX_NOT_READY, parsePtyMeta } from '../app.js';
import { agentChoiceProblem } from '../settings.js';
import { stopFailureMessage } from '../../context/hook.js';
import { AgentRegistry, type AgentDriver } from './driver.js';

/** A driver of nothing: only its agent and its chat file are its own. */
function stub(agent: 'codex' | 'antigravity'): AgentDriver {
  const no = () => {
    throw new Error('не нужен в этом тесте');
  };
  return {
    agent,
    spawn: no,
    conversation: () => undefined,
    chatFile: (id) => `${agent}:${id}`,
    chatFor: (o) => (o.file.startsWith(`${agent}:`) ? ({ agent } as never) : null),
    has: () => false,
    ready: () => false,
    port: () => null,
    busy: () => false,
    send: no,
    interrupt: no,
    answer: () => false,
    toTerminal: () => false,
    turnOf: () => null,
    rewind: no,
    restyle: no,
    commands: no,
    hook: async () => undefined,
    adopt: no,
    ended: () => undefined,
    sleepBegan: () => undefined,
    dispose: () => undefined,
  };
}

describe('T-249: the agents of the sessions', () => {
  it('three agents; a session says its own, anything else — Claude Code', () => {
    expect(AGENT_KINDS).toEqual(['claude', 'codex', 'antigravity']);
    expect(agentOf({ agent: 'antigravity' })).toBe('antigravity');
    expect(agentOf({ agent: 'codex' })).toBe('codex');
    expect(agentOf({ agent: 'gemini' })).toBe('claude');
    expect(agentOf(undefined)).toBe('claude');
    expect(isDrivenAgent('claude')).toBe(false);
    expect(isDrivenAgent('antigravity')).toBe(true);
  });

  it('the table of what each agent can do: all three rewind to any item, Codex restarts on mid-turn cuts, Antigravity does not', () => {
    expect(capsOf({ agent: 'antigravity' })).toBe(AGENT_CAPS.antigravity);
    expect(capsOf(null)).toBe(AGENT_CAPS.claude);
    expect(AGENT_CAPS.claude).toMatchObject({ shared_terminal: true, shift_tab: true, profiles: true, terminal_commands: true, rewind: 'items', rewind_restarts: true, rewind_files: 'checkpoints', server_hooks: false });
    expect(AGENT_CAPS.codex).toMatchObject({ shared_terminal: true, shift_tab: false, profiles: true, terminal_commands: false, style_live: true, rewind: 'items', rewind_restarts: true, rewind_files: 'diffs', server_hooks: true });
    expect(AGENT_CAPS.antigravity).toMatchObject({ shared_terminal: false, shift_tab: false, profiles: true, terminal_commands: false, rewind: 'items', rewind_restarts: false, rewind_files: 'diffs', server_hooks: true });
  });

  it('the words name the agent: «Antigravity работает», its errors as it sends them', () => {
    expect([AGENT_LABEL.antigravity, AGENT_WHO.antigravity, LINK_AGENT_LABEL.antigravity]).toEqual(['Antigravity', 'Antigravity', 'Antigravity']);
    expect(agentRunningLabel('antigravity')).toBe('Antigravity работает');
    expect(agentRunningLabel('codex')).toBe('Codex работает');
    expect(sessionStateLabel({ state: 'running', agent: 'antigravity' })).toBe('Antigravity работает');
    expect(apiErrorText('Ошибка Antigravity: квота')).toBe('Ошибка Antigravity: квота');
    expect(stopFailureMessage({ error: 'server_error' }, 'antigravity')).toBe('Ошибка Antigravity: server_error');
    expect(stopFailureMessage({ error: 'server_error' }, 'codex')).toBe('Ошибка Codex: server_error');
    expect(agentNotReady('codex')).toBe(CODEX_NOT_READY);
    expect(agentNotReady('antigravity')).toBe('Antigravity ещё запускается → подожди пару секунд и отправь снова');
  });

  it('the registry: a driver by agent and by session, the chat of its own file; Claude Code needs none', () => {
    const r = new AgentRegistry();
    r.register(stub('codex'));
    expect(r.get('codex')?.agent).toBe('codex');
    expect(r.get('antigravity')).toBeUndefined();
    expect(r.of({ agent: 'codex' })?.agent).toBe('codex');
    expect(r.of({})).toBeUndefined();
    expect(r.ready('claude')).toBe(true);
    expect(r.ready('antigravity')).toBe(false);
    r.register(stub('antigravity'));
    expect(r.ready('antigravity')).toBe(true);
    expect(r.all().map((d) => d.agent)).toEqual(['codex', 'antigravity']);
    const open = (file: string) => r.chatFor({ file } as never, () => undefined);
    expect(open('antigravity:s1')).toEqual({ agent: 'antigravity' });
    expect(open('codex:s1')).toEqual({ agent: 'codex' });
    expect(open('C:/journal.jsonl')).toBeNull();
  });

  it('the main agent without a driver is refused in words, naming the ones the server has', () => {
    const ready = (a: AgentKind) => a !== 'antigravity';
    expect(agentChoiceProblem({ chat_agent: 'antigravity' }, ready)).toBe('Antigravity основным агентом в этой версии QED ещё не подключён → выбери Claude Code или Codex');
    expect(agentChoiceProblem({ chat_agent: 'codex' }, ready)).toBeNull();
    expect(agentChoiceProblem({ limit_sleep: true }, ready)).toBeNull();
    expect(agentChoiceProblem({ chat_agent: 'antigravity' }, () => true)).toBeNull();
  });

  it('the meta of a kept pty: the host port of any driven agent, Codex’s old field too', () => {
    const info = { session_id: 's', task: null, state: 'running', started: 'x', updated: 'x', cwd: 'C:/p' };
    expect(parsePtyMeta({ v: 1, info, agent_port: 4500 })).toMatchObject({ agent_port: 4500 });
    expect(parsePtyMeta({ v: 1, info, codex_port: 4501 })).toMatchObject({ codex_port: 4501 });
    expect(parsePtyMeta({ v: 1, info, agent_port: 70000 })?.agent_port).toBeUndefined();
  });

  it('the profile of the main sessions’ agy: a home of its own, .gemini in it; no path from a non-id', () => {
    const env = { QED_HOME: 'C:/q' } as NodeJS.ProcessEnv;
    const id = '0f8e2b1c-1111-4222-8333-444455556666';
    expect(agyMainHome(env).replace(/\\/g, '/')).toBe('C:/q/agy-main');
    expect(agyMainGeminiDir(env).replace(/\\/g, '/')).toBe('C:/q/agy-main/.gemini');
    expect(agyConversationDb(id, env)?.replace(/\\/g, '/')).toBe(`C:/q/agy-main/.gemini/antigravity-cli/conversations/${id}.db`);
    expect(agyTranscript(id, env)?.replace(/\\/g, '/')).toBe(`C:/q/agy-main/.gemini/antigravity-cli/brain/${id}/.system_generated/logs/transcript.jsonl`);
    expect(agyTranscript('../../etc', env)).toBeNull();
  });
});
