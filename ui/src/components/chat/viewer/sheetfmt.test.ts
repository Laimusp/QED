import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { formatDate, formatNumber, generalNumber, isDateFormat, numberInputText, parseDate, parseInput, parseNumber, partsSerial, serialParts } from './sheetfmt';

const NB = '\u00a0';
const ssf = XLSX.SSF;
/** 08.12.2026 as Excel counts days */
const DEC8 = partsSerial(2026, 12, 8)!;

describe('числа по-русски', () => {
  it('General: целое как есть, дробь с запятой, до 11 знаков, большие — E+', () => {
    expect(generalNumber(1234567)).toBe('1234567');
    expect(generalNumber(0.1 + 0.2)).toBe('0,3');
    expect(generalNumber(-12.5)).toBe('-12,5');
    expect(generalNumber(123456789012)).toBe('1,23457E+11');
    expect(generalNumber(0)).toBe('0');
  });

  it('формат файла через SSF: пробел между тысячами, запятая, «₽» не ломает', () => {
    expect(formatNumber(1234567.891, '#,##0.00', { ssf })).toBe(`1${NB}234${NB}567,89`);
    expect(formatNumber(1250000, '#,##0 ₽', { ssf })).toBe(`1${NB}250${NB}000 ₽`);
    expect(formatNumber(0.153, '0.0%', { ssf })).toBe('15,3%');
    // слово с точкой в кавычках не трогается
    expect(formatNumber(5, '0 "шт."', { ssf })).toBe('5 шт.');
  });

  it('без SSF (csv) и с непонятным форматом — General', () => {
    expect(formatNumber(1.5, '#,##0.00', {})).toBe('1,5');
    expect(formatNumber(1.5, undefined, { ssf })).toBe('1,5');
  });
});

describe('даты', () => {
  it('формат даты узнаётся, числа — нет', () => {
    for (const z of ['DD.MM.YYYY', 'dd.mm.yy h:mm', 'h:mm', '[$-419]D MMMM YYYY', 'mmm-yy', '[h]:mm:ss']) expect(isDateFormat(z)).toBe(true);
    for (const z of ['0.00', '#,##0 ₽', 'General', '0%', '"дней: "0', undefined]) expect(isDateFormat(z)).toBe(false);
  });

  it('серийный номер ↔ день (с ошибкой Excel про 29.02.1900 и системой 1904)', () => {
    expect(partsSerial(1900, 1, 1)).toBe(1);
    expect(partsSerial(1900, 3, 1)).toBe(61);
    expect(serialParts(DEC8)).toMatchObject({ y: 2026, m: 12, d: 8 });
    expect(serialParts(DEC8 - 1462, true)).toMatchObject({ y: 2026, m: 12, d: 8 });
    expect(partsSerial(2026, 2, 30)).toBeNull();
  });

  it('по формату файла, месяцы по-русски (родительный после числа)', () => {
    expect(formatDate(DEC8, 'DD.MM.YYYY')).toBe('08.12.2026');
    expect(formatDate(DEC8, 'd mmmm yyyy')).toBe('8 декабря 2026');
    expect(formatDate(DEC8, 'mmmm yyyy')).toBe('декабрь 2026');
    expect(formatDate(DEC8, 'dddd')).toBe('вторник');
    expect(formatDate(DEC8 + 0.5 + 1 / 1440, 'dd.mm.yyyy hh:mm')).toBe('08.12.2026 12:01');
    expect(formatDate(1.5, '[h]:mm')).toBe('36:00');
    expect(formatDate(DEC8, '[$-F800]dddd, mmmm dd, yyyy')).toBe('8 декабря 2026 г.');
  });

  it('свои форматы Excel 14 и 22 — короткая дата Windows по-русски', () => {
    expect(formatNumber(DEC8, 'm/d/yy', { ssf })).toBe('08.12.2026');
    expect(formatNumber(DEC8 + 0.75, 'm/d/yy h:mm', { ssf })).toBe('08.12.2026 18:00');
  });

  it('набранная дата: дд.мм.гггг, дд.мм.гг, гггг-мм-дд, время', () => {
    expect(parseDate('08.12.2026')).toBe(DEC8);
    expect(parseDate('8.12.26')).toBe(DEC8);
    expect(parseDate('2026-12-08')).toBe(DEC8);
    expect(parseDate('08/12/2026 18:00')).toBe(DEC8 + 0.75);
    expect(parseDate('14:30')).toBeCloseTo(14.5 / 24, 10);
    expect(parseDate('31.02.2026')).toBeNull();
    expect(parseDate('25:00')).toBeNull();
  });
});

describe('что набрал человек → значение ячейки', () => {
  it('числа: запятая, пробелы тысяч, минус, проценты, E', () => {
    expect(parseNumber('1 234,5')).toBe(1234.5);
    expect(parseNumber(`1${NB}234`)).toBe(1234);
    expect(parseNumber('-0.5')).toBe(-0.5);
    expect(parseNumber('1e3')).toBe(1000);
    expect(parseNumber('12 34')).toBeNull();
    expect(parseNumber('')).toBeNull();
    expect(parseInput('15%')).toEqual({ k: 'num', v: 0.15 });
    expect(parseInput('42')).toEqual({ k: 'num', v: 42 });
  });

  it('формула, текст, ИСТИНА/ЛОЖЬ, пусто, апостроф', () => {
    expect(parseInput('=СУММ(A1;B1)')).toEqual({ k: 'formula', f: 'SUM(A1,B1)' });
    expect(parseInput('=b2-c2')).toEqual({ k: 'formula', f: 'B2-C2' });
    expect(parseInput('привет')).toEqual({ k: 'str', v: 'привет' });
    expect(parseInput("'0012")).toEqual({ k: 'str', v: '0012' });
    expect(parseInput('ИСТИНА')).toEqual({ k: 'bool', v: true });
    expect(parseInput('false')).toEqual({ k: 'bool', v: false });
    expect(parseInput('')).toEqual({ k: 'empty' });
    // «=» один — текст
    expect(parseInput('=')).toEqual({ k: 'str', v: '=' });
  });

  it('дата — только в ячейке с форматом даты; формат «@» держит текст', () => {
    expect(parseInput('08.12.2026', 'DD.MM.YYYY')).toEqual({ k: 'num', v: DEC8 });
    expect(parseInput('08.12.2026')).toEqual({ k: 'str', v: '08.12.2026' });
    expect(parseInput('0012', '@')).toEqual({ k: 'str', v: '0012' });
  });

  it('строка формул: дата — днём, процент — с «%», число — запятой без пробелов', () => {
    expect(numberInputText(DEC8, 'DD.MM.YYYY')).toBe('08.12.2026');
    expect(numberInputText(DEC8 + 0.75, 'dd.mm.yyyy h:mm')).toBe('08.12.2026 18:00');
    expect(numberInputText(0.25, 'h:mm')).toBe('06:00');
    expect(numberInputText(0.153, '0.0%')).toBe('15,3%');
    expect(numberInputText(1234567.5, '#,##0.00')).toBe('1234567,5');
  });
});
