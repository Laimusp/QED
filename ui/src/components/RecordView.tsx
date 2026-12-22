import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { DecisionRecord, RecordStatus, RecordSummary } from '@shared/api';
import { CONFIDENCE_LABEL, RECORD_FIELD_LABEL, RECORD_STATUS_LABEL, REUSABLE_LABEL, REVIEWED_LABEL, STALE_LABEL } from '@shared/labels';
import { acceptRecord } from '../actions';
import { ApiError, rest } from '../api';
import { IcAccept, IcChevronRight, IcStale } from '../icons2';
import { isSection, orderSections, splitSections, type MdSection } from '../lib/markdown';
import { humanDate } from '../lib/time';
import { useStore } from '../store';
import { Markdown, RefLink, useRefs, type RefResolver } from './Markdown';

/**
 * Section titles of a record — `SECTION` of src/shared/schema.ts, repeated here because the UI cannot import that file
 * by value (it pulls in `yaml`). «Решение» goes first as the gist, the rest in reading order; the former «Спайк» is
 * shown as «Эксперимент». A section missing from the list keeps its file order after these, so nothing is lost.
 */
const DECISION = ['Решение'];
export const READING_ORDER: readonly (readonly string[])[] = [
  ['На чём стоит'],
  ['Пересмотрено'],
  ['Проблема'],
  ['Альтернативы'],
  ['Что опровергнет решение'],
  ['Эксперимент', 'Спайк'],
  ['Доказательства'],
  ['Не проверено'],
  ['Пересматривает'],
  ['Опирался на'],
];

/** Status chip colour: «действует» ok, «временная» warn, «отклонена» err; «черновик» and «заменена» stay neutral. */
const STATUS_CHIP: Record<RecordStatus, string> = { draft: '', accepted: ' ok', provisional: ' warn', superseded: '', rejected: ' err' };

// Required headings mirror REQUIRED_SECTIONS (schema.ts also loads the server's YAML parser).
function layoutRecord(body: string, cls: DecisionRecord['class']) {
  const all = splitSections(body).filter((s) => s.content && !(
    isSection(s, ['Альтернативы']) && /^(?:### ЗАМЕНИ: вариант\s+отвергнута:\s+опровергло бы:\s*)+$/u.test(s.content)
  ));
  const required = [DECISION, ['Доказательства']];
  if (cls >= 1) required.push(['Проблема'], ['Альтернативы'], ['Что опровергнет решение'], ['Не проверено']);
  if (cls === 2) required.push(['Эксперимент', 'Спайк']);
  return {
    missing: required.filter((names) => !all.some((s) => isSection(s, names))).map(([title]) => `«${title}»`),
    decision: all
      .filter((s) => isSection(s, DECISION))
      .map((s) => s.content)
      .join('\n\n'),
    sections: orderSections(
      all.filter((s) => !isSection(s, DECISION)),
      READING_ORDER,
    ),
  };
}

function RecordSection({ s, refs }: { s: MdSection; refs?: RefResolver }) {
  if (s.title === null) return <Markdown text={s.content} refs={refs} />;
  return <Markdown text={`## ${s.title}\n${s.content}`} refs={refs} />;
}

function Field({ k, mono, children }: { k: string; mono?: boolean; children: ReactNode }) {
  return (
    <div style={{ display: 'contents' }}>
      <dt>{k}</dt>
      <dd className={mono ? 'mono' : undefined}>{children}</dd>
    </div>
  );
}

/**
 * A decision record in the panel: loads it, «Принять» marks it reviewed. Rendering is `RecordBody`.
 * `summary` — the record's summary from the state (`stale` lives only there); default: looked up in the store by id.
 */
export function RecordView({ id, summary }: { id: string; summary?: RecordSummary }) {
  const [rec, setRec] = useState<DecisionRecord | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const stored = useStore((s) => s.records.find((r) => r.id === id) ?? null);
  const refs = useRefs();

  useEffect(() => {
    let alive = true;
    setRec(null);
    setErr(null);
    rest
      .record(id)
      .then((r) => alive && setRec(r.record))
      .catch((e: unknown) => alive && setErr(e instanceof ApiError ? e.message : String(e)));
    return () => {
      alive = false;
    };
  }, [id]);

  if (err) return <div className="panel-body dim">{err}</div>;
  if (!rec) return <div className="panel-body dim">загрузка…</div>;

  const accept = async () => {
    setBusy(true);
    try {
      if (await acceptRecord(rec.task, rec.id)) {
        // re-read: the server rewrote the frontmatter (human_reviewed: true)
        try {
          const r = await rest.record(rec.id);
          setRec(r.record);
        } catch {
          setRec({ ...rec, human_reviewed: true });
        }
      }
    } finally {
      setBusy(false);
    }
  };

  return <RecordBody rec={rec} stale={(summary ?? stored)?.stale ?? false} refs={refs} busy={busy} onAccept={() => void accept()} />;
}

/**
 * The record from props alone (no store, no fetch), gist first: the choice (h2) → «Решение» → status chips →
 * «Пересмотреть, когда» → the sections in reading order («На чём стоит» right under «Решение») → «Подробности»,
 * collapsed (number, class, date, confidence, model, files, keywords or legacy tags, what it replaces) → «Принять».
 */
export function RecordBody({
  rec,
  stale,
  refs,
  busy,
  onAccept,
}: {
  rec: DecisionRecord;
  stale: boolean;
  refs?: RefResolver;
  busy: boolean;
  onAccept: () => void;
}) {
  const layout = useMemo(() => layoutRecord(rec.body, rec.class), [rec.body, rec.class]);
  const empty = !layout.decision && !layout.sections.length;
  const hasKeywords = (rec.keywords?.length ?? 0) > 0;
  const keywords = hasKeywords ? rec.keywords : rec.tags;
  return (
    <>
      <div className="panel-body">
        <div className="rec-head">
          <h2>{rec.title}</h2>
          {layout.decision && <div className="rec-gist"><Markdown text={layout.decision} refs={refs} /></div>}
          {empty && <div className="md dim">Запись пока пуста</div>}
          <div className="rec-chips">
            <span className={`chip${STATUS_CHIP[rec.status]}`}>{RECORD_STATUS_LABEL[rec.status]}</span>
            {rec.human_reviewed && (
              <span className="chip">
                <IcAccept size={16} /> {REVIEWED_LABEL}
              </span>
            )}
            {rec.reusable && <span className="chip">{REUSABLE_LABEL}</span>}
            {stale && (
              <span className="chip warn" title="Файлы этого решения менялись после его коммита — проверь, что оно ещё верно">
                <IcStale size={16} /> {STALE_LABEL}
              </span>
            )}
          </div>
          {rec.revisit_when && (
            <div className="rec-revisit">
              <span className="k">Пересмотреть, когда:</span> {rec.revisit_when}
            </div>
          )}
        </div>
        {layout.sections.map((s, i) => (
          <RecordSection key={`${i}:${s.title ?? ''}`} s={s} refs={refs} />
        ))}
        <details className="rec-more">
          <summary>
            <IcChevronRight size={16} /> Подробности
          </summary>
          <dl className="fm">
            <Field k={RECORD_FIELD_LABEL.id} mono>
              {rec.id}
            </Field>
            <Field k={RECORD_FIELD_LABEL.class}>{rec.class}</Field>
            <Field k={RECORD_FIELD_LABEL.date}>{humanDate(rec.date)}</Field>
            <Field k={RECORD_FIELD_LABEL.confidence}>{CONFIDENCE_LABEL[rec.confidence]}</Field>
            {rec.model?.trim() && <Field k={RECORD_FIELD_LABEL.model}>{rec.model}</Field>}
            {rec.files.length > 0 && (
              <Field k={RECORD_FIELD_LABEL.files} mono>
                {rec.files.map((f) => (
                  <div key={f}>{f}</div>
                ))}
              </Field>
            )}
            {keywords.length > 0 && <Field k={hasKeywords ? RECORD_FIELD_LABEL.keywords : RECORD_FIELD_LABEL.tags}>{keywords.join(', ')}</Field>}
            {rec.supersedes.length > 0 && (
              <Field k={RECORD_FIELD_LABEL.supersedes} mono>
                {rec.supersedes.map((d, i) => (
                  <Fragment key={d}>
                    {i > 0 && ', '}
                    <RefLink id={d} refs={refs} />
                  </Fragment>
                ))}
              </Field>
            )}
          </dl>
        </details>
        {!rec.human_reviewed && !empty && layout.missing.length > 0 && (
          <div className="note">Для проверки не хватает {layout.missing.join(', ')}</div>
        )}
      </div>
      {!rec.human_reviewed && (
        <div className="panel-actions">
          <button className="btn lg primary" disabled={busy} onClick={onAccept} title="Отметить, что ты проверил эту запись">
            <IcAccept /> Принять
          </button>
        </div>
      )}
    </>
  );
}
