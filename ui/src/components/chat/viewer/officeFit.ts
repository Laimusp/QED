/**
 * How a Word page or a slide sits on the viewer's stage (T-309): the scale of «100 %» of the head, before the person's
 * own zoom. No DOM: the stages feed it sizes.
 */

/** The room around a page or a slide: a finger gets the screen nearly edge to edge, a PC — air around the paper. */
export const PAGE_GAP_TOUCH = 8;
export const PAGE_GAP_PC = 24;

/**
 * A Word page at «100 %»: as wide as the stage less its gaps, never past its own size (a page on a wide screen keeps
 * Word's 100 %; on a phone A4 of 794 px comes down to ~374). 0 or less of anything → 1 (nothing to fit yet).
 */
export function fitPage(pageW: number, stageW: number, gap: number): number {
  const room = stageW - 2 * gap;
  if (!(pageW > 0) || !(room > 0)) return 1;
  return Math.min(1, room / pageW);
}

/**
 * A slide at «100 %»: whole on the stage — by its width on a phone held upright, by its height on a wide screen or a
 * phone on its side; a slide may grow past its own size (a 960 px slide on a 1440 px screen), up to 2 ×.
 */
export function fitSlide(slide: { w: number; h: number }, stage: { w: number; h: number }, gap: number): number {
  const rw = stage.w - 2 * gap;
  const rh = stage.h - 2 * gap;
  if (!(slide.w > 0) || !(slide.h > 0) || !(rw > 0)) return 1;
  const byW = rw / slide.w;
  const byH = rh > 0 ? rh / slide.h : byW;
  return Math.min(2, byW, Math.max(byH, byW * 0.5));
}

/**
 * The slide that counts as shown in a ribbon: the last one whose top is above a line a third down the stage (a slide
 * scrolled half past still counts until the next takes the line). `tops` — each slide's top relative to the stage's
 * top, in order. 0 for an empty list.
 */
export function currentSlide(tops: readonly number[], stageH: number): number {
  const line = stageH / 3;
  let cur = 0;
  for (let i = 0; i < tops.length; i++) {
    if (tops[i] <= line) cur = i;
    else break;
  }
  return cur;
}
