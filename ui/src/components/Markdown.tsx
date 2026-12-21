import { createElement, Fragment, useMemo } from 'react';
import { EVIDENCE_LABEL, RECORD_STATUS_LABEL, TASK_STATUS_LABEL } from '@shared/labels';
import { IcCheck } from '../icons2';
import { parseMarkdown, type Block, type Inline, type Line } from '../lib/markdown';
import { openRecord, selectTask, tasksById, useStore } from '../store';

/** What a task/record number in the text opens; `title` goes to the tooltip. */
export interface RefTarget {
  title: string;
  onOpen: () => void;
}
/** null — the number is not on the board: it stays plain text. */
export type RefResolver = (id: string) => RefTarget | null;

/** Numbers resolved against the board: T-NNN selects the task, D-… opens the record in its task's panel. */
export function useRefs(): RefResolver {
  const tasks = useStore((s) => s.tasks);
  const records = useStore((s) => s.records);
  return useMemo(() => {
    const byId = tasksById(tasks);
    const recs = new Map(records.map((r) => [r.id, r]));
    return (id: string): RefTarget | null => {
      const t = byId.get(id);
      if (t) return { title: `${t.title} — ${TASK_STATUS_LABEL[t.status]}`, onOpen: () => selectTask(t.id) };
      const r = recs.get(id);
      if (!r || !byId.has(r.task)) return null;
      return {
        title: `${r.title} — ${RECORD_STATUS_LABEL[r.status]}`,
        onOpen: () => {
          selectTask(r.task);
          openRecord(r.id);
        },
      };
    };
  }, [tasks, records]);
}

/** A number: a link-like button when the resolver knows it, plain text otherwise. */
export function RefLink({ id, refs }: { id: string; refs?: RefResolver }) {
  const target = refs?.(id) ?? null;
  if (!target) return <>{id}</>;
  return (
    <button type="button" className="linklike" title={target.title} onClick={() => target.onOpen()}>
      {id}
    </button>
  );
}

function Inl({ inline, refs }: { inline: Inline[]; refs?: RefResolver }) {
  return (
    <>
      {inline.map((x, i) => {
        switch (x.t) {
          case 'code':
            return <code key={i}>{x.s}</code>;
          case 'b':
            return <b key={i}>{x.s}</b>;
          case 'label':
            return (
              <b key={i} className="lbl">
                {x.s}
              </b>
            );
          case 'link':
            // the parser lets only http(s) through; target/rel: the page cannot reach back into the board
            return (
              <a key={i} href={x.href} target="_blank" rel="noopener noreferrer">
                {x.s}
              </a>
            );
          case 'ref':
            return <RefLink key={i} id={x.id} refs={refs} />;
          case 'br':
            return <br key={i} />;
          default:
            return <Fragment key={i}>{x.s}</Fragment>;
        }
      })}
    </>
  );
}

/** One source line. Evidence: the Russian kind label instead of the `test:` / `code:` / `doc:` key, content in mono. */
function LineView({ line, refs }: { line: Line; refs?: RefResolver }) {
  if (line.ev)
    return (
      <span className="ln ev">
        <span className="ev-k">{EVIDENCE_LABEL[line.ev]}</span>
        <span className="ev-v">
          <Inl inline={line.inline} refs={refs} />
        </span>
      </span>
    );
  return (
    <span className="ln">
      <Inl inline={line.inline} refs={refs} />
    </span>
  );
}

function Lines({ lines, refs }: { lines: Line[]; refs?: RefResolver }) {
  return (
    <>
      {lines.map((l, i) => (
        <LineView key={i} line={l} refs={refs} />
      ))}
    </>
  );
}

function BlockView({ b, refs }: { b: Block; refs?: RefResolver }) {
  switch (b.t) {
    case 'h':
      return createElement(`h${b.level}`, null, <Inl inline={b.inline} refs={refs} />);
    case 'p':
      return (
        <p>
          <Lines lines={b.lines} refs={refs} />
        </p>
      );
    case 'code':
      return <pre>{b.text}</pre>;
    case 'hr':
      return <hr />;
    case 'list': {
      const checks = b.items.some((i) => i.check !== null);
      if (b.ordered)
        return (
          <ol>
            {b.items.map((it, i) => (
              <li key={i}>
                <Lines lines={it.lines} refs={refs} />
              </li>
            ))}
          </ol>
        );
      return (
        <ul className={checks ? 'checks' : undefined}>
          {b.items.map((it, i) =>
            it.check === null ? (
              <li key={i}>
                <Lines lines={it.lines} refs={refs} />
              </li>
            ) : (
              <li key={i} className={`check${it.check ? ' done' : ''}`}>
                <span className="box" aria-label={it.check ? 'сделано' : 'не сделано'}>
                  {it.check && <IcCheck size={12} strokeWidth={2.5} />}
                </span>
                <span>
                  <Lines lines={it.lines} refs={refs} />
                </span>
              </li>
            ),
          )}
        </ul>
      );
    }
  }
}

/**
 * Markdown of a task body or a decision record. `refs` turns T-/D- numbers into links (without it they stay text);
 * `hideEmpty` drops headings with nothing under them and empty checkboxes — and renders nothing when nothing is left.
 */
export function Markdown({ text, refs, hideEmpty = false }: { text: string; refs?: RefResolver; hideEmpty?: boolean }) {
  const blocks = useMemo(() => parseMarkdown(text, { hideEmpty }), [text, hideEmpty]);
  if (!blocks.length) return hideEmpty ? null : <div className="md dim">пусто</div>;
  return (
    <div className="md">
      {blocks.map((b, i) => (
        <BlockView key={i} b={b} refs={refs} />
      ))}
    </div>
  );
}
