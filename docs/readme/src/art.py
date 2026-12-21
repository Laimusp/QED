"""Shared parts of the README pictures: palette, fonts as outlines, the mark «Росчерк», board shapes, cyclic lives."""
import math
from pathlib import Path
from xml.etree import ElementTree

from motion import Scene, cubic, num
from textpath import Font

OUT = Path(__file__).resolve().parents[1]
FONTS = OUT.parents[1] / 'ui/src/fonts'
SANS = FONTS / 'GolosText.woff2'
MONO = FONTS / 'CascadiaMono.woff2'
fonts = {}


def font(weight, mono=False):
    key = (mono, weight)
    if key not in fonts:
        fonts[key] = Font(MONO if mono else SANS, weight)
    return fonts[key]


# ---- palette: the board's warm graphite and statuses (ui/src/styles/tokens.css), the mark's own blue and green ----
BG, COL, CARD, CARD_HI = '#161513', '#1b1917', '#22201e', '#2a2825'
FG0, FG1, FG2 = '#ebe9e6', '#aba69f', '#85817a'
OK, WARN, ACC = '#69bb94', '#d7a955', '#58a6ff'

# The board and the scenes share the same two paths on a 64 × 64 canvas.
MARK = (OUT.parents[1] / 'ui/icon/qed.svg').read_bytes()
group = ElementTree.fromstring(MARK).find('{*}g')
ring, check = group.findall('{*}path')
MARK_FRAME = group.attrib['transform']
BLUE, GREEN = ring.attrib['fill'], check.attrib['fill']
RING, CHECK = ring.attrib['d'], check.attrib['d']
# The check written by a pen: the short stroke grows from its free end to the corner, the long one from the corner
# up. Their union is CHECK exactly; the long one reaches into the short one, so the joint has no seam.
CHECK_SHORT = 'M8 0.25A1.5 1.5 0 0 1 9.5 -1.25H26.25V7.25A1.5 1.5 0 0 1 24.75 8.75H9.5A1.5 1.5 0 0 1 8 7.25Z'
CHECK_LONG = 'M16.25 0V-14.5A1.5 1.5 0 0 1 17.75 -16H24.75A1.5 1.5 0 0 1 26.25 -14.5V0Z'
SHORT_FROM = (8, 3.75)    # where the short stroke starts, in the turned frame
LONG_FROM = (21.25, 0)    # where the long stroke starts


def mark_point(x, y):
    """A point of the turned frame -> the 64 x 64 canvas."""
    c = math.sqrt(0.5)
    return 30.5 + (x - y) * c, 32 + (x + y) * c


def mark_bounds():
    """Ink box of the mark on its 64 x 64 canvas, from the outline itself."""
    pts = []
    for i in range(0, 3600):
        a = math.radians(i / 10)
        for r in (24.5, 13.5):
            pts.append((r * math.cos(a), r * math.sin(a)))
    ring = [(x, y) for x, y in pts if in_ring(x, y)]
    check = [(8, -1.25), (26.25, -1.25), (26.25, 8.75), (8, 8.75), (16.25, -16), (26.25, -16)]
    xs, ys = zip(*[mark_point(x, y) for x, y in ring + check])
    return min(xs), min(ys), max(xs), max(ys)


def in_ring(x, y):
    """Is a point of the turned frame inside the ring outline (the C without the gap)?

    The gap lies between the two cuts: above the line y = 13.5 on the right half, right of x = 11.5 above the axis."""
    r = math.hypot(x, y)
    if r < 13.5 or r > 24.5:
        return False
    return not ((x > 0 and 0 <= y < 13.5) or (y < 0 and x > 11.5))


# ---- words: each glyph of a picture once in <defs>, words place them with <use> ---------------------------------------
class Atlas:
    UNITS = 1000    # a glyph is drawn at 1000 units per em; a word scales it to its size

    def __init__(self):
        self.ids, self.paths = {}, []

    def ref(self, f, name):
        key = (f.key, name)
        if key not in self.ids:
            d = f.glyph_d(name, self.UNITS)
            self.ids[key] = f'g{len(self.paths)}' if d else None
            if d:
                self.paths.append(f'<path id="{self.ids[key]}" d="{d}"/>')
        return self.ids[key]

    def take(self):
        """The <defs> of the glyphs used so far; the next picture starts empty."""
        out = ''.join(self.paths)
        self.ids, self.paths = {}, []
        return f'<defs>{out}</defs>' if out else ''


ATLAS = Atlas()


def _uses(f, items, k):
    return ''.join(f'<use href="#{gid}" x="{round(dx / k)}"/>' for _, name, dx, _ in items if (gid := ATLAS.ref(f, name)))


def text(t, x, y, size=30, color=FG0, weight=600, anchor='start', mono=False, limit=None, tracking=0.0):
    f = font(weight, mono)
    items, w = f.layout(t, size, tracking)
    if limit is not None and w > limit:
        raise ValueError(f'{t!r} needs {w:.1f}, available {limit}')
    x0 = x - w / 2 if anchor == 'middle' else x - w if anchor == 'end' else x
    k = size / Atlas.UNITS
    return f'<g fill="{color}" transform="translate({num(x0)} {num(y)}) scale({num(k, 5)})">{_uses(f, items, k)}</g>'


def letters(t, x, y, size=30, color=FG0, weight=600, mono=False):
    """One element per character, for typing: [(char, svg, left, right)] (blank characters get svg ''), the width."""
    f = font(weight, mono)
    items, w = f.layout(t, size)
    k = size / Atlas.UNITS
    out = []
    for ch, name, dx, adv in items:
        gid = ATLAS.ref(f, name)
        svg = (f'<use href="#{gid}" fill="{color}" transform="translate({num(x + dx)} {num(y)}) scale({num(k, 5)})"/>'
               if gid else '')
        out.append((ch, svg, x + dx, x + dx + adv))
    return out, w


# ---- shapes ----------------------------------------------------------------------------------------------------------


def rrect(x, y, w, h, r, fill, extra=''):
    return f'<rect x="{num(x)}" y="{num(y)}" width="{num(w)}" height="{num(h)}" rx="{num(r)}" fill="{fill}"{extra}/>'


def raised(x, y, w, h, r, fill=CARD):
    """A raised plate as on the board: a dark ring, the plate, light on its top edge."""
    return (f'<rect x="{num(x - 1)}" y="{num(y - 1)}" width="{num(w + 2)}" height="{num(h + 2)}" rx="{num(r + 1)}" fill="#0c0b0a"/>'
            f'{rrect(x, y, w, h, r, fill)}'
            f'<path d="M{num(x + r)} {num(y + 0.75)}H{num(x + w - r)}" stroke="#ffffff" stroke-opacity=".06" stroke-width="1.5"/>')


# Session indicators of the board (ui/src/icons2/state-*.tsx), drawn at 12 px and scaled.
def indicator(kind, cx, cy, size=22):
    k = size / 12
    g = f'<g transform="translate({num(cx - 6 * k)} {num(cy - 6 * k)}) scale({num(k, 4)})">'
    if kind == 'running':
        art = f'<circle cx="6" cy="6" r="4.5" fill="{OK}"/>'
    elif kind == 'waiting':
        art = (f'<circle cx="6" cy="6" r="4.25" fill="none" stroke="{WARN}" stroke-width="1.5"/>'
               f'<path d="M6 1.75a4.25 4.25 0 0 1 0 8.5z" fill="{WARN}"/>')
    elif kind == 'ask':
        art = (f'<circle cx="6" cy="6" r="4.25" fill="none" stroke="{WARN}" stroke-width="1.5"/>'
               f'<circle cx="6" cy="6" r="1.9" fill="{WARN}"/>')
    elif kind == 'starting':
        art = f'<circle cx="6" cy="6" r="4.25" fill="none" stroke="{FG2}" stroke-width="1.5" stroke-dasharray="2.45 2"/>'
    elif kind == 'idle':
        art = f'<circle cx="6" cy="6" r="4.25" fill="none" stroke="{FG2}" stroke-width="1.5"/>'
    else:
        raise ValueError(kind)
    return g + art + '</g>'


# ---- cyclic lives: events in absolute seconds, folded into one period --------------------------------------------------
class Life:
    """Events of one element over any span of time; fold() turns them into a track that repeats with the period."""

    def __init__(self, scene, **first):
        self.scene, self.first, self.events = scene, first, []

    def to(self, t, dur, ease='io', **props):
        self.events.append(('to', t, dur, ease, props))
        return self

    def set(self, t, **props):
        self.events.append(('set', t, 0, None, props))
        return self

    def follow(self, t, dur, fn, ease='io', samples=28, **ranges):
        self.events.append(('follow', t, dur, ease, (fn, samples, ranges)))
        return self

    def fold(self):
        T = self.scene.period
        evs = []
        for kind, t, dur, ease, props in self.events:
            t0 = t % T
            if t0 + dur > T + 1e-9:
                raise ValueError(f'event at {t:.2f} s crosses the loop boundary')
            evs.append((t0, kind, dur, ease, props))
        evs.sort(key=lambda e: e[0])
        # the state at 0 s is the state after one full turn
        state = dict(self.first)
        for t0, kind, dur, ease, props in evs:
            if kind == 'follow':
                fn, samples, ranges = props
                x, y = fn(1.0)
                state.update(x=x, y=y, **{k: v(1.0, 1.0) if callable(v) else v[1] for k, v in ranges.items()})
            else:
                state.update(props)
        tr = self.scene.track(**state)
        for t0, kind, dur, ease, props in evs:
            if kind == 'to':
                tr.to(t0, dur, ease, **props)
            elif kind == 'set':
                tr.set(t0, **props)
            else:
                fn, samples, ranges = props
                tr.follow(t0, dur, fn, ease, samples, **ranges)
        return tr


# ---- output ----------------------------------------------------------------------------------------------------------
def write(name, W, H, sc, title, body, radius=28, background=True):
    css = sc.css() if sc else ''
    bg = rrect(0, 0, W, H, radius, BG) if background else ''
    svg = (f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}" role="img" aria-label="{title}">\n'
           f'<title>{title}</title>\n<style>\n{css}\n</style>\n{ATLAS.take()}\n{bg}\n{body}\n</svg>\n')
    (OUT / f'{name}.svg').write_text(svg, encoding='utf-8', newline='\n')
    print(f'{name}.svg: {len(svg.encode()) / 1024:.1f} КБ, цикл {sc.period if sc else 0:g} с')


def mark():
    (OUT / 'mark.svg').write_bytes(MARK)
