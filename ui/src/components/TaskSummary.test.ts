import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import type { RecordSummary, Task } from '@shared/api';
import { ANSWER_SECTION } from '@shared/labels';
import { resetStore, setState } from '../store';
import { Panel } from './Panel';

const date = '2026-01-01T10:00:00Z';
const task: Task = {
  id: 'T-010', title: 'Выбрать тему', status: 'doing', created: date, updated: date, parent: null,
  depends_on: [], related: [], tags: ['оформление'], files: [], decisions: [], sessions: [], linked: true,
  merge: 'none', body: '## Задача\nВыбрать тему\n\n## Заметки\nТолько в подробностях', path: '',
};
const render = (fixed = false) => renderToStaticMarkup(createElement(Panel, { fixed }));

describe('task panel', () => {
  afterEach(resetStore);

  it('uses the same short body on the board and beside a session, leaving the graph alone', () => {
    const t = { ...task, body: task.body.replace('тему', 'тему\n**Светлая** по утрам'), related: ['T-011'] };
    setState({ selected: t.id, tasks: [t, { ...task, id: 'T-011', title: 'Смежная задача' }] });
    const board = render();
    expect(board).toContain('Светлая по утрам');
    expect(board).toContain('Полная версия');
    expect(board).toContain('Готово');
    expect(board).not.toMatch(/оформление|Только в подробностях|Смежная задача|task-changes/);
    setState({ view: 'sessions' });
    const fixed = render(true);
    expect(fixed.slice(fixed.indexOf('panel-body'))).toBe(board.slice(board.indexOf('panel-body')));
    expect(fixed).not.toContain('Закрыть (Esc)');
    setState({ view: 'graph' });
    const graph = render();
    expect(graph).not.toContain('Полная версия');
    expect(graph).toContain('Смежная задача');
    expect(graph).toContain('Только в подробностях');
  });

  it('groups live changes by the recorded point, with a neutral heading for a missing point', () => {
    const t: Task = { ...task, link_conflicts: [
      { decision: 'D-2026-01-01-T001', basis: 'taste', point: 'тёмная', reason: 'тёмная → светлая' },
      { decision: 'D-2026-01-01-T002', basis: 'assumption', point: 'экономит заряд', reason: '' },
      { decision: 'D-2026-01-01-T003', basis: 'fact', reason: 'раньше иначе' },
      { decision: 'D-2026-01-01-T004', basis: 'fact', point: 'замер', source: 'таблица', reason: 'день → ночь' },
      { decision: 'D-2026-01-01-T005', basis: 'fact', point: 'старый замер', reason: 'уже заменено' },
    ] };
    const old: RecordSummary = {
      id: 'D-2026-01-01-T005', task: 'T-005', title: 'Старая тема', status: 'superseded', date, class: 0,
      reusable: false, human_reviewed: false, stale: false, files: [], tags: [], summary: '', analysis: null,
      supersedes: [], revises: [], built_on: [],
    };
    setState({ selected: t.id, tasks: [t], records: [old] });
    const html = render();
    expect(html).toMatch(/Спорит с фактом · 1.*день → ночь.*Противоречит решениям · 1.*раньше иначе/);
    expect(html).toMatch(/Проверит догадку · 1.*экономит заряд.*Меняет твой выбор · 1.*тёмная → светлая/);
    expect(html).not.toMatch(/уже заменено|таблица|task-preview|Ещё 1/);
  });

  it('limits the list, retaining the count and both sides of long changes', () => {
    const link_conflicts = Array.from({ length: 7 }, (_, i) => ({
      decision: `D-2026-01-01-T00${i + 1}`, reason: `Условие ${i} ${'а'.repeat(80)} → новый вариант`,
    }));
    setState({ selected: task.id, tasks: [{ ...task, link_conflicts }] });
    const html = render();
    expect(html).toContain('Противоречит решениям · 7');
    expect(html.match(/→ новый вариант/g)).toHaveLength(4);
    expect(html).toContain('Ещё 3');
    expect(html).not.toContain('Условие 4');
  });

  it('keeps questions, failures and the result of a closed task', () => {
    setState({
      selected: task.id, tasks: [task],
      sessions: [{ session_id: 'sample', task: task.id, state: 'waiting', started: date, updated: date,
        cwd: '', cols: 80, rows: 24, worktree: true, last_ask: 'Какой цвет?' }],
      linkErrors: new Map([[task.id, 'Ошибка поиска']]),
      doneErrors: new Map([[task.id, ['Не хватает записи']]]),
    });
    const active = render();
    for (const text of ['Какой цвет?', 'Ошибка поиска', 'повторить', 'Не хватает записи', 'Показать сессию']) {
      expect(active).toContain(text);
    }
    setState({ tasks: [{ ...task, status: 'done', body: `${task.body}\n## ${ANSWER_SECTION}\nТема сохранена` }] });
    expect(render()).toContain('Тема сохранена');
  });

  it('adds a width handle and narrow mode only in session mode (T-361)', () => {
    setState({ selected: task.id, tasks: [task], view: 'board', sessPanelWidth: 200 });
    const board = render(false);
    expect(board).not.toContain('panel-resizer');
    expect(board).not.toContain('--sess-panel-w');
    expect(board).not.toContain('panel narrow');

    setState({ view: 'sessions', sessPanelWidth: 200 });
    const narrow = render(true);
    expect(narrow).toContain('panel-resizer');
    expect(narrow).toContain('--sess-panel-w:200px');
    expect(narrow).toContain('panel narrow');

    setState({ view: 'sessions', sessPanelWidth: 400 });
    const usual = render(true);
    expect(usual).toContain('panel-resizer');
    expect(usual).toContain('--sess-panel-w:400px');
    expect(usual).not.toContain('panel narrow');
  });
});
