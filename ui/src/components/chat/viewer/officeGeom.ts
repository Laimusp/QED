/**
 * PowerPoint's preset shapes as SVG paths (T-309): a rectangle, a rounded one, an ellipse, arrows, a chevron, a star,
 * callouts, connectors… — by the formulas of ECMA-376 «presetShapeDefinitions» for the common ones, the adjust values
 * (`adj`, `adj1`…) as the file sets them. A shape this file does not know is drawn as its rectangle. No DOM.
 */

export interface ShapePath {
  /** SVG path data in px of the shape's box */
  d: string;
  /** a line-like shape (a connector, an arc, a bracket): no fill */
  open: boolean;
}

const r2 = (v: number) => Math.round(v * 100) / 100;
const P = (x: number, y: number) => `${r2(x)} ${r2(y)}`;
const pin = (lo: number, v: number, hi: number) => Math.min(hi, Math.max(lo, v));

function poly(pts: [number, number][]): string {
  return pts.map(([x, y], i) => `${i ? 'L' : 'M'}${P(x, y)}`).join(' ') + ' Z';
}

function ellipse(cx: number, cy: number, rx: number, ry: number): string {
  return `M${P(cx - rx, cy)} A${r2(rx)} ${r2(ry)} 0 1 1 ${P(cx + rx, cy)} A${r2(rx)} ${r2(ry)} 0 1 1 ${P(cx - rx, cy)} Z`;
}

function roundRect(w: number, h: number, r: number): string {
  const k = pin(0, r, Math.min(w, h) / 2);
  if (k <= 0)
    return poly([
      [0, 0],
      [w, 0],
      [w, h],
      [0, h],
    ]);
  return `M${P(k, 0)} L${P(w - k, 0)} A${r2(k)} ${r2(k)} 0 0 1 ${P(w, k)} L${P(w, h - k)} A${r2(k)} ${r2(k)} 0 0 1 ${P(w - k, h)} L${P(k, h)} A${r2(k)} ${r2(k)} 0 0 1 ${P(0, h - k)} L${P(0, k)} A${r2(k)} ${r2(k)} 0 0 1 ${P(k, 0)} Z`;
}

/** Corners of a rectangle each rounded (`r`) or cut (`c`) by its own size: top-left, top-right, bottom-right, bottom-left. */
function corners(w: number, h: number, c: { k: number; cut: boolean }[]): string {
  const [tl, tr, br, bl] = c.map((x) => ({ k: pin(0, x.k, Math.min(w, h) / 2), cut: x.cut }));
  const seg = (k: number, cut: boolean, x: number, y: number) => (k <= 0 ? '' : cut ? `L${P(x, y)}` : `A${r2(k)} ${r2(k)} 0 0 1 ${P(x, y)}`);
  return [
    `M${P(tl.k, 0)}`,
    `L${P(w - tr.k, 0)}`,
    seg(tr.k, tr.cut, w, tr.k),
    `L${P(w, h - br.k)}`,
    seg(br.k, br.cut, w - br.k, h),
    `L${P(bl.k, h)}`,
    seg(bl.k, bl.cut, 0, h - bl.k),
    `L${P(0, tl.k)}`,
    seg(tl.k, tl.cut, tl.k, 0),
    'Z',
  ]
    .filter(Boolean)
    .join(' ');
}

/** A right-pointing arrow in a box `len` × `thick` (later turned); adj1 — the shaft's share of the thickness, adj2 — the head's length by the short side. */
function arrowRight(w: number, h: number, a1: number, a2: number): [number, number][] {
  const ss = Math.min(w, h);
  const aa1 = pin(0, a1, 100000);
  const aa2 = pin(0, a2, (100000 * w) / ss);
  const x1 = w - (ss * aa2) / 100000;
  const dy = (h * aa1) / 200000;
  return [
    [0, h / 2 - dy],
    [x1, h / 2 - dy],
    [x1, 0],
    [w, h / 2],
    [x1, h],
    [x1, h / 2 + dy],
    [0, h / 2 + dy],
  ];
}

function star(w: number, h: number, points: number, inner: number): string {
  // a regular star fitted to the box: its top point at the top edge, its lowest points at the bottom
  const angles = Array.from({ length: points * 2 }, (_, i) => -Math.PI / 2 + (i * Math.PI) / points);
  const outer = angles.filter((_, i) => i % 2 === 0);
  const ys = outer.map((a) => Math.sin(a));
  const xs = outer.map((a) => Math.cos(a));
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const maxX = Math.max(...xs);
  const ry = h / (maxY - minY);
  const rx = w / (2 * maxX);
  const cy = -minY * ry;
  return poly(angles.map((a, i) => [w / 2 + Math.cos(a) * rx * (i % 2 ? inner : 1), cy + Math.sin(a) * ry * (i % 2 ? inner : 1)]));
}

/** The SVG path of a preset shape `prst` in a box w × h with the file's adjust values. */
export function presetPath(prst: string, w: number, h: number, adj: Readonly<Record<string, number>> = {}): ShapePath {
  const ss = Math.min(w, h);
  const A = (name: string, dflt: number) => adj[name] ?? (name === 'adj1' ? adj.adj : undefined) ?? dflt;
  const shape = (d: string): ShapePath => ({ d, open: false });
  const line = (d: string): ShapePath => ({ d, open: true });
  const rect = () =>
    shape(
      poly([
        [0, 0],
        [w, 0],
        [w, h],
        [0, h],
      ]),
    );
  switch (prst) {
    case 'rect':
    case 'flowChartProcess':
    case 'actionButtonBlank':
      return rect();
    case 'roundRect':
      return shape(roundRect(w, h, (ss * pin(0, A('adj', 16667), 50000)) / 100000));
    case 'flowChartAlternateProcess':
      return shape(roundRect(w, h, ss * 0.1667));
    case 'flowChartTerminator': {
      const rx = Math.min(w / 2, (w * 3475) / 21600);
      const ry = h / 2;
      return shape(`M${P(rx, 0)} L${P(w - rx, 0)} A${r2(rx)} ${r2(ry)} 0 0 1 ${P(w - rx, h)} L${P(rx, h)} A${r2(rx)} ${r2(ry)} 0 0 1 ${P(rx, 0)} Z`);
    }
    case 'round1Rect':
      return shape(
        corners(w, h, [
          { k: 0, cut: false },
          { k: (ss * pin(0, A('adj', 16667), 50000)) / 100000, cut: false },
          { k: 0, cut: false },
          { k: 0, cut: false },
        ]),
      );
    case 'round2SameRect': {
      const t = (ss * pin(0, A('adj1', 16667), 50000)) / 100000;
      const b = (ss * pin(0, A('adj2', 0), 50000)) / 100000;
      return shape(
        corners(w, h, [
          { k: t, cut: false },
          { k: t, cut: false },
          { k: b, cut: false },
          { k: b, cut: false },
        ]),
      );
    }
    case 'round2DiagRect': {
      const a = (ss * pin(0, A('adj1', 16667), 50000)) / 100000;
      const b = (ss * pin(0, A('adj2', 0), 50000)) / 100000;
      return shape(
        corners(w, h, [
          { k: a, cut: false },
          { k: b, cut: false },
          { k: a, cut: false },
          { k: b, cut: false },
        ]),
      );
    }
    case 'snip1Rect':
      return shape(
        corners(w, h, [
          { k: 0, cut: true },
          { k: (ss * pin(0, A('adj', 16667), 50000)) / 100000, cut: true },
          { k: 0, cut: true },
          { k: 0, cut: true },
        ]),
      );
    case 'snip2SameRect': {
      const t = (ss * pin(0, A('adj1', 16667), 50000)) / 100000;
      const b = (ss * pin(0, A('adj2', 0), 50000)) / 100000;
      return shape(
        corners(w, h, [
          { k: t, cut: true },
          { k: t, cut: true },
          { k: b, cut: true },
          { k: b, cut: true },
        ]),
      );
    }
    case 'snipRoundRect': {
      const a = (ss * pin(0, A('adj1', 16667), 50000)) / 100000;
      const b = (ss * pin(0, A('adj2', 16667), 50000)) / 100000;
      return shape(
        corners(w, h, [
          { k: a, cut: false },
          { k: b, cut: true },
          { k: 0, cut: false },
          { k: 0, cut: false },
        ]),
      );
    }
    case 'ellipse':
    case 'flowChartConnector':
      return shape(ellipse(w / 2, h / 2, w / 2, h / 2));
    case 'triangle':
    case 'flowChartExtract': {
      const x = (w * pin(0, A('adj', 50000), 100000)) / 100000;
      return shape(
        poly([
          [x, 0],
          [w, h],
          [0, h],
        ]),
      );
    }
    case 'flowChartMerge':
      return shape(
        poly([
          [0, 0],
          [w, 0],
          [w / 2, h],
        ]),
      );
    case 'rtTriangle':
      return shape(
        poly([
          [0, 0],
          [w, h],
          [0, h],
        ]),
      );
    case 'diamond':
    case 'flowChartDecision':
      return shape(
        poly([
          [w / 2, 0],
          [w, h / 2],
          [w / 2, h],
          [0, h / 2],
        ]),
      );
    case 'parallelogram':
    case 'flowChartInputOutput': {
      const x = prst === 'parallelogram' ? (ss * pin(0, A('adj', 25000), (100000 * w) / ss)) / 100000 : w / 5;
      return shape(
        poly([
          [0, h],
          [x, 0],
          [w, 0],
          [w - x, h],
        ]),
      );
    }
    case 'trapezoid': {
      const x = (ss * pin(0, A('adj', 25000), (50000 * w) / ss)) / 100000;
      return shape(
        poly([
          [0, h],
          [x, 0],
          [w - x, 0],
          [w, h],
        ]),
      );
    }
    case 'pentagon':
      return shape(
        poly([
          [w / 2, 0],
          [w, h * 0.382],
          [w * 0.809, h],
          [w * 0.191, h],
          [0, h * 0.382],
        ]),
      );
    case 'hexagon':
    case 'flowChartPreparation': {
      const x = prst === 'hexagon' ? (ss * pin(0, A('adj', 25000), (50000 * w) / ss)) / 100000 : w / 5;
      return shape(
        poly([
          [0, h / 2],
          [x, 0],
          [w - x, 0],
          [w, h / 2],
          [w - x, h],
          [x, h],
        ]),
      );
    }
    case 'heptagon':
    case 'decagon':
    case 'dodecagon': {
      const n = prst === 'heptagon' ? 7 : prst === 'decagon' ? 10 : 12;
      return shape(
        poly(
          Array.from(
            { length: n },
            (_, i) =>
              [w / 2 + (w / 2) * Math.cos(-Math.PI / 2 + (2 * Math.PI * i) / n), h / 2 + (h / 2) * Math.sin(-Math.PI / 2 + (2 * Math.PI * i) / n)] as [
                number,
                number,
              ],
          ),
        ),
      );
    }
    case 'octagon': {
      const k = (ss * pin(0, A('adj', 29289), 50000)) / 100000;
      return shape(
        poly([
          [0, k],
          [k, 0],
          [w - k, 0],
          [w, k],
          [w, h - k],
          [w - k, h],
          [k, h],
          [0, h - k],
        ]),
      );
    }
    case 'homePlate': {
      const x = w - (ss * pin(0, A('adj', 50000), (100000 * w) / ss)) / 100000;
      return shape(
        poly([
          [0, 0],
          [x, 0],
          [w, h / 2],
          [x, h],
          [0, h],
        ]),
      );
    }
    case 'chevron': {
      const x = (ss * pin(0, A('adj', 50000), (100000 * w) / ss)) / 100000;
      return shape(
        poly([
          [0, 0],
          [w - x, 0],
          [w, h / 2],
          [w - x, h],
          [0, h],
          [x, h / 2],
        ]),
      );
    }
    case 'rightArrow':
    case 'stripedRightArrow':
    case 'notchedRightArrow':
      return shape(poly(arrowRight(w, h, A('adj1', 50000), A('adj2', 50000))));
    case 'leftArrow':
      return shape(poly(arrowRight(w, h, A('adj1', 50000), A('adj2', 50000)).map(([x, y]) => [w - x, y])));
    case 'downArrow':
      return shape(poly(arrowRight(h, w, A('adj1', 50000), A('adj2', 50000)).map(([x, y]) => [y, x])));
    case 'upArrow':
      return shape(poly(arrowRight(h, w, A('adj1', 50000), A('adj2', 50000)).map(([x, y]) => [y, h - x])));
    case 'leftRightArrow': {
      const a1 = pin(0, A('adj1', 50000), 100000);
      const dx = (ss * pin(0, A('adj2', 50000), (50000 * w) / ss)) / 100000;
      const dy = (h * a1) / 200000;
      return shape(
        poly([
          [0, h / 2],
          [dx, 0],
          [dx, h / 2 - dy],
          [w - dx, h / 2 - dy],
          [w - dx, 0],
          [w, h / 2],
          [w - dx, h],
          [w - dx, h / 2 + dy],
          [dx, h / 2 + dy],
          [dx, h],
        ]),
      );
    }
    case 'upDownArrow': {
      const a1 = pin(0, A('adj1', 50000), 100000);
      const dy = (ss * pin(0, A('adj2', 50000), (50000 * h) / ss)) / 100000;
      const dx = (w * a1) / 200000;
      return shape(
        poly([
          [w / 2, 0],
          [w, dy],
          [w / 2 + dx, dy],
          [w / 2 + dx, h - dy],
          [w, h - dy],
          [w / 2, h],
          [0, h - dy],
          [w / 2 - dx, h - dy],
          [w / 2 - dx, dy],
          [0, dy],
        ]),
      );
    }
    case 'plus':
    case 'flowChartOr': {
      const k = (ss * pin(0, A('adj', 25000), 50000)) / 100000;
      if (prst === 'flowChartOr') return shape(`${ellipse(w / 2, h / 2, w / 2, h / 2)} M${P(w / 2, 0)} L${P(w / 2, h)} M${P(0, h / 2)} L${P(w, h / 2)}`);
      return shape(
        poly([
          [0, k],
          [k, k],
          [k, 0],
          [w - k, 0],
          [w - k, k],
          [w, k],
          [w, h - k],
          [w - k, h - k],
          [w - k, h],
          [k, h],
          [k, h - k],
          [0, h - k],
        ]),
      );
    }
    case 'star4':
      return shape(star(w, h, 4, pin(0, A('adj', 12500), 50000) / 50000));
    case 'star5':
      return shape(star(w, h, 5, pin(0, A('adj', 19098), 50000) / 50000));
    case 'star6':
      return shape(star(w, h, 6, pin(0, A('adj', 28868), 50000) / 50000));
    case 'star8':
      return shape(star(w, h, 8, pin(0, A('adj', 38250), 50000) / 50000));
    case 'star10':
    case 'star12':
    case 'star16':
    case 'star24':
    case 'star32':
      return shape(star(w, h, Number(prst.slice(4)), 0.75));
    case 'donut': {
      const k = (ss * pin(0, A('adj', 25000), 50000)) / 100000;
      return shape(`${ellipse(w / 2, h / 2, w / 2, h / 2)} ${ellipse(w / 2, h / 2, Math.max(0, w / 2 - k), Math.max(0, h / 2 - k))}`);
    }
    case 'frame': {
      const k = (ss * pin(0, A('adj1', 12500), 50000)) / 100000;
      return shape(
        `${poly([
          [0, 0],
          [w, 0],
          [w, h],
          [0, h],
        ])} ${poly([
          [k, k],
          [k, h - k],
          [w - k, h - k],
          [w - k, k],
        ])}`,
      );
    }
    case 'flowChartDocument':
      return shape(
        `M0 0 L${P(w, 0)} L${P(w, (h * 17322) / 21600)} C${P(w / 2, (h * 17322) / 21600)} ${P(w / 2, (h * 23922) / 21600)} ${P(0, (h * 20172) / 21600)} Z`,
      );
    case 'flowChartPredefinedProcess':
      return shape(
        `${poly([
          [0, 0],
          [w, 0],
          [w, h],
          [0, h],
        ])} M${P(w / 8, 0)} L${P(w / 8, h)} M${P((7 * w) / 8, 0)} L${P((7 * w) / 8, h)}`,
      );
    case 'flowChartManualInput':
      return shape(
        poly([
          [0, h / 5],
          [w, 0],
          [w, h],
          [0, h],
        ]),
      );
    case 'flowChartManualOperation':
      return shape(
        poly([
          [0, 0],
          [w, 0],
          [(w * 4) / 5, h],
          [w / 5, h],
        ]),
      );
    case 'flowChartOffpageConnector':
      return shape(
        poly([
          [0, 0],
          [w, 0],
          [w, h * 0.8],
          [w / 2, h],
          [0, h * 0.8],
        ]),
      );
    case 'flowChartPunchedCard':
      return shape(
        poly([
          [w / 5, 0],
          [w, 0],
          [w, h],
          [0, h],
          [0, h / 5],
        ]),
      );
    case 'can':
    case 'flowChartMagneticDisk': {
      const ry = prst === 'can' ? (ss * pin(0, A('adj', 25000), 50000)) / 200000 : h / 6;
      return shape(
        `M0 ${r2(ry)} A${r2(w / 2)} ${r2(ry)} 0 0 1 ${P(w, ry)} L${P(w, h - ry)} A${r2(w / 2)} ${r2(ry)} 0 0 1 ${P(0, h - ry)} Z M0 ${r2(ry)} A${r2(w / 2)} ${r2(ry)} 0 0 0 ${P(w, ry)}`,
      );
    }
    case 'cube': {
      const k = (ss * pin(0, A('adj', 25000), 100000)) / 100000;
      return shape(
        `${poly([
          [0, k],
          [w - k, k],
          [w - k, h],
          [0, h],
        ])} ${poly([
          [0, k],
          [k, 0],
          [w, 0],
          [w - k, k],
        ])} ${poly([
          [w - k, k],
          [w, 0],
          [w, h - k],
          [w - k, h],
        ])}`,
      );
    }
    case 'teardrop':
      return shape(
        `M0 ${r2(h / 2)} A${r2(w / 2)} ${r2(h / 2)} 0 0 1 ${P(w / 2, 0)} L${P(w, 0)} L${P(w, h / 2)} A${r2(w / 2)} ${r2(h / 2)} 0 0 1 ${P(w / 2, h)} A${r2(w / 2)} ${r2(h / 2)} 0 0 1 ${P(0, h / 2)} Z`,
      );
    case 'heart':
      return shape(
        `M${P(w / 2, h / 4)} C${P(w / 2, 0)} ${P(0, -h / 12)} ${P(0, h / 3)} C${P(0, (2 * h) / 3)} ${P(w / 2, (5 * h) / 6)} ${P(w / 2, h)} C${P(w / 2, (5 * h) / 6)} ${P(w, (2 * h) / 3)} ${P(w, h / 3)} C${P(w, -h / 12)} ${P(w / 2, 0)} ${P(w / 2, h / 4)} Z`,
      );
    case 'pie':
    case 'chord':
    case 'blockArc':
    case 'arc': {
      const st = ((prst === 'arc' ? A('adj1', 16200000) : A('adj1', prst === 'chord' ? 2700000 : 0)) / 60000) * (Math.PI / 180);
      const en = ((prst === 'arc' ? A('adj2', 0) : A('adj2', prst === 'chord' ? 16200000 : 16200000)) / 60000) * (Math.PI / 180);
      let sweep = en - st;
      if (sweep <= 0) sweep += 2 * Math.PI;
      const rx = w / 2;
      const ry = h / 2;
      const at = (a: number) => P(rx + rx * Math.cos(a), ry + ry * Math.sin(a));
      const large = sweep > Math.PI ? 1 : 0;
      const arc = `M${at(st)} A${r2(rx)} ${r2(ry)} 0 ${large} 1 ${at(st + sweep)}`;
      if (prst === 'arc') return line(arc);
      if (prst === 'chord') return shape(`${arc} Z`);
      return shape(`${arc} L${P(rx, ry)} Z`);
    }
    case 'wedgeRectCallout':
    case 'wedgeRoundRectCallout':
    case 'wedgeEllipseCallout':
    case 'cloudCallout': {
      const tx = w / 2 + (w * A('adj1', -20833)) / 100000;
      const ty = h / 2 + (h * A('adj2', 62500)) / 100000;
      const body =
        prst === 'wedgeRectCallout'
          ? poly([
              [0, 0],
              [w, 0],
              [w, h],
              [0, h],
            ])
          : prst === 'wedgeRoundRectCallout'
            ? roundRect(w, h, ss * 0.1667)
            : ellipse(w / 2, h / 2, w / 2, h / 2);
      // the pointer: from two points of the body near its middle towards the tip
      const horizontal = Math.abs(tx - w / 2) / w > Math.abs(ty - h / 2) / h;
      const base: [number, number][] = horizontal
        ? [
            [w / 2, h / 2 - h / 8],
            [w / 2, h / 2 + h / 8],
          ]
        : [
            [w / 2 - w / 8, h / 2],
            [w / 2 + w / 8, h / 2],
          ];
      return shape(`${body} ${poly([base[0], [tx, ty], base[1]])}`);
    }
    case 'line':
    case 'straightConnector1':
      return line(`M0 0 L${P(w, h)}`);
    case 'bentConnector2':
      return line(`M0 0 L${P(w, 0)} L${P(w, h)}`);
    case 'bentConnector3':
    case 'bentConnector4':
    case 'bentConnector5': {
      const x = (w * A('adj1', 50000)) / 100000;
      return line(`M0 0 L${P(x, 0)} L${P(x, h)} L${P(w, h)}`);
    }
    case 'curvedConnector2':
    case 'curvedConnector3':
    case 'curvedConnector4':
    case 'curvedConnector5': {
      const x = (w * A('adj1', 50000)) / 100000;
      return line(`M0 0 C${P(x, 0)} ${P(x, h)} ${P(w, h)}`);
    }
    case 'leftBracket': {
      const k = Math.min(h / 2, (ss * A('adj', 8333)) / 100000);
      return line(`M${P(w, 0)} A${r2(w)} ${r2(k)} 0 0 0 0 ${r2(k)} L0 ${r2(h - k)} A${r2(w)} ${r2(k)} 0 0 0 ${P(w, h)}`);
    }
    case 'rightBracket': {
      const k = Math.min(h / 2, (ss * A('adj', 8333)) / 100000);
      return line(`M0 0 A${r2(w)} ${r2(k)} 0 0 1 ${P(w, k)} L${P(w, h - k)} A${r2(w)} ${r2(k)} 0 0 1 0 ${r2(h)}`);
    }
    case 'leftBrace':
      return line(
        `M${P(w, 0)} Q0 0 ${P(w / 2, h / 8)} L${P(w / 2, h * 0.4)} Q${P(w / 2, h / 2)} 0 ${r2(h / 2)} Q${P(w / 2, h / 2)} ${P(w / 2, h * 0.6)} L${P(w / 2, (h * 7) / 8)} Q${P(w / 2, h)} ${P(w, h)}`,
      );
    case 'rightBrace':
      return line(
        `M0 0 Q${P(w / 2, 0)} ${P(w / 2, h / 8)} L${P(w / 2, h * 0.4)} Q${P(w / 2, h / 2)} ${P(w, h / 2)} Q${P(w / 2, h / 2)} ${P(w / 2, h * 0.6)} L${P(w / 2, (h * 7) / 8)} Q${P(w / 2, h)} 0 ${r2(h)}`,
      );
    case 'bracketPair': {
      const k = (ss * pin(0, A('adj', 16667), 50000)) / 100000;
      return line(
        `M${P(k, h)} A${r2(k)} ${r2(k)} 0 0 1 ${P(0, h - k)} L0 ${r2(k)} A${r2(k)} ${r2(k)} 0 0 1 ${P(k, 0)} M${P(w - k, 0)} A${r2(k)} ${r2(k)} 0 0 1 ${P(w, k)} L${P(w, h - k)} A${r2(k)} ${r2(k)} 0 0 1 ${P(w - k, h)}`,
      );
    }
    case 'bracePair':
      return line(
        `M${P(w / 6, 0)} Q0 0 0 ${r2(h / 6)} L0 ${r2(h / 2 - h / 12)} L${P(-w / 12, h / 2)} L0 ${r2(h / 2 + h / 12)} L0 ${r2((5 * h) / 6)} Q0 ${r2(h)} ${P(w / 6, h)} M${P((5 * w) / 6, 0)} Q${P(w, 0)} ${P(w, h / 6)} L${P(w, h / 2 - h / 12)} L${P(w + w / 12, h / 2)} L${P(w, h / 2 + h / 12)} L${P(w, (5 * h) / 6)} Q${P(w, h)} ${P((5 * w) / 6, h)}`,
      );
    case 'mathMinus':
      return shape(
        poly([
          [0, h * 0.38],
          [w, h * 0.38],
          [w, h * 0.62],
          [0, h * 0.62],
        ]),
      );
    case 'mathPlus':
      return presetPath('plus', w, h, { adj: 23520 });
    case 'smileyFace':
    case 'sun':
    case 'moon':
    case 'cloud':
    case 'flowChartDelay':
    case 'flowChartSummingJunction':
      return shape(ellipse(w / 2, h / 2, w / 2, h / 2));
    default:
      return rect();
  }
}

/** The SVG `stroke-dasharray` of a dash preset, by the line's width. */
export function dashArray(dash: string, width: number): string | null {
  const w = Math.max(1, width);
  switch (dash) {
    case 'dash':
      return `${4 * w} ${3 * w}`;
    case 'sysDash':
      return `${3 * w} ${w}`;
    case 'dot':
    case 'sysDot':
      return `${w} ${w}`;
    case 'lgDash':
      return `${8 * w} ${3 * w}`;
    case 'dashDot':
    case 'sysDashDot':
      return `${4 * w} ${3 * w} ${w} ${3 * w}`;
    case 'lgDashDot':
      return `${8 * w} ${3 * w} ${w} ${3 * w}`;
    case 'lgDashDotDot':
    case 'sysDashDotDot':
      return `${8 * w} ${3 * w} ${w} ${3 * w} ${w} ${3 * w}`;
    default:
      return null;
  }
}
