/** The mini-agent in the settings (T-314): the system of this browser, the system the window opens with, the state in words. */
import { describe, expect, it } from 'vitest';
import { agentFits, agentLine, detectOs, guessOs, installLeft, installSteps } from './agent';

describe('the mini-agent in the settings', () => {
  it('this browser: a Mac, Windows; a phone, an iPad asking as a Mac, Linux — none', () => {
    expect(detectOs({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 Safari/605.1.15', platform: 'MacIntel', maxTouchPoints: 0 })).toBe('macos');
    expect(detectOs({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131', platform: 'Win32' })).toBe('windows');
    expect(detectOs({ userAgentData: { platform: 'Windows' } })).toBe('windows');
    expect(detectOs({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) Safari', platform: 'MacIntel', maxTouchPoints: 5 })).toBeNull();
    expect(detectOs({ userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/131', platform: 'Linux armv8l' })).toBeNull();
    expect(detectOs({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X)', platform: 'iPhone' })).toBeNull();
    expect(detectOs(undefined)).toBeNull();
    // «Darwin» has «win» inside: no Windows for it
    expect(detectOs({ userAgent: 'CFNetwork/1494 Darwin/23.4.0', platform: 'MacIntel', maxTouchPoints: 0 })).toBe('macos');
  });

  it("the system of the window: the agent's own, then this browser (on the device itself), then the name", () => {
    expect(guessOs({ name: 'Что-то', agent: { online: true, os: 'windows', host: '', version: 1, added: '', last_seen: null } }, 'macos')).toBe('windows');
    expect(guessOs({ name: 'Ноутбук Максима', agent: null }, 'windows')).toBe('windows');
    expect(guessOs({ name: 'MacBook Air', agent: null }, null)).toBe('macos');
    expect(guessOs({ name: 'Рабочий Windows', agent: null }, null)).toBe('windows');
    expect(guessOs(null, null)).toBe('macos');
  });

  it('a phone gets no install: by its browser when it is this device, by its name otherwise; an agent there — always', () => {
    const agent = { online: false, os: 'macos' as const, host: '', version: 1, added: '', last_seen: null };
    expect(agentFits({ name: 'Android · Chrome', agent: null }, null, true)).toBe(false);
    expect(agentFits({ name: 'Что-то', agent: null }, 'windows', true)).toBe(true);
    expect(agentFits({ name: 'iPhone · Safari', agent: null }, null, false)).toBe(false);
    expect(agentFits({ name: 'MacBook Air', agent: null }, null, false)).toBe(true);
    expect(agentFits({ name: 'iPad', agent }, null, false)).toBe(true);
  });

  it('the state in words; the time left of the line; the steps of each system', () => {
    const now = Date.parse('2026-12-16T12:00:00Z');
    expect(agentLine(null, now)).toBe('не настроен');
    expect(agentLine({ online: true, os: 'macos', host: 'MacBook-Pro', version: 1, added: '', last_seen: null }, now)).toBe('на связи · MacBook-Pro');
    expect(agentLine({ online: false, os: 'windows', host: '', version: 1, added: '', last_seen: null }, now)).toMatch(/ещё не подключался/);
    expect(agentLine({ online: false, os: 'windows', host: '', version: 1, added: '', last_seen: '2026-12-16T11:55:00Z' }, now)).toMatch(/^был на связи 5 мин назад$/);
    expect(installLeft('2026-12-16T12:14:32Z', now)).toBe('14:32');
    expect(installLeft('2026-12-16T11:59:00Z', now)).toBe('');
    expect(installSteps('macos').join(' ')).toMatch(/Терминал/);
    expect(installSteps('windows').join(' ')).toMatch(/Win\+R/);
  });
});
