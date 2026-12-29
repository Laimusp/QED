import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ChatToolItem } from '@shared/api';
import { ToolRow, visibleDetail } from './Tools';

const baseRead = (over: Partial<ChatToolItem> = {}): ChatToolItem => ({
  kind: 'tool',
  id: 'read-1',
  at: '2026-12-29T05:00:00Z',
  name: 'Read',
  title: 'src/app.ts',
  detail: 'src/app.ts',
  status: 'ok',
  ...over,
});

describe('ToolRow Read disclosure (T-414)', () => {
  it('suppresses duplicate path detail and keeps Read non-expandable when there is no range or result', () => {
    const item = baseRead({ status: 'running' });
    expect(visibleDetail(item)).toBe('');
    const html = renderToStaticMarkup(createElement(ToolRow, { item, defaultOpen: true }));
    expect(html).toContain('class="ct-row static"');
    expect(html).not.toContain('<button');
    expect(html).not.toContain('ct-details');
  });

  it('expands Read with read text directly without duplicating the path detail box', () => {
    const item = baseRead({ result: 'Showing lines 1-2 of 2\n1: const a = 1;' });
    const html = renderToStaticMarkup(createElement(ToolRow, { item, defaultOpen: true }));
    expect(html).toContain('<button type="button" class="ct-row"');
    expect(html).toContain('ct-details');
    expect(html).toContain('Showing lines 1-2 of 2');
    expect(html.match(/<pre class="ct-pre/g)).toHaveLength(1);
    expect(html).toContain('class="ct-pre out"');
  });

  it('shows both line range detail and read text when Read specifies lines', () => {
    const item = baseRead({ detail: 'src/app.ts\nстроки 10–25', result: '10: export const x = 1;' });
    expect(visibleDetail(item)).toBe('src/app.ts\nстроки 10–25');
    const html = renderToStaticMarkup(createElement(ToolRow, { item, defaultOpen: true }));
    expect(html).toContain('<button type="button" class="ct-row"');
    expect(html).toContain('строки 10–25');
    expect(html).toContain('10: export const x = 1;');
    expect(html.match(/<pre class="ct-pre/g)).toHaveLength(2);
  });

  it('renders error banner and message when Read fails', () => {
    const item = baseRead({ status: 'error', result: 'файл не найден' });
    const html = renderToStaticMarkup(createElement(ToolRow, { item, defaultOpen: true }));
    expect(html).toContain('ct-result err');
    expect(html).toContain('Ошибка');
    expect(html).toContain('файл не найден');
  });

  it('keeps Read expandable when full path detail differs from truncated title and ignores whitespace-only result', () => {
    const truncated = baseRead({ title: '…/deep/app.ts', detail: 'packages/core/deep/app.ts', result: '   ' });
    expect(visibleDetail(truncated)).toBe('packages/core/deep/app.ts');
    const html = renderToStaticMarkup(createElement(ToolRow, { item: truncated, defaultOpen: true }));
    expect(html).toContain('<button type="button" class="ct-row"');
    expect(html).toContain('packages/core/deep/app.ts');
    expect(html).not.toContain('ct-result');

    const emptyOut = baseRead({ result: '   \n\t ' });
    const emptyHtml = renderToStaticMarkup(createElement(ToolRow, { item: emptyOut, defaultOpen: true }));
    expect(emptyHtml).toContain('class="ct-row static"');
    expect(emptyHtml).not.toContain('<button');
  });
});
