import { useMemo } from 'react';
import { qrMatrix, qrScale } from './qrmatrix';

/**
 * The pairing address as a QR code: dark modules on a light square (a camera reads a QR only this way round — the one
 * light patch of the dark interface), whole pixels per module, at least QR_MIN_PX. The address itself is in the label
 * for a screen reader; the code is printed next to it anyway.
 */
export function Qr({ text }: { text: string }) {
  const m = useMemo(() => qrMatrix(text), [text]);
  const px = m.size * qrScale(m.size);
  return (
    <svg className="qr" viewBox={`0 0 ${m.size} ${m.size}`} width={px} height={px} shapeRendering="crispEdges" role="img" aria-label={`QR-код: ${text}`}>
      <rect className="qr-bg" width={m.size} height={m.size} />
      {m.runs.map((r) => (
        <rect key={`${r.y}-${r.x}`} className="qr-m" x={r.x} y={r.y} width={r.w} height={1} />
      ))}
    </svg>
  );
}
