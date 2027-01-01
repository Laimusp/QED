import { BLOB_DOWNLOAD_BYTES, type FileFormat } from '../fileview';
import { loadBytes } from './stage';

export interface Preview {
  url: string;
  format: FileFormat;
}

/** Limit speculative work to one neighbour on each side. Never start readers, frames or players here. */
export function preload({ url, format }: Preview): () => void {
  if (!url || /^(blob|data):/.test(url)) return () => {};
  if (format === 'image') {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    return () => img.removeAttribute('src');
  }
  if (format === 'audio' || format === 'video') {
    const controller = new AbortController();
    void loadBytes(url, controller.signal, 256 * 1024).catch(() => {});
    return () => controller.abort();
  }
  return () => {};
}

/** Never share the board's authenticated URL. Files too large for a phone use the normal download path. */
export async function shareFile(url: string, name: string, size: number, download: () => void) {
  if (!navigator.share || size > BLOB_DOWNLOAD_BYTES) return download();
  try {
    const res = await fetch(url);
    if (!res.ok || Number(res.headers.get('content-length')) > BLOB_DOWNLOAD_BYTES) {
      void res.body?.cancel();
      return download();
    }
    const blob = await res.blob();
    const files = [new File([blob], name, { type: blob.type })];
    if (navigator.canShare && !navigator.canShare({ files })) return download();
    await navigator.share({ files });
  } catch (e) {
    if (!(e instanceof DOMException && e.name === 'AbortError')) download();
  }
}

export function downloadUrl(href: string, name: string) {
  const a = document.createElement('a');
  a.href = href;
  a.download = name;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
}
