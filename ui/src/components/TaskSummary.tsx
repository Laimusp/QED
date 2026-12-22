import { useMemo, useState } from 'react';
import type { RecordSummary, Task } from '@shared/api';
import { isBasisKind, type BasisKind } from '@shared/basis';
import { BASIS_LABEL, BASIS_NO_SOURCE_LABEL, CONFLICT_BASIS_LABEL, RELATION_GROUP_LABEL, shorten, standingLine, taskRef } from '@shared/labels';
import { IcChevronDown, IcChevronRight, IcChevronUp } from '../icons2';
import { sentence } from '../lib/helpers';
import { standingOn, type LinkGroup, type LinkRow } from '../lib/links';
import { taskDescription } from '../lib/markdown';
import { oneLine } from '../lib/text';
import { shortDate } from '../lib/time';
import { openRecord, useStore } from '../store';
import '../styles/task-summary.css';

const PREVIEW_ROWS = 4;

export function usePreview<T>(rows: T[]) {
  const [expanded, setExpanded] = useState(false);
  return {
    rows: expanded ? rows : rows.slice(0, PREVIEW_ROWS),
    more: rows.length > PREVIEW_ROWS && (
      <button className="rowbtn task-more" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? 'Свернуть' : `Ещё ${rows.length - PREVIEW_ROWS}`}
      </button>
    ),
  };
}

interface SummaryProps {
  task: Task;
  groups: LinkGroup[];
  records: ReadonlyMap<string, RecordSummary>;
  tasks: ReadonlyMap<string, Task>;
  onTask: (id: string) => void;
}

/** Keep both sides of a change when shortening it. Never infer a new choice from the task title. */
function changeLine(text: string): string {
  const arrow = text.indexOf('→');
  if (arrow < 0 || text.length <= 90) return shorten(text, 90);
  return `${shorten(text.slice(0, arrow), 44)} → ${shorten(text.slice(arrow + 1), 44)}`;
}

function Change({ row, basis, record, taskId, tasks, onTask }: {
  row: LinkRow;
  basis?: BasisKind;
  record?: RecordSummary;
  taskId: string;
} & Pick<SummaryProps, 'tasks' | 'onTask'>) {
  const [open, setOpen] = useState(false);
  const allTasks = useStore((s) => s.tasks);
  const allRecords = useStore((s) => s.records);
  const standing = useMemo(() => open ? standingOn(row.id, allTasks, allRecords, taskId) : 0, [open, row.id, allTasks, allRecords, taskId]);
  const linked = record && record.task !== taskId ? tasks.get(record.task) : undefined;
  const point = row.conflict?.point?.trim();
  const source = row.conflict?.source?.trim();
  const reason = row.reason.trim();
  const line = changeLine(reason || point || record?.title || row.id);
  return (
    <div>
      <button className="rowbtn task-change" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="task-mark" />
        <span>{line}</span>
        {open ? <IcChevronUp size={16} /> : <IcChevronDown size={16} />}
      </button>
      {open && (
        <div className="task-source">
          {reason && line !== reason && <div>{reason}</div>}
          {point && <div>{basis && <b>{sentence(BASIS_LABEL[basis])}: </b>}{point}</div>}
          {!basis && <div>Основа не записана</div>}
          {(source || basis) && <div>{source || (basis && BASIS_NO_SOURCE_LABEL[basis])}</div>}
          {standing > 0 && <div className="dim">{sentence(standingLine(standing))}</div>}
          {record ? (
            <button className="rowbtn link" onClick={() => openRecord(record.id)} title={taskRef(record.id, record.title)}>
              <span>{record.title} <span className="dim">{shortDate(record.date)}</span></span>
              <IcChevronRight size={16} />
            </button>
          ) : <div>{row.id} — запись не найдена</div>}
          {linked && (
            <button className="rowbtn link" onClick={() => onTask(linked.id)}>
              <span>{taskRef(linked.id, linked.title)}</span>
              <IcChevronRight size={16} />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** The panel uses the same deduplicated links and live conflict order as the full version. */
export function TaskSummary({ task, groups, records, tasks, onTask }: SummaryProps) {
  const changes = groups.find((g) => g.kind === 'conflict' && !g.settled)?.rows ?? [];
  const preview = usePreview(changes);
  const links = usePreview(groups.flatMap((g) => g.kind === 'parent' || g.kind === 'depends_on'
    ? g.rows.filter((row) => !row.closed || row.kinds.includes('parent'))
    : []));
  const byBasis = new Map<BasisKind | undefined, { count: number; visible: LinkRow[] }>();
  for (const [index, row] of changes.entries()) {
    const c = row.conflict;
    const basis = c?.point?.trim() && isBasisKind(c.basis) ? c.basis : undefined;
    const group = byBasis.get(basis) ?? { count: 0, visible: [] as LinkRow[] };
    group.count++;
    if (index < preview.rows.length) group.visible.push(row);
    byBasis.set(basis, group);
  }
  const description = useMemo(() => oneLine(taskDescription(task.body, task.title).slice(0, 500), 180), [task.body, task.title]);
  return (
    <>
      {changes.length > 0 && (
        <div className="task-changes">
          {Array.from(byBasis, ([basis, { count, visible }]) => {
            if (!visible.length) return null;
            return (
              <div key={basis ?? 'unknown'} className={basis}>
                <div className="task-caption">{basis ? sentence(CONFLICT_BASIS_LABEL[basis]) : RELATION_GROUP_LABEL.conflict} · {count}</div>
                {visible.map((row) => (
                  <Change key={row.id} row={row} basis={basis} record={records.get(row.id)} taskId={task.id} tasks={tasks} onTask={onTask} />
                ))}
              </div>
            );
          })}
          {preview.more}
        </div>
      )}
      {description && (
        <div className="task-preview">
          <div className="task-caption">Задача</div>
          <div>{description}</div>
        </div>
      )}
      {links.rows.length > 0 && (
        <div className="task-links">
          {links.rows.map((row) => {
            const target = tasks.get(row.id);
            const kind = row.closed ? 'parent' : row.kinds[0];
            return (
              <button className="rowbtn link" key={row.id} disabled={!target} title={row.reason} onClick={() => onTask(row.id)}>
                <span><span className="dim">{RELATION_GROUP_LABEL[kind]}</span> {target?.title || `${row.id} — задача не найдена`}</span>
                {target && <IcChevronRight size={16} />}
              </button>
            );
          })}
          {links.more}
        </div>
      )}
    </>
  );
}
