/**
 * Tool calls (ui/design/chat.md): a quiet row of 32 — the action's icon (in the quiet colour of its kind, `toolKind`),
 * its word (`toolLabel`), what it works on in mono,
 * cut with «…»; at the right how long it took, a turning ring while it runs, a red dot on an error (no red fill).
 * A click opens what it did: the whole command, the edit as lines «было / стало», the result. Three calls and more in
 * a row are one row «N действий», which opens into them.
 */
import { memo, useMemo, useState, type ReactElement } from 'react';
import type { ChatToolItem } from '@shared/api';
import { plural, toolLabel } from '@shared/labels';
import { IcChevronRight, IcEdit, IcFile, IcFolder, IcGlobe, IcList, IcPlug, IcSearch, IcSpinner, IcStop, IcTerminal, IcTool, type IconProps } from '../../icons2';
import { diffStat, foldUnchanged, lineDiff } from './diff';
import { ChatFiles } from './Files';
import { duration, since, summarizeTools } from './feed';
import { useNow } from './useNow';

/** The kind of a call: its icon, and the icon's quiet colour («Глина», ui/design/chat.md §«Шрифт и цвета ролей»). */
export type ToolKind = 'cmd' | 'read' | 'edit' | 'search' | 'web';
const TOOL_KIND: Readonly<Record<string, ToolKind>> = {
  Bash: 'cmd',
  PowerShell: 'cmd',
  BashOutput: 'cmd',
  TaskOutput: 'cmd',
  KillShell: 'cmd',
  Monitor: 'cmd',
  Read: 'read',
  Write: 'edit',
  Edit: 'edit',
  MultiEdit: 'edit',
  NotebookEdit: 'edit',
  Glob: 'search',
  Grep: 'search',
  ToolSearch: 'search',
  WebFetch: 'web',
  WebSearch: 'web',
};
const KIND_ICON: Readonly<Record<ToolKind, (p: IconProps) => ReactElement>> = {
  cmd: IcTerminal,
  read: IcFile,
  edit: IcEdit,
  search: IcSearch,
  web: IcGlobe,
};

/** Commands, reading, edits, searches, pages — the kinds with a colour; lists, servers and the rest have none (fg-2). */
export function toolKind(name: string): ToolKind | undefined {
  return Object.hasOwn(TOOL_KIND, name) ? TOOL_KIND[name] : undefined;
}

/** The icon of a tool by Claude Code's name: commands, files, edits, searches, the internet, lists, plugged-in servers. */
export function toolIcon(name: string): (p: IconProps) => ReactElement {
  if (name === 'mcp__qed__attach_file') return IcFile;
  if (name.startsWith('mcp__')) return IcPlug;
  const kind = toolKind(name);
  if (kind) return KIND_ICON[kind];
  switch (name) {
    case 'TodoWrite':
    case 'TaskCreate':
    case 'TaskUpdate':
    case 'TaskList':
    case 'TaskGet':
    case 'EnterPlanMode':
    case 'ExitPlanMode':
      return IcList;
    case 'TaskStop':
      return IcStop;
    case 'EnterWorktree':
    case 'ExitWorktree':
      return IcFolder;
    case 'SendUserFile':
      return IcFile;
    default:
      return IcTool;
  }
}

/** Calls whose title is a phrase (a search, a task, a message), not code: it takes the face of the text. A plugged-in
 *  server's title is its task (codex, antigravity) — a phrase too, unless it is an address or a path. */
const WORD_TITLES = new Set(['WebSearch', 'Agent', 'Task', 'TodoWrite', 'TaskCreate', 'SendMessage', 'ScheduleWakeup', 'AskUserQuestion', 'ExitPlanMode', 'SendUserFile', 'mcp__qed__attach_file']);
const MACHINE_TEXT = /^(https?:\/\/|[A-Za-z]:[\\/]|\.{0,2}\/|~\/)/;
const titleClass = (name: string, title: string) =>
  WORD_TITLES.has(name) || (name.startsWith('mcp__') && !MACHINE_TEXT.test(title)) ? 'ct-title words' : 'ct-title';

/** The edit as lines: removed on --err-dim, added on --ok-dim, a sign in the gutter; long unchanged runs folded. */
export function DiffView({ removed, added }: { removed: string; added: string }) {
  const rows = useMemo(() => foldUnchanged(lineDiff(removed, added)), [removed, added]);
  const [all, setAll] = useState(false);
  const LIMIT = 40;
  const shown = all ? rows : rows.slice(0, LIMIT);
  if (!rows.length) return <div className="ct-empty">текст не изменился</div>;
  return (
    <div className="ct-diff" role="group" aria-label="Правка: было и стало">
      <div className="ct-diff-body">
        {shown.map((r, i) =>
          r.op === '…' ? (
            <div key={i} className="dl fold">
              {r.count} {plural(r.count, ['строка', 'строки', 'строк'])} без изменений
            </div>
          ) : (
            <div key={i} className={`dl${r.op === '-' ? ' del' : r.op === '+' ? ' add' : ''}`}>
              <span className="g" aria-hidden="true">
                {r.op === '-' ? '−' : r.op === '+' ? '+' : ''}
              </span>
              <span className="t">{r.text || ' '}</span>
            </div>
          ),
        )}
      </div>
      {rows.length > LIMIT && (
        <button type="button" className="ct-more" onClick={() => setAll((v) => !v)}>
          {all ? 'Свернуть' : `Показать всё · ещё ${rows.length - LIMIT} ${plural(rows.length - LIMIT, ['строка', 'строки', 'строк'])}`}
        </button>
      )}
    </div>
  );
}

/** Detail text shown inside an expanded row: omitted when empty or identical to the row's own title. */
export function visibleDetail(item: Pick<ChatToolItem, 'title' | 'detail'>): string {
  const detail = item.detail?.trim() ? item.detail : '';
  return detail && detail.trim() !== item.title.trim() ? detail : '';
}

function visibleResult(item: Pick<ChatToolItem, 'result'>): string {
  return item.result?.trim() ? item.result : '';
}

function Details({ item }: { item: ChatToolItem }) {
  const detail = visibleDetail(item);
  const result = visibleResult(item);
  return (
    <div className="ct-details">
      {detail && <pre className="ct-pre">{detail}</pre>}
      {item.diff && <DiffView removed={item.diff.removed} added={item.diff.added} />}
      {result && (
        <div className={`ct-result${item.status === 'error' ? ' err' : ''}`}>
          {item.status === 'error' && <div className="ct-k">Ошибка</div>}
          <pre className="ct-pre out">{result}</pre>
        </div>
      )}
    </div>
  );
}

/** «+12 −3» of an edit: what it adds and removes, in the colours of the lines (small indicators, DESIGN §«Правила» п.7). */
function EditStat({ diff }: { diff: NonNullable<ChatToolItem['diff']> }) {
  const s = useMemo(() => diffStat(lineDiff(diff.removed, diff.added)), [diff.removed, diff.added]);
  if (!s.add && !s.del) return null;
  return (
    <span className="ct-stat">
      {s.add > 0 && <span className="add">+{s.add}</span>}
      {s.del > 0 && <span className="del">−{s.del}</span>}
    </span>
  );
}

/** The right end of a row: a running call counts its seconds, a failed one shows a red dot, a slow one its time. */
function Tail({ item }: { item: ChatToolItem }) {
  const running = item.status === 'running';
  const now = useNow(running);
  if (running) {
    const ms = since(item.at, now);
    return (
      <span className="ct-tail">
        {ms >= 1000 && <span className="ct-time">{duration(ms)}</span>}
        <IcSpinner size={14} className="spin" />
      </span>
    );
  }
  return (
    <span className="ct-tail">
      {item.diff && <EditStat diff={item.diff} />}
      {item.ms !== undefined && item.ms >= 1000 && <span className="ct-time">{duration(item.ms)}</span>}
      {item.status === 'error' && <span className="dot8 err" title="ошибка" />}
    </span>
  );
}

/** `defaultOpen` — the showcase's sheet shows a call opened. */
export const ToolRow = memo(function ToolRow({ item, defaultOpen = false }: { item: ChatToolItem; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const Ic = toolIcon(item.name);
  const kind = toolKind(item.name);
  const can = !!(visibleDetail(item) || item.diff || visibleResult(item));
  const label = toolLabel(item.name);
  const inner = (
    <>
      <Ic size={16} className={kind ? `ct-ic k-${kind}` : 'ct-ic'} />
      <span className="ct-label">{label}</span>
      <span className={titleClass(item.name, item.title)}>{item.title}</span>
      <Tail item={item} />
    </>
  );
  return (
    <div className={`ct${open ? ' open' : ''}${item.status === 'error' ? ' failed' : ''}`} data-rw={item.id}>
      {can ? (
        <button type="button" className="ct-row" aria-expanded={open} title={`${label}: ${item.title}`} onClick={() => setOpen((v) => !v)}>
          {inner}
        </button>
      ) : (
        // nothing to open yet (a call still running, or one without output): a plain row, its words in the tooltip
        <div className="ct-row static" title={`${label}: ${item.title}`}>
          {inner}
        </div>
      )}
      {open && can && <Details item={item} />}
      {item.files && item.files.length > 0 && <ChatFiles files={item.files} itemId={item.id} />}
    </div>
  );
});

/** «6 действий · Чтение, Поиск, Команда» — or, while one runs, what it does now. Opens into the rows. */
export const ToolGroup = memo(
  function ToolGroup({ items, defaultOpen = false }: { items: ChatToolItem[]; defaultOpen?: boolean }) {
    const [open, setOpen] = useState(defaultOpen);
    const s = summarizeTools(items);
    const now = useNow(!!s.running);
    const n = `${s.count} ${plural(s.count, ['действие', 'действия', 'действий'])}`;
    return (
      <div className={`cg${open ? ' open' : ''}`}>
        <button type="button" className="ct-row cg-row" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          <IcChevronRight size={16} className="ct-ic cg-chev" />
          <span className="cg-n">{n}</span>
          {s.running ? (
            <span className="cg-what">
              <span className="cg-now">сейчас</span>
              <span className="ct-label">{toolLabel(s.running.name)}</span>
              <span className={titleClass(s.running.name, s.running.title)}>{s.running.title}</span>
            </span>
          ) : (
            <span className="cg-what cg-labels">
              {s.labels.join(', ')}
              {s.more ? ' …' : ''}
            </span>
          )}
          <span className="ct-tail">
            {s.errors > 0 && (
              <span className="cg-err">
                <span className="dot8 err" />
                {s.errors} {plural(s.errors, ['ошибка', 'ошибки', 'ошибок'])}
              </span>
            )}
            {s.running && (
              <>
                {since(s.running.at, now) >= 1000 && <span className="ct-time">{duration(since(s.running.at, now))}</span>}
                <IcSpinner size={14} className="spin" />
              </>
            )}
          </span>
        </button>
        {open && (
          <div className="cg-list">
            {items.map((it) => (
              <ToolRow key={it.id} item={it} />
            ))}
          </div>
        )}
      </div>
    );
  },
  (a, b) => a.items.length === b.items.length && a.items.every((x, i) => x === b.items[i]),
);
