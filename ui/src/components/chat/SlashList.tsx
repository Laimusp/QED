/**
 * The list over the field while it holds «/» and a word (T-078, ui/design/chat.md §«Команды после «/»»): Claude Code's commands for the
 * session's folder, as Claude Code itself gives them — its own, the person's and the project's skills, plugins; a new
 * skill shows up on its own. A row: «/name», the other names, what goes after it; under it — its words in one line.
 * Keys stay in the field (Composer): ↑/↓ — the row, Enter — run it (or its name into the field when it needs more),
 * Tab — the name into the field, Esc — the list goes until the text changes.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { AgentKind, CommandsResponse, ModelsProblem, SlashCommand } from '@shared/api';
import { CODEX_COMMANDS_PROBLEM_LABEL, commandsProblemLabel } from '@shared/labels';
import { ApiError } from '../../api';
import { useAgentProgram } from './env';

export { CODEX_COMMANDS_PROBLEM_LABEL };

/** The list of a session as last read, for the life of the page: a new «/» shows it at once. */
const kept = new Map<string, { r: CommandsResponse; at: number }>();
/** A list older than this is asked again when the list opens (the server reads Claude Code anew after a minute). */
const REFRESH_MS = 30_000;

/**
 * The commands of session `sid` while `active`: the kept list at once, asked again when it is old. `note` — why there is
 * none ('' — nothing to say); `list` null — not read yet. `agent` — the session's (T-229, T-249): the reasons name it.
 */
export function useSlashCommands(sid: string, load: () => Promise<CommandsResponse>, active: boolean, agent: AgentKind = 'claude'): { list: SlashCommand[] | null; note: string } {
  const [got, setGot] = useState(() => kept.get(sid)?.r ?? null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!active) return;
    const k = kept.get(sid);
    if (k && Date.now() - k.at < REFRESH_MS) {
      setGot(k.r);
      return;
    }
    let live = true;
    load().then(
      (r) => {
        kept.set(sid, { r, at: Date.now() });
        if (!live) return;
        setGot(r);
        setError('');
      },
      (e: unknown) => {
        if (!live) return;
        const old = e instanceof ApiError && e.status === 404;
        setError(old ? 'сервер старой версии не знает команд → перезапусти QED' : `список команд не прочитан: ${(e as Error)?.message ?? e}`);
      },
    );
    return () => {
      live = false;
    };
  }, [active, sid]);
  const list = got ? got.commands : null;
  const note = error || (got?.problem && !got.commands.length ? commandsProblemLabel(agent)[got.problem] : '');
  return { list: note && !list?.length ? [] : list, note };
}

export function SlashList({
  rows,
  pick,
  loading,
  note,
  onHover,
  onChoose,
}: {
  rows: readonly SlashCommand[];
  /** the row Enter takes */
  pick: number;
  loading: boolean;
  note: string;
  onHover: (i: number) => void;
  onChoose: (c: SlashCommand) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const program = useAgentProgram();
  // the row of ↑/↓ stays in sight
  useLayoutEffect(() => {
    box.current?.querySelector('.is-hover')?.scrollIntoView({ block: 'nearest' });
  }, [pick, rows]);
  return (
    <div className="menu chat-slash" role="listbox" aria-label={`Команды ${program}`} ref={box}>
      {loading && <div className="cm-note">Спрашиваю список у {program}…</div>}
      {note && <div className="cm-note err">{note}</div>}
      {!loading && !note && !rows.length && <div className="cm-note">Такой команды нет → Enter отправит текст как есть</div>}
      {rows.map((c, i) => (
        <button
          key={c.name}
          type="button"
          role="option"
          aria-selected={i === pick}
          className={`item sl-row${i === pick ? ' is-hover' : ''}`}
          // the field keeps the focus (and a phone's keyboard stays open)
          onPointerDown={(e) => e.preventDefault()}
          onPointerMove={() => i !== pick && onHover(i)}
          onClick={() => onChoose(c)}
        >
          <span className="sl-head">
            <span className="sl-name">/{c.name}</span>
            {c.aliases.length > 0 && <span className="sl-alias">{c.aliases.map((a) => `/${a}`).join(' ')}</span>}
            {c.hint && <span className="sl-hint">{c.hint}</span>}
          </span>
          {c.description && <span className="sl-desc">{c.description}</span>}
        </button>
      ))}
    </div>
  );
}
