/**
 * Who holds a session's turn (asks.ts, T-180): the offer to close the task asks nothing, the second opinion holds a
 * session while the models look and until their answers are typed in; a real question and `needs_input` call anyway.
 */
import { describe, expect, it } from 'vitest';
import { asksPerson, atWork, closedSessionOutcome, endsWork, isMergingSession, mergeWaitBlocked, repairSessionKind, reviewHolds, waitsForMerge, waitsForRelease, waitsForReview } from './asks.js';
import { extractAsk } from './schema.js';

const CLOSE = 'Тебе: закрыть задачу — кнопка «Готово» на карточке или фраза «закрой задачу».';

describe('asksPerson', () => {
  it('вопрос и просьба спрашивают; пусто и строка закрытия задачи — нет', () => {
    expect(asksPerson('Тебе: брать вариант А или Б?')).toBe(true);
    expect(asksPerson('Какой порт занять?')).toBe(true);
    expect(asksPerson('Тебе: проверь вход на телефоне')).toBe(true);
    expect(asksPerson(undefined)).toBe(false);
    expect(asksPerson('  ')).toBe(false);
    expect(asksPerson(CLOSE)).toBe(false);
    expect(asksPerson('Тебе: закрыть анализ — кнопка «Готово» на карточке или фраза «закрой задачу».')).toBe(false);
    // with a question mark it is a question
    expect(asksPerson('Тебе: закрыть задачу или доделать?')).toBe(true);
  });

  it('то, что выписывает обработчик Stop (`extractAsk`), читается так же', () => {
    expect(asksPerson(extractAsk(`Сделал.\n\n${CLOSE}`))).toBe(false);
    expect(asksPerson(extractAsk('Нашёл два пути.\nТебе: какой берём?'))).toBe(true);
  });
});

describe('reviewHolds', () => {
  it('держит, пока модели смотрят и пока ответы не ушли в сессию', () => {
    expect(reviewHolds({ status: 'running' })).toBe(true);
    expect(reviewHolds({ status: 'ok' })).toBe(true);
    expect(reviewHolds({ status: 'ok', delivered: '2026-11-03T20:00:00Z' })).toBe(false);
    expect(reviewHolds({ status: 'ok', outcome: { accepted: 1, rejected: 0, at: '' } })).toBe(false);
    expect(reviewHolds({ status: 'failed' })).toBe(false);
    expect(reviewHolds({ status: 'stopped' })).toBe(false);
    expect(reviewHolds(null)).toBe(false);
    expect(reviewHolds(undefined)).toBe(false);
  });
});

describe('waitsForReview', () => {
  const running = { status: 'running' as const };
  it('ждёт тебя без вопроса (или со строкой закрытия) при идущем втором мнении — ждёт второе мнение', () => {
    expect(waitsForReview({ state: 'waiting' }, running)).toBe(true);
    expect(waitsForReview({ state: 'waiting', last_ask: CLOSE }, running)).toBe(true);
  });
  it('заказ после работы (T-203): держит только сессию, что предложила закрыть задачу', () => {
    const queued = { status: 'queued' as const };
    expect(waitsForReview({ state: 'waiting', last_ask: CLOSE }, queued)).toBe(true);
    // stopped without the offer: the order does not start — the session calls as without it
    expect(waitsForReview({ state: 'waiting' }, queued)).toBe(false);
    expect(waitsForReview({ state: 'waiting', last_ask: 'Тебе: какой берём?' }, queued)).toBe(false);
    expect(waitsForReview({ state: 'running' }, queued)).toBe(false);
    expect(reviewHolds(queued)).toBe(false);
  });
  it('настоящий вопрос, запрос разрешения, работа и второго мнения нет — не оно', () => {
    expect(waitsForReview({ state: 'waiting', last_ask: 'Тебе: какой берём?' }, running)).toBe(false);
    expect(waitsForReview({ state: 'needs_input' }, running)).toBe(false);
    expect(waitsForReview({ state: 'running' }, running)).toBe(false);
    expect(waitsForReview({ state: 'background' }, running)).toBe(false);
    expect(waitsForReview({ state: 'waiting' }, null)).toBe(false);
    expect(waitsForReview({ state: 'waiting' }, { status: 'failed' })).toBe(false);
  });
});

describe('endsWork (T-203): конец работы — только строка закрытия задачи', () => {
  it('строка закрытия задачи и конец анализа — конец работы', () => {
    expect(endsWork(`Сделал кэш.\n\n- **Проверил:** тесты зелёные\n\n${CLOSE}`)).toBe(true);
    expect(endsWork(`**${CLOSE}**`)).toBe(true);
    expect(endsWork('Тебе: закрыть анализ — кнопка «Готово» на карточке или фраза «закрой задачу».')).toBe(true);
    expect(
      endsWork(
        'Вывод: берём кэш\nХочу завести задачу «Сделать кэш» (реализация) — кэш ответов.\nЗачем: быстрее.\nТебе: заводим? Можно поправить; «заведи и в работу» — заведу, закрою анализ и открою её сессию; закрыть анализ — «Готово» или «закрой задачу».',
      ),
    ).toBe(true);
    // a bare label takes the next line
    expect(endsWork('Сделал.\nТебе:\nзакрыть задачу — кнопка «Готово» на карточке или фраза «закрой задачу».')).toBe(true);
  });
  it('остановка на тесты, фоновую работу, вопрос или пересказ строки — не конец', () => {
    expect(endsWork('Так, всё, мы сделали, давай проверять. Запускаю тесты.')).toBe(false);
    expect(endsWork('Жду тесты в фоне — напишу, когда пройдут.')).toBe(false);
    expect(endsWork('Тебе: запускаю 2 субагента или делаю сам?')).toBe(false);
    expect(endsWork('Тебе: закрыть задачу или доделать?')).toBe(false);
    expect(endsWork('Тебе: начинаю без него или сначала закрыть анализ?')).toBe(false);
    expect(endsWork('Строка «Тебе: закрыть задачу — кнопка «Готово»…» зовёт закрытие.')).toBe(false);
    expect(endsWork(`\`\`\`\n${CLOSE}\n\`\`\``)).toBe(false);
    expect(endsWork(undefined)).toBe(false);
    expect(endsWork('')).toBe(false);
  });
});

describe('atWork (T-203): Claude ещё работает — второе мнение ждёт конца', () => {
  it('ход идёт, фоновая работа, окно, лимит, вопрос до конца работы — работает', () => {
    for (const state of ['starting', 'running', 'background', 'needs_input', 'limit'] as const) expect(atWork({ state })).toBe(true);
    expect(atWork({ state: 'waiting', last_ask: 'Тебе: какой берём?' })).toBe(true);
  });
  it('предложил закрыть задачу, ничего не спросил, сессии нет — не работает', () => {
    expect(atWork({ state: 'waiting', last_ask: CLOSE })).toBe(false);
    expect(atWork({ state: 'waiting' })).toBe(false);
    expect(atWork({ state: 'ended' })).toBe(false);
    expect(atWork({ state: 'crashed' })).toBe(false);
    // the end of an analysis asks «заводим?» — and ends the work
    expect(atWork({ state: 'waiting', last_ask: 'Тебе: заводим?', last_message: 'Вывод: …\nТебе: заводим? Можно поправить; закрыть анализ — «Готово» или «закрой задачу».' })).toBe(false);
  });
});

describe('mergeWaitBlocked / waitsForMerge / waitsForRelease (T-365)', () => {
  const doneWaiting = { status: 'done', merge: 'waiting' };
  const doneMerged = { status: 'done', merge: 'none' };

  it('mergeWaitBlocked: автоматические причины (busy/queued/base) не блокируют, препятствия и неизвестные причины — блокируют', () => {
    expect(mergeWaitBlocked(null)).toBe(false);
    expect(mergeWaitBlocked(undefined)).toBe(false);
    for (const reason of ['busy', 'queued', 'base']) expect(mergeWaitBlocked({ reason }), reason).toBe(false);
    for (const reason of ['trust', 'deps', 'dirty', 'exit', 'close', 'other']) expect(mergeWaitBlocked({ reason }), reason).toBe(true);
  });

  it('waitsForMerge: закрытая задача в автоматической очереди без вопроса; вопрос, разрешение, препятствие и ошибка не скрываются', () => {
    expect(waitsForMerge({ state: 'waiting' }, doneWaiting)).toBe(true);
    expect(waitsForMerge({ state: 'waiting', last_ask: CLOSE }, doneWaiting)).toBe(true);
    expect(waitsForMerge({ state: 'waiting' }, doneWaiting, { reason: 'base' })).toBe(true);
    expect(waitsForMerge({ state: 'waiting' }, doneWaiting, { reason: 'busy' })).toBe(true);
    expect(waitsForMerge({ state: 'waiting' }, doneWaiting, { reason: 'queued' })).toBe(true);

    // real ask and permission restore the call
    expect(waitsForMerge({ state: 'waiting', last_ask: 'Тебе: оставить старый индекс?' }, doneWaiting)).toBe(false);
    expect(waitsForMerge({ state: 'needs_input' }, doneWaiting)).toBe(false);
    // merge obstacles are never hidden
    for (const reason of ['trust', 'deps', 'dirty', 'exit', 'close']) {
      expect(waitsForMerge({ state: 'waiting' }, doneWaiting, { reason }), reason).toBe(false);
    }
    // non-waiting merge states or non-done tasks do not match
    for (const merge of ['none', 'pending', 'conflict', 'failed']) {
      expect(waitsForMerge({ state: 'waiting' }, { status: 'done', merge }), merge).toBe(false);
    }
    expect(waitsForMerge({ state: 'waiting' }, { status: 'doing', merge: 'waiting' })).toBe(false);
    expect(waitsForMerge({ state: 'running' }, doneWaiting)).toBe(false);
    expect(waitsForMerge({ state: 'waiting' }, null)).toBe(false);
  });

  it('waitsForRelease: активная выкладка без вопроса (waiting, background, running, опережение карточки); сбой, вопрос, сон и разрешение не скрываются', () => {
    const running = { status: 'running' };
    expect(waitsForRelease({ state: 'waiting' }, doneMerged, running)).toBe(true);
    expect(waitsForRelease({ state: 'waiting', last_ask: CLOSE }, doneMerged, running)).toBe(true);
    // T-378: background & synchronous running `qed done` / `qed release run` show «идёт выкладка» instead of «ждёт фоновую команду»
    expect(waitsForRelease({ state: 'background' }, doneMerged, running)).toBe(true);
    expect(waitsForRelease({ state: 'running' }, doneMerged, running)).toBe(true);
    // out-of-order: release=running arrived before task card updated from waiting/pending or before task arrived
    expect(waitsForRelease({ state: 'waiting' }, doneWaiting, running)).toBe(true);
    expect(waitsForRelease({ state: 'waiting' }, { status: 'done', merge: 'pending' }, running)).toBe(true);
    expect(waitsForRelease({ state: 'waiting' }, null, running)).toBe(true);

    // real ask, permission, asleep, limit/ended, non-running release, conflict/failed/dropped do not match
    expect(waitsForRelease({ state: 'waiting', last_ask: 'Тебе: перезапустить сервер?' }, doneMerged, running)).toBe(false);
    expect(waitsForRelease({ state: 'needs_input' }, doneMerged, running)).toBe(false);
    expect(waitsForRelease({ state: 'running', asleep: '2026-12-24T17:00:00Z' }, doneMerged, running)).toBe(false);
    expect(waitsForRelease({ state: 'limit' }, doneMerged, running)).toBe(false);
    expect(waitsForRelease({ state: 'ended' }, doneMerged, running)).toBe(false);
    for (const status of ['ok', 'failed', 'skipped']) {
      expect(waitsForRelease({ state: 'waiting' }, doneMerged, { status }), status).toBe(false);
    }
    expect(waitsForRelease({ state: 'waiting' }, { status: 'done', merge: 'conflict' }, running)).toBe(false);
    expect(waitsForRelease({ state: 'waiting' }, { status: 'done', merge: 'failed' }, running)).toBe(false);
    expect(waitsForRelease({ state: 'waiting' }, { status: 'dropped', merge: 'none' }, running)).toBe(false);
  });
});

describe('T-378: isMergingSession / closedSessionOutcome / repairSessionKind', () => {
  const doneWaiting = { status: 'done', merge: 'waiting' };
  const doneMerged = { status: 'done', merge: 'none' };
  const doing = { status: 'doing', merge: 'none' };

  it('isMergingSession: активное слияние и фоновый qed done/merge перекрывают background/running; вопросы, препятствия, сон и needs_input не скрываются', () => {
    expect(isMergingSession({ state: 'waiting' }, doneWaiting, true)).toBe(true);
    expect(isMergingSession({ state: 'waiting', last_ask: CLOSE }, doneWaiting, true)).toBe(true);
    expect(isMergingSession({ state: 'running' }, doing, true)).toBe(true);
    expect(isMergingSession({ state: 'background' }, doneWaiting, true)).toBe(true);
    // background qed done before merging.json appears still shows «идёт слияние»
    expect(isMergingSession({ state: 'background', closing: 'bg' }, doing, false)).toBe(true);
    expect(isMergingSession({ state: 'background', closing: 'bg' }, { status: 'done', merge: 'pending' }, false)).toBe(true);
    // queued in background without active merge yields to waitsForMerge («ждёт слияния»)
    expect(isMergingSession({ state: 'background', closing: 'bg' }, doneWaiting, false)).toBe(false);
    expect(waitsForMerge({ state: 'background', closing: 'bg' }, doneWaiting)).toBe(true);
    // ordinary background job (closing not 'bg') stays ordinary background
    expect(isMergingSession({ state: 'background' }, doing, false)).toBe(false);
    expect(waitsForMerge({ state: 'background' }, doneWaiting)).toBe(false);
    // already landed without active merge yields to closedSessionOutcome
    expect(isMergingSession({ state: 'background', closing: 'bg' }, doneMerged, false)).toBe(false);

    // real ask, needs_input, asleep, obstacles, dropped are never hidden
    expect(isMergingSession({ state: 'waiting', last_ask: 'Тебе: продолжать?' }, doneWaiting, true)).toBe(false);
    expect(isMergingSession({ state: 'needs_input' }, doneWaiting, true)).toBe(false);
    expect(isMergingSession({ state: 'running', asleep: '2026-12-24T17:00:00Z' }, doing, true)).toBe(false);
    expect(isMergingSession({ state: 'waiting' }, doneWaiting, true, { reason: 'dirty' })).toBe(false);
    expect(isMergingSession({ state: 'waiting' }, { status: 'dropped', merge: 'none' }, true)).toBe(false);
  });

  it('closedSessionOutcome: финал закрывающего хода без зова — «выкладка завершена» или «задача закрыта», но не для открытой вручную старой задачи', () => {
    expect(closedSessionOutcome({ state: 'waiting', closing: 'turn' }, doneMerged, { status: 'ok' })).toBe('released');
    expect(closedSessionOutcome({ state: 'waiting', closing: 'turn', last_ask: CLOSE }, doneMerged, { status: 'ok' })).toBe('released');
    expect(closedSessionOutcome({ state: 'running', closing: 'turn' }, doneMerged, { status: 'ok' })).toBe('released');
    expect(closedSessionOutcome({ state: 'background', closing: 'bg' }, doneMerged, { status: 'ok' })).toBe('released');
    expect(closedSessionOutcome({ state: 'waiting', closing: 'turn' }, doneMerged, { status: 'skipped' })).toBe('closed');
    expect(closedSessionOutcome({ state: 'waiting', closing: 'turn' }, doneMerged, null, null, 'merge')).toBe('closed');
    expect(closedSessionOutcome({ state: 'running', closing: 'turn' }, doneMerged, null, null, 'merge')).toBe('closed');
    // command release mode without receipt yet while still running does not prematurely claim closed
    expect(closedSessionOutcome({ state: 'running', closing: 'turn' }, doneMerged, null, null, 'command')).toBeNull();
    // once turn stopped with no receipt, still shows closed instead of flashing «ждёт тебя»
    expect(closedSessionOutcome({ state: 'waiting', closing: 'turn' }, doneMerged, null, null, 'command')).toBe('closed');

    // without `closing` (manually opened on already-closed task) → null so it calls as before
    expect(closedSessionOutcome({ state: 'waiting' }, doneMerged, { status: 'ok' })).toBeNull();
    // failed/running release, unmerged branch, real question, needs_input, obstacle, asleep → null
    expect(closedSessionOutcome({ state: 'waiting', closing: 'turn' }, doneMerged, { status: 'failed' })).toBeNull();
    expect(closedSessionOutcome({ state: 'waiting', closing: 'turn' }, doneMerged, { status: 'running' })).toBeNull();
    expect(closedSessionOutcome({ state: 'waiting', closing: 'turn' }, doneWaiting, { status: 'ok' })).toBeNull();
    expect(closedSessionOutcome({ state: 'waiting', closing: 'turn', last_ask: 'Тебе: завести задачу?' }, doneMerged, { status: 'ok' })).toBeNull();
    expect(closedSessionOutcome({ state: 'needs_input', closing: 'turn' }, doneMerged, { status: 'ok' })).toBeNull();
    expect(closedSessionOutcome({ state: 'waiting', closing: 'turn' }, doneMerged, { status: 'ok' }, { reason: 'dirty' })).toBeNull();
    expect(closedSessionOutcome({ state: 'running', closing: 'turn', asleep: '2026-12-24T17:00:00Z' }, doneMerged, { status: 'ok' })).toBeNull();
  });

  it('repairSessionKind: активная починка сбоя на закрытой задаче даёт нужную подпись только при running', () => {
    expect(repairSessionKind({ state: 'running' }, { status: 'done', merge: 'conflict' }, null)).toBe('conflict');
    expect(repairSessionKind({ state: 'running' }, { status: 'done', merge: 'failed' }, null)).toBe('checks');
    expect(repairSessionKind({ state: 'running' }, doneMerged, { status: 'failed' })).toBe('release');
    // non-running, asleep, non-done, or healthy release → null
    expect(repairSessionKind({ state: 'waiting' }, { status: 'done', merge: 'conflict' }, null)).toBeNull();
    expect(repairSessionKind({ state: 'background' }, { status: 'done', merge: 'failed' }, null)).toBeNull();
    expect(repairSessionKind({ state: 'running', asleep: '2026-12-24T17:00:00Z' }, { status: 'done', merge: 'conflict' }, null)).toBeNull();
    expect(repairSessionKind({ state: 'running' }, doing, { status: 'failed' })).toBeNull();
    expect(repairSessionKind({ state: 'running' }, doneMerged, { status: 'ok' })).toBeNull();
  });
});
