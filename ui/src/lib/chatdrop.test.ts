import { describe, expect, it } from 'vitest';
import { CHAT_IMAGES_MAX } from '@shared/api';
import {
  buildDropOverlayState,
  dropEffectForStatus,
  extractDroppedFiles,
  hasFileExtension,
  hasFilePayload,
  inspectDragTransfer,
  isBoardDragActive,
  isPointOutsideRect,
  nextDragDepth,
  partitionDroppedFiles,
  sameDropOverlayState,
  type DragItemLike,
} from './chatdrop';

const makeFile = (name: string, type: string, size = 128) => new File([new Uint8Array(size)], name, { type });

const fileItem = (type: string, file?: File | null, isDirectory = false): DragItemLike => ({
  kind: 'file',
  type,
  getAsFile: () => file ?? null,
  webkitGetAsEntry: () => ({ isDirectory }),
});

describe('hasFilePayload & board drag guards', () => {
  it('recognizes OS file drags and ignores plain text / link drags', () => {
    expect(hasFilePayload({ types: ['Files'] })).toBe(true);
    expect(hasFilePayload({ types: ['text/plain', 'Files'] })).toBe(true);
    expect(hasFilePayload({ types: ['text/plain', 'text/html'] })).toBe(false);
    expect(hasFilePayload({ types: ['text/uri-list'] })).toBe(false);
    expect(hasFilePayload({ types: [], items: [{ kind: 'file', type: 'image/png' }] })).toBe(true);
    expect(hasFilePayload({ types: [], items: [{ kind: 'string', type: 'text/plain' }] })).toBe(false);
    expect(hasFilePayload(null)).toBe(false);
  });

  it('detects active board card or session drags by body class', () => {
    const list = (classes: string[]) => ({ contains: (c: string) => classes.includes(c) });
    expect(isBoardDragActive(list([]))).toBe(false);
    expect(isBoardDragActive(list(['card-drag']))).toBe(true);
    expect(isBoardDragActive(list(['proj-drag']))).toBe(true);
    expect(isBoardDragActive(list(['other-class']))).toBe(false);
  });

  it('detects explicit file extensions while allowing extensionless names and dotfiles', () => {
    expect(hasFileExtension('report.pdf')).toBe(true);
    expect(hasFileExtension('photo.PNG')).toBe(true);
    expect(hasFileExtension('screenshot')).toBe(false);
    expect(hasFileExtension('.env')).toBe(false);
    expect(hasFileExtension('folder.name/screenshot')).toBe(false);
  });
});

describe('inspectDragTransfer', () => {
  it('treats hidden browser payloads (`Files` with empty items) as ready until drop', () => {
    expect(inspectDragTransfer({ types: ['Files'], items: [] })).toEqual({
      verdict: 'ready',
      total: 0,
      images: 0,
      ambiguous: 0,
      unsupported: 0,
    });
  });

  it('classifies single and multiple image items as ready', () => {
    const res = inspectDragTransfer({
      types: ['Files'],
      items: [fileItem('image/png'), fileItem('image/jpeg'), fileItem('image/webp')],
    });
    expect(res).toEqual({ verdict: 'ready', total: 3, images: 3, ambiguous: 0, unsupported: 0 });
  });

  it('classifies exclusively non-image items as invalid', () => {
    const res = inspectDragTransfer({
      types: ['Files'],
      items: [fileItem('application/pdf'), fileItem('text/plain')],
    });
    expect(res).toEqual({ verdict: 'invalid', total: 2, images: 0, ambiguous: 0, unsupported: 2 });
  });

  it('classifies mixed image and non-image items as partial', () => {
    const res = inspectDragTransfer({
      types: ['Files'],
      items: [fileItem('image/png'), fileItem('application/pdf'), fileItem('image/gif')],
    });
    expect(res).toEqual({ verdict: 'partial', total: 3, images: 2, ambiguous: 0, unsupported: 1 });
  });

  it('treats empty-MIME items without file names as ambiguous so HEIC/unknown images stay droppable', () => {
    const res = inspectDragTransfer({
      types: ['Files'],
      items: [fileItem('')],
    });
    expect(res).toEqual({ verdict: 'ready', total: 1, images: 0, ambiguous: 1, unsupported: 0 });
  });

  it('uses companion file names when MIME is empty', () => {
    const heic = makeFile('IMG_001.heic', '');
    const pdf = makeFile('spec.pdf', '');
    expect(inspectDragTransfer({ types: ['Files'], files: [heic] }).verdict).toBe('ready');
    expect(inspectDragTransfer({ types: ['Files'], files: [pdf] }).verdict).toBe('invalid');
    expect(inspectDragTransfer({ types: ['Files'], files: [heic, pdf] }).verdict).toBe('partial');
  });
});

describe('extractDroppedFiles & partitionDroppedFiles', () => {
  it('separates dropped directories from regular files via webkitGetAsEntry', () => {
    const png = makeFile('shot.png', 'image/png');
    const extracted = extractDroppedFiles({
      items: [fileItem('', null, true), fileItem('image/png', png, false)],
    });
    expect(extracted.files).toEqual([png]);
    expect(extracted.directoryCount).toBe(1);
  });

  it('falls back to dataTransfer.files when items are absent', () => {
    const png = makeFile('shot.png', 'image/png');
    const extracted = extractDroppedFiles({ files: [png] });
    expect(extracted.files).toEqual([png]);
    expect(extracted.directoryCount).toBe(0);
  });

  it('keeps images and extensionless files as candidates and explains rejected files in plain Russian', () => {
    const png = makeFile('shot.png', 'image/png');
    const heic = makeFile('IMG_2.HEIC', '');
    const noExt = makeFile('clipboard', '');
    const pdf = makeFile('invoice.pdf', 'application/pdf');
    const txt = makeFile('notes.txt', '');

    expect(partitionDroppedFiles([png, heic, noExt])).toEqual({
      candidates: [png, heic, noExt],
      rejected: [],
      directoryCount: 0,
      why: '',
    });

    const singleBad = partitionDroppedFiles([pdf]);
    expect(singleBad.candidates).toEqual([]);
    expect(singleBad.why).toContain('«invoice.pdf»');
    expect(singleBad.why).toContain('png, jpeg, gif и webp');

    const manyBad = partitionDroppedFiles([pdf, txt]);
    expect(manyBad.candidates).toEqual([]);
    expect(manyBad.why).toContain('(2)');

    const onlyDir = partitionDroppedFiles([], 1);
    expect(onlyDir.why).toContain('Папку не прикрепить');

    const mixed = partitionDroppedFiles([png, pdf, txt], 0);
    expect(mixed.candidates).toEqual([png]);
    expect(mixed.rejected).toEqual([pdf, txt]);
    expect(mixed.why).toBe('Пропущено 2 неподходящих файла — подходят png, jpeg, gif и webp');
  });
});

describe('buildDropOverlayState & dropEffectForStatus', () => {
  it('builds ready, multi-image, remaining-cap, partial, invalid, limit, blocked, and dropped states', () => {
    const readyOne = buildDropOverlayState({
      phase: 'over',
      inspection: { verdict: 'ready', total: 1, images: 1, ambiguous: 0, unsupported: 0 },
      canAccept: true,
      remaining: CHAT_IMAGES_MAX,
      overComposer: false,
    });
    expect(readyOne.status).toBe('ready');
    expect(readyOne.title).toBe('Отпусти, чтобы прикрепить фото');
    expect(dropEffectForStatus(readyOne.status)).toBe('copy');

    const readyMany = buildDropOverlayState({
      phase: 'over',
      inspection: { verdict: 'ready', total: 3, images: 3, ambiguous: 0, unsupported: 0 },
      canAccept: true,
      remaining: 5,
      overComposer: true,
    });
    expect(readyMany.title).toBe('Отпусти, чтобы прикрепить 3 фото');
    expect(readyMany.overComposer).toBe(true);

    const capped = buildDropOverlayState({
      phase: 'over',
      inspection: { verdict: 'ready', total: 5, images: 5, ambiguous: 0, unsupported: 0 },
      canAccept: true,
      remaining: 2,
      overComposer: false,
    });
    expect(capped.title).toBe('Прикрепятся первые 2 из 5 фото');

    const partial = buildDropOverlayState({
      phase: 'over',
      inspection: { verdict: 'partial', total: 3, images: 2, ambiguous: 0, unsupported: 1 },
      canAccept: true,
      remaining: CHAT_IMAGES_MAX,
      overComposer: false,
    });
    expect(partial.status).toBe('partial');
    expect(partial.title).toBe('Отпусти — прикрепятся 2 фото');
    expect(partial.subtitle).toBe('1 неподходящий файл пропустим');
    expect(dropEffectForStatus(partial.status)).toBe('copy');

    const invalid = buildDropOverlayState({
      phase: 'over',
      inspection: { verdict: 'invalid', total: 1, images: 0, ambiguous: 0, unsupported: 1 },
      canAccept: true,
      remaining: 0,
      overComposer: false,
    });
    expect(invalid.status).toBe('invalid');
    expect(invalid.title).toBe('Подходят только изображения');
    expect(dropEffectForStatus(invalid.status)).toBe('none');

    const limit = buildDropOverlayState({
      phase: 'over',
      inspection: { verdict: 'ready', total: 1, images: 1, ambiguous: 0, unsupported: 0 },
      canAccept: true,
      remaining: 0,
      overComposer: false,
    });
    expect(limit.status).toBe('limit');
    expect(limit.title).toBe(`В сообщении уже ${CHAT_IMAGES_MAX} фото`);
    expect(dropEffectForStatus(limit.status)).toBe('none');

    const blocked = buildDropOverlayState({
      phase: 'over',
      inspection: { verdict: 'ready', total: 1, images: 1, ambiguous: 0, unsupported: 0 },
      canAccept: false,
      blockedReason: 'Сначала ответь на вопрос',
      remaining: CHAT_IMAGES_MAX,
      overComposer: false,
    });
    expect(blocked.status).toBe('blocked');
    expect(blocked.subtitle).toBe('Сначала ответь на вопрос');
    expect(dropEffectForStatus(blocked.status)).toBe('none');

    const dropped = buildDropOverlayState({
      phase: 'dropped',
      inspection: { verdict: 'ready', total: 2, images: 2, ambiguous: 0, unsupported: 0 },
      canAccept: true,
      remaining: 6,
      overComposer: true,
      droppedCount: 2,
    });
    expect(dropped.phase).toBe('dropped');
    expect(dropped.title).toBe('Прикреплено 2 фото');
  });
});

describe('flicker-free depth tracking & rect checks', () => {
  it('never drops to 0 when crossing child elements and resets cleanly on exit', () => {
    let d = 0;
    d = nextDragDepth(d, 'enter'); // entered .chat
    expect(d).toBe(1);
    d = nextDragDepth(d, 'enter'); // entered child .ce
    expect(d).toBe(2);
    d = nextDragDepth(d, 'leave', true); // left .chat into child
    expect(d).toBe(1);
    d = nextDragDepth(d, 'leave', true); // unbalanced child transition stays >= 1
    expect(d).toBe(1);
    d = nextDragDepth(d, 'leave', false); // explicitly left to outside element
    expect(d).toBe(0);
  });

  it('resets when leaving the browser window (relatedTarget null and pointer outside rect)', () => {
    const rect = { left: 100, right: 800, top: 50, bottom: 700 };
    expect(isPointOutsideRect(400, 300, rect)).toBe(false);
    expect(isPointOutsideRect(0, 0, rect)).toBe(true);
    expect(isPointOutsideRect(99, 300, rect)).toBe(true);
    expect(isPointOutsideRect(400, 701, rect)).toBe(true);
    expect(nextDragDepth(2, 'leave', null, true)).toBe(0);
    expect(nextDragDepth(2, 'leave', null, false)).toBe(1);
    expect(nextDragDepth(1, 'leave', null, false)).toBe(0);
  });

  it('compares overlay states by value to prevent dragover re-render churn', () => {
    const a = buildDropOverlayState({
      phase: 'over',
      inspection: { verdict: 'ready', total: 2, images: 2, ambiguous: 0, unsupported: 0 },
      canAccept: true,
      remaining: 6,
      overComposer: false,
    });
    const b = { ...a };
    const c = { ...a, overComposer: true };
    expect(sameDropOverlayState(a, b)).toBe(true);
    expect(sameDropOverlayState(a, c)).toBe(false);
  });
});
