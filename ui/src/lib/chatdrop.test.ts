import { describe, expect, it } from 'vitest';
import { CHAT_ATTACHMENTS_MAX } from '@shared/api';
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

describe('inspectDragTransfer (T-405)', () => {
  it('treats hidden browser payloads (`Files` with empty items) as ready until drop', () => {
    expect(inspectDragTransfer({ types: ['Files'], items: [] })).toEqual({
      verdict: 'ready',
      total: 0,
      images: 0,
      files: 0,
      ambiguous: 0,
      unsupported: 0,
    });
  });

  it('classifies raster images, non-image files, SVG, and mixed payloads as ready', () => {
    expect(
      inspectDragTransfer({
        types: ['Files'],
        items: [fileItem('image/png'), fileItem('image/jpeg'), fileItem('image/webp')],
      }),
    ).toEqual({ verdict: 'ready', total: 3, images: 3, files: 0, ambiguous: 0, unsupported: 0 });

    expect(
      inspectDragTransfer({
        types: ['Files'],
        items: [fileItem('application/pdf'), fileItem('text/html'), fileItem('image/svg+xml')],
      }),
    ).toEqual({ verdict: 'ready', total: 3, images: 0, files: 3, ambiguous: 0, unsupported: 0 });

    expect(
      inspectDragTransfer({
        types: ['Files'],
        items: [fileItem('image/png'), fileItem('application/pdf'), fileItem('image/gif')],
      }),
    ).toEqual({ verdict: 'ready', total: 3, images: 2, files: 1, ambiguous: 0, unsupported: 0 });
  });

  it('uses companion file names when MIME is empty and keeps extensionless files ambiguous', () => {
    const heic = makeFile('IMG_001.heic', '');
    const pdf = makeFile('spec.pdf', '');
    const svg = makeFile('logo.svg', '');
    expect(inspectDragTransfer({ types: ['Files'], items: [fileItem('')] })).toEqual({
      verdict: 'ready',
      total: 1,
      images: 0,
      files: 0,
      ambiguous: 1,
      unsupported: 0,
    });
    expect(inspectDragTransfer({ types: ['Files'], files: [heic] })).toMatchObject({ verdict: 'ready', images: 1, files: 0 });
    expect(inspectDragTransfer({ types: ['Files'], files: [pdf, svg] })).toMatchObject({ verdict: 'ready', images: 0, files: 2 });
    expect(inspectDragTransfer({ types: ['Files'], files: [heic, pdf] })).toMatchObject({ verdict: 'ready', images: 1, files: 1 });
  });
});

describe('extractDroppedFiles & partitionDroppedFiles (T-405)', () => {
  it('separates dropped directories from regular files via webkitGetAsEntry', () => {
    const html = makeFile('index.html', 'text/html');
    const extracted = extractDroppedFiles({
      items: [fileItem('', null, true), fileItem('text/html', html, false)],
    });
    expect(extracted.files).toEqual([html]);
    expect(extracted.directoryCount).toBe(1);
  });

  it('falls back to dataTransfer.files when items are absent', () => {
    const png = makeFile('shot.png', 'image/png');
    const extracted = extractDroppedFiles({ files: [png] });
    expect(extracted.files).toEqual([png]);
    expect(extracted.directoryCount).toBe(0);
  });

  it('accepts all regular files (images, PDF, HTML, TXT, archives) and refuses only directories', () => {
    const png = makeFile('shot.png', 'image/png');
    const pdf = makeFile('invoice.pdf', 'application/pdf');
    const html = makeFile('index.html', 'text/html');
    const txt = makeFile('notes.txt', '');

    expect(partitionDroppedFiles([png, pdf, html, txt])).toEqual({
      candidates: [png, pdf, html, txt],
      rejected: [],
      directoryCount: 0,
      why: '',
    });

    const onlyDir = partitionDroppedFiles([], 1);
    expect(onlyDir.candidates).toEqual([]);
    expect(onlyDir.why).toContain('Папку не прикрепить');

    const mixedWithDir = partitionDroppedFiles([pdf, html], 2);
    expect(mixedWithDir.candidates).toEqual([pdf, html]);
    expect(mixedWithDir.why).toContain('2 папки');
  });
});

describe('buildDropOverlayState & dropEffectForStatus (T-405)', () => {
  it('builds image, file, mixed, remaining-cap, limit, blocked, and dropped states', () => {
    const readyPhoto = buildDropOverlayState({
      phase: 'over',
      inspection: { verdict: 'ready', total: 1, images: 1, files: 0, ambiguous: 0, unsupported: 0 },
      canAccept: true,
      remaining: CHAT_ATTACHMENTS_MAX,
      overComposer: false,
    });
    expect(readyPhoto.status).toBe('ready');
    expect(readyPhoto.title).toBe('Отпусти, чтобы прикрепить фото');
    expect(dropEffectForStatus(readyPhoto.status)).toBe('copy');

    const readyFile = buildDropOverlayState({
      phase: 'over',
      inspection: { verdict: 'ready', total: 1, images: 0, files: 1, ambiguous: 0, unsupported: 0 },
      canAccept: true,
      remaining: CHAT_ATTACHMENTS_MAX,
      overComposer: false,
    });
    expect(readyFile.title).toBe('Отпусти, чтобы прикрепить файл');

    const readyFiles = buildDropOverlayState({
      phase: 'over',
      inspection: { verdict: 'ready', total: 3, images: 0, files: 3, ambiguous: 0, unsupported: 0 },
      canAccept: true,
      remaining: 5,
      overComposer: true,
    });
    expect(readyFiles.title).toBe('Отпусти, чтобы прикрепить 3 файла');
    expect(readyFiles.overComposer).toBe(true);

    const readyMixed = buildDropOverlayState({
      phase: 'over',
      inspection: { verdict: 'ready', total: 3, images: 2, files: 1, ambiguous: 0, unsupported: 0 },
      canAccept: true,
      remaining: CHAT_ATTACHMENTS_MAX,
      overComposer: false,
    });
    expect(readyMixed.title).toBe('Отпусти, чтобы прикрепить 3 вложения');

    const capped = buildDropOverlayState({
      phase: 'over',
      inspection: { verdict: 'ready', total: 5, images: 2, files: 3, ambiguous: 0, unsupported: 0 },
      canAccept: true,
      remaining: 2,
      overComposer: false,
    });
    expect(capped.title).toBe('Прикрепятся первые 2 из 5 вложений');

    const limit = buildDropOverlayState({
      phase: 'over',
      inspection: { verdict: 'ready', total: 1, images: 0, files: 1, ambiguous: 0, unsupported: 0 },
      canAccept: true,
      remaining: 0,
      overComposer: false,
    });
    expect(limit.status).toBe('limit');
    expect(limit.title).toBe(`В сообщении уже ${CHAT_ATTACHMENTS_MAX} вложений`);
    expect(dropEffectForStatus(limit.status)).toBe('none');

    const blocked = buildDropOverlayState({
      phase: 'over',
      inspection: { verdict: 'ready', total: 1, images: 0, files: 1, ambiguous: 0, unsupported: 0 },
      canAccept: false,
      blockedReason: 'Сначала ответь на вопрос',
      remaining: CHAT_ATTACHMENTS_MAX,
      overComposer: false,
    });
    expect(blocked.status).toBe('blocked');
    expect(blocked.subtitle).toBe('Сначала ответь на вопрос');
    expect(dropEffectForStatus(blocked.status)).toBe('none');

    const droppedFiles = buildDropOverlayState({
      phase: 'dropped',
      inspection: { verdict: 'ready', total: 2, images: 0, files: 2, ambiguous: 0, unsupported: 0 },
      canAccept: true,
      remaining: 6,
      overComposer: true,
      droppedCount: 2,
    });
    expect(droppedFiles.phase).toBe('dropped');
    expect(droppedFiles.title).toBe('Прикреплено 2 файла');

    const droppedMixed = buildDropOverlayState({
      phase: 'dropped',
      inspection: { verdict: 'ready', total: 3, images: 1, files: 2, ambiguous: 0, unsupported: 0 },
      canAccept: true,
      remaining: 5,
      overComposer: true,
      droppedCount: 3,
    });
    expect(droppedMixed.title).toBe('Прикреплено 3 вложения');
  });
});

describe('flicker-free depth tracking & rect checks', () => {
  it('never drops to 0 when crossing child elements and resets cleanly on exit', () => {
    let d = 0;
    d = nextDragDepth(d, 'enter');
    expect(d).toBe(1);
    d = nextDragDepth(d, 'enter');
    expect(d).toBe(2);
    d = nextDragDepth(d, 'leave', true);
    expect(d).toBe(1);
    d = nextDragDepth(d, 'leave', true);
    expect(d).toBe(1);
    d = nextDragDepth(d, 'leave', false);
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
      inspection: { verdict: 'ready', total: 2, images: 1, files: 1, ambiguous: 0, unsupported: 0 },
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
