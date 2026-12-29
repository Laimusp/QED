/**
 * Brand marks of the three harnesses — Claude Code, Codex (OpenAI Blossom), and Antigravity (T-416).
 *
 * ViewBox: 24 × 24, optically centred and weight-matched across 14–80 px (min safe margin 0.58 u).
 * - Claude Code: 12-ray Anthropic mark in dark-adapted terracotta (`--brand-claude`, #e58867).
 * - Codex: 6-petal hexagonal OpenAI Blossom in dark-adapted silver-white (`--brand-codex`, #bbbcbf).
 * - Antigravity: IDE arch clipped over Google brand colour layers lightened 14% for dark graphite.
 *
 * Self-contained and dependency-free (mirrors `state.tsx`): sibling screens (limits, settings, accounts,
 * providers) import `IcHarness` or `IcClaude` / `IcCodex` / `IcAntigravity` directly from `../icons2`.
 * Each Antigravity instance scopes its `<clipPath>` and `<filter>` ids via `useId()` so multiple icons on
 * the same page (including inside hidden folds) never collide.
 */
import { useId, type ReactElement } from 'react';
import type { IconProps } from './Icon';

/** Mirrors `AgentKind` / `HelperId` from `src/shared/api.ts`; kept local so `icons2` stays dependency-free. */
export type HarnessKind = 'claude' | 'codex' | 'antigravity';

export const HARNESS_KINDS = ['claude', 'codex', 'antigravity'] as const;
export const HARNESS_NAMES = ['Claude', 'Codex', 'Antigravity'] as const;

export interface HarnessIconProps extends IconProps {
  /** Colour mode: `'brand'` (default — official dark-adapted brand colours) or `'mono'` (`currentColor`). */
  tone?: 'brand' | 'mono';
}

const CLAUDE_PATH =
  'M11.376 24L10.776 23.544L10.44 22.8L10.776 21.312L11.16 19.392L11.472 17.856L11.76 15.96' +
  'L11.928 15.336L11.904 15.288L11.784 15.312L10.344 17.28L8.16 20.232L6.432 22.056' +
  'L6.024 22.224L5.304 21.864L5.376 21.192L5.784 20.616L8.16 17.568L9.6 15.672L10.536 14.592' +
  'L10.512 14.448H10.464L4.128 18.576L3 18.72L2.496 18.264L2.568 17.52L2.808 17.28L4.704 15.96' +
  'L9.432 13.32L9.504 13.08L9.432 12.96H9.192L8.4 12.912L5.712 12.84L3.384 12.744L1.104 12.624' +
  'L0.528 12.504L0 11.784L0.048 11.424L0.528 11.112L1.224 11.16L2.736 11.28L5.016 11.424' +
  'L6.672 11.52L9.12 11.784H9.504L9.552 11.616L9.432 11.52L9.336 11.424L6.96 9.84L4.416 8.16' +
  'L3.072 7.176L2.352 6.672L1.992 6.216L1.848 5.208L2.496 4.488L3.384 4.56L3.6 4.608' +
  'L4.488 5.304L6.384 6.768L8.88 8.616L9.24 8.904L9.408 8.808V8.736L9.24 8.472L7.896 6.024' +
  'L6.456 3.528L5.808 2.496L5.64 1.872C5.576 1.656 5.544 1.416 5.544 1.152L6.288 0.144001' +
  'L6.696 0L7.704 0.144001L8.112 0.504001L8.736 1.92L9.72 4.152L11.28 7.176L11.736 8.088' +
  'L11.976 8.904L12.072 9.168H12.24V9.024L12.36 7.296L12.6 5.208L12.84 2.52L12.912 1.752' +
  'L13.296 0.840001L14.04 0.360001L14.616 0.624001L15.096 1.32L15.024 1.752L14.76 3.6' +
  'L14.184 6.504L13.824 8.472H14.04L14.28 8.208L15.264 6.912L16.92 4.848L17.64 4.032' +
  'L18.504 3.12L19.056 2.688H20.088L20.832 3.816L20.496 4.992L19.44 6.336L18.552 7.464' +
  'L17.28 9.168L16.512 10.536L16.584 10.632H16.752L19.608 10.008L21.168 9.744L22.992 9.432' +
  'L23.832 9.816L23.928 10.2L23.592 11.016L21.624 11.496L19.32 11.952L15.888 12.768' +
  'L15.84 12.792L15.888 12.864L17.424 13.008L18.096 13.056H19.728L22.752 13.272L23.544 13.8' +
  'L24 14.424L23.928 14.928L22.704 15.528L21.072 15.144L17.232 14.232L15.936 13.92H15.744' +
  'V14.016L16.848 15.096L18.84 16.896L21.36 19.224L21.48 19.8L21.168 20.28L20.832 20.232' +
  'L18.624 18.552L17.76 17.808L15.84 16.2H15.72V16.368L16.152 17.016L18.504 20.544' +
  'L18.624 21.624L18.456 21.96L17.832 22.176L17.184 22.056L15.792 20.136L14.376 17.952' +
  'L13.224 16.008L13.104 16.104L12.408 23.352L12.096 23.712L11.376 24Z';

const BLOSSOM_PATH =
  'M508.749 317.399C516.777 287.314 508.991 253.884 485.389 230.282C461.788 206.681 428.36 198.895 398.273 206.923' +
  'C376.231 184.928 343.39 174.956 311.148 183.596C278.906 192.234 255.45 217.292 247.36 247.361' +
  'C217.291 255.451 192.233 278.91 183.595 311.149C174.957 343.391 184.927 376.232 206.924 398.274' +
  'C198.896 428.359 206.683 461.789 230.284 485.391C253.885 508.992 287.313 516.779 317.401 508.75' +
  'C339.442 530.745 372.286 540.717 404.525 532.079C436.767 523.441 460.223 498.384 468.313 468.315' +
  'C498.383 460.224 523.44 436.766 532.078 404.526C540.716 372.285 530.747 339.443 508.749 317.402V317.399Z' +
  'M470.899 244.776C486.892 260.77 493.488 282.601 490.687 303.412L415.577 260.046' +
  'C412.411 258.218 408.509 258.218 405.345 260.046L317.401 310.82V277.526' +
  'C317.401 275.191 318.652 273.005 320.676 271.837L387.644 233.174' +
  'C414.178 218.353 448.346 222.223 470.901 244.776H470.899Z' +
  'M357.837 311.144L398.275 334.491V381.185L357.837 404.532L317.398 381.185V334.491L357.837 311.144Z' +
  'M264.776 269.693C265.207 239.305 285.644 211.649 316.453 203.393C338.3 197.54 360.505 202.744 377.127 215.573' +
  'L302.014 258.937C298.848 260.764 296.898 264.144 296.898 267.798V369.346L268.065 352.699' +
  'C266.043 351.531 264.776 349.353 264.776 347.017V269.691V269.693Z' +
  'M203.391 316.454C209.244 294.608 224.854 277.978 244.276 269.999V356.73' +
  'C244.276 360.384 246.226 363.763 249.392 365.591L337.337 416.365L308.503 433.013' +
  'C306.481 434.181 303.961 434.188 301.939 433.02L234.971 394.357' +
  'C208.868 378.789 195.138 347.261 203.391 316.454Z' +
  'M244.775 470.9C228.781 454.906 222.186 433.075 224.986 412.264L300.096 455.63' +
  'C303.263 457.457 307.164 457.457 310.328 455.63L398.273 404.856V438.149' +
  'C398.273 440.485 397.022 442.671 394.997 443.839L328.029 482.502' +
  'C301.495 497.322 267.327 493.452 244.772 470.9H244.775Z' +
  'M450.897 445.982C450.466 476.371 430.029 504.027 399.22 512.283C377.373 518.136 355.168 512.932 338.547 500.102' +
  'L413.659 456.738C416.826 454.911 418.775 451.532 418.775 447.877V346.329L447.609 362.977' +
  'C449.631 364.145 450.897 366.323 450.897 368.659V445.985V445.982Z' +
  'M512.282 399.221C506.429 421.068 490.819 437.697 471.397 445.676V358.946' +
  'C471.397 355.292 469.448 351.912 466.281 350.085L378.336 299.311L407.17 282.663' +
  'C409.192 281.495 411.712 281.487 413.734 282.655L480.702 321.318' +
  'C506.805 336.887 520.536 368.415 512.282 399.221Z';

const AG_ARCH_PATH =
  'M144.248 149.062c7.5 5.626 18.75 1.876 8.437-8.437-30.937-30-24.375-112.5-62.812-112.5' +
  '-38.438 0-31.875 82.5-62.813 112.5-11.25 11.25.938 14.063 8.438 8.437' +
  ' 29.062-19.687 27.187-54.375 54.375-54.375 27.187 0 25.312 34.688 54.375 54.375Z';

const AG_FILTERS = [
  { id: 'f0', x: 2.49348, y: -26.5423, width: 69.0899, height: 61.2525, blur: 3.89034 },
  { id: 'f1', x: 28.7524, y: -32.0333, width: 135.477, height: 134.313, blur: 18.8078 },
  { id: 'f2', x: -62.2884, y: -21.9253, width: 142.637, height: 127.18, blur: 15.9884 },
  { id: 'f3', x: -52.5697, y: -20.8346, width: 127.582, height: 127.452, blur: 15.9884 },
  { id: 'f4', x: 17.3619, y: 45.4646, width: 116.786, height: 118.715, blur: 15.1937 },
  { id: 'f5', x: -7.44765, y: -60.4737, width: 125.303, height: 122.858, blur: 13.7698 },
  { id: 'f6', x: -27.7086, y: 13.3597, width: 157.119, height: 162.029, blur: 12.297 },
  { id: 'f7', x: 50.4638, y: 16.981, width: 87.3973, height: 83.7738, blur: 11.0036 },
  { id: 'f8', x: 34.2604, y: -28.457, width: 116.701, height: 104.506, blur: 9.29385 },
  { id: 'f9', x: -15.1522, y: -15.9493, width: 77.2941, height: 91.076, blur: 11.5027 },
] as const;

function harnessClass(kind: HarnessKind, tone: 'brand' | 'mono', extra?: string): string {
  const base = `ic ic-harness ic-harness-${kind}${tone === 'mono' ? ' ic-harness-mono' : ''}`;
  return extra ? `${base} ${extra}` : base;
}

/** Anthropic 12-ray brand mark for Claude Code. */
export function IcClaude({ size = 16, tone = 'brand', title, className, ...rest }: HarnessIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={tone === 'mono' ? 'currentColor' : 'var(--brand-claude, #e58867)'}
      className={harnessClass('claude', tone, className)}
      aria-hidden={title ? undefined : true}
      role={title ? 'img' : undefined}
      focusable="false"
      {...rest}
    >
      {title ? <title>{title}</title> : null}
      <g transform="translate(11.83 12.16) scale(0.8708333333) translate(-12 -12)">
        <path d={CLAUDE_PATH} />
      </g>
    </svg>
  );
}

/** OpenAI 6-petal hexagonal Blossom brand mark for Codex. */
export function IcCodex({ size = 16, tone = 'brand', title, className, ...rest }: HarnessIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={tone === 'mono' ? 'currentColor' : 'var(--brand-codex, #bbbcbf)'}
      fillRule="evenodd"
      className={harnessClass('codex', tone, className)}
      aria-hidden={title ? undefined : true}
      role={title ? 'img' : undefined}
      focusable="false"
      {...rest}
    >
      {title ? <title>{title}</title> : null}
      <g transform="translate(12 12) scale(0.0604780813) translate(-357.837 -357.837)">
        <path d={BLOSSOM_PATH} />
      </g>
    </svg>
  );
}

/** Antigravity IDE arch with Google brand colour layers (or solid `currentColor` in mono mode). */
export function IcAntigravity({ size = 16, tone = 'brand', title, className, ...rest }: HarnessIconProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const prefix = `ag-${uid}`;
  const clipId = `${prefix}-clip`;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={tone === 'mono' ? 'currentColor' : 'none'}
      className={harnessClass('antigravity', tone, className)}
      aria-hidden={title ? undefined : true}
      role={title ? 'img' : undefined}
      focusable="false"
      {...rest}
    >
      {title ? <title>{title}</title> : null}
      {tone === 'brand' ? (
        <>
          <defs>
            <clipPath id={clipId}>
              <path d={AG_ARCH_PATH} />
            </clipPath>
            {AG_FILTERS.map((f) => (
              <filter
                key={f.id}
                id={`${prefix}-${f.id}`}
                x={f.x}
                y={f.y}
                width={f.width}
                height={f.height}
                filterUnits="userSpaceOnUse"
                colorInterpolationFilters="sRGB"
              >
                <feGaussianBlur stdDeviation={f.blur} />
              </filter>
            ))}
          </defs>
          <g transform="translate(12 12.32) scale(0.1686087943) translate(-89.6672 -90)">
            <g clipPath={`url(#${clipId})`}>
              <rect width="180" height="180" fill="#3186FF" />
              <g transform="scale(1.607142857) translate(0.0551 -0.945)">
                <g filter={`url(#${prefix}-f0)`}>
                  <ellipse cx="22.7873" cy="26.8098" rx="22.7873" ry="26.8098" transform="matrix(-0.112784 0.99362 -0.99362 -0.112781 66.2473 -15.5344)" fill="#FFE432" />
                </g>
                <g filter={`url(#${prefix}-f1)`}>
                  <ellipse cx="96.491" cy="35.1231" rx="29.5007" ry="30.1492" transform="rotate(76.9243 96.491 35.1231)" fill="#FC413D" />
                </g>
                <g filter={`url(#${prefix}-f2)`}>
                  <ellipse cx="9.02988" cy="41.6647" rx="30.832" ry="39.9417" transform="rotate(74.1257 9.02988 41.6647)" fill="#00B95C" />
                </g>
                <g filter={`url(#${prefix}-f3)`}>
                  <ellipse cx="11.2212" cy="42.8915" rx="30.22" ry="33.2695" transform="rotate(45.6065 11.2212 42.8915)" fill="#00B95C" />
                </g>
                <g filter={`url(#${prefix}-f4)`}>
                  <ellipse cx="75.7546" cy="104.822" rx="29.0177" ry="27.943" transform="rotate(76.9243 75.7546 104.822)" fill="#3186FF" />
                </g>
                <g filter={`url(#${prefix}-f5)`}>
                  <ellipse cx="33.5661" cy="35.4043" rx="33.5661" ry="35.4043" transform="matrix(-0.409539 0.912293 -0.912294 -0.409537 101.25 -15.1674)" fill="#FBBC04" />
                </g>
                <g filter={`url(#${prefix}-f6)`}>
                  <path d="M2.56802 149.695C-15.8116 142.48 15.5987 83.1163 23.4093 63.2203C31.22 43.3244 52.4514 33.0447 70.831 40.26C89.2107 47.4753 110.996 87.2162 103.185 107.112C95.3742 127.008 20.9477 156.91 2.56802 149.695Z" fill="#3186FF" />
                </g>
                <g filter={`url(#${prefix}-f7)`}>
                  <path d="M113.934 75.8079C109.013 81.5509 96.1724 78.6224 85.253 69.2667C74.3335 59.911 69.4704 47.6711 74.391 41.928C79.3116 36.185 92.1525 39.1136 103.072 48.4692C113.991 57.8249 118.855 70.0648 113.934 75.8079Z" fill="#749BFF" />
                </g>
                <g filter={`url(#${prefix}-f8)`}>
                  <ellipse cx="92.611" cy="23.7962" rx="44.2411" ry="27.5016" transform="rotate(34.0763 92.611 23.7962)" fill="#FC413D" />
                </g>
                <g filter={`url(#${prefix}-f9)`}>
                  <ellipse cx="23.4949" cy="29.5887" rx="23.7071" ry="13.7869" transform="rotate(112.516 23.4949 29.5887)" fill="#FFEE48" />
                </g>
              </g>
              <rect width="180" height="180" fill="#e1e6ee" opacity="0.14" />
            </g>
          </g>
        </>
      ) : (
        <g transform="translate(12 12.32) scale(0.1686087943) translate(-89.6672 -90)">
          <path d={AG_ARCH_PATH} />
        </g>
      )}
    </svg>
  );
}

const HARNESS_MAP: Record<HarnessKind, (p: HarnessIconProps) => ReactElement> = {
  claude: IcClaude,
  codex: IcCodex,
  antigravity: IcAntigravity,
};

/** Unified harness brand icon: picks Claude, Codex (OpenAI Blossom), or Antigravity by `agent`. */
export function IcHarness({ agent, ...rest }: HarnessIconProps & { agent: HarnessKind }) {
  const Icon = HARNESS_MAP[agent];
  return <Icon {...rest} />;
}
