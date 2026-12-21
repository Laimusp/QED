/**
 * Zoom inside an HTML page of the viewer (T-309): the page lives in a sandboxed frame (T-299, its own document), so the
 * board's zoom never reaches it and a pinch or Ctrl + the wheel over it would zoom the whole board instead. A small
 * script put first into the page zooms the page itself (CSS `zoom` of its root): two fingers, Ctrl + the wheel, a
 * touchpad's pinch, Ctrl + / − / 0. The page's own scripts and layout are not touched; a page whose CSP forbids inline
 * scripts simply does not zoom.
 */

/** The script and the style put into the page. Plain ES5 of any browser: it runs inside the page, not in the board's bundle. */
export const PAGE_ZOOM_SNIPPET =
  '<style>html{touch-action:pan-x pan-y}</style>' +
  '<script>(function(){var z=1,d0=0,z0=1,el=document.documentElement;' +
  'function set(n){z=Math.min(5,Math.max(0.25,n));el.style.zoom=Math.abs(z-1)<0.01?"":String(z);}' +
  'function dist(t){return Math.hypot(t[0].clientX-t[1].clientX,t[0].clientY-t[1].clientY);}' +
  'addEventListener("wheel",function(e){if(!e.ctrlKey&&!e.metaKey)return;e.preventDefault();var d=Math.max(-250,Math.min(250,e.deltaMode===1?e.deltaY*16:e.deltaY));set(z*Math.exp(-d*(Math.abs(d)<40?0.01:0.002)));},{passive:false});' +
  'addEventListener("keydown",function(e){if(!(e.ctrlKey||e.metaKey)||e.altKey)return;var k=e.key;if(k==="+"||k==="="){e.preventDefault();set(z*1.1);}else if(k==="-"||k==="_"){e.preventDefault();set(z/1.1);}else if(k==="0"){e.preventDefault();set(1);}});' +
  'addEventListener("touchstart",function(e){if(e.touches.length===2){d0=dist(e.touches);z0=z;}},{passive:true});' +
  'addEventListener("touchmove",function(e){if(e.touches.length===2&&d0>8){e.preventDefault();set(z0*dist(e.touches)/d0);}},{passive:false});' +
  'addEventListener("touchend",function(e){if(e.touches.length<2)d0=0;});' +
  'document.addEventListener("gesturestart",function(e){e.preventDefault();});' +
  '})();</script>';

/** The page with the zoom snippet first in its <head> (after `<head …>`; none — at its very start, after a doctype). */
export function withPageZoom(html: string): string {
  const head = /<head(?:\s[^>]*)?>/i.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + PAGE_ZOOM_SNIPPET + html.slice(head.index + head[0].length);
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  const at = doctype ? doctype[0].length : 0;
  return html.slice(0, at) + PAGE_ZOOM_SNIPPET + html.slice(at);
}
