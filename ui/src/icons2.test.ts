import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import mark from '../icon/qed.svg?inline';
import { Header } from './components/Header';
import { ProfilesSettings } from './components/ProfilesSettings';
import { SETTINGS_THEMES, ThemesView } from './components/Settings';
import { ServerStopped } from './components/ServerStopped';
import { SessionList } from './components/SessionList';
import * as Icons from './icons2';
import { applyState, openTab, resetStore, setState } from './store';
import type { RepoInfo, SessionInfo, SettingsResponse, Task } from '@shared/api';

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

  it('T-365 / T-378: static 12×12 IcStateMerge, IcStateRelease and IcStateDone match mockup geometry and colors, and second-line labels stay fg-2', () => {
    expect(Icons.STATE_NAMES).toContain('StateMerge');
    expect(Icons.STATE_NAMES).toContain('StateRelease');
    expect(Icons.STATE_NAMES).toContain('StateDone');
    for (const name of Icons.STATE_NAMES) {
      expect(typeof (Icons as Record<string, unknown>)[`Ic${name}`], `Ic${name}`).toBe('function');
    }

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

    const mergingSvg = renderToStaticMarkup(createElement(Icons.IcState, { state: 'merging' }));
    expect(mergingSvg).toContain('st-merge');
    expect(mergingSvg).not.toContain('ic-pulse');
    expect(mergingSvg).toContain('d="M2.5 3.5v5M9.5 3.5C9.5 7 2.5 5.2 2.5 8.5"');
    expect(mergingSvg).toContain('<title>идёт слияние</title>');

    const merge14 = renderToStaticMarkup(createElement(Icons.IcState, { state: 'merge', size: 14 }));
    expect(merge14).toContain('width="14"');
    expect(merge14).toContain('height="14"');

    const releaseSvg = renderToStaticMarkup(createElement(Icons.IcState, { state: 'release' }));
    expect(releaseSvg).toContain('viewBox="0 0 12 12"');
    expect(releaseSvg).toContain('width="12"');
    expect(releaseSvg).toContain('height="12"');
    expect(releaseSvg).toContain('stroke-width="1.5"');
    expect(releaseSvg).toContain('st-release');
    expect(releaseSvg).not.toContain('ic-pulse');
    expect(releaseSvg).toContain('d="M6 7.4V1.6M2.8 4.8 6 1.6l3.2 3.2M1.8 10.2h8.4"');
    expect(releaseSvg).toContain('<title>идёт выкладка</title>');

    const releasedSvg = renderToStaticMarkup(createElement(Icons.IcState, { state: 'released' }));
    expect(releasedSvg).toContain('viewBox="0 0 12 12"');
    expect(releasedSvg).toContain('stroke-width="1.5"');
    expect(releasedSvg).toContain('st-ok');
    expect(releasedSvg).not.toContain('ic-pulse');
    expect(releasedSvg).toContain('d="M1.6 6.3 4.7 9.3 10.4 2.8"');
    expect(releasedSvg).toContain('<title>выкладка завершена</title>');

    const closedSvg = renderToStaticMarkup(createElement(Icons.IcState, { state: 'closed' }));
    expect(closedSvg).toContain('st-ok');
    expect(closedSvg).not.toContain('ic-pulse');
    expect(closedSvg).toContain('d="M1.6 6.3 4.7 9.3 10.4 2.8"');
    expect(closedSvg).toContain('<title>задача закрыта</title>');

    // design tokens & unified fg-2 second-line color rules on desktop and phone
    const stylesDir = path.resolve(import.meta.dirname, 'styles');
    const tokens = fs.readFileSync(path.join(stylesDir, 'tokens.css'), 'utf8');
    const appCss = fs.readFileSync(path.join(stylesDir, 'app.css'), 'utf8');
    const mobileCss = fs.readFileSync(path.join(stylesDir, 'mobile.css'), 'utf8');
    expect(tokens).toMatch(/--merge:\s*#baa5e6\b/i);
    expect(tokens).toMatch(/--release:\s*#7abfbf\b/i);
    expect(appCss).toMatch(/\.st-merge\s*\{\s*color:\s*var\(--merge\)/);
    expect(appCss).toMatch(/\.st-release\s*\{\s*color:\s*var\(--release\)/);
    expect(appCss).toMatch(/\.sess-what,\s*\.sess-what\.ask,\s*\.sess-row:hover\s+\.sess-what,\s*\.sess-row\.is-hover\s+\.sess-what,\s*\.sess-row\.on\s+\.sess-what\s*\{[^}]*color:\s*var\(--fg-2\)/);
    expect(appCss).not.toMatch(/\.sess-what[^{]*\{[^}]*color:\s*var\(--fg-1\)/);
    expect(mobileCss).toMatch(/\.ps-dots\s+i\.merge\s*\{\s*background:\s*var\(--merge\)/);
    expect(mobileCss).toMatch(/\.ps-dots\s+i\.release\s*\{\s*background:\s*var\(--release\)/);
    expect(mobileCss).toMatch(/\.ps-l2\.ask,\s*\.ps-row\.on\s+\.ps-l2,\s*\.ps-row:active\s+\.ps-l2\s*\{[^}]*color:\s*var\(--fg-2\)/);
    expect(mobileCss).not.toMatch(/\.ps-l2[^{]*\{[^}]*color:\s*var\(--fg-1\)/);
  });

  it('T-365 / T-378: SessionList renders all closing stages, repair labels and restores orange on real ask/obstacle', () => {
    const repo = { root: 'C:\\demo', name: 'demo', branch: 'main', config: {} } as unknown as RepoInfo;
    const task = (id: string, title: string, merge: Task['merge'], status: Task['status'] = 'done'): Task => ({
      id,
      title,
      status,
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
    const sess = (id: string, taskId: string, extra: Partial<SessionInfo> = {}): SessionInfo => ({
      session_id: id,
      task: taskId,
      state: 'waiting',
      started: '2026-12-23T14:00:00Z',
      updated: '2026-12-23T14:01:00Z',
      cwd: 'C:\\demo',
      cols: 120,
      rows: 30,
      worktree: true,
      ...extra,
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
          task('T-105', 'Слияние сейчас', 'waiting'),
          task('T-106', 'Выложено', 'none'),
          task('T-107', 'Анализ', 'none'),
          task('T-108', 'Конфликт', 'conflict'),
          task('T-109', 'Проверка', 'failed'),
          task('T-110', 'Сбой выкладки', 'none'),
        ],
        records: [],
        sessions: [
          sess('s1', 'T-101', { last_ask: 'Тебе: закрыть задачу — кнопка «Готово» на карточке или фраза «закрой задачу».' }),
          sess('s2', 'T-102', { state: 'background', background_kinds: ['shell'], closing: 'bg' }),
          sess('s3', 'T-103', { last_ask: 'Тебе: подтвердить правку?' }),
          sess('s4', 'T-104'),
          sess('s5', 'T-105', { state: 'background', background_kinds: ['shell'], closing: 'bg' }),
          sess('s6', 'T-106', { closing: 'turn' }),
          sess('s7', 'T-107', { closing: 'turn' }),
          sess('s8', 'T-108', { state: 'running', agent: 'antigravity' }),
          sess('s9', 'T-109', { state: 'running', agent: 'codex' }),
          sess('s10', 'T-110', { state: 'running', agent: 'antigravity' }),
        ],
        merging: [{ task: 'T-105', started: '2026-12-23T14:02:00Z' }],
        releases: [
          { task: 'T-102', status: 'running', started: '2026-12-23T14:02:00Z', base: 'a', head: 'b' },
          { task: 'T-106', status: 'ok', started: '2026-12-23T14:02:00Z', ended: '2026-12-23T14:03:00Z', base: 'a', head: 'b' },
          { task: 'T-107', status: 'skipped', started: '2026-12-23T14:02:00Z', ended: '2026-12-23T14:02:05Z', base: 'a', head: 'b' },
          { task: 'T-110', status: 'failed', started: '2026-12-23T14:02:00Z', ended: '2026-12-23T14:02:30Z', base: 'a', head: 'b', reason: 'build failed' },
        ],
        merge_waits: [{ task: 'T-104', reason: 'dirty', message: 'незакоммиченные правки' }],
        graph: { nodes: [], edges: [] },
        recent: [],
        linking: [],
        away: [],
      });
      for (const id of ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 's9', 's10']) openTab(id, false);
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
      // s2: active release during background qed done — static turquoise arrow + «идёт выкладка»
      expect(row('s2')).toContain('st-release');
      expect(row('s2')).toContain('M6 7.4V1.6M2.8 4.8 6 1.6l3.2 3.2M1.8 10.2h8.4');
      expect(row('s2')).toContain('>идёт выкладка<');
      expect(row('s2')).not.toContain('ждёт фоновую команду');
      // s3: real question — orange warn + question on second line
      expect(row('s3')).toContain('st-warn');
      expect(row('s3')).toContain('sess-what ask');
      expect(row('s3')).toContain('подтвердить правку?');
      // s4: merge obstacle — orange warn + «ждёт тебя»
      expect(row('s4')).toContain('st-warn');
      expect(row('s4')).toContain('sess-what ask');
      expect(row('s4')).toContain('>ждёт тебя<');
      // s5: active merge during background qed done — static lilac branch + «идёт слияние»
      expect(row('s5')).toContain('st-merge');
      expect(row('s5')).toContain('>идёт слияние<');
      expect(row('s5')).not.toContain('ждёт фоновую команду');
      // s6: post-release final checkmark — static green checkmark + «выкладка завершена», NOT warn
      expect(row('s6')).toContain('st-ok');
      expect(row('s6')).toContain('M1.6 6.3 4.7 9.3 10.4 2.8');
      expect(row('s6')).toContain('>выкладка завершена<');
      expect(row('s6')).not.toContain('st-warn');
      // s7: skipped release final checkmark — static green checkmark + «задача закрыта», NOT warn
      expect(row('s7')).toContain('st-ok');
      expect(row('s7')).toContain('M1.6 6.3 4.7 9.3 10.4 2.8');
      expect(row('s7')).toContain('>задача закрыта<');
      expect(row('s7')).not.toContain('st-warn');
      // s8..s10: repair labels replace «Antigravity работает» / «Codex работает» with plain Russian
      expect(row('s8')).toContain('st-ok');
      expect(row('s8')).toContain('>чинит конфликт<');
      expect(row('s8')).not.toContain('Antigravity работает');
      expect(row('s9')).toContain('st-ok');
      expect(row('s9')).toContain('>чинит проверку слияния<');
      expect(row('s10')).toContain('st-ok');
      expect(row('s10')).toContain('>чинит выкладку<');
    } finally {
      resetStore();
    }
  });

  it('T-416: IcHarness exports dark-adapted brand SVG marks (Claude 12-ray, OpenAI Blossom for Codex, Antigravity arch with unique ids) and reuses them in Settings', () => {
    expect(Icons.HARNESS_KINDS).toEqual(['claude', 'codex', 'antigravity']);
    expect(Icons.HARNESS_NAMES).toEqual(['Claude', 'Codex', 'Antigravity']);
    expect(typeof Icons.IcHarness).toBe('function');
    for (const name of Icons.HARNESS_NAMES) {
      expect(typeof (Icons as Record<string, unknown>)[`Ic${name}`], `Ic${name}`).toBe('function');
    }

    // Claude: 12-ray Anthropic mark in dark-adapted terracotta
    const claude = renderToStaticMarkup(createElement(Icons.IcHarness, { agent: 'claude', size: 16 }));
    expect(claude).toContain('viewBox="0 0 24 24"');
    expect(claude).toContain('width="16"');
    expect(claude).toContain('height="16"');
    expect(claude).toContain('ic-harness-claude');
    expect(claude).toContain('var(--brand-claude, #e58867)');
    expect(claude).toContain('M11.376 24');
    expect(claude).toContain('aria-hidden="true"');

    // Codex: 6-petal OpenAI Blossom (explicitly NOT the terminal-in-cloud mark)
    const codex = renderToStaticMarkup(createElement(Icons.IcHarness, { agent: 'codex', size: 16, title: 'Codex' }));
    expect(codex).toContain('viewBox="0 0 24 24"');
    expect(codex).toContain('ic-harness-codex');
    expect(codex).toContain('var(--brand-codex, #bbbcbf)');
    expect(codex).toContain('fill-rule="evenodd"');
    expect(codex).toContain('M508.749 317.399');
    expect(codex).not.toContain('M11.347 9.622');
    expect(codex).toContain('role="img"');
    expect(codex).toContain('<title>Codex</title>');

    // Antigravity: IDE arch clipped over Google brand colour layers, with unique SVG defs ids per instance
    const twoAg = renderToStaticMarkup(
      createElement('div', null, createElement(Icons.IcHarness, { agent: 'antigravity', size: 16 }), createElement(Icons.IcHarness, { agent: 'antigravity', size: 20 })),
    );
    expect(twoAg).toContain('ic-harness-antigravity');
    expect(twoAg).toContain('M144.248 149.062');
    expect(twoAg).toContain('#3186FF');
    expect(twoAg).toContain('#FC413D');
    expect(twoAg).toContain('#00B95C');
    expect(twoAg).toContain('#FBBC04');
    const clipIds = [...twoAg.matchAll(/<clipPath id="([^"]+)"/g)].map((m) => m[1]);
    expect(clipIds.length).toBe(2);
    expect(new Set(clipIds).size).toBe(2);

    // Monochrome mode uses currentColor and drops SVG filters on Antigravity
    const agMono = renderToStaticMarkup(createElement(Icons.IcHarness, { agent: 'antigravity', tone: 'mono', size: 14 }));
    expect(agMono).toContain('ic-harness-mono');
    expect(agMono).toContain('fill="currentColor"');
    expect(agMono).not.toContain('<filter');

    // Design tokens in tokens.css
    const tokens = fs.readFileSync(path.resolve(import.meta.dirname, 'styles', 'tokens.css'), 'utf8');
    expect(tokens).toMatch(/--brand-claude:\s*#e58867\b/i);
    expect(tokens).toMatch(/--brand-codex:\s*#bbbcbf\b/i);

    // Settings reuse: «Агенты и модели» (AgentRow + AgentModelSummaries) and «Профили» (ProfileRow)
    try {
      resetStore();
      setState({
        settings: {
          settings: { chat_agent: 'antigravity' },
          inherited_effort: 'high',
          session_agents: ['claude', 'codex', 'antigravity'],
        } as unknown as SettingsResponse,
        profiles: {
          dir: 'C:\\Users\\dev\\.qed\\profiles',
          profiles: [
            { id: 'p1', name: 'Claude аудит', model: 'opus', prompt: '' },
            { id: 'p2', name: 'Codex рефакторинг', model: 'gpt-5', agent: 'codex', prompt: '' },
            { id: 'p3', name: 'Gemini обзор', model: 'gemini-3', agent: 'antigravity', prompt: '' },
          ],
        },
      });
      const agentsTheme = renderToStaticMarkup(
        createElement(ThemesView, {
          themes: SETTINGS_THEMES.filter((t) => t.id === 'agents'),
          scopeTitles: { app: 'Для всех проектов', local: 'Этот компьютер', project: 'Проект' },
          current: 'agents',
          narrow: false,
          onSelect: () => {},
        }),
      );
      expect(agentsTheme).toContain('ic-harness-claude');
      expect(agentsTheme).toContain('ic-harness-codex');
      expect(agentsTheme).toContain('ic-harness-antigravity');
      expect(agentsTheme).toContain('harness-mark');

      const profilesHtml = renderToStaticMarkup(createElement(ProfilesSettings));
      expect(profilesHtml).toContain('ic-harness-claude');
      expect(profilesHtml).toContain('ic-harness-codex');
      expect(profilesHtml).toContain('ic-harness-antigravity');
    } finally {
      resetStore();
    }
  });
});
