import { describe, expect, it } from 'vitest';
import { alternate, bool, child, decodeEntities, find, kids, num, parseXml, path } from './officeXml';
import { currentSlide, fitPage, fitSlide } from './officeFit';

describe('XML частей Office', () => {
  it('имена без префикса, атрибуты с префиксом, текст с пробелами и сущностями', () => {
    const x = parseXml(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://a" xmlns:p="http://p" xmlns:r="http://r"><p:cSld><p:spTree>
<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
<p:txBody><a:p><a:r><a:t xml:space="preserve">  A &lt;b&gt; &amp; «в» &#1071;&#x42F; </a:t></a:r></a:p></p:txBody></p:sp>
<p:sldId id="256" r:id="rId2"/>
</p:spTree></p:cSld></p:sld>`);
    expect(x?.name).toBe('sld');
    const sp = find(x, 'sp');
    expect(path(sp, 'nvSpPr', 'nvPr', 'ph')?.attrs.type).toBe('title');
    expect(find(sp, 't')?.text).toBe('  A <b> & «в» ЯЯ ');
    const id = find(x, 'sldId');
    expect(id?.attrs['id']).toBe('256');
    expect(id?.attrs['r:id']).toBe('rId2');
    expect(id?.attrs['xmlns:r']).toBeUndefined();
    expect(num(path(sp, 'nvSpPr', 'cNvPr'), 'id')).toBe(2);
  });

  it('комментарии, CDATA, > внутри значения, одинарные кавычки', () => {
    const x = parseXml(`<a><!-- <b/> --><c v='x>y' w="1"/><d><![CDATA[<i>не тег</i>]]></d></a>`);
    expect(kids(x, 'b')).toEqual([]);
    expect(child(x, 'c')?.attrs.v).toBe('x>y');
    expect(child(x, 'd')?.text).toBe('<i>не тег</i>');
  });

  it('битый и пустой вход не роняют разбор', () => {
    expect(parseXml('')).toBeNull();
    expect(parseXml('просто текст')).toBeNull();
    const x = parseXml('<a><b><c>текст</b></a><d');
    expect(x?.name).toBe('a');
    expect(find(x, 'c')?.text).toBe('текст');
  });

  it('глубокая вложенность — без переполнения стека', () => {
    const deep = '<a>'.repeat(50000) + '</a>'.repeat(50000);
    const x = parseXml(deep);
    expect(x?.name).toBe('a');
    expect(find(x, 'zzz')).toBeNull();
  });

  it('сущности: неизвестная остаётся как есть, без раскрытия DTD', () => {
    expect(decodeEntities('&lol; &amp;amp;')).toBe('&lol; &amp;');
    const x = parseXml('<!DOCTYPE x [<!ENTITY lol "lol">]><x>&lol;</x>');
    expect(x?.text).toBe('&lol;');
  });

  it('булевы атрибуты и выбор mc:Fallback', () => {
    const x = parseXml(
      '<r a="1" b="false" c="on"><mc:AlternateContent><mc:Choice Requires="p14"><n/></mc:Choice><mc:Fallback><f/></mc:Fallback></mc:AlternateContent></r>',
    );
    expect([bool(x, 'a'), bool(x, 'b'), bool(x, 'c'), bool(x, 'd')]).toEqual([true, false, true, undefined]);
    expect(alternate(child(x, 'AlternateContent') as never).map((n) => n.name)).toEqual(['f']);
  });
});

describe('вписывание страницы и слайда', () => {
  it('страница Word: на телефоне сжимается по ширине, на ПК не больше своего размера', () => {
    expect(fitPage(794, 390, 8)).toBeCloseTo(374 / 794, 5);
    expect(fitPage(794, 1440, 24)).toBe(1);
    expect(fitPage(0, 390, 8)).toBe(1);
    expect(fitPage(794, 10, 8)).toBe(1);
  });

  it('слайд: целиком на экране — по ширине на телефоне, по высоте на широком экране', () => {
    // 16:9 slide 1280×720 on a phone 390×780
    expect(fitSlide({ w: 1280, h: 720 }, { w: 390, h: 780 }, 8)).toBeCloseTo(374 / 1280, 5);
    // 4:3 slide 960×720 on a PC stage 1408×828: by height
    expect(fitSlide({ w: 960, h: 720 }, { w: 1408, h: 828 }, 24)).toBeCloseTo(780 / 720, 5);
    // a phone on its side 844×340: by height, but not below half of the width's fit
    expect(fitSlide({ w: 1280, h: 720 }, { w: 844, h: 340 }, 8)).toBeCloseTo(324 / 720, 5);
    expect(fitSlide({ w: 1280, h: 720 }, { w: 844, h: 40 }, 8)).toBeCloseTo((828 / 1280) * 0.5, 5);
    // a small slide is not blown up past 2 ×
    expect(fitSlide({ w: 320, h: 180 }, { w: 1408, h: 900 }, 24)).toBe(2);
    expect(fitSlide({ w: 0, h: 0 }, { w: 1408, h: 900 }, 24)).toBe(1);
  });

  it('текущий слайд ленты: последний, чей верх выше трети экрана', () => {
    expect(currentSlide([], 800)).toBe(0);
    expect(currentSlide([8, 500, 1000], 800)).toBe(0);
    expect(currentSlide([-400, 100, 600], 800)).toBe(1);
    expect(currentSlide([-2000, -1000, -10], 800)).toBe(2);
  });
});
