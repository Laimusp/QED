import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { axisLabel, barSegments, niceTicks, pieSlices, valueRange } from './officeChart';
import { dashArray, presetPath } from './officeGeom';
import { autoNumber, bulletChar, hexRgba, readDeck, resolvePath, type Deck, type Item, type PptxSource, type ShapeItem, type TableItem } from './officePptx';

// node:fs without @types/node in the UI's tsconfig: the module name is not a literal the checker resolves
const readFile = async (rel: string): Promise<Uint8Array> => {
  const fs = (await import(/* @vite-ignore */ ['node', 'fs'].join(':'))) as { readFileSync(p: URL): Uint8Array };
  return new Uint8Array(fs.readFileSync(new URL(rel, import.meta.url)));
};
const SAMPLE = '../../../../mock/files/Кэш — итоги.pptx';

const zipSource = (zip: JSZip): PptxSource => ({ text: async (p) => (zip.file(p) ? zip.file(p)!.async('string') : null) });
const mapSource = (files: Record<string, string>): PptxSource => ({ text: async (p) => files[p] ?? null });

const shapes = (items: Item[]): ShapeItem[] => items.filter((i): i is ShapeItem => i.kind === 'shape');
const textOf = (s: ShapeItem) => s.text?.paras.map((p) => p.runs.map((r) => r.text).join('')).join('\n') ?? '';
const byText = (items: Item[], t: string) => shapes(items).find((s) => textOf(s).includes(t));
const near = (a: number, b: number, tol = 2) => Math.abs(a - b) <= tol;

describe('пути и мелочи разбора', () => {
  it('путь части относительно соседней', () => {
    expect(resolvePath('ppt/slides/slide1.xml', '../media/image1.png')).toBe('ppt/media/image1.png');
    expect(resolvePath('ppt/slides/slide1.xml', '/ppt/media/x.png')).toBe('ppt/media/x.png');
    expect(resolvePath('', 'ppt/presentation.xml')).toBe('ppt/presentation.xml');
  });

  it('цвет, нумерация, значки шрифтов Wingdings', () => {
    expect(hexRgba('4F81BD')).toEqual({ r: 79, g: 129, b: 189, a: 1 });
    expect(hexRgba('zz')).toBeNull();
    expect(autoNumber('arabicPeriod', 3)).toBe('3.');
    expect(autoNumber('alphaLcParenR', 2)).toBe('b)');
    expect(autoNumber('romanUcPeriod', 4)).toBe('IV.');
    expect(autoNumber('alphaUcPeriod', 27)).toBe('AA.');
    expect(autoNumber('arabicParenBoth', 1)).toBe('(1)');
    expect(bulletChar('§', 'Wingdings')).toBe('▪');
    expect(bulletChar('•', 'Arial')).toBe('•');
    expect(bulletChar('?', 'Wingdings')).toBe('•');
  });
});

describe('презентация из шаблона python-pptx (мок доски)', () => {
  it('размер, три слайда, заголовок и список наследуют размеры мастера, картинка на месте', async () => {
    const zip = await JSZip.loadAsync(await readFile(SAMPLE));
    const deck = await readDeck(zipSource(zip));
    expect(deck.w).toBe(960);
    expect(deck.h).toBe(720);
    expect(deck.slides.map((s) => s.number)).toEqual([1, 2, 3]);

    // a centred title of the title layout: the master's title style (44 pt), the theme's headings font, black
    const title = byText(deck.slides[0].items, 'Кэш ответов API');
    expect(title).toBeTruthy();
    const run = title!.text!.paras[0].runs[0];
    expect(run.size).toBe(44);
    expect(run.font).toBe('Calibri');
    expect(run.color).toEqual({ r: 0, g: 0, b: 0, a: 1 });
    expect(title!.text!.paras[0].align).toBe('center');
    expect(title!.box.w).toBeGreaterThan(500);

    // the body: the master's first level — a bullet «•» of Arial, 32 pt, a hanging indent of 0.375″ (36 px)
    const body = byText(deck.slides[1].items, 'Повторный запрос');
    expect(body).toBeTruthy();
    const paras = body!.text!.paras;
    expect(paras).toHaveLength(4);
    for (const p of paras) {
      expect(p.bullet?.text).toBe('•');
      expect(p.runs[0].size).toBe(32);
      expect(p.marL).toBe(36);
      expect(p.indent).toBe(-36);
      expect(p.before).toEqual({ pct: 20 });
    }
    expect(paras[1].runs[0].text).toBe('Нагрузка на базу −42 %');

    // the picture: its file and its box (1″ from the left, 768 × 432 px)
    const pic = deck.slides[2].items.find((i) => i.kind === 'pic');
    expect(pic && pic.kind === 'pic' && pic.src).toBe('ppt/media/image1.png');
    expect(pic?.box).toMatchObject({ x: 96, y: 172.8, w: 768, h: 432 });
    // an empty placeholder of the layout is never drawn; the slide's own title is
    expect(byText(deck.slides[2].items, 'График задержек')).toBeTruthy();
  });

  it('не презентация — понятная ошибка', async () => {
    await expect(readDeck(mapSource({}))).rejects.toThrow('в файле нет презентации');
  });
});

// ---------- a small deck written by hand: the inheritance PowerPoint applies --------------------------------------

const NS =
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const REL = (id: string, type: string, target: string, ext = false) =>
  `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"${ext ? ' TargetMode="External"' : ''}/>`;
const RELS = (...r: string[]) =>
  `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${r.join('')}</Relationships>`;
const xfrm = (x: number, y: number, w: number, h: number) => `<a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${w}" cy="${h}"/></a:xfrm>`;
const EMU = 9525;

function handDeck(slide: string, opts: { hidden?: boolean; slideRels?: string[]; extra?: Record<string, string> } = {}): Record<string, string> {
  return {
    '_rels/.rels': RELS(REL('rId1', 'officeDocument', 'ppt/presentation.xml')),
    'ppt/presentation.xml': `<p:presentation ${NS}><p:sldMasterIdLst><p:sldMasterId r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/>
      <p:defaultTextStyle><a:lvl1pPr><a:defRPr sz="1800"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/></a:defRPr></a:lvl1pPr></p:defaultTextStyle></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': RELS(REL('rId1', 'slideMaster', 'slideMasters/slideMaster1.xml'), REL('rId2', 'slide', 'slides/slide1.xml')),
    'ppt/slideMasters/slideMaster1.xml': `<p:sldMaster ${NS}><p:cSld><p:bg><p:bgPr><a:solidFill><a:schemeClr val="bg2"/></a:solidFill></p:bgPr></p:bg><p:spTree>
        <p:sp><p:nvSpPr><p:cNvPr id="2" name="t"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr>${xfrm(838200, 365125, 10515600, 1325563)}</p:spPr><p:txBody><a:bodyPr anchor="ctr"/><a:p><a:r><a:t>Образец заголовка</a:t></a:r></a:p></p:txBody></p:sp>
        <p:sp><p:nvSpPr><p:cNvPr id="3" name="b"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr>${xfrm(838200, 1825625, 10515600, 4351338)}</p:spPr><p:txBody><a:bodyPr/><a:p><a:r><a:t>Образец текста</a:t></a:r></a:p></p:txBody></p:sp>
        <p:sp><p:nvSpPr><p:cNvPr id="4" name="logo"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(0, 0, 952500, 95250)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:schemeClr val="accent2"/></a:solidFill></p:spPr></p:sp>
      </p:spTree></p:cSld>
      <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
      <p:txStyles>
        <p:titleStyle><a:lvl1pPr algn="l"><a:defRPr sz="4400"><a:solidFill><a:schemeClr val="tx2"/></a:solidFill><a:latin typeface="+mj-lt"/></a:defRPr></a:lvl1pPr></p:titleStyle>
        <p:bodyStyle><a:lvl1pPr marL="228600" indent="-228600"><a:buFont typeface="Arial"/><a:buChar char="•"/><a:defRPr sz="2800"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/></a:defRPr></a:lvl1pPr>
          <a:lvl2pPr marL="685800" indent="-228600"><a:buFont typeface="Arial"/><a:buChar char="–"/><a:defRPr sz="2400"/></a:lvl2pPr></p:bodyStyle>
        <p:otherStyle><a:lvl1pPr><a:defRPr sz="1800"/></a:lvl1pPr></p:otherStyle>
      </p:txStyles></p:sldMaster>`,
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': RELS(
      REL('rId1', 'theme', '../theme/theme1.xml'),
      REL('rId2', 'slideLayout', '../slideLayouts/slideLayout1.xml'),
    ),
    'ppt/slideLayouts/slideLayout1.xml': `<p:sldLayout ${NS}><p:cSld><p:spTree>
        <p:sp><p:nvSpPr><p:cNvPr id="2" name="t"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle><a:lvl1pPr><a:defRPr sz="4000"/></a:lvl1pPr></a:lstStyle><a:p><a:r><a:t>Заголовок макета</a:t></a:r></a:p></p:txBody></p:sp>
        <p:sp><p:nvSpPr><p:cNvPr id="3" name="b"/><p:cNvSpPr/><p:nvPr><p:ph idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:p><a:r><a:t>Текст макета</a:t></a:r></a:p></p:txBody></p:sp>
      </p:spTree></p:cSld></p:sldLayout>`,
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': RELS(REL('rId1', 'slideMaster', '../slideMasters/slideMaster1.xml')),
    'ppt/theme/theme1.xml': `<a:theme ${NS} name="t"><a:themeElements>
        <a:clrScheme name="c"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="1F497D"/></a:dk2><a:lt2><a:srgbClr val="EEECE1"/></a:lt2>
          <a:accent1><a:srgbClr val="4F81BD"/></a:accent1><a:accent2><a:srgbClr val="C0504D"/></a:accent2><a:accent3><a:srgbClr val="9BBB59"/></a:accent3><a:accent4><a:srgbClr val="8064A2"/></a:accent4><a:accent5><a:srgbClr val="4BACC6"/></a:accent5><a:accent6><a:srgbClr val="F79646"/></a:accent6>
          <a:hlink><a:srgbClr val="0000FF"/></a:hlink><a:folHlink><a:srgbClr val="800080"/></a:folHlink></a:clrScheme>
        <a:fontScheme name="f"><a:majorFont><a:latin typeface="Georgia"/></a:majorFont><a:minorFont><a:latin typeface="Verdana"/></a:minorFont></a:fontScheme>
        <a:fmtScheme name="s"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"><a:tint val="50000"/></a:schemeClr></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>
          <a:lnStyleLst><a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>
          <a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme>
      </a:themeElements></a:theme>`,
    'ppt/slides/slide1.xml': `<p:sld ${NS}${opts.hidden ? ' show="0"' : ''}><p:cSld><p:spTree>${slide}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`,
    'ppt/slides/_rels/slide1.xml.rels': RELS(REL('rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml'), ...(opts.slideRels ?? [])),
    ...opts.extra,
  };
}

const sp = (id: number, inner: string, ph = '') =>
  `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="s${id}"/><p:cNvSpPr/><p:nvPr>${ph}</p:nvPr></p:nvSpPr>${inner}</p:sp>`;

async function hand(slide: string, opts?: Parameters<typeof handDeck>[1]): Promise<Deck> {
  return readDeck(mapSource(handDeck(slide, opts)));
}

describe('наследование PowerPoint на презентации, написанной руками', () => {
  it('заголовок: место — с мастера, размер — со списка макета, цвет и шрифт — с мастера через тему', async () => {
    const deck = await hand(
      sp(2, '<p:spPr/><p:txBody><a:bodyPr/><a:p><a:r><a:rPr lang="ru-RU"/><a:t>Мой заголовок</a:t></a:r></a:p></p:txBody>', '<p:ph type="title"/>'),
    );
    expect(deck.w).toBe(1280);
    const s = deck.slides[0];
    // the master's background (bg2 → lt2) and its own shape (not a placeholder) are on the slide
    expect(s.bg).toEqual({ type: 'solid', color: { r: 0xee, g: 0xec, b: 0xe1, a: 1 } });
    const logo = shapes(s.items).find((i) => !i.text && i.fill);
    expect(logo?.fill).toEqual({ type: 'solid', color: { r: 0xc0, g: 0x50, b: 0x4d, a: 1 } });
    // the master's placeholders with their sample text are never drawn
    expect(byText(s.items, 'Образец')).toBeUndefined();
    expect(byText(s.items, 'макета')).toBeUndefined();
    const t = byText(s.items, 'Мой заголовок')!;
    expect(t.box).toMatchObject({ x: 88, y: 365125 / EMU });
    expect(t.text!.anchor).toBe('ctr');
    const r = t.text!.paras[0].runs[0];
    expect(r.size).toBe(40);
    expect(r.font).toBe('Georgia');
    expect(r.color).toEqual({ r: 0x1f, g: 0x49, b: 0x7d, a: 1 });
  });

  it('список: уровни мастера, своя нумерация, свой размер поверх; пустая строка без значка', async () => {
    const body = `<p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>
      <a:p><a:r><a:t>Первый</a:t></a:r></a:p>
      <a:p><a:pPr lvl="1"/><a:r><a:t>Вложенный</a:t></a:r></a:p>
      <a:p><a:pPr><a:buAutoNum type="arabicPeriod"/></a:pPr><a:r><a:rPr sz="2000" b="1"/><a:t>Раз</a:t></a:r></a:p>
      <a:p><a:pPr><a:buAutoNum type="arabicPeriod"/></a:pPr><a:r><a:t>Два</a:t></a:r></a:p>
      <a:p><a:pPr><a:buNone/></a:pPr><a:r><a:t>Без значка</a:t></a:r></a:p>
      <a:p><a:endParaRPr sz="1200"/></a:p></p:txBody>`;
    const deck = await hand(sp(3, body, '<p:ph idx="1"/>'));
    const ps = byText(deck.slides[0].items, 'Первый')!.text!.paras;
    expect(ps[0].bullet?.text).toBe('•');
    expect(ps[0].runs[0].size).toBe(28);
    expect(ps[0].runs[0].font).toBe('Verdana');
    expect(ps[0].marL).toBe(24);
    expect(ps[1].bullet?.text).toBe('–');
    expect(ps[1].runs[0].size).toBe(24);
    expect(ps[1].marL).toBe(72);
    expect(ps[2].bullet?.text).toBe('1.');
    expect(ps[2].runs[0]).toMatchObject({ size: 20, bold: true });
    expect(ps[3].bullet?.text).toBe('2.');
    expect(ps[4].bullet).toBeNull();
    expect(ps[5].bullet).toBeNull();
    expect(ps[5].endSize).toBe(12);
  });

  it('фигура: стиль темы даёт заливку и линию, цвет темы с lumMod, ссылка только http', async () => {
    const styled = sp(
      5,
      `<p:spPr>${xfrm(0, 0, 952500, 952500)}<a:prstGeom prst="roundRect"><a:avLst><a:gd name="adj" fmla="val 10000"/></a:avLst></a:prstGeom></p:spPr>
       <p:style><a:lnRef idx="2"><a:schemeClr val="accent1"><a:lumMod val="75000"/></a:schemeClr></a:lnRef><a:fillRef idx="1"><a:schemeClr val="accent1"/></a:fillRef><a:effectRef idx="0"><a:schemeClr val="accent1"/></a:effectRef><a:fontRef idx="minor"><a:schemeClr val="lt1"/></a:fontRef></p:style>
       <p:txBody><a:bodyPr anchor="ctr"/><a:p><a:r><a:rPr><a:hlinkClick r:id="rId7"/></a:rPr><a:t>сайт</a:t></a:r><a:r><a:rPr><a:hlinkClick r:id="rId8"/></a:rPr><a:t> скрипт</a:t></a:r><a:r><a:t> белый</a:t></a:r></a:p></p:txBody>`,
    );
    const deck = await hand(styled, {
      slideRels: [REL('rId7', 'hyperlink', 'https://example.org/', true), REL('rId8', 'hyperlink', 'javascript:alert(1)', true)],
    });
    const s = byText(deck.slides[0].items, 'сайт')!;
    expect(s.geom).toEqual({ prst: 'roundRect', adj: { adj: 10000 } });
    expect(s.fill).toEqual({ type: 'solid', color: { r: 0x4f, g: 0x81, b: 0xbd, a: 1 } });
    expect(s.line?.width).toBeCloseTo(12700 / EMU);
    // «accent1, darker 25 %» as PowerPoint shows it: #376092
    const c = s.line!.color;
    expect(near(c.r, 0x37) && near(c.g, 0x60) && near(c.b, 0x92)).toBe(true);
    const runs = s.text!.paras[0].runs;
    expect(runs[0].href).toBe('https://example.org/');
    expect(runs[0].color).toEqual({ r: 0, g: 0, b: 0xff, a: 1 });
    expect(runs[1].href).toBeUndefined();
    // the theme style's font colour (lt1) and font (minor)
    expect(runs[2].color).toEqual({ r: 255, g: 255, b: 255, a: 1 });
    expect(runs[2].font).toBe('Verdana');
  });

  it('группа переводит координаты детей; скрытый слайд помечен', async () => {
    const group = `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="9" name="g"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="952500" y="952500"/><a:ext cx="1905000" cy="952500"/><a:chOff x="0" y="0"/><a:chExt cx="952500" cy="952500"/></a:xfrm></p:grpSpPr>
      ${sp(10, `<p:spPr>${xfrm(476250, 0, 476250, 476250)}<a:prstGeom prst="ellipse"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill></p:spPr>`)}
    </p:grpSp>`;
    const deck = await hand(group, { hidden: true });
    expect(deck.slides[0].hidden).toBe(true);
    const g = deck.slides[0].items.find((i) => i.kind === 'group');
    expect(g?.box).toMatchObject({ x: 100, y: 100, w: 200, h: 100 });
    const child = g && g.kind === 'group' ? g.children[0] : null;
    // x: 100 + 50 · 2, the width doubled, the height kept
    expect(child?.box).toMatchObject({ x: 200, y: 100, w: 100, h: 50 });
  });

  it('таблица: встроенный стиль python-pptx (средний 2 — акцент 1), объединение ячеек', async () => {
    const cell = (t: string, attrs = '') => `<a:tc${attrs}><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${t}</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>`;
    const frame = `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="tbl"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>
      <p:xfrm><a:off x="0" y="0"/><a:ext cx="1905000" cy="762000"/></p:xfrm>
      <a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl>
        <a:tblPr firstRow="1" bandRow="1"><a:tableStyleId>{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}</a:tableStyleId></a:tblPr>
        <a:tblGrid><a:gridCol w="952500"/><a:gridCol w="952500"/></a:tblGrid>
        <a:tr h="381000">${cell('Шапка', ' gridSpan="2"')}${cell('', ' hMerge="1"')}</a:tr>
        <a:tr h="381000">${cell('а')}${cell('б')}</a:tr>
      </a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
    const deck = await hand(frame);
    const t = deck.slides[0].items.find((i): i is TableItem => i.kind === 'table')!;
    expect(t.cols).toEqual([100, 100]);
    expect(t.rows.map((r) => r.h)).toEqual([40, 40]);
    const head = t.rows[0].cells[0];
    expect(head.colSpan).toBe(2);
    expect(t.rows[0].cells[1].merged).toBe(true);
    expect(head.fill).toEqual({ type: 'solid', color: { r: 0x4f, g: 0x81, b: 0xbd, a: 1 } });
    expect(head.text!.paras[0].runs[0]).toMatchObject({ bold: true, color: { r: 255, g: 255, b: 255, a: 1 }, font: 'Verdana' });
    // the first body row: band 1 (accent1 at 40 %), black text, not bold, a white line under the header
    const body = t.rows[1].cells[0];
    expect(body.fill?.type).toBe('solid');
    const f = body.fill!.type === 'solid' ? body.fill!.color : null;
    expect(f && f.r > 0x4f && f.b > 0xbd && f.r < 255).toBe(true);
    expect(body.text!.paras[0].runs[0]).toMatchObject({ bold: false, color: { r: 0, g: 0, b: 0, a: 1 } });
    expect(head.borders.b?.color).toEqual({ r: 255, g: 255, b: 255, a: 1 });
    expect(head.borders.b?.width).toBe(4);
  });

  it('диаграмма из сохранённых чисел', async () => {
    const frame = `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="ch"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="0" y="0"/><a:ext cx="4762500" cy="2857500"/></p:xfrm>
      <a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" r:id="rId3"/></a:graphicData></a:graphic></p:graphicFrame>`;
    const series = (
      name: string,
      vals: number[],
    ) => `<c:ser><c:idx val="0"/><c:tx><c:strRef><c:strCache><c:pt idx="0"><c:v>${name}</c:v></c:pt></c:strCache></c:strRef></c:tx>
      <c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>Янв</c:v></c:pt><c:pt idx="1"><c:v>Фев</c:v></c:pt></c:strCache></c:strRef></c:cat>
      <c:val><c:numRef><c:numCache>${vals.map((v, i) => `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`).join('')}</c:numCache></c:numRef></c:val></c:ser>`;
    const chart = `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" ${NS}><c:chart><c:autoTitleDeleted val="0"/><c:plotArea>
      <c:barChart><c:barDir val="col"/><c:grouping val="stacked"/>${series('Чтение', [3, 5])}${series('Запись', [2, 1])}</c:barChart></c:plotArea><c:legend><c:legendPos val="r"/></c:legend></c:chart></c:chartSpace>`;
    const deck = await hand(frame, { slideRels: [REL('rId3', 'chart', '../charts/chart1.xml')], extra: { 'ppt/charts/chart1.xml': chart } });
    const it = deck.slides[0].items.find((i) => i.kind === 'chart');
    const c = it && it.kind === 'chart' ? it.chart : null;
    expect(c).toMatchObject({ type: 'bar', horizontal: false, stacked: 'stacked', categories: ['Янв', 'Фев'], legend: 'r', title: '' });
    expect(c!.series.map((s) => s.name)).toEqual(['Чтение', 'Запись']);
    expect(c!.series[1].values).toEqual([2, 1]);
    expect(c!.series[1].color).toEqual({ r: 0xc0, g: 0x50, b: 0x4d, a: 1 });
    expect(valueRange(c!)).toEqual({ lo: 0, hi: 6 });
  });
});

describe('геометрия фигур и арифметика диаграмм', () => {
  it('готовые фигуры: прямоугольник, эллипс, линия открыта, неизвестная — прямоугольник', () => {
    expect(presetPath('rect', 100, 50).d.replace(/\s+/g, ' ')).toMatch(/^M ?0 0/);
    expect(presetPath('ellipse', 100, 50).d).toMatch(/A/);
    expect(presetPath('line', 100, 0).open).toBe(true);
    expect(presetPath('rect', 10, 10).open).toBe(false);
    expect(presetPath('совсем-неизвестная', 10, 10).d).toBe(presetPath('rect', 10, 10).d);
    for (const p of [
      'roundRect',
      'rightArrow',
      'chevron',
      'star5',
      'wedgeRectCallout',
      'flowChartDecision',
      'pie',
      'donut',
      'can',
      'cube',
      'heart',
      'bentConnector3',
      'leftBrace',
    ])
      expect(presetPath(p, 120, 80).d, p).not.toMatch(/NaN|undefined|Infinity/);
  });

  it('штрих линии от её толщины', () => {
    expect(dashArray('solid', 2)).toBeNull();
    expect(dashArray('dash', 2)).toBe('8 6');
    expect(dashArray('sysDot', 0.5)).toBe('1 1');
  });

  it('деления оси — круглые числа, подписи по-русски', () => {
    expect(niceTicks(0, 8)).toEqual([0, 2, 4, 6, 8]);
    expect(niceTicks(0, 93)).toEqual([0, 20, 40, 60, 80, 100]);
    expect(niceTicks(-3, 7)).toEqual([-4, -2, 0, 2, 4, 6, 8]);
    expect(niceTicks(5, 5)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(niceTicks(NaN, 1)).toEqual([0, 1]);
    expect(axisLabel(1250).replace(/\s/g, ' ')).toBe('1 250');
    expect(axisLabel(0.5)).toBe('0,5');
    expect(axisLabel(40, true)).toBe('40 %');
  });

  it('столбцы рядом, стопкой и в процентах; доли круга', () => {
    const ch = { series: [{ values: [3, -1] }, { values: [1, 2] }] as never, stacked: 'none' as const, categories: ['a', 'b'] };
    expect(barSegments(ch, 0)).toEqual([
      { from: 0, to: 3 },
      { from: 0, to: 1 },
    ]);
    expect(barSegments({ ...ch, stacked: 'stacked' }, 1)).toEqual([
      { from: 0, to: -1 },
      { from: 0, to: 2 },
    ]);
    expect(barSegments({ ...ch, stacked: 'percent' }, 0).map((s) => s.to)).toEqual([75, 100]);
    const pie = pieSlices([1, 0, 3, null, -2]);
    expect(pie.map((s) => s.share)).toEqual([0.25, 0, 0.75, 0, 0]);
    expect(pie[2].end).toBeCloseTo(2 * Math.PI);
  });
});

it('читает заголовок и текст заметок по собственной связи, без номера и даты', async () => {
  const shape = (type: string, value: string) => `<p:sp><p:nvSpPr><p:nvPr><p:ph type="${type}"/></p:nvPr></p:nvSpPr>
    <p:txBody><a:p><a:r><a:t>${value}</a:t></a:r></a:p></p:txBody></p:sp>`;
  const deck = await hand(shape('ctrTitle', 'Обзор'), {
    slideRels: [REL('rIdNotes', 'notesSlide', '../notesSlides/notesSlide7.xml')],
    extra: { 'ppt/notesSlides/notesSlide7.xml': `<p:notes ${NS}><p:cSld><p:spTree>
      ${shape('dt', 'Вчера')}${shape('body', 'Первый пункт')}${shape('sldNum', '1')}
    </p:spTree></p:cSld></p:notes>` },
  });
  expect(deck.slides[0]).toMatchObject({ title: 'Обзор', notes: 'Первый пункт' });
});
