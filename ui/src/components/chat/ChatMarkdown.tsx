/**
 * Claude's text in the chat: `rich` markdown (lib/markdown.ts) drawn for long reading — 15 / 1.6, headings one step
 * above the text, code in mono on --bg-1 with a copy button, tables in their own sideways scroll (nothing widens the
 * screen). The parse is cached by the text: a feed of 1500 items parses each text once, not on every render.
 */
import { createElement, Fragment, memo, useMemo, useState, type ReactNode } from 'react';
import { IcCheck, IcCopy } from '../../icons2';
import { parseMarkdown, type Block, type Inline, type Line } from '../../lib/markdown';
import { copyText } from '../../remote/browser';
import { RefLink, type RefResolver } from '../Markdown';
import { highlight } from './highlight';

/** Parsed texts, newest last; the oldest go first past the limit (a long session pages through a few thousand). */
const cache = new Map<string, Block[]>();
const CACHE_MAX = 800;

export function parseCached(text: string): Block[] {
  const hit = cache.get(text);
  if (hit) {
    cache.delete(text);
    cache.set(text, hit);
    return hit;
  }
  const blocks = parseMarkdown(text, { rich: true });
  cache.set(text, blocks);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value as string);
  return blocks;
}

function Inl({ inline, refs }: { inline: Inline[]; refs?: RefResolver }) {
  return (
    <>
      {inline.map((x, i) => {
        switch (x.t) {
          case 'code':
            return <code key={i}>{x.s}</code>;
          case 'b':
          case 'label':
            return <b key={i}>{x.s}</b>;
          case 'em':
            return <em key={i}>{x.s}</em>;
          case 'del':
            return <s key={i}>{x.s}</s>;
          case 'link':
            return (
              <a key={i} href={x.href} target="_blank" rel="noopener noreferrer">
                {x.s}
              </a>
            );
          case 'ref':
            return <RefLink key={i} id={x.id} refs={refs} />;
          case 'br':
            return <br key={i} />;
          case 'path':
            return (
              <span key={i} className="cmd-path" title={x.title}>
                {x.s}
              </span>
            );
          default:
            return <Fragment key={i}>{x.s}</Fragment>;
        }
      })}
    </>
  );
}

function Lines({ lines, refs }: { lines: Line[]; refs?: RefResolver }) {
  return (
    <>
      {lines.map((l, i) => (
        <span key={i} className="ln">
          <Inl inline={l.inline} refs={refs} />
        </span>
      ))}
    </>
  );
}

/** A code block: a head of 32 — the language at the left, «Скопировать» at the right, never over the code; the code in
 *  the warm syntax colours of its language (highlight.ts), «Скопировать» takes the text as it is. */
function Code({ text, lang }: { text: string; lang?: string }) {
  const [done, setDone] = useState(false);
  const runs = useMemo(() => highlight(text, lang), [text, lang]);
  return (
    <div className="cmd-code">
      <div className="cmd-code-head">
        <span className="cmd-lang">{lang ?? ''}</span>
        <button
          type="button"
          className="cmd-copy"
          title={done ? 'Скопировано' : 'Скопировать'}
          aria-label={done ? 'Скопировано' : 'Скопировать'}
          onClick={() => {
            void copyText(text).then((ok) => {
              if (!ok) return;
              setDone(true);
              setTimeout(() => setDone(false), 1500);
            });
          }}
        >
          {done ? <IcCheck size={16} /> : <IcCopy size={16} />}
        </button>
      </div>
      <pre>
        {runs.map((r, i) =>
          r.t ? (
            <span key={i} className={`sx-${r.t}`}>
              {r.s}
            </span>
          ) : (
            <Fragment key={i}>{r.s}</Fragment>
          ),
        )}
      </pre>
    </div>
  );
}

function Blocks({ blocks, refs }: { blocks: Block[]; refs?: RefResolver }) {
  return (
    <>
      {blocks.map((b, i) => (
        <BlockView key={i} b={b} refs={refs} />
      ))}
    </>
  );
}

function ListItems({ b, refs }: { b: Extract<Block, { t: 'list' }>; refs?: RefResolver }) {
  const items = b.items.map((it, i) => {
    const sub = it.sub ? (
      <div className="cmd-sub">
        <Blocks blocks={it.sub} refs={refs} />
      </div>
    ) : null;
    if (it.check === null)
      return (
        <li key={i}>
          <Lines lines={it.lines} refs={refs} />
          {sub}
        </li>
      );
    return (
      <li key={i} className={`check${it.check ? ' done' : ''}`}>
        <span className="box" aria-label={it.check ? 'отмечено' : 'не отмечено'}>
          {it.check && <IcCheck size={12} strokeWidth={2.5} />}
        </span>
        <span>
          <Lines lines={it.lines} refs={refs} />
          {sub}
        </span>
      </li>
    );
  });
  if (b.ordered) return <ol start={b.start}>{items}</ol>;
  return <ul className={b.items.some((i) => i.check !== null) ? 'checks' : undefined}>{items}</ul>;
}

function BlockView({ b, refs }: { b: Block; refs?: RefResolver }): ReactNode {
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
      return <Code text={b.text} lang={b.lang} />;
    case 'hr':
      return <hr />;
    case 'list':
      return <ListItems b={b} refs={refs} />;
    case 'quote':
      return (
        <blockquote>
          <Blocks blocks={b.blocks} refs={refs} />
        </blockquote>
      );
    case 'table':
      return (
        <div className="cmd-table" tabIndex={0} role="group" aria-label="Таблица">
          <table>
            <thead>
              <tr>
                {b.head.map((c, i) => (
                  <th key={i} style={b.align[i] ? { textAlign: b.align[i]! } : undefined}>
                    <Inl inline={c} refs={refs} />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {b.rows.map((r, i) => (
                <tr key={i}>
                  {r.map((c, j) => (
                    <td key={j} style={b.align[j] ? { textAlign: b.align[j]! } : undefined}>
                      <Inl inline={c} refs={refs} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
  }
}

/** Claude's markdown; `small` — inside a card or an agent's result (14 px). */
export const ChatMarkdown = memo(function ChatMarkdown({ text, refs, small = false }: { text: string; refs?: RefResolver; small?: boolean }) {
  const blocks = parseCached(text);
  if (!blocks.length) return null;
  return (
    <div className={`cmd${small ? ' small' : ''}`}>
      <Blocks blocks={blocks} refs={refs} />
    </div>
  );
});
