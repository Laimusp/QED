/**
 * «Второе мнение» on the board (T-072, ui/design/other-models.md §«Второе мнение»): the line under the panel's buttons — the models looking, how
 * long, «Остановить»; then the findings and the verdict of the task's agent, or «Разобрать» when the answers wait and the
 * task has no live session. The chip over the chat's field shows the same while it matters, a click lists the models.
 * `who` — the task's agent as a sentence names it (T-241: «разбирает Codex»; absent — Claude).
 */
import type { ReviewRun } from '@shared/api';
import type { ReviewHelperRun } from '@shared/schema';
import { HELPER_LABEL, REVIEW_LABEL, REVIEW_STATUS_LABEL } from '@shared/labels';
import { IcCheck, IcClose, IcReview, IcSpinner, IcStop } from '../icons2';
import { helperIssues, helperRunText, reviewLine, reviewPhase, reviewStarting, touchedText, type ReviewPhase } from '../lib/helpers';
import { useNow } from './chat/useNow';

/** The glyph of a phase: a turning ring while the models look, amber while the answers wait for you, red with none. */
function PhaseGlyph({ phase }: { phase: ReviewPhase }) {
  switch (phase) {
    // ordered for after the work (T-203): a still mark, nothing goes on yet
    case 'queued':
      return <IcReview size={16} />;
    // the models look, or the agent sorts their findings: something goes on
    case 'running':
    case 'handing':
    case 'analysing':
      return <IcSpinner size={14} className="spin" />;
    case 'pending':
      return <span className="dot8 warn" />;
    case 'failed':
      return <span className="dot8 err" />;
    case 'stopped':
      return <IcStop size={16} />;
    case 'outcome':
      return <IcCheck size={16} />;
  }
}

export interface ReviewLineProps {
  run: ReviewRun;
  /** the task has a live session (then the server types the findings into it — no «Разобрать») */
  live: boolean;
  now: number;
  /** an action of the task is on its way: the buttons wait */
  busy?: boolean;
  onStop?: () => void;
  onAnalyze?: () => void;
  /** the agent that sorts the findings: the task's session's, else the board's main agent («Claude», «Codex») */
  who?: string;
}

/**
 * The second opinion of a task in a line (and the lines that matter under it: a model that dropped out, one that changed
 * files, Claude's summary). Pure: the showcase draws every phase with it.
 */
export function ReviewLine({ run, live, now, busy = false, onStop, onAnalyze, who = 'Claude' }: ReviewLineProps) {
  const phase = reviewPhase(run, live);
  const touched = touchedText(run);
  const issues = phase === 'failed' || phase === 'stopped' || phase === 'running' || phase === 'pending' || phase === 'handing' ? helperIssues(run) : [];
  const summary = phase === 'outcome' ? (run.outcome?.summary ?? '') : '';
  return (
    <div className={`review-line ${phase}`} role="status">
      <span className="rv-glyph">
        <PhaseGlyph phase={phase} />
      </span>
      <span className="rv-text">
        <span className="rv-main">{reviewLine(run, phase, now, who)}</span>
        {issues.map((l) => (
          <span className="rv-sub" key={l}>
            {l}
          </span>
        ))}
        {touched && <span className="rv-sub warn">{touched}</span>}
        {summary && <span className="rv-sub">{summary}</span>}
      </span>
      {phase === 'running' && onStop && (
        <button className="btn sm ghost rv-act" disabled={busy} onClick={onStop} title="Остановить модели: их процессы закроются">
          <IcStop size={16} /> Остановить
        </button>
      )}
      {phase === 'queued' && onStop && (
        <button className="btn sm ghost rv-act" disabled={busy} onClick={onStop} title={CANCEL_ORDER_TITLE}>
          <IcClose size={16} /> Отменить
        </button>
      )}
      {phase === 'pending' && onAnalyze && (
        <button className="btn sm rv-act" disabled={busy} onClick={onAnalyze} title={`Открыть сессию задачи: ${who} разберёт замечания`}>
          Разобрать
        </button>
      )}
    </div>
  );
}

/** The line, its time ticking while the models look. */
export function ReviewStatus(props: Omit<ReviewLineProps, 'now'>) {
  const now = useNow(props.run.status === 'running');
  return <ReviewLine {...props} now={now || Date.now()} />;
}

/**
 * A model in the chat's list: a ring while it looks (or the review starts), a still ring in the queue, a check when it
 * answered, a dot when it dropped out.
 */
function HelperGlyph({ h, starting }: { h: ReviewHelperRun; starting: boolean }) {
  if (h.status === 'running' || (starting && h.status === 'waiting')) return <IcSpinner size={14} className="spin ag-glyph" />;
  if (h.status === 'ok') return <IcCheck size={16} className="ag-glyph done" />;
  if (h.status === 'stopped') return <IcStop size={16} className="ag-glyph stopped" />;
  if (h.status === 'waiting') return <IcSpinner size={14} className="ag-glyph" />;
  return (
    <span className="ag-glyph dotwrap">
      <span className={`dot8 ${h.status === 'failed' ? 'err' : ''}`} />
    </span>
  );
}

/** The tooltip of «Отменить» of an order (T-203). */
export const CANCEL_ORDER_TITLE = 'Отменить второе мнение после работы: модели не запустятся';

/** «после работы агента» / «запуск…» / «смотрят…» / «ответили · разбирает Claude» — the head of the chat's list. */
function headWords(run: ReviewRun, live: boolean, who: string): string {
  const phase = reviewPhase(run, live);
  if (phase === 'running') return reviewStarting(run) ? 'запуск…' : REVIEW_STATUS_LABEL.running;
  if (phase === 'analysing') return `${REVIEW_STATUS_LABEL.ok} · разбирает ${who}`;
  if (phase === 'pending') return `${REVIEW_STATUS_LABEL.ok} · ждут разбора`;
  return REVIEW_STATUS_LABEL[run.status];
}

/** The models of the review over the chat's field (as «Агенты»): each with its state, time and findings; «Остановить». */
export function ReviewMenu({ run, live, now, onStop, who = 'Claude' }: { run: ReviewRun; live: boolean; now: number; onStop?: () => void; who?: string }) {
  const touched = touchedText(run);
  const starting = reviewStarting(run);
  return (
    <div className="menu chat-agents chat-review" role="dialog" aria-label={REVIEW_LABEL}>
      <div className="al-head">
        <span>{REVIEW_LABEL}</span>
        <span className="al-count">{headWords(run, live, who)}</span>
      </div>
      <div className="al-list">
        {run.helpers.map((h) => {
          // an order (T-203): nobody looks before the agent ends the work
          const t = run.status === 'queued' ? { main: 'после работы', sub: '' } : helperRunText(h, now, starting);
          return (
            <div className="item al-row rv-row" key={h.id}>
              <span className="ca-glyph">
                <HelperGlyph h={h} starting={starting} />
              </span>
              <span className="main">
                <span className="al-desc">
                  {HELPER_LABEL[h.id]} <span className="rv-state">{t.main}</span>
                </span>
                {t.sub && (
                  <span className="sub al-sub" title={t.sub}>
                    {t.sub}
                  </span>
                )}
              </span>
            </div>
          );
        })}
      </div>
      {touched && <div className="rv-note">{touched}</div>}
      {run.status === 'queued' && <div className="rv-note">Запущу, когда {who} предложит закрыть задачу</div>}
      {run.status === 'queued' && onStop && (
        <div className="rv-foot">
          <button type="button" className="btn sm" onClick={onStop} title={CANCEL_ORDER_TITLE}>
            <IcClose size={16} /> Отменить
          </button>
        </div>
      )}
      {run.status === 'running' && onStop && (
        <div className="rv-foot">
          <button type="button" className="btn sm" onClick={onStop}>
            <IcStop size={16} /> Остановить
          </button>
        </div>
      )}
    </div>
  );
}
