/**
 * Procedural winter village and decorated spruce SVG backdrop (T-377, ui/design/winter.md).
 * Shared gradients and spruce symbols live in `<ForestSymbols />` once per document so Board, SessionList and the
 * Settings preview reuse them without duplicating gradient definitions.
 */
import { memo, type ReactElement } from 'react';
import { useWinterActive } from '../lib/winter';

function rng(seed: number): () => number {
  let s = seed;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
}

function stars(): ReactElement[] {
  const r = rng(507);
  return Array.from({ length: 94 }, (_, i) => {
    const x = Number((r() * 998).toFixed(2));
    const y = Math.floor(r() * 100) + 6;
    return (
      <g key={i} transform={`translate(${x} ${y})`} opacity={0.2 + 0.65 * r()}>
        {i % 11 === 1 ? (
          <path fill="#f3d9b8" d="M0-3.1Q.35-.3 2.4 0Q.28.32 0 3.2Q-.36.35-2.4 0Q-.3-.3 0-3.1" />
        ) : (
          <circle r={r() * 0.73 + 0.25} fill="#b9d1da" />
        )}
      </g>
    );
  });
}

function ridge(seed: number, y: number, amp: number, fill: string): ReactElement {
  const r = rng(seed);
  let path = 'M-10 200 ';
  for (let x = -10; x <= 1010; x += 3) {
    const h = y + Math.sin(0.016 * x + seed) * amp + Math.sin(0.044 * x + seed) * amp * 0.3 + Math.sin(0.083 * x) * amp * 0.09;
    path += `L${x} ${Math.round(h + r() * 2)}`;
  }
  return <path fill={fill} d={`${path}V200Z`} />;
}

function wood(seed: number, y: number, amp: number, max: number, fill: string): ReactElement {
  const r = rng(seed);
  let path = 'M-10 196 ';
  for (let x = -10; x < 1010; x += 3 + Math.floor(r() * 4)) {
    const h = Math.round(y + Math.sin(0.02 * x + seed) * amp + Math.cos(0.047 * x) * amp * 0.55);
    const l = Math.round(max * (r() * 0.7 + 0.3));
    path += `L${x - 4} ${h}l3 -${(l * 0.58).toFixed(1)} -1 1L${x} ${h - l}l2 ${Math.round(l * 0.48)} -1 -1L${x + 4} ${h}`;
  }
  return <path fill={fill} d={`${path}V200Z`} />;
}

function pine(x: number, y: number, h: number, tone = 0, k = 1): ReactElement {
  return <use key={`${x}-${y}`} href={`#wn-spruce${tone}`} transform={`translate(${x} ${y}) scale(${(k * h) / 100} ${h / 100})`} />;
}

function spruce(t: number): ReactElement {
  const r = rng(t * 64 + 824);
  const c = ['#172228', '#1d2b30', '#121b20'][t];
  const snow = ['#73929f', '#63818e', '#64838d'][t];
  return (
    <g id={`wn-spruce${t}`} key={t}>
      <path fill={c} d="M-2 0L0-100 2 0Z" />
      {Array.from({ length: 8 }, (_, i) => {
        const top = -99 + 9 * i + Math.round(0.27 * i * i);
        const w = (5 + i * 2.7) * (r() * 0.16 + 0.9);
        const l = 14 + i * 1.6;
        return [-1, 1].map((n) => (
          <g key={`${i}:${n}`} transform={`translate(0 ${top + Math.floor(r() * 4)}) scale(${(n * w) / 25} ${l / 25})`}>
            <path d="M-2 0Q4 10 16 15L12 15Q18 19 25 21L21 22L24 25L14 23L15 25L6 22L5 24L-1 20Z" fill={c} />
            <path
              fill={snow}
              opacity={n === 1 ? 0.79 : 0.46}
              d={i % 2 === 0 ? 'M0 0Q4 10 16 15L12 15Q18 19 25 21L19 21L8 16L10 19L4 13Z' : 'M0 1Q7 11 15 14L12 15L20 19L11 17L10 19L3 12Z'}
            />
            <path d="M3 8L10 13L7 12L15 16Q7 14 3 8Z" fill="#b5cfdb" opacity=".52" />
          </g>
        ));
      })}
    </g>
  );
}

const smallLight = (x: number, y: number, n = 1, key = 0): ReactElement => (
  <g key={key} transform={`translate(${x} ${y}) scale(${n})`}>
    <circle r="6.5" fill="url(#wn-sun)" opacity=".8" />
    <circle fill="#ffdb9c" r="1.25" />
  </g>
);

function cabin(x: number, y: number, s: number, key = 0): ReactElement {
  return (
    <g key={key} transform={`translate(${x} ${y}) scale(${s})`}>
      <ellipse cx="9" cy="0" rx="50" ry="3" fill="#182634" opacity=".6" />
      <path d="M19-41C11-52 34-51 26-61S11-68 26-82" fill="none" stroke="url(#wn-smoke)" strokeLinecap="round" strokeWidth="4" opacity=".5" />
      <path d="M15-31v-13h8v13Z" fill="#283037" />
      <path d="M14-43q3-4 10-1v2H14Z" fill="#95aeb9" />
      <path d="M-30-25L-13-40L8-23V0H-30Z" fill="#352f2d" />
      <path d="M7-20H39V0H7Z" fill="#1e282e" />
      <path d="M-13-40H20L44-19H7Z" fill="#637e8a" />
      <path d="M-13-40L-36-19M-13-40L8-19H42" stroke="#131f27" strokeWidth="5" strokeLinejoin="round" fill="none" />
      <path d="M-36-20L-13-41H20M-13-41L8-20H43" stroke="#afc7d0" strokeLinecap="round" strokeLinejoin="round" strokeWidth="4" fill="none" />
      <path d="M-9-39L19-39L39-22L11-22Z" fill="#829aa3" />
      {[-24, -4, 15, 28].map((p, i) => (
        <g key={p}>
          <circle cx={p + 2.5} cy="-10" r="13" fill="url(#wn-sun)" opacity=".74" />
          <rect x={p} y="-14" width="5.6" height="8" rx=".8" fill={i === 3 ? '#d18a51' : '#ffce87'} />
          <path d={`M${p}-10h6m-3-4v8`} stroke="#70482b" strokeWidth=".85" />
        </g>
      ))}
      <path d="M-16 0V-15H-8V0" fill="#18212a" />
      <circle cx="-12" cy="-25" r="3" fill="#fbb66e" />
      <path d="M-32 0Q-25-3-16 0M-8 0Q1-2 10 0T42 0" fill="none" stroke="#9eb8c2" strokeWidth="2" />
      <ellipse cy="3" cx="-12" rx="23" ry="5" fill="url(#wn-sun)" opacity=".68" />
    </g>
  );
}

const BACK_PINES: readonly [number, number, number][] = [
  [24, 146, 69], [46, 146, 54], [65, 148, 35], [83, 149, 51], [173, 150, 35], [183, 148, 27],
  [221, 152, 42], [236, 155, 56], [254, 157, 31], [286, 161, 39], [332, 159, 68], [350, 155, 54],
  [367, 150, 28], [386, 148, 39], [472, 148, 30], [528, 148, 38], [543, 151, 47], [558, 150, 29],
  [615, 151, 38], [632, 155, 40], [653, 150, 58], [669, 152, 34], [697, 152, 41], [742, 152, 40],
  [777, 151, 32], [888, 154, 53], [893, 147, 65], [912, 143, 32], [936, 142, 58], [971, 143, 87],
];

const FRONT_PINES: readonly [number, number, number][] = [
  [4, 172, 124], [29, 179, 93], [51, 181, 54], [73, 186, 39], [234, 176, 49], [258, 178, 65],
  [292, 176, 82], [306, 172, 53], [356, 178, 42], [379, 184, 30], [569, 179, 37], [606, 178, 54],
  [636, 184, 79], [683, 181, 75], [705, 172, 56], [726, 180, 43], [778, 184, 31], [881, 181, 36],
  [906, 183, 71], [942, 184, 102], [973, 180, 66], [993, 177, 117],
];

export function ForestSymbols() {
  const active = useWinterActive('wood');
  if (!active) return null;
  return (
    <svg aria-hidden="true" width="0" height="0" style={{ position: 'fixed', pointerEvents: 'none' }}>
      <defs>
        <linearGradient id="wn-sky" x2="0" y2="1">
          <stop stopColor="#284261" stopOpacity="0" />
          <stop offset=".5" stopColor="#293744" stopOpacity=".5" />
          <stop offset="1" stopColor="#32485b" stopOpacity=".83" />
        </linearGradient>
        <linearGradient id="wn-smoke" x2="0" y2="1">
          <stop stopColor="#788e9d" stopOpacity="0" />
          <stop offset="1" stopColor="#a5bcca" />
        </linearGradient>
        <linearGradient id="wn-drift" x2="0" y2="1">
          <stop stopColor="#526b79" />
          <stop offset="1" stopColor="#253742" />
        </linearGradient>
        <radialGradient id="wn-sun">
          <stop stopColor="#ffba59" />
          <stop offset="1" stopColor="#fd8a32" stopOpacity="0" />
        </radialGradient>
        <radialGradient id="wn-moon">
          <stop stopColor="#fbe9b5" stopOpacity=".2" />
          <stop offset="1" stopColor="#fbe9b5" stopOpacity="0" />
        </radialGradient>
        {[0, 1, 2].map(spruce)}
      </defs>
    </svg>
  );
}

const WinterLandscapeSvg = memo(function WinterLandscapeSvg() {
  const r = rng(882);
  return (
    <svg className="wn-land" aria-hidden="true" viewBox="0 0 1000 190" preserveAspectRatio="none">
      <path fill="url(#wn-sky)" d="M0 0H1000V190H0Z" />
      {stars()}
      <g transform="translate(201 55) rotate(-24)">
        <circle r="43" fill="url(#wn-moon)" />
        <path d="M6-12A13.5 13.5 0 1 0 11 8A12 12 0 0 1 6-12Z" fill="#ffebbc" />
      </g>
      {ridge(1, 111, 19, '#2c3b48')}
      {ridge(3, 121, 16, '#3b4e5e')}
      {wood(16, 137, 8, 26, '#2b3f4b')}
      {wood(747, 140, 11, 21, '#223440')}
      {ridge(19, 148, 5, '#546e7d')}
      <path fill="#384e5d" d="M0 146Q140 137 271 155T565 149T834 155T1000 137V190H0Z" />
      {BACK_PINES.map(([x, y, h]) => pine(x, y, h, 1, 0.92))}
      {cabin(125, 149, 0.88, 1)}
      {cabin(436, 148, 0.49, 2)}
      {cabin(501, 149, 0.72, 3)}
      {cabin(589, 151, 0.37, 4)}
      <path fill="url(#wn-drift)" d="M0 145Q80 166 171 151T355 153T609 157T808 151T1000 148V190H0Z" />
      <path fill="#728e9e" opacity=".6" d="M170 151Q306 132 431 171Q296 141 170 151M601 157Q751 129 914 157Q737 136 601 157" />
      <path fill="#98aebb" opacity=".49" d="M116 149Q83 156 137 164T119 190H178Q203 172 149 165T116 149" />
      {Array.from({ length: 28 }, (_, i) => smallLight(265 + i * 16 + r() * 9, 138 + r() * 10, 0.35 + r() * 0.45, i))}
      <g transform="translate(830 164)">
        {pine(0, 0, 105, 0, 1.28)}
        {Array.from({ length: 4 }, (_, i) => {
          const w = 9 + 5 * i;
          const y = -78 + i * 17;
          return (
            <g key={i} transform={`translate(0 ${y}) rotate(-12)`}>
              <path fill="none" stroke="#ffc76c" opacity=".52" strokeWidth=".8" d={`M-${w} 0q${w} 9 ${2 * w} 0`} />
              {Array.from({ length: i * 2 + 4 }, (_, j) => {
                const a = j / (i * 2 + 3);
                return smallLight(w * (2 * a - 1), 18 * a * (1 - a), 0.7 + 0.35 * r(), j);
              })}
            </g>
          );
        })}
        <circle cy="-106" r="18" fill="url(#wn-sun)" opacity=".5" />
        <path transform="translate(0 -106)" d="M0-7L1.7-2 7-2 2.8 1.4 4.2 6 0 3-4.2 6-2.8 1.4-7-2-1.7-2Z" fill="#ffe2a1" />
        <ellipse rx="39" ry="4" fill="#13202b" opacity=".5" />
      </g>
      <path d="M0 162Q78 146 166 184Q317 153 485 172T726 170T902 171T1000 149V190H0Z" fill="#2a3e4b" />
      {FRONT_PINES.map(([x, y, h]) => pine(x, y, h, 2, 1.07))}
      <path fill="#182731" d="M0 166Q129 187 220 181T451 185T693 183T886 177T1000 158V190H0Z" />
      <path fill="#0d1318" opacity=".14" d="M0 0H1000V190H0Z" />
    </svg>
  );
});

export function WinterLandscape() {
  const active = useWinterActive('wood');
  if (!active) return null;
  return <WinterLandscapeSvg />;
}
