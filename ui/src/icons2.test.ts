import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import mark from '../icon/qed.svg?inline';
import { Header } from './components/Header';
import { ServerStopped } from './components/ServerStopped';
import { SessionList } from './components/SessionList';
import * as Icons from './icons2';
import { applyState, openTab, resetStore } from './store';
import type { RepoInfo, SessionInfo, Task } from '@shared/api';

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

  it('T-365: IcStateMerge matches mockup A geometry, is static lilac, and second-line labels stay fg-2 across rest/hover/selected', () => {
    expect(Icons.STATE_NAMES).toContain('StateMerge');
    const mergeSvg = renderToStaticMarkup(createElement(Icons.IcState, { state: 'merge' }));
    expect(mergeSvg).toContain('viewBox="0 0 12 12"');
    expect(mergeSvg).toContain('width="12"');
    expect(mergeSvg).toContain('height="12"');
    expect(mergeSvg).toContain('stroke-width="1.5"');
    expect(mergeSvg).toContain('stroke-linecap="round"');
    expect(mergeSvg).toContain('st-merge');
    expect(mergeSvg).not.toContain('ic-pulse');
    expect(mergeSvg).toContain('d="M2.5 3.5v5M9.5 3.5C9.5 7 2.5 5.2 2.5 8.5"');
    expect(mergeSvg).toContain('<circle cx="2.5" cy="2.25" r="1.75" fill="currentColor" stroke="none"></circle>');
    expect(mergeSvg).toContain('<circle cx="9.5" cy="2.25" r="1.75" fill="currentColor" stroke="none"></circle>');
    expect(mergeSvg).toContain('<circle cx="2.5" cy="9.75" r="1.75" fill="currentColor" stroke="none"></circle>');
    expect(mergeSvg).toContain('<title>ждёт слияния</title>');

    const merge14 = renderToStaticMarkup(createElement(Icons.IcState, { state: 'merge', size: 14 }));
    expect(merge14).toContain('width="14"');
    expect(merge14).toContain('height="14"');

    const releaseSvg = renderToStaticMarkup(createElement(Icons.IcState, { state: 'release' }));
    expect(releaseSvg).toContain('st-accent');
    expect(releaseSvg).toContain('<title>идёт выкладка</title>');

    // design tokens & unified fg-2 second-line color rules on desktop and phone
    const stylesDir = path.resolve(import.meta.dirname, 'styles');
    const tokens = fs.readFileSync(path.join(stylesDir, 'tokens.css'), 'utf8');
    const appCss = fs.readFileSync(path.join(stylesDir, 'app.css'), 'utf8');
    const mobileCss = fs.readFileSync(path.join(stylesDir, 'mobile.css'), 'utf8');
    expect(tokens).toMatch(/--merge:\s*#baa5e6\b/i);
    expect(appCss).toMatch(/\.st-merge\s*\{\s*color:\s*var\(--merge\)/);
    expect(appCss).toMatch(/\.sess-what,\s*\.sess-what\.ask,\s*\.sess-row:hover\s+\.sess-what,\s*\.sess-row\.is-hover\s+\.sess-what,\s*\.sess-row\.on\s+\.sess-what\s*\{[^}]*color:\s*var\(--fg-2\)/);
    expect(appCss).not.toMatch(/\.sess-what[^{]*\{[^}]*color:\s*var\(--fg-1\)/);
    expect(mobileCss).toMatch(/\.ps-dots\s+i\.merge\s*\{\s*background:\s*var\(--merge\)/);
    expect(mobileCss).toMatch(/\.ps-l2\.ask,\s*\.ps-row\.on\s+\.ps-l2,\s*\.ps-row:active\s+\.ps-l2\s*\{[^}]*color:\s*var\(--fg-2\)/);
    expect(mobileCss).not.toMatch(/\.ps-l2[^{]*\{[^}]*color:\s*var\(--fg-1\)/);
  });

  it('T-365: SessionList renders lilac merge glyph + «ждёт слияния», accent «идёт выкладка», and restores orange on real ask/obstacle', () => {
    const repo = { root: 'C:\\demo', name: 'demo', branch: 'main', config: {} } as unknown as RepoInfo;
    const task = (id: string, title: string, merge: Task['merge']): Task => ({
      id,
      title,
      status: 'done',
      created: '2026-12-23T14:00:00Z',
      updated: '2026-12-23T14:00:00Z',
      parent: null,
      depends_on: [],
      related: [],
      tags: [],
      files: [],
      decisions: [],
      sessions: [],
      linked: true,
      merge,
      body: '',
      path: '',
    });
    const sess = (id: string, taskId: string, last_ask?: string): SessionInfo => ({
      session_id: id,
      task: taskId,
      state: 'waiting',
      started: '2026-12-23T14:00:00Z',
      updated: '2026-12-23T14:01:00Z',
      cwd: 'C:\\demo',
      cols: 120,
      rows: 30,
      worktree: true,
      ...(last_ask ? { last_ask } : {}),
    });
    try {
      resetStore();
      applyState({
        repo,
        tasks: [
          task('T-101', 'Очередь', 'waiting'),
          task('T-102', 'Выкладка', 'none'),
          task('T-103', 'Вопрос', 'waiting'),
          task('T-104', 'Препятствие', 'waiting'),
        ],
        records: [],
        sessions: [
          sess('s1', 'T-101', 'Тебе: закрыть задачу — кнопка «Готово» на карточке или фраза «закрой задачу».'),
          sess('s2', 'T-102'),
          sess('s3', 'T-103', 'Тебе: подтвердить правку?'),
          sess('s4', 'T-104'),
        ],
        releases: [{ task: 'T-102', status: 'running', started: '2026-12-23T14:02:00Z', base: 'a', head: 'b' }],
        merge_waits: [{ task: 'T-104', reason: 'dirty', message: 'незакоммиченные правки' }],
        graph: { nodes: [], edges: [] },
        recent: [],
        linking: [],
        away: [],
      });
      for (const id of ['s1', 's2', 's3', 's4']) openTab(id, false);
      const html = renderToStaticMarkup(createElement(SessionList));
      const row = (id: string) => {
        const start = html.indexOf(`data-session="${id}"`);
        expect(start, id).toBeGreaterThan(-1);
        const next = html.indexOf('data-session="', start + 20);
        return next > -1 ? html.slice(start, next) : html.slice(start);
      };
      // s1: merge wait — static lilac branch + «ждёт слияния», NOT orange warn
      expect(row('s1')).toContain('st-merge');
      expect(row('s1')).toContain('M2.5 3.5v5M9.5 3.5C9.5 7 2.5 5.2 2.5 8.5');
      expect(row('s1')).toContain('>ждёт слияния<');
      expect(row('s1')).not.toContain('st-warn');
      expect(row('s1')).not.toContain('ждёт тебя');
      // s2: active release — accent + «идёт выкладка»
      expect(row('s2')).toContain('st-accent');
      expect(row('s2')).toContain('>идёт выкладка<');
      expect(row('s2')).not.toContain('st-warn');
      // s3: real question — orange warn + question on second line
      expect(row('s3')).toContain('st-warn');
      expect(row('s3')).toContain('sess-what ask');
      expect(row('s3')).toContain('подтвердить правку?');
      // s4: merge obstacle — orange warn + «ждёт тебя»
      expect(row('s4')).toContain('st-warn');
      expect(row('s4')).toContain('sess-what ask');
      expect(row('s4')).toContain('>ждёт тебя<');
    } finally {
      resetStore();
    }
  });
});
