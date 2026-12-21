"""hero.svg: tasks of three agents end in the mark, each proved task writes its check."""
import math

from art import (BLUE, CHECK_LONG, CHECK_SHORT, FG0, FG1, GREEN, LONG_FROM, MARK_FRAME, RING, SHORT_FROM, WARN, Life,
                 in_ring, indicator, letters, mark_bounds, mark_point, raised, text, write)
from motion import Scene, cubic, num


FLIGHT = 0.86   # a card's flight into the gap


def hero():
    W, H = 880, 520
    B = 5.0                 # one task ends every B seconds
    TASKS = [('Таймер сна', 'Claude Code'), ('Громкость', 'Codex'), ('Обложки', 'Antigravity'), ('Поиск треков', 'Claude Code')]
    T = B * len(TASKS)
    sc = Scene(T)

    # the mark on the left, its gap open towards the cards
    k = 6.75
    bx0, by0, bx1, by1 = mark_bounds()
    mx = 46 - bx0 * k
    my = (H - (by1 - by0) * k) / 2 - by0 * k
    to_canvas = lambda p: (mx + p[0] * k, my + p[1] * k)

    # the word and the cards on the right
    X0 = round(mx + bx1 * k + 40)
    CW, CH, GAP = W - 48 - X0, 92, 14
    SLOT_Y = [174, 174 + CH + GAP, 174 + 2 * (CH + GAP)]

    # the flight: from the lowest card along a low arc into the gap, where the check stands
    gap = to_canvas(mark_point(18.97, -1.78))          # the check's centre of area
    start = (X0 + CW / 2, SLOT_Y[2] + CH / 2)
    path = cubic(start, (start[0] - 150, start[1] + 46), (gap[0] + 150, gap[1] + 120), gap)
    check_flight(path, mx, my, k)

    def beat(b):
        """Beat b starts here; the loop opens and closes with a calm second."""
        return 1.0 + b * B

    n = len(TASKS)
    cards = ''.join(hero_card(sc, title, agent, i == 0, i, beat, SLOT_Y, X0, CW, CH, path) for i, (title, agent) in enumerate(TASKS))

    # the check: dissolves as the next card takes off, a pen writes it again when the card lands
    short_l, long_l, gone = Life(sc, sx=1.0), Life(sc, sy=1.0), Life(sc, s=1.0, o=1.0)
    for b in range(n):
        t = beat(b)
        gone.to(t + 0.12, 0.3, 'in3', s=0.93, o=0.0)
        short_l.set(t + 0.5, sx=0.0)
        long_l.set(t + 0.5, sy=0.0)
        gone.set(t + 0.52, s=1.0, o=1.0)
        land = t + 0.18 + FLIGHT
        short_l.to(land - 0.08, 0.2, 'in3', sx=1.0)
        long_l.to(land + 0.12, 0.36, 'out', sy=1.0)
    check = sc.anim(gone.fold(),
                    sc.anim(short_l.fold(), f'<path d="{CHECK_SHORT}"/>', at=SHORT_FROM)
                    + sc.anim(long_l.fold(), f'<path d="{CHECK_LONG}"/>', at=LONG_FROM),
                    at=(18.97, -1.78))

    word = text('QED', X0 - 5, 134, 104, FG0, 800, tracking=-0.01)
    mark = (f'<g transform="translate({num(mx)} {num(my)}) scale({num(k, 4)})"><g transform="{MARK_FRAME}">'
            f'<path fill="{BLUE}" d="{RING}"/><g fill="{GREEN}">{check}</g></g></g>')
    write('hero', W, H, sc, 'QED: агенты ведут задачи, доказанная задача ставит галочку в знаке QED.', word + mark + cards)


def check_flight(path, mx, my, k):
    """The flight must not cross the ring."""
    c = math.sqrt(0.5)
    for i in range(201):
        x, y = path(i / 200)
        u, v = (x - mx) / k - 30.5, (y - my) / k - 32
        if in_ring((u + v) * c, (v - u) * c):
            raise ValueError(f'the flight crosses the ring at {x:.0f}, {y:.0f}')


def hero_card(sc, title, agent, asks, entry, beat, SLOT_Y, X0, CW, CH, path):
    """One task: appears on top, moves down as new tasks come, flies into the mark three beats later."""
    pivot = (X0 + CW / 2, SLOT_Y[0] + CH / 2)          # drawn at the top slot, turned and scaled about its centre
    t_in = beat(entry) + 1.5
    t_fly = beat(entry + 3)

    life = Life(sc, x=0.0, y=0.0, sx=1.0, sy=1.0, o=0.0)
    life.set(t_in - 0.01, y=-16.0)
    life.to(t_in, 0.62, 'out', y=0.0, o=1.0)
    for s in (1, 2):
        life.to(beat(entry + s) + 1.0, 0.75, 'io', y=SLOT_Y[s] - SLOT_Y[0])
    life.to(t_fly, 0.18, 'out3', sx=1.035, sy=1.035)
    fade = lambda u, p: 1.0 if u < 0.8 else max(0.0, 1.0 - (u - 0.8) / 0.18)
    life.follow(t_fly + 0.18, FLIGHT, lambda p: (path(p)[0] - pivot[0], path(p)[1] - pivot[1]), 'io', 36,
                sx=(1.035, 0.12), sy=(1.035, 0.12), o=fade)
    gone = t_fly + 0.18 + FLIGHT + 0.04
    life.set(gone, x=0.0, y=0.0, sx=1.0, sy=1.0)

    x0, y0 = X0, SLOT_Y[0]
    inner = raised(x0, y0, CW, CH, 14)
    # the title types in, a letter at a time
    glyphs, _ = letters(title, x0 + 24, y0 + 40, 30, FG0, 600)
    for j, (ch, svg, l, r) in enumerate(glyphs):
        if svg:
            g = Life(sc, o=0.0)
            g.set(t_in + 0.3 + j * 0.055, o=1.0)
            g.set(gone, o=0.0)
            inner += sc.anim(g.fold(), svg)

    dot = (x0 + CW - 30, y0 + 32)
    starting, running = Life(sc, o=0.0), Life(sc, o=0.0)
    starting.set(t_in, o=1.0)
    starting.set(t_in + 1.2, o=0.0)
    running.set(t_in + 1.2, o=1.0)
    who = text(agent, x0 + 24, y0 + 72, 24, FG1, 500)
    if asks:
        # the agent asks once, the person answers, the agent goes on
        t_ask = beat(entry + 1) + 2.1
        name, waits, waiting = Life(sc, o=1.0), Life(sc, o=0.0), Life(sc, o=0.0)
        for lf, a, b in ((running, 0.0, 1.0), (name, 0.0, 1.0), (waits, 1.0, 0.0), (waiting, 1.0, 0.0)):
            lf.to(t_ask, 0.28, 'io', o=a)
            lf.to(t_ask + 2.2, 0.28, 'io', o=b)
        inner += sc.anim(name.fold(), who)
        inner += sc.anim(waits.fold(), text('ждёт тебя', x0 + 24, y0 + 72, 24, WARN, 500))
        inner += sc.anim(waiting.fold(), indicator('waiting', *dot))
    else:
        inner += who
    running.set(gone, o=0.0)
    inner += sc.anim(starting.fold(), indicator('starting', *dot))
    inner += sc.anim(running.fold(), indicator('running', *dot))
    return sc.anim(life.fold(), inner, at=pivot)
