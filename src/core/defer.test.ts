import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { isDeferredTrusted } from '../shared/deferred-trust.js';
import { settingsPath } from '../shared/settings.js';
import fs from 'node:fs';
import { ValidationFailure } from '../cli.js';
import { startedByTimer, startedNow } from '../shared/schema.js';
import { readTask, taskPath, writeTask } from '../shared/store.js';
import { defer, deferLines } from './defer.js';
import { drop, pause, start, timerFact } from './fsm.js';
import { createTask, newOutput } from './new.js';
import { addTask, isolateHome, makeRepo, runCli } from './testkit.js';

/** Legacy offset, with a board zone independent of the test machine. */
const NOW = Date.parse('2026-11-09T22:45:00+03:00');
const AT = '2026-11-10T10:00:00+03:00';
const DUE = Date.parse(AT);

let restore: () => void;
beforeAll(() => {
  const home = isolateHome();
  const old = process.env.QED_HOME;
  process.env.QED_HOME = path.join(process.env.HOME!, '.qed');
  fs.mkdirSync(process.env.QED_HOME, { recursive: true });
  fs.writeFileSync(settingsPath(), JSON.stringify({ time_zone: 'Asia/Riyadh' }));
  restore = () => {
    if (old === undefined) delete process.env.QED_HOME;
    else process.env.QED_HOME = old;
    home();
  };
});
afterAll(() => restore());

const refusal = (fn: () => unknown): string[] => {
  try {
    fn();
  } catch (e) {
    if (e instanceof ValidationFailure) return e.lines;
    throw e;
  }
  throw new Error('expected ValidationFailure');
};
const refusalOf = async (p: Promise<unknown>): Promise<string[]> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof ValidationFailure) return e.lines;
    throw e;
  }
  throw new Error('expected ValidationFailure');
};

describe('a deferred task (T-202)', () => {
  it('qed new --at: the card keeps the time with the board’s UTC offset, the output says when it starts; an ordinary card has no field', async () => {
    const root = makeRepo({ git: false });
    const r = await createTask(root, 'Проверить обновления\nсравнить журнал с вчерашним', { at: 'завтра 10:00', nowMs: NOW, ai: false });
    expect(r.task.start_at).toBe(AT);
    expect(fs.readFileSync(taskPath(root, 'T-001'), 'utf8')).toContain(`\nstart_at: ${AT}\n`);
    expect(readTask(root, 'T-001').start_at).toBe(AT);
    expect(newOutput(r).lines.slice(0, 3)).toEqual([
      'создана T-001 «Проверить обновления»',
      'запуск по времени: 10.11.2026 в 10:00 Asia/Riyadh — доска запустит её сама, пока QED включён',
      'её сессия ничего не спросит: всё нужное для работы — в тексте задачи и критериях',
    ]);
    const plain = await createTask(root, 'Обычная', { ai: false });
    expect(plain.task.start_at).toBeUndefined();
    expect(fs.readFileSync(taskPath(root, 'T-002'), 'utf8')).not.toContain('start_at');
  });

  it('qed new --at: a time that has passed or does not read — a refusal before the card', async () => {
    const root = makeRepo({ git: false });
    const past = await refusalOf(createTask(root, 'Проверить', { at: 'сегодня 10:00', nowMs: NOW, ai: false }));
    expect(past).toHaveLength(1);
    expect(past[0]).toContain('время уже прошло: 09.11.2026 в 10:00 Asia/Riyadh');
    expect(past[0]).toMatch(/\(флаг --at\)$/);
    expect((await refusalOf(createTask(root, 'Проверить', { at: 'когда-нибудь', nowMs: NOW, ai: false })))[0]).toContain('нужны день и время');
    expect(fs.existsSync(taskPath(root, 'T-001'))).toBe(false);
  });

  it('changing the board zone keeps an old offset and confirmation intact, including fractions of a second', () => {
    const root = makeRepo({ git: false });
    addTask(root, 'Проверить');
    const exact = '2026-11-10T10:00:00.123+03:00';
    defer(root, 'T-001', { at: exact, nowMs: NOW });
    const settings = fs.readFileSync(settingsPath(), 'utf8');
    try {
      fs.writeFileSync(settingsPath(), JSON.stringify({ time_zone: 'Asia/Kathmandu' }));
      expect(readTask(root, 'T-001').start_at).toBe(exact);
      expect(isDeferredTrusted(root, 'T-001', Date.parse(exact))).toBe(true);
      expect(isDeferredTrusted(root, 'T-001', DUE)).toBe(false);
      const again = defer(root, 'T-001', { at: '2026-11-10T07:00:00.123Z', nowMs: NOW });
      expect(again.changed).toBe(false);
      expect(deferLines(again)[0]).toContain('12:45 Asia/Kathmandu');
      expect(defer(root, 'T-001', { at: 'завтра 10:00', nowMs: NOW }).task.start_at).toBe('2026-11-11T10:00:00+05:45');
    } finally {
      fs.writeFileSync(settingsPath(), settings);
    }
  });

  it('qed defer: sets, moves and takes away the time of a task in the queue', () => {
    const root = makeRepo({ git: false });
    addTask(root, 'Проверить');
    const set = defer(root, 'T-001', { at: 'завтра 10:00', nowMs: NOW });
    expect(set).toMatchObject({ changed: true, was: null });
    expect(set.task.start_at).toBe(AT);
    expect(deferLines(set)).toEqual([
      'T-001 «Проверить»: запуск по времени: 10.11.2026 в 10:00 Asia/Riyadh — доска запустит её сама, пока QED включён',
      'её сессия ничего не спросит: всё нужное для работы — в тексте задачи и критериях',
    ]);
    // the same time again writes nothing
    const before = fs.readFileSync(taskPath(root, 'T-001'), 'utf8');
    expect(defer(root, 'T-001', { at: '10.11.2026 10:00', nowMs: NOW }).changed).toBe(false);
    expect(fs.readFileSync(taskPath(root, 'T-001'), 'utf8')).toBe(before);
    const moved = defer(root, 'T-001', { at: 'послезавтра 9:00', nowMs: NOW });
    expect(moved.task.start_at).toBe('2026-11-11T09:00:00+03:00');
    expect(deferLines(moved)[0]).toBe('T-001 «Проверить»: запуск по времени: 11.11.2026 в 09:00 Asia/Riyadh — доска запустит её сама, пока QED включён (было 10.11.2026 в 10:00 Asia/Riyadh)');
    const off = defer(root, 'T-001', { off: true });
    expect(off.task.start_at).toBeUndefined();
    expect(fs.readFileSync(taskPath(root, 'T-001'), 'utf8')).not.toContain('start_at');
    expect(deferLines(off)).toEqual(['T-001 «Проверить»: запуск по времени убран (стоял 11.11.2026 в 09:00 Asia/Riyadh) — задача в очереди как обычная']);
    expect(deferLines(defer(root, 'T-001', { off: true }))).toEqual(['T-001 «Проверить»: по времени и так не запускается']);
  });

  it('qed defer: refusals — a task not in the queue, no time, both, a past time', () => {
    const root = makeRepo({ git: false });
    addTask(root, 'В работе');
    start(root, 'T-001');
    expect(refusal(() => defer(root, 'T-001', { at: 'завтра 10:00', nowMs: NOW }))[0]).toMatch(/^T-001 «В работе» .+ — время запуска ставится только задаче из очереди$/);
    addTask(root, 'В очереди');
    expect(refusal(() => defer(root, 'T-002', {}))[0]).toContain('не названо время запуска');
    expect(refusal(() => defer(root, 'T-002', { at: 'завтра 10:00', off: true }))).toEqual(['укажи одно: время запуска или --off']);
    expect(refusal(() => defer(root, 'T-002', { at: 'сегодня 10:00', nowMs: NOW }))[0]).toContain('время уже прошло');
    expect(readTask(root, 'T-002').start_at).toBeUndefined();
  });

  it('start --timer: the time goes off the card, the note tells its session nobody is there; open dependencies do not hold it', () => {
    const root = makeRepo({ git: false });
    addTask(root, 'База');
    addTask(root, 'По часам', { depends_on: ['T-001'] });
    defer(root, 'T-002', { at: 'завтра 10:00', nowMs: NOW });
    // not yet: the start by the clock is refused, the card waits on
    expect(refusal(() => start(root, 'T-002', { timer: true, nowMs: NOW }))).toEqual(['T-002 «По часам»: время запуска ещё не пришло — 10.11.2026 в 10:00 Asia/Riyadh']);
    expect(readTask(root, 'T-002')).toMatchObject({ status: 'backlog', start_at: AT });
    const r = start(root, 'T-002', { timer: true, nowMs: DUE + 10_000 });
    expect(r.task.status).toBe('doing');
    expect(r.task.start_at).toBeUndefined();
    expect(r.startAt).toBe(DUE);
    expect(r.forced.map((d) => d.id)).toEqual(['T-001']);
    const card = readTask(root, 'T-002');
    expect(fs.readFileSync(taskPath(root, 'T-002'), 'utf8')).not.toContain('start_at');
    expect(card.body).toMatch(
      /## Заметки\n\d\d\.\d\d\.\d{4} \d\d:\d\d — отложенная задача запущена по времени 10\.11\.2026 в 10:00 Asia\/Riyadh: на старте без вопросов; начата, хотя не закрыта: T-001 «База»\n$/,
    );
    expect(startedByTimer(card)).toBe(true);
    expect(startedNow(card)).toBe(false);
    // in work: it waits for no time any more — a second start by the clock is refused, nothing is written
    expect(refusal(() => start(root, 'T-002', { timer: true, nowMs: DUE + 20_000 }))).toEqual(['T-002 «По часам» не ждёт запуска по времени — она уже в работе']);
    expect(readTask(root, 'T-002').body).toBe(card.body);
    // back in the queue it is an ordinary task: nothing starts it again
    expect(pause(root, 'T-002').start_at).toBeUndefined();
    expect(refusal(() => start(root, 'T-002', { timer: true, nowMs: DUE + 30_000 }))).toEqual(['T-002 «По часам» не ждёт запуска по времени']);
  });

  it('start --timer after the time (the server was off): the note says by how much it is late', () => {
    expect(timerFact(DUE, DUE + 60_000)).toBe('отложенная задача запущена по времени 10.11.2026 в 10:00 Asia/Riyadh');
    expect(timerFact(DUE, DUE + 130 * 60_000)).toBe('отложенная задача запущена по времени 10.11.2026 в 10:00 Asia/Riyadh (с опозданием на 2 ч 10 мин)');
    const root = makeRepo({ git: false });
    addTask(root, 'Поздно');
    defer(root, 'T-001', { at: 'завтра 10:00', nowMs: NOW });
    const r = start(root, 'T-001', { timer: true, nowMs: DUE + 26 * 3_600_000 });
    expect(r.task.body).toContain('отложенная задача запущена по времени 10.11.2026 в 10:00 Asia/Riyadh (с опозданием на 1 д 2 ч): на старте без вопросов');
  });

  it('a start by hand and a drop take the time off the card: it never starts by a time long past', () => {
    const root = makeRepo({ git: false });
    addTask(root, 'Руками');
    defer(root, 'T-001', { at: 'завтра 10:00', nowMs: NOW });
    const r = start(root, 'T-001', { nowMs: NOW });
    expect(r.task.start_at).toBeUndefined();
    expect(r.task.body).toMatch(/\d\d:\d\d — начата вручную — запуск по времени \(10\.11\.2026 в 10:00 Asia\/Riyadh\) снят\n$/);
    expect(startedByTimer(r.task)).toBe(false);

    addTask(root, 'Отменят');
    defer(root, 'T-002', { at: 'завтра 10:00', nowMs: NOW });
    expect(drop(root, 'T-002', 'не нужна').start_at).toBeUndefined();
    expect(fs.readFileSync(taskPath(root, 'T-002'), 'utf8')).not.toContain('start_at');
  });

  it('a time in the card that does not read leaves an ordinary task; one with another offset retains its own offset', () => {
    const root = makeRepo({ git: false });
    const t = addTask(root, 'Карточка');
    const file = taskPath(root, t.id);
    const text = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, text.replace('\nparent:', '\nstart_at: завтра утром\nparent:'), 'utf8');
    expect(readTask(root, t.id).start_at).toBeUndefined();
    fs.writeFileSync(file, text.replace('\nparent:', '\nstart_at: 2026-11-10T07:00:00Z\nparent:'), 'utf8');
    expect(readTask(root, t.id).start_at).toBe('2026-11-10T07:00:00Z');
    // rewritten by any command, the field stays where it was read
    expect(writeTask(root, readTask(root, t.id)).start_at).toBe('2026-11-10T07:00:00Z');
  });

  it('CLI: qed new --at, qed defer and qed start --timer in the process, one fact per line', async () => {
    const root = makeRepo({ git: false });
    const made = await runCli(['--repo', root, 'new', '--no-ai', '--at', 'через 2 часа', 'Проверить обновления']);
    expect(made.error).toBeNull();
    const lines = made.stdout.trim().split('\n');
    expect(lines[0]).toBe('создана T-001 «Проверить обновления»');
    expect(lines[1]).toMatch(/^запуск по времени: \d\d\.\d\d\.\d{4} в \d\d:\d\d Asia\/Riyadh — доска запустит её сама, пока QED включён$/);
    expect(readTask(root, 'T-001').start_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:00\+03:00$/);

    const bad = await runCli(['--repo', root, 'new', '--no-ai', '--at', 'вчера', 'Ещё одна']);
    expect(bad.error).toBeInstanceOf(ValidationFailure);
    expect(fs.existsSync(taskPath(root, 'T-002'))).toBe(false);

    const off = await runCli(['--repo', root, 'defer', 'T-001', '--off']);
    expect(off.error).toBeNull();
    expect(off.stdout).toMatch(/^T-001 «Проверить обновления»: запуск по времени убран \(стоял .+ Asia\/Riyadh\) — задача в очереди как обычная\n$/);
    const json = await runCli(['--repo', root, 'defer', 'T-001', 'через 3 дня', '--json']);
    expect(json.error).toBeNull();
    expect(JSON.parse(json.stdout).start_at).toMatch(/\+03:00$/);

    // the start by the clock before the time: a refusal, exit 1
    const early = await runCli(['--repo', root, 'start', 'T-001', '--timer']);
    expect(early.error).toBeInstanceOf(ValidationFailure);
    expect(readTask(root, 'T-001').status).toBe('backlog');
  });
});
