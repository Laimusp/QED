"""A timeline of one SVG scene -> CSS keyframes that GitHub plays inside an <img>: no script, no external file.

Every animated element is a Track: keys in seconds, each with the full state and the easing of the segment that
starts at it. The state at 0 s is also written as SVG attributes, so the picture without CSS animation (reduced
motion, a renderer without CSS) is exactly the first frame. Every track repeats with the scene's period and must end
in its first state, so the loop has no seam; a track may break that rule only where the scene says it jumps unseen.
"""
import math

EASE = {
    'io': 'cubic-bezier(.65,0,.35,1)',    # in-out cubic: moves between places
    'soft': 'cubic-bezier(.45,0,.55,1)',  # in-out quad: long camera and graph drifts
    'out': 'cubic-bezier(.16,1,.3,1)',    # expo out: things arriving and settling
    'out3': 'cubic-bezier(.33,1,.68,1)',  # cubic out: a short reveal
    'in': 'cubic-bezier(.7,0,.84,0)',     # expo in: things leaving
    'in3': 'cubic-bezier(.32,0,.67,0)',   # cubic in: a pen gathering speed
    'pen': 'cubic-bezier(.5,0,.15,1)',    # a pen stroke: quick start, long landing
    'lin': 'linear',
    'step': 'step-end',
}

DEFAULTS = {'x': 0.0, 'y': 0.0, 'r': 0.0, 'sx': 1.0, 'sy': 1.0, 'o': 1.0, 'dash': None, 'fill': None, 'stroke': None}
EPS = 0.004


def bezier(ease):
    """The CSS cubic-bezier as a function of progress, for sampled keys."""
    if ease in ('lin', None):
        return lambda u: u
    if ease == 'step':
        return lambda u: 0.0 if u < 1 else 1.0
    a, b, c, d = (float(v) for v in EASE[ease][len('cubic-bezier('):-1].split(','))

    def f(u):
        if u <= 0 or u >= 1:
            return min(max(u, 0.0), 1.0)
        lo, hi = 0.0, 1.0
        for _ in range(40):
            s = (lo + hi) / 2
            x = 3 * a * s * (1 - s) ** 2 + 3 * c * s * s * (1 - s) + s ** 3
            lo, hi = (s, hi) if x < u else (lo, s)
        s = (lo + hi) / 2
        return 3 * b * s * (1 - s) ** 2 + 3 * d * s * s * (1 - s) + s ** 3
    return f


def num(v, digits=2):
    s = f'{v:.{digits}f}'.rstrip('0').rstrip('.')
    return '0' if s in ('-0', '') else s


class Track:
    def __init__(self, scene, name, **state):
        self.scene, self.name = scene, name
        first = dict(DEFAULTS)
        for k, v in state.items():
            if k == 's':
                first['sx'] = first['sy'] = v
            else:
                first[k] = v
        self.keys = [[0.0, first, 'lin']]
        self.jump_ok = False

    # ---- building, in time order -------------------------------------------------------------------------
    @property
    def state(self):
        return dict(self.keys[-1][1])

    def _merge(self, props):
        new = self.state
        for k, v in props.items():
            if k == 's':
                new['sx'] = new['sy'] = v
            else:
                new[k] = v
        return new

    def _at(self, t):
        last = self.keys[-1]
        if t < last[0] - 1e-9:
            raise ValueError(f'{self.name}: key at {t:.3f} s before {last[0]:.3f} s')
        if t > last[0] + 1e-9:
            self.keys.append([t, dict(last[1]), 'lin'])

    def to(self, t, dur, ease='io', **props):
        """From the current state at t to props at t + dur."""
        self._at(t)
        self.keys[-1][2] = ease
        if dur <= 0:
            raise ValueError(f'{self.name}: zero move, use set()')
        self.keys.append([t + dur, self._merge(props), 'lin'])
        return self

    def set(self, t, **props):
        """An instant change at t (the old state holds until t)."""
        last = self.keys[-1]
        if abs(last[0] - t) < 1e-9 and len(self.keys) > 1:
            t = t + EPS
        self._at(t - EPS if t - EPS > last[0] else last[0])
        self.keys[-1][2] = 'step'
        self.keys.append([max(t, self.keys[-1][0] + EPS), self._merge(props), 'lin'])
        return self

    def hold(self, t):
        self._at(t)
        return self

    def follow(self, t, dur, fn, ease='io', samples=28, **ranges):
        """Move along fn(p) -> (x, y) for the eased progress p; other props run from a to b with the same progress,
        or follow a function of (time fraction u, progress p).

        Keys are sampled evenly in time and joined linearly, so the speed along the curve follows the ease."""
        self._at(t)
        warp = bezier(ease)
        for i in range(1, samples + 1):
            u = i / samples
            p = warp(u)
            x, y = fn(p)
            step = {'x': x, 'y': y}
            for k, v in ranges.items():
                step[k] = v(u, p) if callable(v) else v[0] + (v[1] - v[0]) * p
            self.keys[-1][2] = 'lin'
            self.keys.append([t + dur * u, self._merge(step), 'lin'])
        return self

    # ---- output --------------------------------------------------------------------------------------------
    def close(self, period):
        self._at(period)
        if not self.jump_ok and not same(self.keys[0][1], self.keys[-1][1]):
            raise ValueError(f'{self.name}: ends in {diff(self.keys[0][1], self.keys[-1][1])} instead of its first state')
        if self.keys[-1][0] > period + 1e-6:
            raise ValueError(f'{self.name}: key after the period ({self.keys[-1][0]:.3f} s)')

    def used(self):
        u = set()
        for _, st, _ in self.keys:
            for k in ('x', 'y'):
                if abs(st[k]) > 1e-9:
                    u.add('t')
            if abs(st['r']) > 1e-9:
                u.add('r')
            if abs(st['sx'] - 1) > 1e-9 or abs(st['sy'] - 1) > 1e-9:
                u.add('s')
            for k in ('o', 'dash', 'fill', 'stroke'):
                if st[k] != self.keys[0][1][k] or (k == 'o' and st[k] != 1.0):
                    u.add(k)
        return u

    def css_transform(self, st, u):
        parts = []
        if 't' in u:
            parts.append(f'translate({num(st["x"])}px,{num(st["y"])}px)')
        if 'r' in u:
            parts.append(f'rotate({num(st["r"])}deg)')
        if 's' in u:
            sx, sy = num(st['sx'], 4), num(st['sy'], 4)
            parts.append(f'scale({sx})' if sx == sy else f'scale({sx},{sy})')
        return ' '.join(parts)

    def attrs(self):
        """SVG attributes of the first state."""
        st, u = self.keys[0][1], self.used()
        out = []
        tf = []
        if 't' in u and (abs(st['x']) > 1e-9 or abs(st['y']) > 1e-9):
            tf.append(f'translate({num(st["x"])} {num(st["y"])})')
        if 'r' in u and abs(st['r']) > 1e-9:
            tf.append(f'rotate({num(st["r"])})')
        if 's' in u and (abs(st['sx'] - 1) > 1e-9 or abs(st['sy'] - 1) > 1e-9):
            sx, sy = num(st['sx'], 4), num(st['sy'], 4)
            tf.append(f'scale({sx})' if sx == sy else f'scale({sx} {sy})')
        if tf:
            out.append(f'transform="{" ".join(tf)}"')
        if st['o'] != 1.0:
            out.append(f'opacity="{num(st["o"], 3)}"')
        if st['dash'] is not None:
            out.append(f'stroke-dashoffset="{num(st["dash"], 4)}"')
        if st['fill'] is not None:
            out.append(f'fill="{st["fill"]}"')
        if st['stroke'] is not None:
            out.append(f'stroke="{st["stroke"]}"')
        return ' '.join(out)

    def keyframes(self, period):
        u = self.used()
        frames, last_pct = [], -1.0
        for i, (t, st, ease) in enumerate(self.keys):
            pct = round(t / period * 100, 4)
            if pct <= last_pct:
                pct = round(last_pct + 0.0001, 4)
            last_pct = pct
            decl = []
            if u & {'t', 'r', 's'}:
                decl.append(f'transform:{self.css_transform(st, u)}')
            if 'o' in u:
                decl.append(f'opacity:{num(st["o"], 3)}')
            if 'dash' in u:
                decl.append(f'stroke-dashoffset:{num(st["dash"], 4)}')
            if 'fill' in u:
                decl.append(f'fill:{st["fill"]}')
            if 'stroke' in u:
                decl.append(f'stroke:{st["stroke"]}')
            if i + 1 < len(self.keys) and ease != 'lin':
                decl.append(f'animation-timing-function:{EASE[ease]}')
            frames.append((pct, ';'.join(decl)))
        # merge neighbours with one declaration list into a selector list where possible (smaller files)
        merged = {}
        order = []
        for pct, decl in frames:
            if decl not in merged:
                merged[decl] = []
                order.append(decl)
            merged[decl].append(pct)
        body = ''.join(f'{",".join(num(p, 4) + "%" for p in merged[d])}{{{d}}}' for d in order)
        return f'@keyframes {self.name}{{{body}}}'


def same(a, b):
    return not diff(a, b)


def diff(a, b):
    out = {}
    for k in a:
        va, vb = a[k], b[k]
        if isinstance(va, float) and isinstance(vb, float):
            if abs(va - vb) > 1e-6:
                out[k] = (va, vb)
        elif va != vb:
            out[k] = (va, vb)
    return out


class Scene:
    def __init__(self, period):
        self.period = period
        self.tracks = []

    def track(self, **state):
        tr = Track(self, f'k{len(self.tracks)}', **state)
        self.tracks.append(tr)
        return tr

    def anim(self, tr, content, at=(0, 0)):
        """An element moved by tr; its transforms turn and scale about `at` (content is drawn in place)."""
        px, py = at
        inner = content if (px, py) == (0, 0) else f'<g transform="translate({num(-px)} {num(-py)})">{content}</g>'
        g = f'<g class="{tr.name}" {tr.attrs()}>{inner}</g>'.replace(' >', '>')
        return g if (px, py) == (0, 0) else f'<g transform="translate({num(px)} {num(py)})">{g}</g>'

    def css(self):
        for tr in self.tracks:
            tr.close(self.period)
        rules = ''.join(f'.{tr.name}{{animation:{tr.name} {num(self.period, 3)}s linear infinite}}' for tr in self.tracks)
        frames = '\n'.join(tr.keyframes(self.period) for tr in self.tracks)
        return f'@media (prefers-reduced-motion:no-preference){{\n{rules}\n{frames}\n}}'


def lerp(a, b, u):
    return a + (b - a) * u


def cubic(p0, p1, p2, p3):
    """A cubic Bezier as a function of u, plus its length table for constant speed."""
    def at(u):
        v = 1 - u
        return (v ** 3 * p0[0] + 3 * v * v * u * p1[0] + 3 * v * u * u * p2[0] + u ** 3 * p3[0],
                v ** 3 * p0[1] + 3 * v * v * u * p1[1] + 3 * v * u * u * p2[1] + u ** 3 * p3[1])
    n = 200
    pts = [at(i / n) for i in range(n + 1)]
    acc = [0.0]
    for i in range(n):
        acc.append(acc[-1] + math.dist(pts[i], pts[i + 1]))

    def even(s):
        """Point at the fraction s of the length."""
        target = s * acc[-1]
        lo = 0
        while lo < n and acc[lo + 1] < target:
            lo += 1
        seg = acc[lo + 1] - acc[lo] or 1
        u = (lo + (target - acc[lo]) / seg) / n
        return at(min(max(u, 0.0), 1.0))
    even.length = acc[-1]
    even.at = at
    return even
