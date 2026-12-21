import { describe, expect, it } from 'vitest';
import {
  PROBLEM_DIGITS,
  PROBLEM_NOT_OPEN,
  PROBLEM_OFFLINE,
  PROBLEM_TOO_FAST,
  PROBLEM_TOO_MANY,
  PROBLEM_WRONG,
  checkOf,
  claimProblem,
  clearClaim,
  codeDigits,
  loadClaim,
  saveClaim,
  codeFromHash,
  countdown,
  expired,
  formatCode,
  normalizeCode,
  stateLabel,
  stateProblem,
  withoutPairHash,
} from './pairing';

describe('the code as typed', () => {
  it('spaces, dashes, a pasted address around it — ignored', () => {
    expect(normalizeCode('482913')).toBe('482913');
    expect(normalizeCode('482 913')).toBe('482913');
    expect(normalizeCode(' 48-29 13 ')).toBe('482913');
    expect(normalizeCode('https://qed.example.com/#pair=482913')).toBe('482913');
    expect(normalizeCode('４８２９１３')).toBe('482913'); // full-width digits of some keyboards
  });
  it('not exactly six digits — null', () => {
    expect(normalizeCode('')).toBe(null);
    expect(normalizeCode('48291')).toBe(null);
    expect(normalizeCode('4829134')).toBe(null);
    expect(normalizeCode('код')).toBe(null);
    expect(codeDigits('48 29 1')).toBe(5);
    expect(PROBLEM_DIGITS).toBe('Код — 6 цифр с экрана ПК.');
  });
});

describe('the code in the address of the QR', () => {
  it('#pair=<code> → the code; anything else → null', () => {
    expect(codeFromHash('#pair=482913')).toBe('482913');
    expect(codeFromHash('#x=1&pair=482%20913')).toBe('482913');
    expect(codeFromHash('#pair=48291')).toBe(null);
    expect(codeFromHash('#pair=%E0%A4%A')).toBe(null); // broken escape: as is, no digits enough
    expect(codeFromHash('')).toBe(null);
    expect(codeFromHash('#repair=482913')).toBe(null);
  });
  it('the hash loses pair=… and keeps the rest', () => {
    expect(withoutPairHash('#pair=482913')).toBe('');
    expect(withoutPairHash('#x=1&pair=482913')).toBe('#x=1');
    expect(withoutPairHash('#pair=1&y=2')).toBe('#y=2');
    expect(withoutPairHash('')).toBe('');
  });
});

describe('the code and the clock on the PC', () => {
  it('«482 913»', () => {
    expect(formatCode('482913')).toBe('482 913');
    expect(formatCode('12345')).toBe('123 45');
    expect(formatCode('123')).toBe('123');
  });
  it('the time left as m:ss, rounded up; over or unreadable — 0:00', () => {
    const at = Date.parse('2026-10-23T18:10:00Z');
    expect(countdown('2026-10-23T18:10:00Z', at - 581_000)).toBe('9:41');
    expect(countdown('2026-10-23T18:10:00Z', at - 500)).toBe('0:01');
    expect(countdown('2026-10-23T18:10:00Z', at + 5000)).toBe('0:00');
    expect(countdown('завтра', at)).toBe('0:00');
    expect(expired('2026-10-23T18:10:00Z', at - 1)).toBe(false);
    expect(expired('2026-10-23T18:10:00Z', at)).toBe(true);
    expect(expired('', at)).toBe(true);
  });
});

describe('the check digits of a claim', () => {
  it('exactly four digits, else none (a server before them: nothing shown)', () => {
    expect(checkOf('4821')).toBe('4821');
    expect(checkOf('0042')).toBe('0042');
    expect(checkOf('482')).toBe(null);
    expect(checkOf('48210')).toBe(null);
    expect(checkOf('48a1')).toBe(null);
    expect(checkOf(4821)).toBe(null);
    expect(checkOf(undefined)).toBe(null);
  });
});

describe('a claim kept for a reload of the page', () => {
  const store = () => {
    const m = new Map<string, string>();
    return { m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
  };
  const now = Date.parse('2026-10-24T10:00:00Z');
  const claim = { request: 'secret-1', check: '4821', name: 'iPhone · Safari', since: now - 60_000 };

  it('kept and read back while its window lasts; cleared — gone', () => {
    const s = store();
    saveClaim(claim, s);
    expect(loadClaim(now, s)).toEqual(claim);
    clearClaim(s);
    expect(loadClaim(now, s)).toBe(null);
  });

  it('older than the window (+30 s), from the future, unreadable or without a secret — dropped', () => {
    const s = store();
    saveClaim({ ...claim, since: now - 10 * 60_000 - 31_000 }, s);
    expect(loadClaim(now, s)).toBe(null);
    expect(s.m.size).toBe(0);
    saveClaim({ ...claim, since: now + 5 * 60_000 }, s);
    expect(loadClaim(now, s)).toBe(null);
    s.setItem('qed.pairClaim', '{broken');
    expect(loadClaim(now, s)).toBe(null);
    s.setItem('qed.pairClaim', JSON.stringify({ since: now }));
    expect(loadClaim(now, s)).toBe(null);
  });

  it('bad check digits are not shown; no storage (private mode) — nothing kept, no error', () => {
    const s = store();
    saveClaim({ ...claim, check: '12' as string }, s);
    expect(loadClaim(now, s)?.check).toBe(null);
    expect(() => saveClaim(claim, null)).not.toThrow();
    expect(loadClaim(now, null)).toBe(null);
    const broken = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
      removeItem: () => {},
    };
    expect(() => saveClaim(claim, broken)).not.toThrow();
    expect(loadClaim(now, broken)).toBe(null);
  });
});

describe('what the device says when the PC refuses', () => {
  it('no answer at all — no link', () => {
    expect(claimProblem({ status: 0, message: 'сервер недоступен (Failed to fetch)' })).toBe(PROBLEM_OFFLINE);
  });
  it('429: the server’s words for each of its reasons; without them — by the machine code', () => {
    expect(claimProblem({ status: 429, code: 'too-many', message: 'слишком много неверных кодов → начни привязку на ПК заново' })).toBe(
      'Слишком много неверных кодов → начни привязку на ПК заново',
    );
    expect(claimProblem({ status: 429, message: 'слишком частые попытки → подожди секунду и попробуй снова' })).toBe('Слишком частые попытки → подожди секунду и попробуй снова');
    expect(claimProblem({ status: 429, message: 'слишком много заявок → разреши или отклони их на ПК' })).toBe('Слишком много заявок → разреши или отклони их на ПК');
    expect(claimProblem({ status: 429, code: 'too-many' })).toBe(PROBLEM_TOO_MANY);
    expect(claimProblem({ status: 429, message: 'HTTP 429' })).toBe(PROBLEM_TOO_FAST);
  });
  it('the server’s own words win, with a capital; without them — by the status', () => {
    expect(claimProblem({ status: 403, message: 'привязка не включена — на ПК: Настройки → Устройства → «Привязать устройство»' })).toBe(
      'Привязка не включена — на ПК: Настройки → Устройства → «Привязать устройство»',
    );
    expect(claimProblem({ status: 403, message: 'HTTP 403' })).toBe(PROBLEM_NOT_OPEN);
    expect(claimProblem({ status: 400 })).toBe(PROBLEM_WRONG);
    expect(claimProblem({ status: 500 })).toBe('ПК не принял код (ошибка 500) → попробуй снова.');
  });
  it('the PC decided against it, or the window closed — what to do; waiting / approved — nothing wrong', () => {
    expect(stateProblem('rejected')).toBe('Отклонено на ПК или привязку там закрыли → начни её на ПК заново и введи новый код.');
    expect(stateProblem('expired')).toBe('Время вышло или привязку на ПК закрыли → начни привязку на ПК заново.');
    expect(stateLabel('waiting')).toBe('Ждёт разрешения на ПК');
    expect(stateLabel('approved')).toBe('Привязано');
    expect(stateProblem('waiting')).toBe(null);
    expect(stateProblem('approved')).toBe(null);
  });
  it('no line says the words the Stop handler takes for «the task is closed»', () => {
    const all = [PROBLEM_NOT_OPEN, PROBLEM_TOO_MANY, PROBLEM_TOO_FAST, PROBLEM_WRONG, PROBLEM_OFFLINE, PROBLEM_DIGITS, stateProblem('rejected'), stateProblem('expired')];
    for (const s of all) expect(s).not.toMatch(/готово|сделано|заверш|done/i);
  });
});
