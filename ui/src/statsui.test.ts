import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { StatsDay, StatsTokens } from '@shared/api';
import { Header, StatsButton } from './components/Header';
import { LimitsCard } from './components/Limits';
import {
  cacheHitPercent,
  calendarCellFill,
  calendarCutoffs,
  evaluateDay,
  fmtDateRange,
  fmtTokens,
  tokenByMode,
} from './lib/stats';
import { getState, resetStore, setStatsOpen, setStatsSummary, setView, toggleStatsOpen } from './store';

afterEach(() => {
  resetStore();
});

describe('stats formatting & derived metrics (T-401)', () => {
  const sample: StatsTokens = {
    total: 10_000,
    input_uncached: 400,
    cache_read: 9_000,
    cache_write: 200,
    output_total: 400,
    reasoning_thought: 150,
  };

  it('computes canonical token modes and cache hit percentage', () => {
    expect(tokenByMode(sample, 'total')).toBe(10_000);
    expect(tokenByMode(sample, 'non_cache')).toBe(1_000);
    expect(tokenByMode(sample, 'io_only')).toBe(800);
    expect(cacheHitPercent(sample)).toBeCloseTo((100 * 9_000) / 9_600, 4);
    expect(fmtTokens(256_200_000_000)).toBe('256.20B');
    expect(fmtTokens(12_500_000)).toBe('12.5M');
    expect(fmtTokens(4_200)).toBe('4.2K');
    expect(fmtTokens(null)).toBe('—');
  });

  it('distinguishes missing historical breakdown from zero tokens in evaluateDay', () => {
    const partialDay: StatsDay = {
      day: '2026-10-15',
      parts: [
        {
          harness: 'claude',
          tokens: { total: 500_000, input_uncached: 0, cache_read: 0, cache_write: 0, output_total: 0, reasoning_thought: 0 },
          sessions: 3,
          active: true,
          quality: 1,
        },
      ],
    };
    expect(evaluateDay(partialDay, 'total').value).toBe(500_000);
    expect(evaluateDay(partialDay, 'non_cache').value).toBeNull();
    expect(evaluateDay(partialDay, 'io_only').value).toBeNull();
    expect(calendarCellFill(null, true, [100, 200, 300, 400])).toContain('repeating-linear-gradient');
    expect(calendarCutoffs([10, 20, 30, 40, 50, null, 0])).toHaveLength(4);
    expect(fmtDateRange('2026-01-19', '2026-12-26')).toBe('19 янв – 26 дек 2026');
  });
});

describe('stats header entry, store navigation, and LimitsCard footer (T-401)', () => {
  it('renders StatsButton with streak count and active state', () => {
    setStatsSummary({ streak_current: 42, streak_record: 100, active_today: true, indexing: false, updated_at: null });
    const html = renderToStaticMarkup(createElement(StatsButton));
    expect(html).toContain('stats-btn');
    expect(html).toContain('>42<');
    expect(html).toContain(' дн.');
    expect(html).toContain('title="Статистика · 42 дн."');

    toggleStatsOpen();
    expect(getState().statsOpen).toBe(true);
    const activeHtml = renderToStaticMarkup(createElement(StatsButton));
    expect(activeHtml).toContain('stats-active');
    expect(activeHtml).toContain('aria-pressed="true"');
  });

  it('omits streak number when streak is 0 and closes statsOpen on setView', () => {
    setStatsSummary({ streak_current: 0, streak_record: 0, active_today: false, indexing: false, updated_at: null });
    const html = renderToStaticMarkup(createElement(StatsButton));
    expect(html).toContain('stats-empty');
    expect(html).not.toContain('st-num');

    setView('sessions');
    setStatsOpen(true);
    expect(getState().statsOpen).toBe(true);
    expect(getState().view).toBe('sessions');
    setView('sessions');
    expect(getState().statsOpen).toBe(false);
    expect(getState().view).toBe('sessions');
  });

  it('renders Header with StatsButton on desktop and LimitsCard with fixed .lc-foot footer', () => {
    setStatsSummary({ streak_current: 15, streak_record: 15, active_today: true, indexing: false, updated_at: null });
    const headerHtml = renderToStaticMarkup(createElement(Header));
    expect(headerHtml).toContain('stats-btn');
    expect(headerHtml).toContain('>15<');

    const cardHtml = renderToStaticMarkup(
      createElement(LimitsCard, {
        limits: { windows: [], fetched_at: null },
        down: false,
        now: Date.UTC(2026, 11, 26),
        footer: createElement('button', { type: 'button', className: 'lc-stats-btn' }, 'Статистика'),
      }),
    );
    expect(cardHtml).toContain('class="lc-body"');
    expect(cardHtml).toContain('class="lc-foot"');
    expect(cardHtml.indexOf('lc-body')).toBeLessThan(cardHtml.indexOf('lc-foot'));

    // Footer hides while customizing limits so switches get full vertical room
    const customizingHtml = renderToStaticMarkup(
      createElement(LimitsCard, {
        limits: { windows: [], fetched_at: null },
        down: false,
        now: Date.UTC(2026, 11, 26),
        customizing: true,
        customizeBody: createElement('div', null, 'controls'),
        footer: createElement('button', { type: 'button', className: 'lc-stats-btn' }, 'Статистика'),
      }),
    );
    expect(customizingHtml).not.toContain('class="lc-foot"');
  });

  it('enforces all 3 adaptive header tiers and mobile rules in CSS without gradients or banned unslop copy', () => {
    const stylesDir = path.resolve(import.meta.dirname, 'styles');
    const statsCss = fs.readFileSync(path.join(stylesDir, 'stats.css'), 'utf8');
    const mobileCss = fs.readFileSync(path.join(stylesDir, 'mobile.css'), 'utf8');
    const statsViewSrc = fs.readFileSync(path.resolve(import.meta.dirname, 'components/StatsView.tsx'), 'utf8');

    expect(statsCss).toContain('@media (min-width: 1600px) and (max-width: 1720px)');
    expect(statsCss).toContain('@media (min-width: 1181px) and (max-width: 1280px)');
    expect(statsCss).toContain('@media (min-width: 961px) and (max-width: 1180px)');
    expect(statsCss).toContain('@media (min-width: 761px) and (max-width: 960px)');
    expect(statsCss).toContain('.lc-foot');
    expect(statsCss).not.toMatch(/linear-gradient|radial-gradient|box-shadow:[^;]*rgba\(88,\s*166,\s*255/i);

    expect(mobileCss).toContain('.topbar .stats-btn');
    expect(mobileCss).toContain('.st-day-sheet');
    expect(mobileCss).toContain('.st-records');

    // unslop-ui bans: no «Как считаем», no reading instructions, no arrows on buttons
    expect(statsViewSrc).not.toContain('Как считаем');
    expect(statsViewSrc).not.toContain('Наведите на день');
    expect(statsViewSrc).not.toContain('→');
  });
});
