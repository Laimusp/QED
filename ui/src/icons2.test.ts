import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import mark from '../icon/qed.svg?inline';
import { Header } from './components/Header';
import { ServerStopped } from './components/ServerStopped';
import * as Icons from './icons2';

describe('UI design hygiene & icon registry (T-281)', () => {
  it('the header starts with the same QED mark as the disconnected board', () => {
    const header = renderToStaticMarkup(createElement(Header));
    const stopped = renderToStaticMarkup(createElement(ServerStopped));
    const brand = `<span class="brand">${renderToStaticMarkup(createElement('img', { src: mark, alt: 'QED', draggable: false }))}`;
    expect(header).toContain(`<header class="topbar">${brand}`);
    expect(stopped).toContain(brand);
  });

  it('ICON_NAMES includes Clock and Mic and every name maps to an exported icon component', () => {
    expect(Icons.ICON_NAMES).toContain('Clock');
    expect(Icons.ICON_NAMES).toContain('Mic');
    for (const name of Icons.ICON_NAMES) {
      expect(typeof (Icons as Record<string, unknown>)[`Ic${name}`], `Ic${name}`).toBe('function');
    }
  });
});
