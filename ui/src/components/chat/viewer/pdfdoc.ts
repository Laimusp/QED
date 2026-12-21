/**
 * pdf.js for the PDF stage (T-309). Its legacy build: the modern one needs Safari 17+, the legacy one runs on Safari
 * 16.4+ (an iPhone that stays on iOS 16). Everything here is in the stage's own chunk, never in the board's bundle.
 *
 * - The worker (`pdf.worker.min.mjs`) is a file of the build (`?url`): pdf.js starts it as a module worker.
 * - The files pdf.js fetches only when a document needs them — CMaps (CJK text whose font carries no table of its
 *   own), the standard fonts (Symbol, ZapfDingbats, the fields of a form) and the image decoders in WebAssembly (JBIG2
 *   of a scan, JPEG 2000) — are files of the build too. Their names there carry a hash while pdf.js asks for the plain
 *   ones, so pdf.js gets them through `BuildFiles` by name (`useWorkerFetch: false`: the page fetches, the worker asks).
 *   Text with a font that is not in the file (Helvetica, Arial, Times — the Cyrillic of most of them) is drawn with the
 *   device's own font (`useSystemFonts`, pdf.js's default in a browser).
 * - Loading: `Range` requests (the server answers 206) of 256 КБ and nothing more than the pages shown need
 *   (`disableAutoFetch` with `disableStream` — pdf.js streams the whole file otherwise, see its `disableAutoFetch` note);
 *   a file under 512 КБ comes in one request.
 */
import { GlobalWorkerOptions, VerbosityLevel, getDocument, type PDFDocumentLoadingTask } from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';

GlobalWorkerOptions.workerSrc = workerUrl;

/** A request for a part of the file: 256 КБ (a page of a scan in one or two; few round trips over a phone's network). */
export const RANGE_CHUNK = 256 * 1024;

/** The files of a glob by their own names. */
function byName(files: Record<string, string>): ReadonlyMap<string, string> {
  return new Map(Object.entries(files).map(([p, u]) => [p.slice(p.lastIndexOf('/') + 1), u]));
}

// `no-inline`: a small file stays a file of the build (inlined as base64 it would sit in this chunk for every PDF)
const CMAPS = byName(import.meta.glob<string>('../../../../../node_modules/pdfjs-dist/cmaps/*.bcmap', { query: '?url&no-inline', import: 'default', eager: true }));
const FONTS = byName(import.meta.glob<string>('../../../../../node_modules/pdfjs-dist/standard_fonts/*.{pfb,ttf}', { query: '?url&no-inline', import: 'default', eager: true }));
const WASM = byName(import.meta.glob<string>('../../../../../node_modules/pdfjs-dist/wasm/{jbig2,openjpeg}.wasm', { query: '?url&no-inline', import: 'default', eager: true }));

/** What pdf.js asks for (`FetchBinaryData`): a kind of file and its plain name. */
interface BinaryRequest {
  kind: string;
  filename: string;
}

/** pdf.js's `BinaryDataFactory`: it is constructed with the URLs given to `getDocument` (none here) and asked for a file by kind and name. */
class BuildFiles {
  async fetch({ kind, filename }: BinaryRequest): Promise<Uint8Array> {
    const table = kind === 'cMapUrl' ? CMAPS : kind === 'standardFontDataUrl' ? FONTS : kind === 'wasmUrl' ? WASM : null;
    const url = table?.get(filename);
    if (!url) throw new Error(`в сборке нет файла ${filename}`);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`файл ${filename}: ответ ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }
}

/** Starts loading the PDF at `url` (the board's cookie goes with it). Its `destroy()` stops everything and ends the worker. */
export function openPdf(url: string): PDFDocumentLoadingTask {
  return getDocument({
    url,
    withCredentials: true,
    rangeChunkSize: RANGE_CHUNK,
    disableStream: true,
    disableAutoFetch: true,
    BinaryDataFactory: BuildFiles,
    useWorkerFetch: false,
    verbosity: VerbosityLevel.ERRORS,
  });
}
