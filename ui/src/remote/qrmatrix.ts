/**
 * The QR code of the pairing address (https://<domain>/#pair=<code>) as runs of dark modules, for an SVG of <rect>s.
 * qrcode-generator (MIT, no dependencies) does the encoding; error correction M — a phone camera reads it off a screen
 * with glare. The quiet zone is 4 modules on each side: without it cameras miss the finder patterns.
 */
import qrcode from 'qrcode-generator';

export const QR_QUIET = 4;
/** The QR is never smaller than this on screen (a phone held at arm's length still reads it). */
export const QR_MIN_PX = 220;

export interface QrRun {
  x: number;
  y: number;
  w: number;
}

export interface QrMatrix {
  /** modules per side, with the quiet zone */
  size: number;
  /** horizontal runs of dark modules, coordinates with the quiet zone */
  runs: QrRun[];
}

export function qrMatrix(text: string): QrMatrix {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const runs: QrRun[] = [];
  for (let r = 0; r < n; r++) {
    let c = 0;
    while (c < n) {
      if (!qr.isDark(r, c)) {
        c++;
        continue;
      }
      const start = c;
      while (c < n && qr.isDark(r, c)) c++;
      runs.push({ x: start + QR_QUIET, y: r + QR_QUIET, w: c - start });
    }
  }
  return { size: n + 2 * QR_QUIET, runs };
}

/** Pixels per module: whole pixels (crisp edges on any screen), the whole code at least QR_MIN_PX. */
export function qrScale(size: number, min = QR_MIN_PX): number {
  return Math.max(1, Math.ceil(min / size));
}
