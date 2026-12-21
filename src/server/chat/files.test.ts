/**
 * Files Claude names in its text (T-206): which mentions become buttons, the bytes a `Range` asks for, the name of a
 * download, opening on the PC. The disk is a temporary folder; nothing starts a program (QED_OPEN_DRY).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CHAT_FILES_MAX, type ChatItem } from '../../shared/api.js';
import { askedRange, contentDisposition, fileEtag, fileType, findFiles, namedFile, needsSandbox, openInProgram, saveFileBytes, sentFiles, servedType } from './files.js';

describe('findFiles: the files a text of Claude names', () => {
  let dir: string;
  let home: string;
  const at = (...p: string[]) => path.join(dir, ...p);

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-файлы-'));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-home-'));
    fs.mkdirSync(at('out'));
    fs.mkdirSync(at('мои отчёты'));
    fs.writeFileSync(at('chart.png'), 'png!');
    fs.writeFileSync(at('out', 'clip.mp4'), Buffer.alloc(1000));
    fs.writeFileSync(at('мои отчёты', 'Итоги.xlsx'), 'x');
    fs.writeFileSync(at('мои отчёты', 'Архив — Демонстрация 5.4.mp4'), Buffer.alloc(42));
    fs.writeFileSync(at('мои отчёты', 'итоговый report.pdf'), 'pdf2');
    fs.writeFileSync(at('report.pdf'), 'pdf');
    fs.writeFileSync(at('page.html'), '<p>');
    fs.writeFileSync(at('app.ts'), 'code');
    fs.writeFileSync(at('notes.md'), '# note');
    fs.writeFileSync(path.join(home, 'shot.webp'), 'w');
    fs.mkdirSync(at('folder.png')); // a folder named like a picture is no file
  });
  afterAll(() => {
    for (const d of [dir, home]) fs.rmSync(d, { recursive: true, force: true });
  });

  it('an absolute path in prose, at the end of a sentence: the file, its name, size and kind', () => {
    expect(findFiles(`Готов график: ${at('chart.png')}.`, '')).toEqual([{ path: at('chart.png'), name: 'chart.png', size: 4, kind: 'image' }]);
  });

  it('relative to the session’s folder, in code, a link, `file://`, `~/`; with a line number; each once, in the order named', () => {
    const text = [
      'Видео — `out/clip.mp4`, таблица — [итоги](<мои отчёты/Итоги.xlsx>),',
      `PDF: ${pathToFileURL(at('report.pdf')).href}; снимок ~/shot.webp и ещё раз out/clip.mp4:12`,
    ].join('\n');
    const files = findFiles(text, dir, { home });
    expect(files.map((f) => [f.name, f.kind])).toEqual([
      ['clip.mp4', 'video'],
      ['Итоги.xlsx', 'table'],
      ['report.pdf', 'pdf'],
      ['shot.webp', 'image'],
    ]);
    expect(files[0]).toMatchObject({ path: at('out', 'clip.mp4'), size: 1000 });
    expect(files[1].path).toBe(at('мои отчёты', 'Итоги.xlsx'));
  });

  it('a link with its name percent-encoded and a title; a page is a kind of its own', () => {
    expect(findFiles('[страница](page.html "открыть") и [итоги](%D0%BC%D0%BE%D0%B8%20%D0%BE%D1%82%D1%87%D1%91%D1%82%D1%8B/%D0%98%D1%82%D0%BE%D0%B3%D0%B8.xlsx)', dir).map((f) => [f.name, f.kind])).toEqual([
      ['page.html', 'page'],
      ['Итоги.xlsx', 'table'],
    ]);
  });

  it('nothing: code and notes Claude names in work, an address of the web, a file that is not there, a folder, no folder for a relative path', () => {
    const text = `Правил app.ts и notes.md; смотри https://example.com/chart.png; нет missing.png; папка folder.png; ${at('app.ts')}`;
    expect(findFiles(text, dir)).toEqual([]);
    expect(findFiles('chart.png', '')).toEqual([]);
    expect(findFiles('', dir)).toEqual([]);
  });

  it('italics and bold around a name, a name glued to a letter is no name; a text without any extension of a kind asks nothing', () => {
    expect(findFiles('Смотри _chart.png_ и **out/clip.mp4**', dir).map((f) => f.name)).toEqual(['chart.png', 'clip.mp4']);
    let asked = 0;
    const size = () => (asked++, 1);
    expect(findFiles('chart.pngx, report.pdfs и app.ts', dir, { size })).toEqual([]);
    expect(findFiles('Правил src/cache.ts и notes.md — тесты зелёные', dir, { size })).toEqual([]);
    expect(asked).toBe(0);
  });

  it('a share of another machine is not asked about: the disk would hold the event loop for the network', () => {
    const asked: string[] = [];
    const size = (f: string) => (asked.push(f), 1);
    expect(findFiles('\\\\server\\share\\a.png и //server/share/b.png', 'C:\\proj', { platform: 'win32', size })).toEqual([]);
    expect(asked).toEqual([]);
  });

  it('Windows: a path of Git Bash, forward slashes, case does not make a second file', () => {
    const size = () => 7;
    const files = findFiles('/c/Users/dev/out.png, C:/Users/dev/OUT.PNG и clip.MP4', 'C:\\proj', { platform: 'win32', size });
    expect(files).toEqual([
      { path: 'C:\\Users\\dev\\out.png', name: 'out.png', size: 7, kind: 'image' },
      { path: 'C:\\proj\\clip.MP4', name: 'clip.MP4', size: 7, kind: 'video' },
    ]);
  });

  it(`at most ${CHAT_FILES_MAX} files; a list of hundreds of names asks the disk a bounded number of times`, () => {
    const many = Array.from({ length: 20 }, (_, i) => `p${i}.png`).join(' ');
    expect(findFiles(many, '/proj', { platform: 'linux', size: () => 1 })).toHaveLength(CHAT_FILES_MAX);
    let asked = 0;
    const none = Array.from({ length: 500 }, (_, i) => `n${i}.png`).join(' ');
    expect(findFiles(none, '/proj', { platform: 'linux', size: () => (asked++, undefined) })).toEqual([]);
    expect(asked).toBeLessThanOrEqual(32);
  });

  it('T-327: standalone line with spaces without backticks — Windows, POSIX, home, relative, quoted, bulleted', () => {
    // Real file on disk (spaces, em-dash, dots before extension)
    const video = at('мои отчёты', 'Архив — Демонстрация 5.4.mp4');
    const text = `Вот видео:\r\n\r\n  ${video}  \r\n\r\nОткрой кнопкой ниже.`;
    expect(findFiles(text, '')).toEqual([{ path: video, name: 'Архив — Демонстрация 5.4.mp4', size: 42, kind: 'video' }]);

    // Relative path with spaces on a standalone line (requires cwd)
    expect(findFiles('мои отчёты/Архив — Демонстрация 5.4.mp4', dir)).toEqual([
      { path: video, name: 'Архив — Демонстрация 5.4.mp4', size: 42, kind: 'video' },
    ]);
    expect(findFiles('мои отчёты/Архив — Демонстрация 5.4.mp4', '')).toEqual([]);

    // Windows absolute (backslash, forward slash, Git Bash), quotes, bold, bullet, trailing dot
    const winTarget = 'C:\\Users\\dev\\Desktop\\Архив — Демонстрация 5.4.mp4';
    const winHtml = 'C:\\Users\\dev\\Desktop\\отчёт (финал).html';
    const winDisk = new Map<string, number>([
      [winTarget.toLowerCase(), 1234],
      [winHtml.toLowerCase(), 567],
    ]);
    const winSize = (f: string) => winDisk.get(f.toLowerCase());
    expect(findFiles(winTarget, '', { platform: 'win32', size: winSize })).toEqual([
      { path: winTarget, name: 'Архив — Демонстрация 5.4.mp4', size: 1234, kind: 'video' },
    ]);
    expect(
      findFiles(
        [
          'Вот два файла:',
          '- C:/Users/dev/Desktop/Архив — Демонстрация 5.4.mp4.',
          `**${winHtml}**`,
        ].join('\n'),
        'C:\\proj',
        { platform: 'win32', size: winSize },
      ),
    ).toEqual([
      { path: winTarget, name: 'Архив — Демонстрация 5.4.mp4', size: 1234, kind: 'video' },
      { path: winHtml, name: 'отчёт (финал).html', size: 567, kind: 'page' },
    ]);
    expect(findFiles(`"${winTarget}"`, '', { platform: 'win32', size: winSize })).toEqual([
      { path: winTarget, name: 'Архив — Демонстрация 5.4.mp4', size: 1234, kind: 'video' },
    ]);
    expect(findFiles('/c/Users/dev/Desktop/Архив — Демонстрация 5.4.mp4', '', { platform: 'win32', size: winSize })).toEqual([
      { path: winTarget, name: 'Архив — Демонстрация 5.4.mp4', size: 1234, kind: 'video' },
    ]);

    // POSIX absolute & home-relative with spaces (linux and darwin)
    const posixVideo = '/Users/dev/Desktop/Архив — Демонстрация 5.4.mp4';
    const posixReport = '/home/dev/мои отчёты/отчёт за неделю.html';
    const posixDisk = new Map<string, number>([
      [posixVideo, 900],
      [posixReport, 300],
    ]);
    const posixSize = (f: string) => posixDisk.get(f);
    expect(findFiles(`Видео:\n${posixVideo}\n`, '', { platform: 'darwin', size: posixSize })).toEqual([
      { path: posixVideo, name: 'Архив — Демонстрация 5.4.mp4', size: 900, kind: 'video' },
    ]);
    expect(findFiles('~/мои отчёты/отчёт за неделю.html', '', { platform: 'linux', home: '/home/dev', size: posixSize })).toEqual([
      { path: posixReport, name: 'отчёт за неделю.html', size: 300, kind: 'page' },
    ]);
  });

  it('T-327: explicit Windows/POSIX paths with spaces inside prose, without ghost tail matches', () => {
    const winVideo = 'C:\\Users\\dev\\Desktop\\Архив — Демонстрация 5.4.mp4';
    const winChart = 'C:\\Users\\dev\\Desktop\\график 1.png';
    const winDisk = new Map<string, number>([
      [winVideo.toLowerCase(), 500],
      [winChart.toLowerCase(), 200],
    ]);
    const winText = `В папке C:\\old\\dir пусто, а новые: ${winVideo} (15 МБ) и ${winChart}.`;
    expect(findFiles(winText, 'C:\\proj', { platform: 'win32', size: (f) => winDisk.get(f.toLowerCase()) })).toEqual([
      { path: winVideo, name: 'Архив — Демонстрация 5.4.mp4', size: 500, kind: 'video' },
      { path: winChart, name: 'график 1.png', size: 200, kind: 'image' },
    ]);

    const posixDoc = '/Users/dev/My Docs/отчёт 1.pdf';
    const posixImg = '/Users/dev/My Docs/фото (2).png';
    const posixDisk = new Map<string, number>([
      [posixDoc, 100],
      [posixImg, 200],
    ]);
    const posixText = `Сначала смотрел /tmp/old, потом сохранил ${posixDoc} и "${posixImg}"`;
    expect(findFiles(posixText, '/proj', { platform: 'linux', size: (f) => posixDisk.get(f) })).toEqual([
      { path: posixDoc, name: 'отчёт 1.pdf', size: 100, kind: 'pdf' },
      { path: posixImg, name: 'фото (2).png', size: 200, kind: 'image' },
    ]);

    // Real disk: dir has BOTH `report.pdf` and `мои отчёты/итоговый report.pdf` — must not attach `report.pdf` as a ghost tail
    const nested = at('мои отчёты', 'итоговый report.pdf');
    expect(findFiles(nested, dir)).toEqual([{ path: nested, name: 'итоговый report.pdf', size: 4, kind: 'pdf' }]);
    expect(findFiles(`Первый раз \`${nested}\`\n\n${nested}`, dir)).toEqual([
      { path: nested, name: 'итоговый report.pdf', size: 4, kind: 'pdf' },
    ]);
  });

  it('T-327: ANY_KIND_RE, LOOKS_MAX, non-existent files and shares stay guarded for lines with spaces', () => {
    let asked = 0;
    const countSize = () => (asked++, undefined);
    // Unsupported extensions with spaces ask the disk nothing
    expect(findFiles('C:\\Users\\dev\\Desktop\\мои заметки.md\n/Users/dev/my code.ts', '', { platform: 'win32', size: countSize })).toEqual([]);
    expect(asked).toBe(0);

    // 100 non-existent paths with spaces stay within LOOKS_MAX (32)
    const manyLines = Array.from({ length: 100 }, (_, i) => `C:\\Users\\dev\\Desktop\\missing video ${i}.mp4`).join('\n');
    expect(findFiles(manyLines, 'C:\\proj', { platform: 'win32', size: countSize })).toEqual([]);
    expect(asked).toBeLessThanOrEqual(32);

    // Network share with spaces is never asked against the disk
    const shareAsked: string[] = [];
    expect(
      findFiles('\\\\server\\my share\\video 1.mp4\n//server/my share/video 2.mp4', '', {
        platform: 'win32',
        size: (f) => (shareAsked.push(f), 1),
      }),
    ).toEqual([]);
    expect(shareAsked).toEqual([]);
  });
});

describe('sentFiles: the files Claude sent with SendUserFile (T-221)', () => {
  let dir: string;
  let home: string;
  const at = (...p: string[]) => path.join(dir, ...p);

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-отправка-'));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-home-'));
    fs.mkdirSync(at('shots'));
    fs.writeFileSync(at('shots', 'окно тёмное.png'), 'png!');
    fs.writeFileSync(at('report.md'), '# итог');
    fs.writeFileSync(at('build.zip'), Buffer.alloc(300));
    fs.writeFileSync(path.join(home, 'clip.mp4'), 'mp4');
    fs.mkdirSync(at('folder.png'));
  });
  afterAll(() => {
    for (const d of [dir, home]) fs.rmSync(d, { recursive: true, force: true });
  });

  it('absolute, from the session folder, ~/ and file://: each on the disk, a kind by the extension, any other — file', () => {
    const files = sentFiles([at('shots', 'окно тёмное.png'), 'report.md', '~/clip.mp4', pathToFileURL(at('build.zip')).href], dir, { home });
    expect(files).toEqual([
      { path: at('shots', 'окно тёмное.png'), name: 'окно тёмное.png', size: 4, kind: 'image' },
      { path: at('report.md'), name: 'report.md', size: 10, kind: 'file' },
      { path: path.join(home, 'clip.mp4'), name: 'clip.mp4', size: 3, kind: 'video' },
      { path: at('build.zip'), name: 'build.zip', size: 300, kind: 'file' },
    ]);
  });

  it('gone, a folder, an address of the web, a share, twice, not a string — none; not a list — none', () => {
    expect(sentFiles([at('gone.png'), at('folder.png'), 'https://x.io/a.png', '\\\\srv\\a.png', 42, null, at('report.md'), at('report.md')], dir)).toEqual([
      { path: at('report.md'), name: 'report.md', size: 10, kind: 'file' },
    ]);
    expect(sentFiles('report.md', dir)).toEqual([]);
    expect(sentFiles(undefined, dir)).toEqual([]);
    expect(sentFiles(['report.md'], '')).toEqual([]); // a relative path with no folder to take it from
  });

  it(`Git Bash /c/… on win32, one file under two spellings once; at most ${CHAT_FILES_MAX}`, () => {
    const size = (f: string) => (/\.(png|md)$/i.test(f) ? 1 : undefined);
    expect(sentFiles(['/c/Users/dev/out.png', 'C:/Users/dev/OUT.PNG', 'notes.md'], 'C:\\proj', { platform: 'win32', size })).toEqual([
      { path: 'C:\\Users\\dev\\out.png', name: 'out.png', size: 1, kind: 'image' },
      { path: 'C:\\proj\\notes.md', name: 'notes.md', size: 1, kind: 'file' },
    ]);
    const many = Array.from({ length: 20 }, (_, i) => `/out/f${i}.md`);
    expect(sentFiles(many, '/proj', { platform: 'linux', size: () => 1 })).toHaveLength(CHAT_FILES_MAX);
  });
});

describe('the kinds and the answer of a file', () => {
  it('fileType by the extension, any case; sandbox for a page and svg only', () => {
    expect(fileType('a/B.JPEG')).toEqual({ kind: 'image', mime: 'image/jpeg' });
    expect(fileType('x.docx')?.kind).toBe('doc');
    expect(fileType('x.ts')).toBeUndefined();
    expect(fileType('noext')).toBeUndefined();
    expect([needsSandbox('a.html'), needsSandbox('a.HTM'), needsSandbox('a.svg'), needsSandbox('a.png'), needsSandbox('a.pdf')]).toEqual([true, true, true, false, false]);
  });

  it('askedRange: one range of bytes; open end, the last n bytes, past the end; several or malformed — the whole file', () => {
    expect(askedRange(undefined, 100)).toBeNull();
    expect(askedRange('bytes=0-', 100)).toEqual({ start: 0, end: 99 });
    expect(askedRange('bytes=10-19', 100)).toEqual({ start: 10, end: 19 });
    expect(askedRange('bytes=90-500', 100)).toEqual({ start: 90, end: 99 });
    expect(askedRange('bytes=-30', 100)).toEqual({ start: 70, end: 99 });
    expect(askedRange('bytes=-300', 100)).toEqual({ start: 0, end: 99 });
    expect(askedRange('bytes=100-', 100)).toBe('unsatisfiable');
    expect(askedRange('bytes=-0', 100)).toBe('unsatisfiable');
    expect(askedRange('bytes=0-', 0)).toBe('unsatisfiable');
    expect(askedRange('bytes=0-1,5-9', 100)).toBeNull();
    expect(askedRange('bytes=9-5', 100)).toBeNull();
    expect(askedRange('items=0-5', 100)).toBeNull();
    expect(askedRange('bytes=-', 100)).toBeNull();
  });

  it('contentDisposition: inline or a download; the name in ASCII for old clients and whole in UTF-8', () => {
    expect(contentDisposition('report.pdf', false)).toBe(`inline; filename="report.pdf"; filename*=UTF-8''report.pdf`);
    const d = contentDisposition('Итоги "Q1" (100%).xlsx', true);
    expect(d.startsWith('attachment; filename="')).toBe(true);
    expect(d).not.toMatch(/[^\x20-\x7e]/);
    const star = /filename\*=UTF-8''(.+)$/.exec(d)![1];
    expect(decodeURIComponent(star)).toBe('Итоги "Q1" (100%).xlsx');
  });

  it('servedType: a kind by the extension; a sent file of no kind — bytes to save; a named one of no kind — none', () => {
    expect(servedType({ path: 'C:\\a\\x.png', name: 'x.png', size: 1, kind: 'image' })).toEqual({ kind: 'image', mime: 'image/png' });
    expect(servedType({ path: '/a/notes.md', name: 'notes.md', size: 1, kind: 'file' })).toEqual({ kind: 'file', mime: 'application/octet-stream' });
    expect(servedType({ path: '/a/notes.md', name: 'notes.md', size: 1, kind: 'doc' })).toBeUndefined();
  });

  it('namedFile: a file a SendUserFile call of the conversation sent counts, as one a text names (T-221)', () => {
    const f = { path: '/out/report.md', name: 'report.md', size: 1, kind: 'file' as const };
    const items: ChatItem[] = [{ kind: 'tool', id: 'c1', at: '2026-11-13T10:00:00Z', name: 'SendUserFile', title: 'итог', status: 'ok', files: [f] }];
    expect(namedFile(items, '/out/report.md')).toBe(f);
    expect(namedFile(items, '/out/other.md')).toBeUndefined();
  });

  it('namedFile: only a path a text of the conversation carries, the newest first', () => {
    const f = { path: 'C:\\a\\x.png', name: 'x.png', size: 1, kind: 'image' as const };
    const items: ChatItem[] = [
      { kind: 'text', id: 't1', at: '2026-11-07T10:00:00Z', text: 'x.png', files: [f] },
      { kind: 'tool', id: 'c1', at: '2026-11-07T10:00:01Z', name: 'Read', title: 'C:\\a\\y.png', status: 'ok' },
    ];
    expect(namedFile(items, 'C:\\a\\x.png')).toBe(f);
    expect(namedFile(items, 'C:\\a\\y.png')).toBeUndefined();
    expect(namedFile(items, '')).toBeUndefined();
  });

  it('openInProgram: a % of a name is refused on Windows (cmd would expand it); QED_OPEN_DRY starts nothing', () => {
    expect(openInProgram('C:\\a\\100%.xlsx', { QED_OPEN_DRY: '1' }, 'win32')).toMatch(/знак %/);
    expect(openInProgram('C:\\a\\R&D (итог).xlsx', { QED_OPEN_DRY: '1' }, 'win32')).toBeNull();
    expect(openInProgram('/home/dev/100%.xlsx', { QED_OPEN_DRY: '1' }, 'linux')).toBeNull();
  });
});

describe('saveFileBytes (T-309): the board saves an edited file of the chat', () => {
  it('whole and in place by its ETag; a changed file, no If-Match, a file gone — refused, the bytes stay', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-save-'));
    try {
      const f = path.join(dir, 'a.txt');
      fs.writeFileSync(f, 'old');
      const etag = fileEtag(fs.statSync(f, { bigint: true }));
      expect(await saveFileBytes(f, Buffer.from('x'), undefined)).toMatchObject({ ok: false, status: 428 });
      // «any version» is no version: the board always sends the one it read
      expect(await saveFileBytes(f, Buffer.from('x'), '*')).toMatchObject({ ok: false, status: 428 });
      expect(await saveFileBytes(f, Buffer.from('x'), 'W/"nope"')).toMatchObject({ ok: false, status: 409, code: 'changed' });
      expect(fs.readFileSync(f, 'utf8')).toBe('old');
      const r = await saveFileBytes(f, Buffer.from('новое'), etag);
      expect(r).toEqual({ ok: true, etag: fileEtag(fs.statSync(f, { bigint: true })), size: Buffer.byteLength('новое') });
      expect(fs.readFileSync(f, 'utf8')).toBe('новое');
      expect(fs.readdirSync(dir)).toEqual(['a.txt']);
      expect(await saveFileBytes(path.join(dir, 'gone.txt'), Buffer.from('x'), 'W/"1-1"')).toMatchObject({ ok: false, status: 404, code: 'gone' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('two saves of one version at once (the PC and the phone): one is kept, the other gets 409 — none lost silently', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-save-'));
    try {
      const f = path.join(dir, 'a.txt');
      fs.writeFileSync(f, 'old');
      const etag = fileEtag(fs.statSync(f, { bigint: true }));
      const sent = ['с ПК', 'с телефона'];
      const got = await Promise.all(sent.map((t) => saveFileBytes(f, Buffer.from(t), etag)));
      // which one comes first is the disk's business (their paths are resolved in parallel): one is kept, one refused
      const won = got.findIndex((r) => r.ok);
      expect(won).toBeGreaterThanOrEqual(0);
      expect(got[1 - won]).toMatchObject({ ok: false, status: 409, code: 'changed' });
      expect(fs.readFileSync(f, 'utf8')).toBe(sent[won]);
      expect(fs.readdirSync(dir)).toEqual(['a.txt']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('keeps the rights of the file: a private one stays private, a script stays runnable', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-save-'));
    try {
      const env = path.join(dir, '.env');
      const sh = path.join(dir, 'run.sh');
      fs.writeFileSync(env, 'A=1');
      fs.chmodSync(env, 0o600);
      fs.writeFileSync(sh, 'echo 1');
      fs.chmodSync(sh, 0o755);
      expect(await saveFileBytes(env, Buffer.from('A=2'), fileEtag(fs.statSync(env, { bigint: true })))).toMatchObject({ ok: true });
      expect(await saveFileBytes(sh, Buffer.from('echo 2'), fileEtag(fs.statSync(sh, { bigint: true })))).toMatchObject({ ok: true });
      expect(fs.statSync(env).mode & 0o777).toBe(0o600);
      expect(fs.statSync(sh).mode & 0o777).toBe(0o755);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a file closed for writing — 409 busy, the bytes stay', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-save-'));
    const f = path.join(dir, 'ro.txt');
    try {
      fs.writeFileSync(f, 'old');
      fs.chmodSync(f, 0o444);
      const r = await saveFileBytes(f, Buffer.from('new'), fileEtag(fs.statSync(f, { bigint: true })));
      // root writes any file: then the save goes through, that is no failure of the check
      if (!r.ok) expect(r).toMatchObject({ status: 409, code: 'busy' });
      if (!r.ok) expect(fs.readFileSync(f, 'utf8')).toBe('old');
    } finally {
      fs.chmodSync(f, 0o644);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the file of a link is saved where it lies: the link stays a link', async (ctx) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-save-'));
    try {
      const target = path.join(dir, 'real.txt');
      const link = path.join(dir, 'link.txt');
      fs.writeFileSync(target, 'old');
      try {
        fs.symlinkSync(target, link, 'file');
      } catch {
        ctx.skip(); // Windows without the right to make links
      }
      const r = await saveFileBytes(link, Buffer.from('new'), fileEtag(fs.statSync(link, { bigint: true })));
      expect(r).toMatchObject({ ok: true });
      expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(target, 'utf8')).toBe('new');
      expect(fs.readdirSync(dir).sort()).toEqual(['link.txt', 'real.txt']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
