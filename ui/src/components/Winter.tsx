/**
 * Winter appearance components and Settings → «Внешний вид» panel (T-377, T-379, ui/design/winter.md).
 * All decorative layers skip rendering completely when disabled so the default look pays zero DOM or paint cost.
 */
import { memo, useContext, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { IcCheck, IcChevronDown, IcChevronLeft, IcChevronRight } from '../icons2';
import { SettingsNavContext, useExpandOnJump } from './settingsNav';
import { PHONE_QUERY } from '../lib/mobile';
import {
  REDUCED_MOTION_QUERY,
  WINTER_FULL_MASK,
  WINTER_ITEMS,
  WINTER_SCENES,
  WINTER_SHORT_HEADER_QUERY,
  applyWinterDataset,
  cycleWinter,
  setWinterEnabled,
  setWinterScene,
  toggleWinterBit,
  updateWinterPrefs,
  useWinterActive,
  useWinterPrefs,
  type WinterKey,
  type WinterSceneId,
} from '../lib/winter';
import { useStore } from '../store';
import { Brand } from './Brand';
import { Switch } from './Switch';
import { WinterLandscape, WinterSceneThumb } from './WinterLandscape';
import { useMedia } from './useMedia';

const LIGHT_COLORS = ['#ffc370', '#f08072', '#84d8bd', '#ffca72', '#90cafa', '#ffaf6d', '#f88778', '#8ce2bf', '#ffcd81'] as const;
const LIGHT_ANGLES = [20, 10, 1, -9, -18, 14, 0, -12, -20] as const;

function Crystal({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {Array.from({ length: 6 }, (_, i) => (
        <path key={i} transform={`rotate(${i * 60} 12 12)`} d="M12 12V1.6M9.1 4L12 6.7 14.9 4" />
      ))}
    </svg>
  );
}

const WinterLightsSvg = memo(function WinterLightsSvg() {
  return (
    <span className="wn-lights" aria-hidden="true">
      <svg height="100%" width="100%" viewBox="0 0 200 32" preserveAspectRatio="none">
        <path d="M0 0Q48 29 100 8Q152 29 200 0" fill="none" stroke="#151b17" strokeWidth="2" />
        <path d="M0 0Q48 29 100 8Q152 29 200 0" fill="none" stroke="#576053" strokeWidth=".95" />
      </svg>
      {LIGHT_COLORS.map((c, i) => {
        const t = Math.min(i + 1, 9 - i) / 5;
        const y = 2 * 29 * (1 - t) * t + 8 * t * t;
        return (
          <i
            key={i}
            style={{
              color: c,
              top: `${((y - 1) * 100) / 32}%`,
              left: `${(i + 1) * 10}%`,
              transform: `translateX(-50%) rotate(${LIGHT_ANGLES[i]}deg)`,
              animationDelay: `${-i * 1.65}s`,
            }}
          />
        );
      })}
    </span>
  );
});

export function WinterLights() {
  const active = useWinterActive('bulbs');
  if (!active) return null;
  return <WinterLightsSvg />;
}

/** Header spacer that hosts the garland when there is enough free width (>= 122 px) on desktop, else falls back to the task field. */
export function WinterSpacer({ phone }: { phone: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof document === 'undefined') return;
    const sync = (width: number) => {
      document.documentElement.dataset.wnlight = !phone && width >= 122 ? 'top' : 'field';
    };
    sync(el.getBoundingClientRect().width);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) sync(entry.contentRect.width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [phone]);
  return (
    <span className="spacer wn-space" ref={ref}>
      <WinterLights />
    </span>
  );
}

function random(seed: number): () => number {
  let s = seed;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
}

type FlakeStyle = CSSProperties & { '--wind': string; '--still': string };

const WinterDustLayer = memo(function WinterDustLayer({ edges = false, phone = false }: { edges?: boolean; phone?: boolean }) {
  const r = random(edges ? 302 : 338);
  const count = edges ? 24 : phone ? 44 : 94;
  return (
    <div className={`wn-dust${edges ? ' wn-edges' : ''}`} aria-hidden="true">
      {Array.from({ length: count }, (_, i) => {
        const big = i % 11 === 2;
        const dim = i % 3 === 0;
        const sz = big ? 7 + r() * 4 : dim ? 1 + r() : 1.6 + r() * 1.9;
        const light = big ? 0.78 : dim ? 0.46 : 0.73;
        const x = edges ? 1 + r() * 10 : phone ? (i % 3 === 1 ? r() * 100 : (i % 2 === 0 ? 0.1 : 97.8) + r() * 1.5) : i % 3 === 0 ? r() * 100 : (i % 4) * 32.85 + r() * 1.5;
        const d = 15 + r() * 17 + (dim ? 10 : 0);
        const style: FlakeStyle = {
          [edges && i % 2 ? 'right' : 'left']: `${x}${edges ? 'px' : '%'}`,
          opacity: light * (0.43 + 0.57 * r()),
          '--wind': `${edges ? 2 : r() * 15 - 7}px`,
          animationDuration: `${d}s`,
          animationDelay: `${-r() * d}s`,
          '--still': `${r() * 100}%`,
        };
        return (
          <i key={i} style={style}>
            <b style={{ width: sz, height: sz, animationDelay: `${-r() * 7}s` }}>{big ? <Crystal size={sz} /> : null}</b>
          </i>
        );
      })}
    </div>
  );
});

export function WinterDust({ edges = false, phone = false, active = true }: { edges?: boolean; phone?: boolean; active?: boolean }) {
  const snow = useWinterActive('snow');
  if (!snow || !active) return null;
  return <WinterDustLayer edges={edges} phone={phone} />;
}

export const WinterWorld = memo(function WinterWorld({ phone = false, sessions = false }: { phone?: boolean; sessions?: boolean }) {
  const separate = useStore((s) => s.view === 'sessions');
  const wood = useWinterActive('wood');
  const snow = useWinterActive('snow');
  const bulbs = useWinterActive('bulbs');
  if (!sessions && !phone && separate) return null;
  if (!wood && !snow && !(phone && bulbs)) return null;
  return (
    <div className="wn-world" aria-hidden="true">
      <WinterLandscape mode={sessions ? 'sessions' : 'board'} />
      <WinterDust phone={phone || sessions} />
      {phone && <WinterLights />}
    </div>
  );
});

export function WinterCap() {
  const id = useId().replace(/[^a-zA-Z0-9]/g, '');
  return (
    <svg viewBox="0 0 144 116" className="wn-cap" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={`wncap${id}`} x1="0" x2="0.84" y1="0" y2="0.73">
          <stop stopColor="#ff7152" />
          <stop offset=".49" stopColor="#ef4836" />
          <stop offset="1" stopColor="#b82225" />
        </linearGradient>
        <linearGradient id={`wnfluff${id}`} x1="0.35" x2=".28" y1=".1" y2="1">
          <stop stopColor="#fffdf3" />
          <stop offset=".7" stopColor="#f4eee4" />
          <stop offset="1" stopColor="#d1c9bf" />
        </linearGradient>
      </defs>
      <path fill="#852425" d="M75 26Q108 14 127 64L117 67Q105 44 74 51Z" />
      <path fill={`url(#wncap${id})`} d="M10 73C23 47 51 9 78 7C101 5 119 27 128 59L118 64Q104 40 95 39C86 42 100 76 94 99Q50 77 10 73Z" />
      <path fill="#f98362" d="M20 63Q44 21 73 15Q48 27 30 60Z" />
      <path fill="#a82120" d="M94 39Q84 45 87 70Q79 55 84 47Q87 40 94 39Z" />
      <path fill="#100908" opacity=".35" d="M4 78Q12 69 36 73Q76 74 99 98L94 111Q91 118 80 110Q51 86 8 86Z" />
      <path fill={`url(#wnfluff${id})`} d="M3 73Q2 60 15 59C43 56 82 71 99 89Q106 95 98 105Q94 114 84 107C65 90 39 80 10 81Q1 82 3 73Z" />
      <path fill="#fffdf5" d="M8 68C20 55 66 70 84 82Q40 64 8 68Z" />
      <circle cx="127" cy="63" r="15.6" fill={`url(#wnfluff${id})`} />
    </svg>
  );
}

/** Syncs `<html>` data attributes with saved preferences, viewport queries and system reduced-motion. */
export function WinterRuntime() {
  const prefs = useWinterPrefs();
  const reduced = useMedia(REDUCED_MOTION_QUERY);
  const phone = useMedia(PHONE_QUERY);
  const short = useMedia(WINTER_SHORT_HEADER_QUERY);
  useLayoutEffect(() => {
    if (typeof document === 'undefined') return;
    applyWinterDataset(document.documentElement, prefs, { reduced, narrowHat: short || phone });
  }, [prefs, reduced, short, phone]);
  return null;
}

function Mini({ name }: { name: WinterKey }) {
  if (name === 'snow') return <Crystal size={23} />;
  if (name === 'hat') return <WinterCap />;
  if (name === 'bulbs') {
    return (
      <svg viewBox="0 0 30 25" aria-hidden="true">
        <path fill="none" stroke="#899383" d="M0 5Q15 16 30 5M5 8v3M15 10v4M25 8v3" />
        {(['#ffac72', '#f58075', '#9ddcce'] as const).map((c, i) => (
          <ellipse key={c} cx={5 + 10 * i} cy={i === 1 ? 17 : 13} rx="2.3" ry="3" fill={c} />
        ))}
      </svg>
    );
  }
  if (name === 'banks') {
    return (
      <svg viewBox="0 0 30 25" fill="none" aria-hidden="true">
        <rect x="2" y="10" width="26" height="12" rx="4" stroke="#a8b5bd" strokeWidth="1.4" />
        <path d="M1 12Q2 7 6 8Q9 3 14 7Q18 7 20 10L15 10Q13 14 11 11L5 11Z" fill="#e1effa" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 30 25" aria-hidden="true">
      <path d="M3 21V13L10 6L17 13V21Z" fill="#79919c" />
      <path d="M1 14L10 5 19 14" stroke="#e1f1ff" strokeWidth="2" fill="none" />
      <path d="M7 14h5v5H7Z" fill="#ffd897" />
      <path d="M22 1L17 11H20L15 17H18L14 22H30L26 16H28L24 11H27Z" fill="#8bb4ac" />
    </svg>
  );
}

function Pair({ title, value, choices, onChange }: { title: string; value: boolean; choices: readonly [string, string]; onChange: (next: boolean) => void }) {
  return (
    <div role="group" aria-label={title} className="seg">
      {choices.map((name, i) => {
        const on = value === Boolean(i);
        return (
          <button key={name} type="button" className={on ? 'on' : ''} aria-pressed={on} onClick={() => onChange(Boolean(i))}>
            {name}
          </button>
        );
      })}
    </div>
  );
}

function ScenePicker({ value, onChange }: { value: WinterSceneId; onChange: (next: WinterSceneId) => void }) {
  const groupRef = useRef<HTMLDivElement>(null);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const dir = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!dir) return;
    const buttons = [...(groupRef.current?.querySelectorAll<HTMLButtonElement>('.wf-scene') ?? [])];
    const activeIdx = buttons.findIndex((b) => b === document.activeElement);
    const baseIdx = activeIdx >= 0 ? activeIdx : WINTER_SCENES.findIndex((s) => s.id === value);
    const next = WINTER_SCENES[(baseIdx + dir + WINTER_SCENES.length) % WINTER_SCENES.length];
    if (!next) return;
    e.preventDefault();
    onChange(next.id);
    buttons[next.index]?.focus({ preventScroll: true });
  };
  return (
    <div ref={groupRef} role="group" aria-label="Зимний пейзаж" className="wf-scenes" onKeyDown={onKeyDown}>
      {WINTER_SCENES.map((item) => {
        const on = item.id === value;
        return (
          <button
            key={item.id}
            type="button"
            className={`wf-scene${on ? ' on' : ''}`}
            aria-pressed={on}
            onClick={() => onChange(item.id)}
          >
            <span className="wf-scene-art" aria-hidden="true">
              <WinterSceneThumb scene={item.id} />
            </span>
            <span className="wf-scene-bar">
              <span className="wf-scene-name">{item.title}</span>
              <span className="wf-scene-check" aria-hidden="true">
                <IcCheck size={12} />
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

function Preview({ logo }: { logo: boolean }) {
  return (
    <div className="wf-preview" aria-hidden="true" data-place={logo ? 'logo' : 'letter'}>
      <WinterLandscape mode="preview" />
      <WinterDust phone />
      <WinterLights />
      <div className="wf-sample">
        <Brand />
      </div>
      <div className="wf-field">
        <svg width="16" height="16" viewBox="0 0 16 16" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
          <path d="M8 2v12M2 8h12" />
        </svg>
        Название задачи…
      </div>
    </div>
  );
}

export function WinterAppearance() {
  const { enabled, mask, scene, logo, left, still } = useWinterPrefs();
  const jump = useContext(SettingsNavContext);
  const [expanded, setExpanded] = useState(() => jump?.expand?.kind === 'winter');
  useExpandOnJump(
    (e) => e.kind === 'winter',
    () => setExpanded(true),
  );
  const reduced = useMedia(REDUCED_MOTION_QUERY);
  const phone = useMedia(PHONE_QUERY);
  const short = useMedia(WINTER_SHORT_HEADER_QUERY);
  const narrowHat = short || phone;
  const one = WINTER_ITEMS.findIndex((item) => mask === item.bit);
  const panelId = useId();
  return (
    <div className="wf">
      <Preview logo={logo} />
      <div className="wf-main" data-row="winterOn">
        <button type="button" className="wf-expand" aria-expanded={expanded} aria-controls={panelId} onClick={() => setExpanded((v) => !v)}>
          <span className="wf-flake">
            <Crystal size={21} />
          </span>
          <span>Зимний режим</span>
          <IcChevronDown size={16} />
        </button>
        <Switch label="Зимний режим" checked={enabled} onChange={setWinterEnabled} />
      </div>
      <div id={panelId} hidden={!expanded}>
        <fieldset className="wf-details" disabled={!enabled}>
          {WINTER_ITEMS.map((item) => (
            <div key={item.key} className="wf-entry" data-row={`winter:${item.key}`}>
              <div className="wf-line">
                <button type="button" className="wf-label" tabIndex={-1} onClick={() => toggleWinterBit(item.bit)}>
                  <span className="wf-mini" aria-hidden="true">
                    <Mini name={item.key} />
                  </span>
                  {item.title}
                </button>
                <Switch label={item.title} checked={(mask & item.bit) !== 0} onChange={() => toggleWinterBit(item.bit)} />
              </div>
              {item.key === 'hat' && (mask & item.bit) !== 0 && (
                <div className="wf-hat">
                  <Pair title="Место шапки" choices={['На D', 'На значке']} value={logo} onChange={(v) => updateWinterPrefs({ logo: v })} />
                  <Pair title="Наклон шапки" choices={['Влево', 'Вправо']} value={!left} onChange={(v) => updateWinterPrefs({ left: !v })} />
                  {narrowHat && !logo && <div className="set-hint">На узком экране шапка переходит на значок.</div>}
                </div>
              )}
              {item.key === 'wood' && (mask & item.bit) !== 0 && (
                <div data-row="winterScene">
                  <ScenePicker value={scene} onChange={setWinterScene} />
                </div>
              )}
            </div>
          ))}
          <div className="wf-line wf-motion" data-row="winterAnim">
            <button type="button" className="wf-label" disabled={reduced} tabIndex={-1} onClick={() => updateWinterPrefs({ still: !still })}>
              Анимация
            </button>
            {reduced ? (
              <span className="set-hint">Отключена в системе</span>
            ) : (
              <Switch label="Анимация" checked={!still} onChange={(v) => updateWinterPrefs({ still: !v })} />
            )}
          </div>
          <div className="wf-bottom">
            <div className="wf-try">
              <button type="button" className="btn ghost icon" aria-label="Предыдущий вариант" onClick={() => cycleWinter(-1)}>
                <IcChevronLeft size={16} />
              </button>
              <span aria-live="polite">{mask === WINTER_FULL_MASK ? 'Все вместе' : !mask ? 'Без украшений' : one !== -1 ? WINTER_ITEMS[one].short : 'Свой набор'}</span>
              <button type="button" className="btn ghost icon" aria-label="Следующий вариант" onClick={() => cycleWinter(1)}>
                <IcChevronRight size={16} />
              </button>
            </div>
            <button type="button" className="btn" disabled={mask === WINTER_FULL_MASK} onClick={() => updateWinterPrefs({ mask: WINTER_FULL_MASK, enabled: true })}>
              Включить всё
            </button>
          </div>
        </fieldset>
      </div>
    </div>
  );
}
