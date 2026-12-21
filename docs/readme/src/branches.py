"""branches.svg: every task in a branch of its own; the graph runs to the left as time goes on.

Main is the ring's blue line. A task forks from it into its own copy of the project and merges back with the check
of the mark. Its title and agent stand right of its pen, where the future is covered. Two branches that change one
place turn warm until the first of them merges (ui/design/plans.md); a task that builds on an earlier decision draws
«опирается на» from that check to its fork. The strip repeats every W px and moves by W in one loop, so the loop has no
seam. Words of the strip fade with age: the far left keeps lines and checks only. Lanes never cross.
"""
from art import (BG, BLUE, CHECK_LONG, CHECK_SHORT, FG0, FG1, FG2, GREEN, LONG_FROM, OK, SHORT_FROM, WARN, Life, font,
                 text, write)
from motion import Scene, bezier, num

W, H = 720, 320
T = 36.0
V = W / T                    # px per second
XP = W - 214                 # the pens: now; their words stand right of them
MAIN_Y = 178
LANE_Y = {'A': 58, 'B': 118, 'C': 238}
BEND = 44                    # px of a fork or a merge
START = 11.0                 # the loop starts at this second of the story
STRIP_LIVE = 18.0            # leave room for the full label to fade before it reaches the left edge
COMMIT_EVERY = 2.5
CHECK_K = 0.78

# (title, agent, lane, fork, merge): seconds of the story
BRANCHES = [
    ('Обложки', 'Antigravity', 'C', 0.0, 15.0),
    ('Громкость', 'Codex', 'A', 3.0, 21.0),
    ('Таймер сна', 'Claude Code', 'B', 6.0, 17.0),
    ('Поиск треков', 'Claude Code', 'B', 22.0, 30.0),
    ('Эквалайзер', 'Claude Code', 'C', 27.0, 34.0),
]
OVERLAP = ('Таймер сна', 'Громкость', 9.0, 'одно место: volume.ts')     # warm until the first of them merges
MEMORY = ('Громкость', 'Эквалайзер')                                    # the later task builds on that decision
SCHEDULED = ('Обложки', '10:00')                                       # started by its time
CLOCK = '<circle cx="10" cy="10" r="7"/><path d="M10 6.5V10l2.5 1.5"/>'


def scene_t(s):
    return (s - START) % T


def px(t):
    """x in the strip (its middle copy) of what the pens write at second t of the loop."""
    return XP + V * t


def ks(a, b, margin=3.0):
    """The copies of the strip ever in sight for marks between seconds a and b of its middle copy: copy k shows them
    at a + k T .. b + k T, and the eye sees from XP / V seconds back to now."""
    lo = -XP / V - margin
    return [k for k in range(-3, 3) if b + k * T >= lo and a + k * T <= T]


def move(life, t, dur, ease, a, b):
    """life.to(t, dur, ease, **b) from the values a; a move across the end of the loop goes in linear pieces."""
    t0 = t % T
    if t0 + dur <= T + 1e-9:
        life.to(t, dur, ease, **b)
        return
    if any(isinstance(v, str) for v in b.values()):
        raise ValueError(f'a colour change at {t:.2f} s crosses the end of the loop')
    warp = (lambda u: u) if ease == 'lin' else bezier(ease)
    n = 1 if ease == 'lin' else 12
    us = sorted({i / n for i in range(n + 1)} | {(T - t0) / dur})
    for u0, u1 in zip(us, us[1:]):
        if u1 - u0 < 1e-6:
            continue
        start = t0 + dur * u0
        if start >= T - 1e-9:
            start -= T
        p = warp(u1)
        life.to(start, dur * (u1 - u0), 'lin', **{k: a[k] + (b[k] - a[k]) * p for k in b})


def s_curve(u, a, b):
    """y of the bend (0,a) (.5,a) (.5,b) (1,b) where its x is u."""
    lo, hi = 0.0, 1.0
    for _ in range(40):
        s = (lo + hi) / 2
        x = 1.5 * s * (1 - s) ** 2 + 1.5 * s * s * (1 - s) + s ** 3
        lo, hi = (s, hi) if x < u else (lo, s)
    s = (lo + hi) / 2
    return a + (b - a) * (3 * s * s * (1 - s) + s ** 3)


class Branch:
    def __init__(self, title, agent, lane, fork, merge):
        self.title, self.agent, self.y = title, agent, LANE_Y[lane]
        self.t0 = scene_t(fork)
        self.t1 = self.t0 + (merge - fork)          # may pass the end of the loop: the next copy draws it
        self.x0, self.x1 = px(self.t0), px(self.t1)
        self.t_on, self.t_off = self.t0 + BEND / V, self.t1 - BEND / V

    def bend_out(self, dx):
        x, y, b = self.x0 + dx, self.y, BEND
        return f'M{num(x)} {MAIN_Y}C{num(x + b / 2)} {MAIN_Y} {num(x + b / 2)} {y} {num(x + b)} {y}'

    def bend_in(self, dx, from_x=None):
        x, y, b = self.x1 + dx, self.y, BEND
        head = f'M{num(from_x + dx)} {y}' if from_x is not None else ''
        return f'{head}H{num(x - b)}C{num(x - b / 2)} {y} {num(x - b / 2)} {MAIN_Y} {num(x)} {MAIN_Y}'

    def y_at(self, x):
        if x <= self.x0 or x >= self.x1:
            return MAIN_Y
        if x < self.x0 + BEND:
            return s_curve((x - self.x0) / BEND, MAIN_Y, self.y)
        if x > self.x1 - BEND:
            return s_curve((x - self.x1 + BEND) / BEND, self.y, MAIN_Y)
        return self.y


class Graph:
    def __init__(self):
        self.sc = Scene(T)
        self.branches = [Branch(*b) for b in BRANCHES]
        self.by = {b.title: b for b in self.branches}
        a, b, t, _ = OVERLAP
        self.warm = (scene_t(t), min(self.by[a].t1, self.by[b].t1))     # the overlap, seconds of the loop

    # ---- the strip: copies W apart; the copy 0 is drawn from this loop's seconds ----------------------------------
    def pop(self, t, make, at, live=None, span=None):
        """A mark of one moment: it grows as the pens pass it; words fade with age. Each copy turns about its own point;
        span is where the mark lies, in seconds of the copy 0, when that is not t."""
        span = span or (t, t)
        life = Life(self.sc, s=1.0, o=1.0)
        life.set(min(span[0], t) - 0.6, s=0.0, o=1.0)        # unseen until its moment, also where it comes out first
        move(life, t, 0.5, 'out', {'s': 0.0}, {'s': 1.0})
        if live is not None:
            move(life, t + live, 1.2, 'out3', {'o': 1.0}, {'o': 0.0})
        tr = life.fold()
        x, y = at
        return ''.join(self.sc.anim(tr, make(k * W), at=(x + k * W, y)) for k in ks(*span))

    def check(self, t, x):
        """The merge: the check of the mark, written like in the mark, the short stroke and then the long one."""
        sc = self.sc
        short, long_ = Life(sc, sx=1.0), Life(sc, sy=1.0)
        short.set(t - 0.9, sx=0.0)
        long_.set(t - 0.9, sy=0.0)
        move(short, t - 0.08, 0.2, 'in3', {'sx': 0.0}, {'sx': 1.0})
        move(long_, t + 0.12, 0.36, 'out', {'sy': 0.0}, {'sy': 1.0})
        s_tr, l_tr = short.fold(), long_.fold()
        halo = f'fill="{BG}" stroke="{BG}" stroke-width="{num(5 / CHECK_K)}" stroke-linejoin="round"'
        out = ''
        for k in ks(t, t):
            frame = f'translate({num(x + k * W)} {MAIN_Y}) scale({CHECK_K}) rotate(45) translate(-18.97 1.78)'
            out += (f'<g transform="{frame}">'
                    + sc.anim(s_tr, f'<path d="{CHECK_SHORT}" {halo}/>', at=SHORT_FROM)
                    + sc.anim(l_tr, f'<path d="{CHECK_LONG}" {halo}/>', at=LONG_FROM)
                    + sc.anim(s_tr, f'<path d="{CHECK_SHORT}" fill="{GREEN}"/>', at=SHORT_FROM)
                    + sc.anim(l_tr, f'<path d="{CHECK_LONG}" fill="{GREEN}"/>', at=LONG_FROM) + '</g>')
        return out

    def lines(self):
        w0, w1 = self.warm
        a, b = self.by[OVERLAP[1]], self.by[OVERLAP[0]]       # b merges first
        out = ''
        for br in self.branches:
            for k in ks(br.t0, br.t1):
                out += (f'<path d="{br.bend_out(k * W)}{br.bend_in(k * W)}" fill="none" stroke="{FG2}" stroke-width="3" '
                        'stroke-linecap="round"/>')
        # the overlap: both lanes warm from its finding until the first merge
        for k in ks(w0, w1):
            dx = k * W
            out += (f'<path d="M{num(px(w0) + dx)} {a.y}H{num(px(w1) + dx)}" stroke="{WARN}" stroke-width="3" '
                    'stroke-linecap="round"/>'
                    f'<path d="{b.bend_in(dx, from_x=px(w0))}" fill="none" stroke="{WARN}" stroke-width="3" '
                    'stroke-linecap="round"/>')
        return out

    def marks(self):
        out = ''
        w0, w1 = self.warm
        a, b = self.by[OVERLAP[1]], self.by[OVERLAP[0]]
        for br in self.branches:
            t = br.t_on + 0.6
            while t < br.t_off - 0.6:
                warm = br in (a, b) and w0 <= t <= w1
                x, y, c = px(t), br.y, WARN if warm else FG1
                out += self.pop(t, lambda dx, x=x, y=y, c=c: f'<circle cx="{num(x + dx)}" cy="{y}" r="6.5" fill="{BG}"/>'
                                                              f'<circle cx="{num(x + dx)}" cy="{y}" r="4" fill="{c}"/>',
                                (x, y))
                t += COMMIT_EVERY
        # the overlap is found: a warm link between the two lanes
        x = px(w0)
        y0, y1 = sorted((a.y, b.y))
        out += self.pop(w0, lambda dx: (f'<path d="M{num(x + dx)} {y0 + 9}V{y1 - 9}" stroke="{WARN}" stroke-width="2" '
                                        'stroke-dasharray="3 5" stroke-linecap="round"/>'
                                        f'<circle cx="{num(x + dx)}" cy="{y0}" r="5" fill="{WARN}"/>'
                                        f'<circle cx="{num(x + dx)}" cy="{y1}" r="5" fill="{WARN}"/>'),
                        (x, (y0 + y1) / 2))
        # started by its time: the clock above the fork
        s = self.by[SCHEDULED[0]]
        word = SCHEDULED[1]
        ww = font(500, True).width(word, 15)
        left = s.x0 - 8 - ww - 23
        out += self.pop(s.t0, lambda dx: (f'<g transform="translate({num(left + dx)} {MAIN_Y - 34}) scale(.85)" fill="none" '
                                          f'stroke="{FG1}" stroke-width="2" stroke-linecap="round">{CLOCK}</g>'
                                          + text(word, left + dx + 23, MAIN_Y - 20, 15, FG1, 500, mono=True)),
                        (s.x0 - 8, MAIN_Y - 25), live=STRIP_LIVE, span=(s.t0 - (38 + ww) / V, s.t0))
        for br in self.branches:
            out += self.check(br.t1, br.x1)
        return out + self.memory()

    def memory(self):
        """The later task builds on the decision of the earlier one: an arch from its check to the new fork."""
        src, dst = self.by[MEMORY[0]], self.by[MEMORY[1]]
        x1, x2 = src.x1 + 7, dst.x0
        while x2 < x1:
            x2 += W
        low = MAIN_Y + 56
        pts = ((x1, MAIN_Y + 13), (x1 + (x2 - x1) * .3, low), (x1 + (x2 - x1) * .7, low), (x2, MAIN_Y + 7))
        d = 'M{} {}C{} {} {} {} {} {}'.format(*(num(v) for p in pts for v in p))
        length = bezier_length(*pts)
        t = (dst.t0 - 0.9) % T
        span = ((x1 - XP) / V, (x2 - XP) / V)
        sc = self.sc
        draw = Life(sc, dash=0.0)
        draw.set(span[0] - 0.5, dash=length)                # unseen from where it comes out until it is drawn
        move(draw, t, 0.9, 'io', {'dash': length}, {'dash': 0.0})
        arch = ''.join(f'<path transform="translate({k * W} 0)" d="{d}" fill="none" stroke="{OK}" stroke-width="2" '
                       'stroke-linecap="round"/>' for k in ks(*span))
        out = sc.anim(draw.fold(), f'<g stroke-dasharray="{num(length)} {num(length + 2)}">{arch}</g>')
        mid = (x1 + x2) / 2
        out += self.pop(t + 0.7, lambda dx: text('опирается на', mid + dx, MAIN_Y + 65, 15, OK, 500, anchor='middle'),
                        (mid, MAIN_Y + 59), live=STRIP_LIVE, span=span)
        return out

    # ---- at the pens -----------------------------------------------------------------------------------------
    def pens(self):
        """A pen follows its line; its words stand right of it and come and go while the line bends."""
        sc = self.sc
        w0, w1 = self.warm
        warm = {OVERLAP[0], OVERLAP[1]}
        out = ''
        for br in self.branches:
            life = Life(sc, y=0.0, o=0.0, fill=FG0)
            life.set(br.t0, y=0.0, o=1.0)
            n = 12
            for t_a, t_b in ((br.t0, br.t_on), (br.t_off, br.t1)):
                for i in range(n):
                    ta = t_a + (t_b - t_a) * i / n
                    tb = t_a + (t_b - t_a) * (i + 1) / n
                    move(life, ta, tb - ta, 'lin', {'y': br.y_at(px(ta)) - MAIN_Y}, {'y': br.y_at(px(tb)) - MAIN_Y})
            life.set(br.t1 + 0.02, y=0.0, o=0.0)
            if br.title in warm:
                life.to(w0, 0.4, 'out3', fill=WARN)
                if br.t1 > w1 + 0.5:
                    life.to(w1, 0.5, 'out3', fill=FG0)
                else:
                    life.set(br.t1 + 0.05, fill=FG0)
            bend = BEND / V
            shown = Life(sc, o=0.0)
            move(shown, br.t0 + 0.55 * bend, 0.45 * bend + 0.2, 'out3', {'o': 0.0}, {'o': 1.0})
            move(shown, br.t_off, 0.35 * bend, 'lin', {'o': 1.0}, {'o': 0.0})
            x = XP + 18
            room = W - 10 - x
            words = text(br.title, x, MAIN_Y + 7, 22, FG0, 600, limit=room)
            agent = text(br.agent, x, MAIN_Y + 29, 16, FG2, 500, limit=room)
            if br.title == OVERLAP[0]:
                off, on = Life(sc, o=1.0), Life(sc, o=0.0)
                off.to(w0, 0.3, 'lin', o=0.0)
                on.to(w0 + 0.15, 0.4, 'out3', o=1.0)
                off.set(br.t1 + 0.1, o=1.0)
                on.set(br.t1 + 0.1, o=0.0)
                words += sc.anim(off.fold(), agent) + sc.anim(on.fold(), text(OVERLAP[3], x, MAIN_Y + 29, 16, WARN, 500, limit=room))
            else:
                words += agent
            out += sc.anim(life.fold(), f'<circle cx="{XP}" cy="{MAIN_Y}" r="5.5"/>' + sc.anim(shown.fold(), words))
        return (out + f'<circle cx="{XP}" cy="{MAIN_Y}" r="7" fill="{BLUE}"/>'
                + text('main', XP + 18, MAIN_Y + 5.5, 15, FG2, 500, mono=True))

    def build(self):
        sc = self.sc
        main = f'<path d="M{-W - 80} {MAIN_Y}H{2 * W + 80}" stroke="{BLUE}" stroke-width="4"/>'
        roll = sc.track(x=0.0)
        roll.to(0.0, T, 'lin', x=-W)
        roll.jump_ok = True            # the strip repeats every W px: the jump back puts a copy in the place of another
        strip = sc.anim(roll, main + self.lines() + self.marks())
        cover = f'<rect x="{XP}" width="{W - XP}" height="{H}" fill="{BG}"/>'
        body = strip + cover + self.pens()
        clip = f'<clipPath id="graph"><rect width="{W}" height="{H}" rx="28"/></clipPath>'
        write('branches', W, H, sc, 'Ветки задач в QED: у каждой задачи своя копия проекта, предупреждение об одном месте, '
              'слияние с галочкой и связь с прошлым решением.', f'<defs>{clip}</defs><g clip-path="url(#graph)">{body}</g>')


def bezier_length(p0, p1, p2, p3, n=200):
    pts = []
    for i in range(n + 1):
        u = i / n
        v = 1 - u
        pts.append(tuple(v ** 3 * a + 3 * v * v * u * b + 3 * v * u * u * c + u ** 3 * d for a, b, c, d in zip(p0, p1, p2, p3)))
    return sum(((pts[i + 1][0] - pts[i][0]) ** 2 + (pts[i + 1][1] - pts[i][1]) ** 2) ** 0.5 for i in range(n))


def branches():
    Graph().build()
