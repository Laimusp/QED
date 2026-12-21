import { describe, expect, it } from 'vitest';
import { crossingsOf, fixingOf, workBeside } from './plans';

const titles: Record<string, string> = { 'T-002': 'Кэш ответов API', 'T-003': 'Инвалидация кэша по вебхуку' };
const titleOf = (id: string) => titles[id];

describe('T-239: the lines of a card in work about the work beside it', () => {
  it('a task in work shows its plan, the place it shares with another task and its «чиню» mark', () => {
    const crossings = crossingsOf({
      at: '2026-11-19T09:00:00Z',
      main: 'abc',
      branch: 'main',
      tasks: [
        { task: 'T-002', head: 'a', files: ['src/app.ts'], alerts: [{ key: 'k', kind: 'conflict', files: ['src/app.ts'], with: 'T-003' }, { key: 'b', kind: 'behind', files: ['src/x.ts'] }] },
        { task: 'T-003', head: 'b', files: ['src/app.ts'], alerts: [] },
      ],
    });
    expect([...crossings.keys()]).toEqual(['T-002']);
    const fixing = fixingOf([{ key: '0123456789abcdef', what: 'src/app.test.ts', task: 'T-002', at: 'x', until: 'y' }]);
    const p = workBeside(
      { status: 'doing' },
      { task: 'T-002', text: 'Кэш: срок жизни из config.yaml', files: ['src/app.ts'], at: '2026-11-19T09:00:00Z' },
      crossings.get('T-002'),
      fixing.get('T-002'),
      titleOf,
    );
    expect(p).toEqual({
      plan: 'План: Кэш: срок жизни из config.yaml',
      planTitle: 'Кэш: срок жизни из config.yaml\nФайлы: src/app.ts',
      crossing: 'Одно место с T-003 «Инвалидация кэша по вебхуку»: src/app.ts',
      crossingTitle: 'T-003 «Инвалидация кэша по вебхуку»: src/app.ts — ветки столкнутся при слиянии',
      fixingLine: 'Чинит для всех: src/app.test.ts',
    });
  });

  it('a card not in work shows none of them', () => {
    expect(workBeside({ status: 'done' }, { task: 'T-002', text: 'x', files: [], at: '' }, undefined, 'Чинит для всех: a', titleOf)).toEqual({});
  });
});
