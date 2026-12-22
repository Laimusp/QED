import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { DecisionRecord } from '@shared/api';
import { RECORD_FIELD_LABEL } from '@shared/labels';
import { READING_ORDER, RecordBody } from './RecordView';

function makeRecord(over: Partial<DecisionRecord> = {}): DecisionRecord {
  return {
    id: 'D-2026-11-24-T280',
    task: 'T-280',
    date: '2026-11-24',
    title: 'Реальная проверка доказательств при закрытии',
    class: 1,
    status: 'accepted',
    supersedes: [],
    files: ['src/core/validate.ts'],
    tags: [],
    keywords: ['память', 'доказательства', 'проверка'],
    reusable: false,
    revisit_when: 'появится внешний верификатор',
    model: 'test',
    confidence: 'high',
    human_reviewed: false,
    body: [
      '## Проблема',
      'Проверка доказательств не запускалась при закрытии.',
      '',
      '## Альтернативы',
      '### Всегда гонять заново',
      'отвергнута: двойной прогон тяжёлых тестов.',
      'опровергло бы: тесты идут меньше секунды.',
      '',
      '## Решение',
      'Проверять доказательства через --run с локальной отметкой по хэшу.',
      '',
      '## На чём стоит',
      '- факт: validateRecord вызывался без run (код)',
      '',
      '## Что опровергнет решение',
      'Ложные отказы при закрытии.',
      '',
      '## Доказательства',
      'test: npm test → exit 0',
      '',
      '## Не проверено',
      'нет',
      '',
      '## Пересматривает',
      '- D-2026-10-21-T001: проверка теперь обязательна',
      '',
      '## Пересмотрено',
      '- 25.11.2026 D-2026-11-25-T290 «Обновление»: уточнён срок отметки',
      '',
      '## Опирался на',
      '- D-2026-11-24-T278 «Закрыть дыры»',
      '',
    ].join('\n'),
    path: '',
    ...over,
  };
}

describe('RecordBody', () => {
  const show = (over: Partial<DecisionRecord>) =>
    renderToStaticMarkup(createElement(RecordBody, { rec: makeRecord(over), stale: true, busy: false, onAccept: () => {} }));

  it('keeps content and names missing required sections once before review', () => {
    const draft = show({ status: 'draft', model: ' ', body: '## Решение\n\n## Проблема\nПричина\n## Не проверено\nНет доступа к сети\n## Опирался на\n' });
    expect(draft).toContain('черновик');
    expect(draft).toContain('Нет доступа к сети');
    expect(draft).not.toContain('не заполнено');
    expect(draft).not.toContain('Опирался на');
    expect(draft).not.toContain('<dt>модель</dt>');
    expect(draft).toContain('«Решение»');
    expect(draft).toContain('«Доказательства»');
    expect(draft).not.toContain('«Эксперимент»');
    expect(draft).toContain('Принять');
    expect(draft).toContain('устарела');
    const blank = show({ status: 'draft', body: '## Решение\n<!-- пусто -->\n## Альтернативы\n### ЗАМЕНИ: вариант\nотвергнута: \nопровергло бы: ' });
    expect(blank).toContain('Запись пока пуста');
    expect(blank).not.toMatch(/ЗАМЕНИ|Для проверки не хватает/);
    const reviewed = show({ body: '## Решение\nСохранить', human_reviewed: true });
    expect(reviewed.match(/проверено тобой/g)).toHaveLength(1);
    expect(reviewed).not.toMatch(/panel-actions|Принять|Для проверки не хватает/);
  });

  it('places «На чём стоит» right after «Решение» and orders «Пересмотрено», «Пересматривает», «Опирался на»', () => {
    expect(READING_ORDER[0]).toEqual(['На чём стоит']);
    const html = renderToStaticMarkup(createElement(RecordBody, { rec: makeRecord(), stale: false, busy: false, onAccept: () => {} }));
    const pos = (text: string) => html.indexOf(text);
    const decisionIdx = pos('Проверять доказательства через --run');
    const basisIdx = pos('<h2>На чём стоит</h2>');
    const revisedIdx = pos('<h2>Пересмотрено</h2>');
    const problemIdx = pos('<h2>Проблема</h2>');
    const altsIdx = pos('<h2>Альтернативы</h2>');
    const falsifierIdx = pos('<h2>Что опровергнет решение</h2>');
    const evidenceIdx = pos('<h2>Доказательства</h2>');
    const unverifiedIdx = pos('<h2>Не проверено</h2>');
    const revisesIdx = pos('<h2>Пересматривает</h2>');
    const builtOnIdx = pos('<h2>Опирался на</h2>');

    expect(decisionIdx).toBeGreaterThan(-1);
    expect(basisIdx).toBeGreaterThan(decisionIdx);
    expect(revisedIdx).toBeGreaterThan(basisIdx);
    expect(problemIdx).toBeGreaterThan(revisedIdx);
    expect(altsIdx).toBeGreaterThan(problemIdx);
    expect(falsifierIdx).toBeGreaterThan(altsIdx);
    expect(evidenceIdx).toBeGreaterThan(falsifierIdx);
    expect(unverifiedIdx).toBeGreaterThan(evidenceIdx);
    expect(revisesIdx).toBeGreaterThan(unverifiedIdx);
    expect(builtOnIdx).toBeGreaterThan(revisesIdx);
  });

  it('shows keywords in «Подробности» with fallback to legacy tags', () => {
    const modern = renderToStaticMarkup(
      createElement(RecordBody, { rec: makeRecord({ keywords: ['память', 'доказательства'], tags: ['старый'] }), stale: false, busy: false, onAccept: () => {} }),
    );
    expect(modern).toContain(`<dt>${RECORD_FIELD_LABEL.keywords}</dt><dd>память, доказательства</dd>`);
    expect(modern).not.toContain('старый');

    const legacy = renderToStaticMarkup(
      createElement(RecordBody, { rec: makeRecord({ keywords: [], tags: ['storage', 'cache'] }), stale: false, busy: false, onAccept: () => {} }),
    );
    expect(legacy).toContain(`<dt>${RECORD_FIELD_LABEL.tags}</dt><dd>storage, cache</dd>`);

    const neither = renderToStaticMarkup(
      createElement(RecordBody, { rec: makeRecord({ keywords: [], tags: [] }), stale: false, busy: false, onAccept: () => {} }),
    );
    expect(neither).not.toContain(`<dt>${RECORD_FIELD_LABEL.keywords}</dt>`);
    expect(neither).not.toContain(`<dt>${RECORD_FIELD_LABEL.tags}</dt>`);
  });
});
