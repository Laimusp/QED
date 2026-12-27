import { afterEach, describe, expect, it } from 'vitest';
import { detectWslInstalled, ensureWslChecked, isWindowsWithoutWsl, parseWslListOutput, setWslCacheForTests } from './wsl.js';

afterEach(() => {
  setWslCacheForTests(null);
});

describe('Codex Windows WSL detection (T-410)', () => {
  it('parseWslListOutput handles UTF-16LE NUL-padded output, BOM, empty output, errors and localized no-distro notices', () => {
    const utf16Distro = Buffer.from('\uFEFFUbuntu-24.04\r\nDebian\r\n', 'utf16le');
    expect(parseWslListOutput(utf16Distro, 0)).toBe(true);
    expect(parseWslListOutput('Ubuntu\n', 0)).toBe(true);

    // Non-zero exit code → no WSL
    expect(parseWslListOutput(utf16Distro, 1)).toBe(false);
    expect(parseWslListOutput('', null)).toBe(false);

    // Empty / whitespace / NUL-only output → no distros
    expect(parseWslListOutput(Buffer.from('\uFEFF\r\n  \r\n', 'utf16le'), 0)).toBe(false);
    expect(parseWslListOutput('\0\0\r\n', 0)).toBe(false);

    // Localized Windows notices (1-line and multi-line) → no distros
    const enNotice = Buffer.from('Windows Subsystem for Linux has no installed distributions.\r\nUse wsl.exe --list --online\r\n', 'utf16le');
    const ruNotice = Buffer.from('Подсистема Windows для Linux не имеет установленных дистрибутивов.\r\n', 'utf16le');
    expect(parseWslListOutput(enNotice, 0)).toBe(false);
    expect(parseWslListOutput(ruNotice, 0)).toBe(false);
  });

  it('detectWslInstalled short-circuits to true outside win32 and runs probe on win32', async () => {
    let calls = 0;
    const run = async () => {
      calls++;
      return { code: 1, stdout: Buffer.alloc(0) };
    };
    expect(await detectWslInstalled({ platform: 'linux', run })).toBe(true);
    expect(await detectWslInstalled({ platform: 'darwin', run })).toBe(true);
    expect(calls).toBe(0);

    expect(await detectWslInstalled({ platform: 'win32', run })).toBe(false);
    expect(calls).toBe(1);

    expect(
      await detectWslInstalled({
        platform: 'win32',
        run: async () => ({ code: 0, stdout: Buffer.from('Ubuntu\r\n', 'utf16le') }),
      }),
    ).toBe(true);

    // Throwing runner fails safe to false on win32
    expect(
      await detectWslInstalled({
        platform: 'win32',
        run: async () => {
          throw new Error('ENOENT');
        },
      }),
    ).toBe(false);
  });

  it('caches WSL state cleanly and exposes isWindowsWithoutWsl only on win32 when cached false', async () => {
    expect(isWindowsWithoutWsl('win32')).toBe(false);
    setWslCacheForTests(false);
    expect(isWindowsWithoutWsl('win32')).toBe(true);
    expect(isWindowsWithoutWsl('linux')).toBe(false);

    setWslCacheForTests(true);
    expect(isWindowsWithoutWsl('win32')).toBe(false);

    expect(
      await ensureWslChecked({
        platform: 'win32',
        run: async () => ({ code: 1, stdout: '' }),
      }),
    ).toBe(false);
  });
});
