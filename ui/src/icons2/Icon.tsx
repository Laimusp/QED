/**
 * Base for the QED icon set v2.
 *
 * Grid: 20 × 20, safe area 2.5…17.5 (1.5 px of air on every side), stroke 1.75, round caps/joins, `currentColor`.
 * Sizes: 20 in toolbars/headers, 16 inside cards/chips/tabs. At ≤ 16 px the stroke is bumped to 2 so the
 * rendered weight stays optically equal (16/20 × 2 = 1.6 px vs 1.75 px) — otherwise small icons look lighter.
 * Status indicators (`Dot`) live on a 12-grid with stroke 1.5 and default to 12 px.
 *
 * `title` makes the icon an image with an accessible name; without it the icon is decorative (`aria-hidden`).
 */
import type { ReactNode, SVGProps } from 'react';

export interface IconProps extends Omit<SVGProps<SVGSVGElement>, 'children' | 'width' | 'height'> {
  /** CSS pixels; the viewBox scales. Default 20 (icons) / 12 (status dots). */
  size?: number;
  /** Accessible name; omit for decorative icons. */
  title?: string;
}

interface BaseProps extends IconProps {
  children: ReactNode;
  viewBox: string;
  defaultSize: number;
  defaultStroke: number;
}

function Base({ size, title, className, strokeWidth, children, viewBox, defaultSize, defaultStroke, ...rest }: BaseProps) {
  const px = size ?? defaultSize;
  // optical compensation: small renders get a slightly thicker stroke (see file header)
  const sw = strokeWidth ?? (defaultSize === 20 && px <= 16 ? 2 : defaultStroke);
  return (
    <svg
      width={px}
      height={px}
      viewBox={viewBox}
      fill="none"
      stroke="currentColor"
      strokeWidth={sw}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className ? `ic ${className}` : 'ic'}
      aria-hidden={title ? undefined : true}
      role={title ? 'img' : undefined}
      focusable="false"
      {...rest}
    >
      {title ? <title>{title}</title> : null}
      {children}
    </svg>
  );
}

/** 20-grid icon shell (stroke 1.75, default 20 px). */
export function Svg(p: IconProps & { children: ReactNode }) {
  return <Base viewBox="0 0 20 20" defaultSize={20} defaultStroke={1.75} {...p} />;
}

/** 12-grid status indicator shell (stroke 1.5, default 12 px). */
export function Dot(p: IconProps & { children: ReactNode }) {
  return <Base viewBox="0 0 12 12" defaultSize={12} defaultStroke={1.5} {...p} />;
}
