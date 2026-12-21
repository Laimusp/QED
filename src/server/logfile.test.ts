import { afterAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { serverLogPath } from '../shared/settings.js';
import { logStamp, oldLogPath, openLogFile } from './logfile.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-журнал-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('server journal file', () => {
  it('appends stamped lines at once, creates the folder, keeps lines of another writer', () => {
    const file = path.join(tmp, 'новая папка', 'server.log');
    const log = openLogFile(file);
    log.write('первая строка');
    // QED.exe appends to the same file between our lines
    fs.appendFileSync(file, 'QED.exe: запускаю сервер\n');
    log.write('вторая строка');
    log.close();
    log.write('после закрытия — молча мимо');
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} первая строка$/);
    expect(lines[1]).toBe('QED.exe: запускаю сервер');
    expect(lines[2]).toMatch(/ вторая строка$/);
  });

  it('rotates a big file only when asked: server.log → server.old.log, the previous old one dropped', () => {
    const file = path.join(tmp, 'server.log');
    fs.writeFileSync(oldLogPath(file), 'совсем старое\n');
    fs.writeFileSync(file, 'x'.repeat(200));
    openLogFile(file, { maxBytes: 100 }).close(); // a second launch: no rotation
    expect(fs.statSync(file).size).toBe(200);
    const log = openLogFile(file, { rotate: true, maxBytes: 100 });
    log.write('новый запуск');
    log.close();
    expect(fs.readFileSync(oldLogPath(file), 'utf8')).toBe('x'.repeat(200));
    expect(fs.readFileSync(file, 'utf8')).toMatch(/ новый запуск\n$/);
    // small enough → stays
    const again = openLogFile(file, { rotate: true, maxBytes: 100 });
    again.close();
    expect(fs.readFileSync(file, 'utf8')).toMatch(/ новый запуск\n$/);
  });

  it('names: server.old.log next to server.log; the default path is ~/.qed/server.log (QED_HOME)', () => {
    expect(oldLogPath(path.join('C:\\x', 'server.log'))).toBe(path.join('C:\\x', 'server.old.log'));
    expect(oldLogPath('journal')).toBe('journal.old');
    expect(serverLogPath({ QED_HOME: path.join(tmp, 'home') })).toBe(path.join(tmp, 'home', 'server.log'));
    expect(logStamp(new Date(2026, 9, 3, 7, 5, 9))).toBe('2026-10-03 07:05:09');
  });
});
