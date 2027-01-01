import type { FileFormat } from '../fileview';

export type ViewerKey = Pick<KeyboardEvent, 'code' | 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'isComposing' | 'defaultPrevented'>;

/** Plain arrows belong to content, including a player with focus still on the dialog. */
export function viewerKey(format: FileFormat, e: ViewerKey): -1 | 1 | 'help' | null {
  if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return null;
  if ((e.code === 'Slash' && e.shiftKey) || e.key === '?') return 'help';
  if (e.shiftKey || format === 'image') {
    if (e.code === 'ArrowLeft') return -1;
    if (e.code === 'ArrowRight') return 1;
  }
  if (!e.shiftKey && (format === 'video' || format === 'audio')) {
    if (e.code === 'BracketLeft') return -1;
    if (e.code === 'BracketRight') return 1;
  }
  return null;
}

export function shortcuts(format: FileFormat, many: boolean): [string, string][] {
  const hints: [string, string][] = [];
  const media = format === 'video' || format === 'audio';
  if (many) hints.push([format === 'image' ? '← →  ·  Shift + ← →' : media ? 'Shift + ← →  ·  [ ]' : 'Shift + ← →', 'Соседний файл']);
  if (media) {
    hints.push(
      ['Пробел / K', 'Пуск и пауза'],
      ['← →  ·  J L', 'Перемотка на 5 и 10 с'],
      ['↑ ↓  ·  M', 'Громкость и звук'],
      ['0 … 9', 'Перейти к 0–90 %'],
      ['Shift + , / .', 'Скорость'],
    );
    if (format === 'video') hints.push([', / .', 'По кадру на паузе'], ['F  ·  P', 'Весь экран и мини-окно']);
  } else {
    if (format === 'image')
      hints.push(['1  ·  0', 'Исходный размер и вписать'], ['R  ·  Shift + R', 'Повернуть вправо и влево'], ['Ctrl / ⌘ + C', 'Копировать картинку']);
    if (format === 'html') hints.push(['Ctrl / ⌘ + R', 'Обновить страницу']);
    hints.push(['Ctrl / ⌘ + − / +', 'Масштаб'], ['Ctrl / ⌘ + 0', 'Сбросить масштаб']);
  }
  hints.push(['Esc', 'Закрыть верхнее окно']);
  return hints;
}
