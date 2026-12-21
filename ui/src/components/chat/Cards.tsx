/**
 * What Claude asks of the person (ui/design/chat.md): its question (AskUserQuestion) and its plan (ExitPlanMode) — cards
 * with the bar of attention while they wait, answered right here: options and buttons in the card, own words (or what
 * to change in the plan) in the main field below — the field IS «Свой ответ» while they wait, and the card's buttons
 * take its words as Enter does. The row of buttons sticks
 * to the bottom of the feed: the top of a tall card and its buttons are seen together at any height. Once answered —
 * one quiet line of what was decided; never to be answered (declined, the session over) — the same quiet line, why.
 */
import { memo, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { ChatPlanItem, ChatQuestion, ChatQuestionItem } from '@shared/api';
import { IcCheck, IcChevronDown, IcEdit, IcRetry, IcStop, IcTerminal } from '../../icons2';
import { answerOf, answersOf, emptyDraft, mainAction, nextUnanswered, withPick, type AskDraft } from './ask';
import { ChatMarkdown } from './ChatMarkdown';
import { useAgentWho, useAsk, useChatEnv, useSessionState } from './env';

const over = (state: string | null) => state === 'ended' || state === 'crashed';

/**
 * The draft and the «waiting» of an ask: the shared ones when it is the session's pending ask (the main field takes
 * part), its own otherwise (an older ask still held — answered by its card alone).
 */
function useAnswering(ask: string): { shared: boolean; draft: AskDraft; setDraft: (f: (d: AskDraft) => AskDraft) => void; busy: boolean; run: (p: Promise<boolean>) => void } {
  const env = useAsk();
  const shared = env.pending?.ask === ask;
  const [local, setLocal] = useState<AskDraft>(() => emptyDraft(ask));
  const [localBusy, setLocalBusy] = useState(false);
  if (shared) return { shared, draft: env.draft, setDraft: env.setDraft, busy: env.busy, run: (p) => void env.run(p) };
  return {
    shared,
    draft: local,
    setDraft: setLocal,
    busy: localBusy,
    run: (p) => {
      setLocalBusy(true);
      void p.finally(() => setLocalBusy(false));
    },
  };
}

/** «ответить в терминале»: lets the question or the plan go to Claude Code's own window, and opens the terminal. */
function InTerminal({ ask, busy, run }: { ask: string; busy: boolean; run: (p: Promise<boolean>) => void }) {
  const { actions } = useChatEnv();
  return (
    <button type="button" className="linklike dim cq-term" disabled={busy} onClick={() => run(actions.answerInTerminal(ask))}>
      ответить в терминале
    </button>
  );
}

function Options({ q, draft, onPick }: { q: ChatQuestion; draft: AskDraft; onPick: (label: string) => void }) {
  const ownOn = (draft.own[q.question] ?? '').trim() !== '';
  const picked = draft.picked[q.question] ?? [];
  return (
    <div className="cq-options" role={q.multiSelect ? 'group' : 'radiogroup'} aria-label={q.question}>
      {q.options.map((o) => {
        const on = !ownOn && picked.includes(o.label);
        return (
          <button
            key={o.label}
            type="button"
            className={`cq-opt${on ? ' on' : ''}`}
            role={q.multiSelect ? 'checkbox' : 'radio'}
            aria-checked={on}
            onClick={() => onPick(o.label)}
          >
            <span className={`cq-mark${q.multiSelect ? ' box' : ''}`} aria-hidden="true">
              {on && (q.multiSelect ? <IcCheck size={12} strokeWidth={2.5} /> : <span className="cq-dot" />)}
            </span>
            <span className="cq-text">
              <span className="cq-label">{o.label}</span>
              {o.description && <span className="cq-desc">{o.description}</span>}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** A question Claude waits on: one at a time (a phone shows one screen of options), own words in the main field. */
function QuestionAsk({ item, ask }: { item: ChatQuestionItem; ask: string }) {
  const { actions } = useChatEnv();
  const who = useAgentWho();
  const env = useAsk();
  const { shared, draft, setDraft, busy, run } = useAnswering(ask);
  const qs = item.questions;
  const step = Math.min(draft.step, qs.length - 1);
  const q = qs[step];
  if (!q) return null;
  const answered = (x: ChatQuestion) => answerOf(x, draft) !== '';
  // words in the main field: the main button takes them as the answer to the question shown, as Enter does
  const typed = shared && env.words;
  const main = mainAction(qs, draft, step, typed);
  const own = (draft.own[q.question] ?? '').trim();
  const pick = (label: string) =>
    setDraft((d) => {
      const next = withPick(d, q, label);
      if (q.multiSelect) return next;
      // one choice of several questions: straight to the next one not answered yet
      const n = nextUnanswered(qs, next, step);
      return n >= 0 ? { ...next, step: n } : next;
    });
  const press = () => {
    if (busy) return;
    if (main.field) env.sendField();
    else if (main.word === 'Далее') setDraft((d) => ({ ...d, step: step + 1 }));
    else {
      const answers = answersOf(qs, draft);
      if (answers) run(actions.answer(ask, answers));
    }
  };
  return (
    <div className="cc ask" role="group" aria-label={`Вопрос ${who}`}>
      <div className="cc-head">
        <span className="cc-kind">Вопрос {who}</span>
      </div>
      {qs.length > 1 && (
        <div className="cq-steps" role="tablist">
          {qs.map((x, i) => (
            <button key={x.question} type="button" role="tab" aria-selected={i === step} className={`cq-step${i === step ? ' on' : ''}`} onClick={() => setDraft((d) => ({ ...d, step: i }))}>
              {answered(x) && <IcCheck size={12} strokeWidth={2.5} />}
              {x.header || `Вопрос ${i + 1}`}
            </button>
          ))}
        </div>
      )}
      <div className="cq-q">{q.question}</div>
      {q.multiSelect && <div className="cq-hint">можно выбрать несколько</div>}
      <Options q={q} draft={draft} onPick={pick} />
      {own && (
        // own words sent from the main field: they are the answer to this question; a tap brings the field back
        <button type="button" className="cq-opt on own" onClick={() => env.focusField()}>
          <span className="cq-mark own" aria-hidden="true">
            <IcEdit size={16} />
          </span>
          <span className="cq-text">
            <span className="cq-label">Свой ответ</span>
            <span className="cq-desc">{own}</span>
          </span>
        </button>
      )}
      {shared && (typed ? <div className="cq-hint">ответом станут слова из поля внизу</div> : !own && <div className="cq-hint">или напиши свой ответ в поле внизу</div>)}
      <div className="cc-actions">
        <button type="button" className={`btn${main.word === 'Ответить' ? ' primary' : ''}`} disabled={!main.on || busy} onClick={press}>
          {main.word}
        </button>
        <InTerminal ask={ask} busy={busy} run={run} />
      </div>
    </div>
  );
}

/** Answered: each question and what the person chose, quietly. */
function QuestionDone({ item, answers }: { item: ChatQuestionItem; answers: Record<string, string> }) {
  const who = useAgentWho();
  return (
    <div className="cc done" role="group" aria-label={`Вопрос ${who} и ответ`}>
      <div className="cc-head">
        <span className="cc-kind">Вопрос {who}</span>
      </div>
      {item.questions.map((q) => (
        <div key={q.question} className="cq-pair">
          <div className="cq-was">{q.question}</div>
          <div className="cq-ans">
            <IcCheck size={16} />
            <span>{answers[q.question] || '—'}</span>
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * Never to be answered: declined (Esc in the terminal stopped the turn) or asked in a session that is over — what was
 * asked and why no answer comes, quietly, no buttons.
 */
function QuestionUnanswered({ item, why }: { item: ChatQuestionItem; why: string }) {
  const who = useAgentWho();
  return (
    <div className="cc done" role="group" aria-label={`Вопрос ${who} без ответа`}>
      <div className="cc-head">
        <span className="cc-kind">Вопрос {who}</span>
      </div>
      {item.questions.map((q) => (
        <div key={q.question} className="cq-was">
          {q.question}
        </div>
      ))}
      <div className="cq-ans declined">
        <IcStop size={16} />
        <span>{why}</span>
      </div>
    </div>
  );
}

/** Asked in Claude Code's own window: what it asks, and the way there. */
function OpenInTerminal({ kind, children }: { kind: string; children?: ReactNode }) {
  const { actions } = useChatEnv();
  // «нужен твой ответ»: the line in the place of the field already leads to the terminal — one button, not two
  const fieldLeads = useSessionState() === 'needs_input';
  return (
    <div className={`cc ask term${fieldLeads ? ' told' : ''}`} role="group" aria-label={kind}>
      <div className="cc-head">
        <span className="cc-kind">{kind}</span>
      </div>
      {children}
      {!fieldLeads && (
        <div className="cc-actions">
          <span className="cc-note">Ждёт ответа в терминале</span>
          <button type="button" className="btn sm" onClick={() => actions.openTerminal()}>
            <IcTerminal size={16} />
            Открыть терминал
          </button>
        </div>
      )}
    </div>
  );
}

/** «Без ответа — ход остановлен» / «Сессия закончилась — без ответа» */
const DECLINED = 'Без ответа — ход остановлен';
const SESSION_OVER = 'Сессия закончилась — без ответа';

export const QuestionCard = memo(function QuestionCard({ item }: { item: ChatQuestionItem }) {
  const state = useSessionState();
  const who = useAgentWho();
  if (item.answers) return <QuestionDone item={item} answers={item.answers} />;
  if (item.declined) return <QuestionUnanswered item={item} why={DECLINED} />;
  // the process is gone: a question «waiting in the terminal» would lead to a dead window
  if (over(state)) return <QuestionUnanswered item={item} why={SESSION_OVER} />;
  if (item.ask) return <QuestionAsk key={item.ask} item={item} ask={item.ask} />;
  return (
    <OpenInTerminal kind={`Вопрос ${who}`}>
      {item.questions.map((q) => (
        <div key={q.question} className="cq-q">
          {q.question}
        </div>
      ))}
    </OpenInTerminal>
  );
});

/** The plan's markdown: a long one stands folded to its first screen, «Показать весь план» opens it. */
function PlanText({ text, start = true }: { text: string; start?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  const [all, setAll] = useState(!start);
  useLayoutEffect(() => {
    const el = box.current;
    if (el) setLong(el.scrollHeight > el.clientHeight + 8);
  }, [text]);
  return (
    <>
      <div ref={box} className={`cp-text${all ? '' : ' folded'}`}>
        <ChatMarkdown text={text} small />
      </div>
      {(long || all) && start && (
        <button type="button" className={`cp-more${all ? ' on' : ''}`} onClick={() => setAll((v) => !v)}>
          {all ? 'Свернуть план' : 'Показать весь план'}
          <IcChevronDown size={16} />
        </button>
      )}
    </>
  );
}

/**
 * The plan waits: «Утвердить», or «Доработать» — what to change is written in the main field (it says so); with words
 * there already, «Доработать» sends them, as Enter does.
 */
function PlanAsk({ item, ask }: { item: ChatPlanItem; ask: string }) {
  const { actions } = useChatEnv();
  const who = useAgentWho();
  const env = useAsk();
  const { shared, busy, run } = useAnswering(ask);
  const typed = shared && env.words;
  return (
    <div className="cc ask plan" role="group" aria-label={`План ${who}`}>
      <div className="cc-head">
        <span className="cc-kind">План {who}</span>
      </div>
      <PlanText text={item.plan} />
      <div className="cc-actions">
        <button type="button" className="btn primary" disabled={busy} onClick={() => run(actions.approvePlan(ask))}>
          Утвердить
        </button>
        <button
          type="button"
          className="btn"
          disabled={busy || !shared}
          title={typed ? 'Отправить план на доработку со словами из поля' : 'Напиши в поле внизу, что изменить'}
          onClick={() => (typed ? env.sendField() : env.focusField())}
        >
          Доработать
        </button>
        <InTerminal ask={ask} busy={busy} run={run} />
      </div>
    </div>
  );
}

function PlanDone({ item, word, glyph, quiet = false }: { item: ChatPlanItem; word: string; glyph: ReactNode; quiet?: boolean }) {
  const [open, setOpen] = useState(false);
  const who = useAgentWho();
  return (
    <div className="cc done" role="group" aria-label={`План ${who}`}>
      <div className="cp-outcome">
        {glyph}
        <span className={`cp-word${quiet ? ' quiet' : ''}`}>{word}</span>
        <button type="button" className="linklike dim" onClick={() => setOpen((v) => !v)}>
          {open ? 'свернуть' : 'показать план'}
        </button>
      </div>
      {item.outcome === 'rejected' && item.feedback && <div className="cp-feedback">{item.feedback}</div>}
      {open && <PlanText text={item.plan} start={false} />}
    </div>
  );
}

export const PlanCard = memo(function PlanCard({ item }: { item: ChatPlanItem }) {
  const state = useSessionState();
  const who = useAgentWho();
  if (item.outcome === 'approved') return <PlanDone item={item} word="План утверждён" glyph={<IcCheck size={16} />} />;
  if (item.outcome === 'rejected') return <PlanDone item={item} word="План отправлен на доработку" glyph={<IcRetry size={16} />} />;
  if (over(state)) return <PlanDone item={item} word={SESSION_OVER} glyph={<IcStop size={16} />} quiet />;
  if (item.ask) return <PlanAsk key={item.ask} item={item} ask={item.ask} />;
  return (
    <OpenInTerminal kind={`План ${who}`}>
      <PlanText text={item.plan} />
    </OpenInTerminal>
  );
});
