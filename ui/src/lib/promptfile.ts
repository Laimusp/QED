/**
 * A file of instructions dropped into a profile's form (T-145) or picked by its «Выбрать файл…» (T-147):
 * ui/design/settings.md §«Модели со своими инструкциями». Its text exactly as written — every character, the invisible
 * ones too — or why it is not taken. The clipboard of some programs drops rare characters on the way; a file read by its
 * bytes keeps them. Both ways read alike; only the advice of a refusal names the way the person took the file
 * («перетащи» / «выбери»).
 *
 * Read: a byte-order mark names the encoding (UTF-8, UTF-16 LE/BE) and is not part of the text; without one the file
 * must be valid UTF-8. A file of another encoding (Windows-1251, …) is refused rather than guessed — a wrong guess
 * changes the very characters the person drops the file to keep. A NUL byte means not text (an image, a document).
 * Line ends stay as they are here; the server keeps them as `\n` (`parseProfileSave`).
 */
import { PROFILE_PROMPT_MAX } from '@shared/api';

export type PromptFileRead = { ok: true; text: string } | { ok: false; why: string };

/** How the file came: dropped on the form or picked in the system's file dialog (a phone has no drop). */
export type PromptFileWay = 'drop' | 'pick';

/** The verb of a refusal's advice: what to do with the next file. */
const AGAIN: Record<PromptFileWay, string> = { drop: 'перетащи', pick: 'выбери' };

/** The most bytes a file within `PROFILE_PROMPT_MAX` characters can take (3 bytes a UTF-8 unit, and a mark); a bigger one is not read. */
export const PROMPT_FILE_BYTES_MAX = PROFILE_PROMPT_MAX * 3 + 3;

/** The encoding a byte-order mark names, or null — none. UTF-32 marks are not told apart: their text fails as NUL. */
function markOf(b: Uint8Array): 'utf-8' | 'utf-16le' | 'utf-16be' | null {
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return 'utf-8';
  if (b[0] === 0xff && b[1] === 0xfe) return 'utf-16le';
  if (b[0] === 0xfe && b[1] === 0xff) return 'utf-16be';
  return null;
}

/** The bytes of a dropped or picked file (`name` — for the words) → its text, or why not. */
export function decodePromptFile(name: string, bytes: Uint8Array, way: PromptFileWay = 'drop'): PromptFileRead {
  const shown = `Файл «${name}»`;
  const again = AGAIN[way];
  if (!bytes.length) return { ok: false, why: `${shown} пустой → ${again} файл с инструкциями.` };
  if (bytes.length > PROMPT_FILE_BYTES_MAX) return { ok: false, why: tooLong(shown) };
  const mark = markOf(bytes);
  const notText = { ok: false as const, why: `${shown} — не текст → ${again} текстовый файл (.md, .txt).` };
  if (!mark && bytes.includes(0)) return notText;
  let text: string;
  try {
    // fatal: a broken sequence is refused, not turned into «�»; the decoder drops the mark itself (ignoreBOM false)
    text = new TextDecoder(mark ?? 'utf-8', { fatal: true }).decode(bytes);
  } catch {
    return {
      ok: false,
      why: mark && mark !== 'utf-8'
        ? `${shown}: в нём битые знаки → сохрани его заново в UTF-8 и ${again} снова.`
        : `${shown} не в кодировке UTF-8 — особые знаки из него не прочитать точно → сохрани его в UTF-8 и ${again} снова.`,
    };
  }
  if (text.includes('\u0000')) return notText;
  if (!text.length) return { ok: false, why: `${shown} пустой → ${again} файл с инструкциями.` };
  if (text.length > PROFILE_PROMPT_MAX) return { ok: false, why: tooLong(shown) };
  return { ok: true, text };
}

function tooLong(shown: string): string {
  return `${shown}: инструкции длиннее ${PROFILE_PROMPT_MAX.toLocaleString('ru-RU')} знаков → сократи их.`;
}

/**
 * The files of a drop or a pick → the text of the one file, or why not. A folder or a file another program holds cannot
 * be read: `arrayBuffer` fails on it (a picked file — also one removed or changed since the dialog).
 */
export async function readPromptFile(files: ArrayLike<File>, way: PromptFileWay = 'drop'): Promise<PromptFileRead> {
  if (files.length !== 1) {
    const verb = AGAIN[way];
    return { ok: false, why: `${verb[0]!.toUpperCase()}${verb.slice(1)} один файл с инструкциями — сейчас их ${files.length}.` };
  }
  const file = files[0]!;
  if (file.size > PROMPT_FILE_BYTES_MAX) return { ok: false, why: tooLong(`Файл «${file.name}»`) };
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch {
    return {
      ok: false,
      why: way === 'drop'
        ? `«${file.name}» не прочитать: это папка или файл занят другой программой → перетащи сам файл.`
        : `«${file.name}» не прочитать: файл занят другой программой или изменился после выбора → выбери его снова.`,
    };
  }
  return decodePromptFile(file.name, bytes, way);
}

/** A drag that carries files (from the explorer), not a text selection: only such a drag the form takes. */
export function carriesFiles(types: ArrayLike<string>): boolean {
  return Array.from(types).includes('Files');
}
