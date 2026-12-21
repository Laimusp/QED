/**
 * Why a PDF did not open, in a person's words (T-309): the card «Не открылось: …» of the viewer shows it. pdf.js rejects
 * with its own exceptions (the worker's ones come over by `name`, see `wrapReason` of pdf.js), the network with a
 * `TypeError` of `fetch`. No DOM here.
 */

interface FailLike {
  name?: unknown;
  message?: unknown;
  status?: unknown;
}

/** The words for «Не открылось: …»; null — no failure to show (the loading was stopped: the stage is going away). */
export function pdfFailWords(e: unknown): string | null {
  const f: FailLike = typeof e === 'object' && e !== null ? (e as FailLike) : { message: String(e) };
  const name = typeof f.name === 'string' ? f.name : '';
  const msg = typeof f.message === 'string' ? f.message : '';
  if (name === 'AbortException' || /Loading aborted|Worker was destroyed|worker is being destroyed/i.test(msg)) return null;
  if (name === 'PasswordException') return 'файл защищён паролем';
  if (/file is empty|size is zero/i.test(msg)) return 'файл пустой';
  if (name === 'InvalidPDFException' || /Invalid PDF|No PDF header|startxref/i.test(msg)) return 'файл повреждён или это не PDF';
  if (name === 'ResponseException' || name === 'MissingPDFException' || name === 'UnexpectedResponseException') {
    const status = typeof f.status === 'number' ? f.status : 0;
    if (status === 404 || name === 'MissingPDFException') return 'файла уже нет на диске';
    if (status === 401 || status === 403) return 'нет доступа к файлу — обнови доску';
    if (status === 416) return 'файл изменился, пока открывался — открой его ещё раз';
    if (status > 0) return `сервер ответил ${status}`;
    return 'нет связи с доской';
  }
  // a chunk of pdf.js that did not come (an update of the board renamed it, or the network): before the network's words
  if (/dynamically imported module|Importing a module script failed|Loading chunk/i.test(msg)) return 'просмотр PDF не загрузился — обнови доску';
  if (/Failed to fetch|Load failed|NetworkError|network error|ERR_NETWORK|ERR_INTERNET/i.test(msg)) return 'нет связи с доской';
  if (/fake worker|GlobalWorkerOptions|Worker/.test(msg)) return 'просмотр PDF не запустился в этом браузере — скачай файл';
  const short = msg.replace(/\s+/g, ' ').trim().slice(0, 120);
  return short ? `PDF не открылся: ${short}` : 'PDF не открылся';
}
