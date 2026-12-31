// The board's stylesheets (ui/src/styles): rules that make Chrome's page die.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const styles = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui', 'src', 'styles');

/** Every innermost rule of a stylesheet: its selector and its declarations (comments off; an @media wrapper is skipped). */
function rules(css: string): { selector: string; body: string }[] {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, '');
  return [...plain.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: m[1].trim(), body: m[2] }));
}

/** Finds every `@media (pointer: coarse) { ... }` block with its start offset and inner CSS body. */
function coarseMediaBlocks(css: string): { index: number; body: string }[] {
  const out: { index: number; body: string }[] = [];
  const re = /@media\s*\(pointer:\s*coarse\)\s*\{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(css))) {
    const bodyStart = m.index + m[0].length;
    let depth = 1;
    let i = bodyStart;
    while (i < css.length && depth > 0) {
      if (css[i] === '{') depth++;
      else if (css[i] === '}') depth--;
      i++;
    }
    if (depth === 0) out.push({ index: m.index, body: css.slice(bodyStart, i - 1) });
  }
  return out;
}

describe('стили доски', () => {
  it('разбор правил видит запись ленты чата', () => {
    const chat = rules(fs.readFileSync(path.join(styles, 'chat.css'), 'utf8'));
    const ce = chat.find((r) => r.selector === '.ce');
    expect(ce?.body).toMatch(/content-visibility:\s*auto/);
    // the focus ring of a control at the entry's edge is whole without a switch by focus
    expect(ce?.body).toMatch(/overflow-clip-margin:\s*4px/);
  });

  it('content-visibility не меняется по фокусу (T-168: Chrome падал с STATUS_BREAKPOINT)', () => {
    // a press on an entry's text takes the focus off its button: a rule by focus turns the entry back to `auto` in the
    // middle of that press, and the page dies
    const bad: string[] = [];
    for (const file of fs.readdirSync(styles).filter((f) => f.endsWith('.css'))) {
      for (const r of rules(fs.readFileSync(path.join(styles, file), 'utf8')))
        if (/content-visibility/.test(r.body) && /:focus|:has\(/.test(r.selector)) bad.push(`${file}: ${r.selector}`);
    }
    expect(bad).toEqual([]);
  });

  it('карточка вне экрана не рисуется (T-208): на ПК — только закрытые, у карточек очереди и работы меню «…» внутри', () => {
    const app = rules(fs.readFileSync(path.join(styles, 'app.css'), 'utf8')).filter((r) => /\.card\b/.test(r.selector) && /content-visibility:\s*auto/.test(r.body));
    expect(app.map((r) => r.selector)).toEqual([".col-body:is([data-flip-clip='done'], [data-flip-clip='dropped']) > .card"]);
    // the focus ring of a control at the card's edge is whole
    expect(app[0].body).toMatch(/overflow-clip-margin:\s*4px/);
    const phone = rules(fs.readFileSync(path.join(styles, 'mobile.css'), 'utf8')).filter((r) => /\.card\b/.test(r.selector) && /content-visibility:\s*auto/.test(r.body));
    expect(phone.map((r) => r.selector)).toEqual(['.board.phone .col-body > .card']);
  });

  it('пол типографики 13 px (T-281, DESIGN.md): в mobile.css нет font-size меньше 13px', () => {
    const mobile = rules(fs.readFileSync(path.join(styles, 'mobile.css'), 'utf8'));
    const below = mobile.filter((r) => /font-size:\s*(?:[0-9]|1[012])px\b/.test(r.body)).map((r) => r.selector);
    expect(below).toEqual([]);
  });

  it('стрелка выбора остаётся на самом поле даже с длинным пунктом списка (T-320)', () => {
    const app = rules(fs.readFileSync(path.join(styles, 'app.css'), 'utf8'));
    const field = app.find((r) => r.selector === '.select select')?.body;
    // The wrapper follows the row. The field caps its intrinsic width and fills the wrapper even with a short name.
    expect(app.find((r) => r.selector === '.select')?.body).toMatch(/max-width:\s*100%;/);
    expect(field).toMatch(/max-width:\s*320px;/);
    expect(field).toMatch(/flex:\s*auto;/);
    expect(app.find((r) => r.selector === '.select > .ic')?.body).toMatch(/pointer-events:\s*none;/);
  });

  it('индикатор загрузки файла остаётся в центре, когда область просмотра растягивает документ (T-358)', () => {
    const chat = rules(fs.readFileSync(path.join(styles, 'chat.css'), 'utf8'));
    expect(chat.find((r) => r.selector === '.pv-stage > .fv-wait')?.body).toMatch(/margin:\s*auto;/);
  });

  it('строка состояния в конце ленты чата не переносится и не держит пустой зазор в WebKit (T-362)', () => {
    const chat = rules(fs.readFileSync(path.join(styles, 'chat.css'), 'utf8'));
    const cw = chat.find((r) => r.selector === '.cw')?.body;
    const icon = chat.find((r) => r.selector === '.cw-ic')?.body;
    const word = chat.find((r) => r.selector === '.cw-word')?.body;
    const time = chat.find((r) => r.selector === '.cw-time')?.body;
    expect(cw).toMatch(/display:\s*flex;/);
    expect(cw).not.toMatch(/grid-template-columns/);
    expect(icon).toMatch(/width:\s*16px;/);
    expect(word).toMatch(/white-space:\s*nowrap;/);
    expect(time).toMatch(/white-space:\s*nowrap;/);
  });

  it('плоская лента чата не ломает полосу ожидания и не перекрашивает рамку .cu-cmd (T-370)', () => {
    const chat = rules(fs.readFileSync(path.join(styles, 'chat.css'), 'utf8'));
    const scroll = chat.find((r) => r.selector === '.chat-scroll')?.body ?? '';
    // `0 0 transparent` keeps composite `box-shadow: inset 3px 0 0 var(--warn), var(--raise)` valid
    expect(scroll).toMatch(/--raise:\s*0 0 transparent;/);
    expect(scroll).toMatch(/--raise-hover:\s*0 0 transparent;/);
    expect(scroll).toMatch(/--raise-solid:\s*0 0 transparent;/);
    expect(scroll).toMatch(/--press:\s*0 0 transparent;/);
    expect(scroll).not.toMatch(/--line\s*:/);
  });

  it('тихий тумблер без тени и рамки, страница темы держит правый край через scrollbar-gutter (T-370, T-428)', () => {
    const app = rules(fs.readFileSync(path.join(styles, 'app.css'), 'utf8'));
    const settings = rules(fs.readFileSync(path.join(styles, 'settings.css'), 'utf8'));
    const page = settings.find((r) => r.selector === '.set-page')?.body ?? '';
    expect(page).toMatch(/scrollbar-gutter:\s*stable;/);
    const track = app.find((r) => r.selector === '.switch-track')?.body ?? '';
    expect(track).toMatch(/border:\s*0;/);
    expect(track).toMatch(/box-shadow:\s*none;/);
    expect(track).toMatch(/background:\s*var\(--switch-off\);/);
    const trackOn = app.find((r) => r.selector === '.switch.on .switch-track')?.body ?? '';
    expect(trackOn).toMatch(/background:\s*var\(--switch-on\);/);
  });

  it('стили настроек вынесены в settings.css и подключены сразу после app.css с сохранением каскада (T-428)', () => {
    const appRaw = fs.readFileSync(path.join(styles, 'app.css'), 'utf8');
    const setRaw = fs.readFileSync(path.join(styles, 'settings.css'), 'utf8');
    const app = rules(appRaw);
    const settings = rules(setRaw);

    expect(settings.some((r) => r.selector === '.modal.settings')).toBe(true);
    expect(settings.some((r) => r.selector === '.prov-section')).toBe(true);
    expect(settings.some((r) => r.selector === '.rv-list')).toBe(true);
    expect(settings.some((r) => r.selector === '.role-grid')).toBe(true);
    expect(settings.some((r) => r.selector === '.discord-block')).toBe(true);
    expect(settings.some((r) => r.selector === '.acct-row')).toBe(true);
    expect(app.some((r) => r.selector === '.modal.settings' || r.selector === '.prov-section' || r.selector === '.acct-row')).toBe(false);

    // Touch height override for `.set-list .input` must set 44 px and follow the desktop `.set-list .input` rule inside settings.css
    const baseInputIdx = setRaw.indexOf('.set-list .input {');
    const coarseListInput = coarseMediaBlocks(setRaw).find((b) =>
      rules(b.body).some(
        (r) => r.selector.split(',').some((s) => s.trim() === '.set-list .input') && /(?:^|;)\s*height\s*:\s*44px\s*(?:;|$)/.test(r.body),
      ),
    );
    expect(baseInputIdx).toBeGreaterThan(-1);
    expect(coarseListInput).toBeDefined();
    expect(coarseListInput!.index).toBeGreaterThan(baseInputIdx);

    // Both app and showcase entry points import settings.css right after app.css
    const mainEntry = fs.readFileSync(path.resolve(styles, '..', 'main.tsx'), 'utf8');
    const showcaseEntry = fs.readFileSync(path.resolve(styles, '..', 'showcase', 'main.tsx'), 'utf8');
    expect(mainEntry).toMatch(/import '\.\/styles\/app\.css';\r?\nimport '\.\/styles\/settings\.css';/);
    expect(showcaseEntry).toMatch(/import '\.\.\/styles\/app\.css';\r?\nimport '\.\.\/styles\/settings\.css';/);
  });

  it('ряды вложений под вызовом «Файлы» и под плашкой субагента прижаты к левому краю (T-372)', () => {
    const chat = rules(fs.readFileSync(path.join(styles, 'chat.css'), 'utf8'));
    const toolRow = chat.find((r) => r.selector === '.ct > .cf-row')?.body ?? '';
    // .ce.tool carries margin-inline: -8px, so padding-inline: 8px aligns attachments flush with the column edges
    expect(toolRow).toMatch(/padding-inline:\s*8px;/);
    expect(toolRow).not.toMatch(/padding-left:\s*34px/);
    const agentRow = chat.find((r) => r.selector === '.ca > .cf-row')?.body ?? '';
    expect(agentRow).toMatch(/margin:\s*0 12px 10px;/);
    expect(agentRow).not.toMatch(/38px/);
  });

  it('зимний режим не перехватывает клики и выделение, уважает reduced-motion и крепит шапку к cap-высоте D (T-377, T-379, T-403)', () => {
    const raw = fs.readFileSync(path.join(styles, 'winter.css'), 'utf8');
    const winter = rules(raw);
    const passthrough = winter.find((r) => r.selector.includes('.wn-world') && r.selector.includes('.wn-dust'))?.body ?? '';
    expect(passthrough).toMatch(/pointer-events:\s*none;/);
    expect(passthrough).toMatch(/user-select:\s*none;/);
    const passthroughSel = winter.find((r) => r.selector.includes('.wn-world') && r.selector.includes('.wn-dust'))?.selector ?? '';
    expect(passthroughSel).toContain('.wn-land');
    expect(passthroughSel).toContain('.wn-leaving');
    const land = winter.find((r) => r.selector === '.wn-land')?.body ?? '';
    expect(land).toMatch(/width:\s*100%;/);
    expect(land).toMatch(/height:\s*100%;/);
    // Canvas 2D snowfall: no full-panel CSS mask-image and no per-flake DOM animation rules (T-403)
    const dust = winter.find((r) => r.selector === '.wn-dust')?.body ?? '';
    expect(dust).not.toMatch(/mask-image/);
    expect(winter.filter((r) => /\.wn-dust\s+[ib]\b/.test(r.selector))).toEqual([]);
    expect(raw).not.toMatch(/@keyframes\s+wn-(?:drop|drift)\b/);
    const edges = winter.find((r) => r.selector === '.wn-dust.wn-edges')?.body ?? '';
    expect(edges).toMatch(/width:\s*2[4-8]px;/);
    expect(winter.find((r) => r.selector === '.wn-dust.wn-edge-left')?.body ?? '').toMatch(/left:\s*1px;/);
    expect(winter.find((r) => r.selector === '.wn-dust.wn-edge-right')?.body ?? '').toMatch(/right:\s*1px;/);
    const originCap = winter.find((r) => r.selector === '.wn-origin > .wn-cap')?.body ?? '';
    expect(originCap).toMatch(/bottom:\s*calc\(1cap - 0\.235em\);/);
    const leftCap = winter.find((r) => r.selector === "[data-wnside='left'] .wn-origin > .wn-cap")?.body ?? '';
    expect(leftCap).toMatch(/bottom:\s*calc\(1cap - 0\.21em\);/);
    expect(raw).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)/);
    expect(raw).toMatch(/\[data-wnmotion='off'\]\s*\.wn-lights\s+i\s*\{\s*animation:\s*none;/);
  });

  it('сугробы на полях ввода остаются статичными при смене фокуса и переключении сессий (T-387)', () => {
    const winter = rules(fs.readFileSync(path.join(styles, 'winter.css'), 'utf8'));
    const banks = winter.filter((r) => /::(?:before|after)/.test(r.selector) && /(?:\.taskbar\s+\.field|\.cmp\b|\.nt-wrap)/.test(r.selector));
    expect(banks.length).toBeGreaterThanOrEqual(3);
    expect(banks.some((r) => r.selector.includes("[data-winter~='banks']") && /::before/.test(r.selector))).toBe(true);
    expect(banks.some((r) => r.selector.includes("[data-winter~='banks']") && /::after/.test(r.selector))).toBe(true);
    expect(banks.filter((r) => /:focus/.test(r.selector))).toEqual([]);
    expect(banks.filter((r) => /\btransition\s*:/.test(r.body))).toEqual([]);
  });

  it('меню из списка «Сессии» вынесены поверх окна чата, а изоляция зимнего фона сохранена (T-381)', () => {
    const app = rules(fs.readFileSync(path.join(styles, 'app.css'), 'utf8'));
    const winter = rules(fs.readFileSync(path.join(styles, 'winter.css'), 'utf8'));
    const components = path.resolve(styles, '..', 'components');

    // WinterWorld keeps isolation on `.sess-list` so its z-index: -1 backdrop paints above `.sess-list` background
    expect(winter.some((r) => r.selector.includes('.sess-list') && /isolation:\s*isolate;/.test(r.body))).toBe(true);
    // `.sess-list` sits at z-index: 1 inside `.dock` (z-index: 20) so `.sess-resizer` is not covered by `.dock-main`
    expect(app.find((r) => r.selector === '.sess-list')?.body ?? '').toMatch(/z-index:\s*1;/);
    expect(app.find((r) => r.selector === '.app.dock-sessions .dock')?.body ?? '').toMatch(/z-index:\s*20;/);
    expect(app.find((r) => r.selector === '.menu')?.body ?? '').toMatch(/z-index:\s*40;/);

    // All three SessionList popups use fixed positioning when portaled into `document.body`
    expect(app.find((r) => r.selector === '.menu.ctx-menu')?.body ?? '').toMatch(/position:\s*fixed;/);
    expect(app.find((r) => r.selector === '.menu.past-chats.fixed')?.body ?? '').toMatch(/position:\s*fixed;/);
    expect(app.find((r) => r.selector === '.menu.sess-order-menu')?.body ?? '').toMatch(/position:\s*fixed;/);

    // Component wiring: SessionList portals AgentLaunchMenu and SessionsOrderButton; PastChats portals on PC only;
    // modal NewTask dialog keeps AgentLaunchMenu unportaled (D-2026-11-26-T289)
    const sessionList = fs.readFileSync(path.join(components, 'SessionList.tsx'), 'utf8');
    expect(sessionList).toMatch(/<AgentLaunchMenu[\s\S]*?\bportal\b[\s\S]*?\/>/);
    expect(sessionList).toMatch(/createPortal\(menuEl,\s*document\.body\)/);
    const pastChats = fs.readFileSync(path.join(components, 'PastChats.tsx'), 'utf8');
    expect(pastChats).toMatch(/!phone\s*&&\s*typeof document !== 'undefined'\s*\?\s*\(popup \? createPortal\(popup,\s*document\.body\)/);
    const newTask = fs.readFileSync(path.join(components, 'NewTask.tsx'), 'utf8');
    const newTaskMenu = newTask.match(/<AgentLaunchMenu[\s\S]*?\/>/)?.[0] ?? '';
    expect(newTaskMenu).not.toMatch(/\bportal\b/);
  });
});
