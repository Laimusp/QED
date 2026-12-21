import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppState, CreateTaskResponse, QedConfig, Task } from '@shared/api';
import { CHAT_IMAGES_BYTES_MAX, CHAT_IMAGES_MAX, taskImageUrl } from '@shared/api';

vi.mock('./terminals', () => ({ terminals: {} }));
vi.mock('./api', () => {
  class ApiError extends Error {
    constructor(
      public readonly status: number,
      message: string,
      public readonly lines: string[] = [],
      public readonly body: unknown = null,
    ) {
      super(message);
    }
  }
  return { ApiError, rest: { createTask: vi.fn() } };
});

import { createTask } from './actions';
import { rest } from './api';
import { fitShots, type Shot } from './components/Shots';
import { applyServer, applyState, getState, resetStore } from './store';

const file = (type: string, size: number, name = 'a') => new File([new Uint8Array(size)], name, { type });
let seq = 0;
const make = (f: File): Shot => ({ id: `s${++seq}`, file: f, url: `blob:${seq}` });

describe('T-094: pictures pasted into a field', () => {
  it('what fits goes in, in order; the server\'s limits are said in the words of a task or of a message', () => {
    const png = file('image/png', 10);
    let r = fitShots([], [png, file('image/bmp', 10), file('image/jpeg', 10)], 'task', make);
    expect(r.next.map((s) => s.file.type)).toEqual(['image/png', 'image/jpeg']);
    expect(r.why).toBe('Картинку bmp не вставить — подходят png, jpeg, gif и webp');
    // the count: the ninth does not go in
    r = fitShots([], Array.from({ length: CHAT_IMAGES_MAX + 1 }, () => png), 'task', make);
    expect(r.next).toHaveLength(CHAT_IMAGES_MAX);
    expect(r.why).toBe(`К одной задаче — до ${CHAT_IMAGES_MAX} картинок`);
    expect(fitShots(r.next, [png], 'message', make).why).toBe(`В одном сообщении — до ${CHAT_IMAGES_MAX} картинок`);
    // the bytes together, with the ones already there
    const half = file('image/webp', CHAT_IMAGES_BYTES_MAX / 2 + 1);
    const one = fitShots([], [half], 'task', make);
    expect(one.why).toBe('');
    const two = fitShots(one.next, [half], 'task', make);
    expect(two.next).toHaveLength(1);
    expect(two.why).toBe('Картинки одной задачи — до 20 МБ вместе');
  });
});

const task = (id: string, title: string): Task => ({
  id,
  title,
  status: 'backlog',
  created: '2026-10-26T10:00:00+03:00',
  updated: '2026-10-26T10:00:00+03:00',
  parent: null,
  depends_on: [],
  related: [],
  tags: [],
  files: [],
  decisions: [],
  sessions: [],
  linked: false,
  merge: 'none',
  body: `## Задача\n${title}\n`,
  path: '',
});
const app = (extra: Partial<AppState> = {}): AppState => ({
  repo: { root: 'C:\\repo', name: 'repo', branch: 'main', config: {} as QedConfig },
  tasks: [],
  records: [],
  sessions: [],
  graph: { nodes: [], edges: [] },
  recent: [],
  linking: [],
  away: [],
  ...extra,
});
const created = vi.mocked(rest.createTask);
const toasts = () => getState().toasts.map((t) => `${t.level}: ${t.message}`);

describe('T-094: the pictures of a task on the board', () => {
  beforeEach(() => {
    resetStore();
    created.mockReset();
  });

  it('the state, the WS message and the answer to «create» keep them by task; [] takes them away; an older server sends none', () => {
    applyState(app({ images: [{ task: 'T-001', files: ['1.png', '2.jpg'] }, { task: 'T-002', files: [] }] }));
    expect([...getState().images]).toEqual([['T-001', ['1.png', '2.jpg']]]);
    applyServer({ type: 'task-images', task: 'T-003', files: ['1.webp'] });
    expect(getState().images.get('T-003')).toEqual(['1.webp']);
    applyServer({ type: 'task-images', task: 'T-003', files: [] });
    expect(getState().images.has('T-003')).toBe(false);
    applyState(app());
    expect(getState().images.size).toBe(0);
    expect(taskImageUrl('T-001', '1.png')).toBe('/api/tasks/T-001/images/1.png');
  });

  it('«create» sends the pictures; the card made without them says why, and the task stays', async () => {
    created.mockResolvedValueOnce({ task: task('T-005', 'Кнопка уехала'), images: ['1.png'] } satisfies CreateTaskResponse);
    expect(await createTask('Кнопка уехала', undefined, ['iVBORw0KGgo='])).toBe('T-005');
    expect(created).toHaveBeenLastCalledWith('Кнопка уехала', undefined, ['iVBORw0KGgo=']);
    expect(getState().images.get('T-005')).toEqual(['1.png']);
    expect(toasts()).toEqual([]);

    created.mockResolvedValueOnce({ task: task('T-006', 'Без места на диске'), images: [], images_error: 'картинки не сохранились: ENOSPC' } satisfies CreateTaskResponse);
    expect(await createTask('Без места на диске', undefined, ['iVBORw0KGgo='])).toBe('T-006');
    expect(getState().tasks.map((t) => t.id)).toContain('T-006');
    expect(getState().images.has('T-006')).toBe(false);
    expect(toasts()).toEqual(['warn: T-006 «Без места на диске»: картинки не сохранились: ENOSPC']);
  });
});
