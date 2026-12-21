"""board.svg: the board at work, one loop of 40 seconds.

A task typed in one line goes to work, its agent asks and gets the answer, «Готово» sends it to its proof and the card
lands in «Готово»; a task waiting for its time starts by itself; the menu of «В работу» gives a task to Codex.
Cards, words and states are the board's own (ui/DESIGN.md, Board / Card; ui/design/motion.md; src/shared/labels.ts).

A task has three bodies: the live card (queue, work), its copy above everything (the drag ghost, the flight into
«Готово») and its card in «Готово» under everything. A card in flight never slides under another one.
"""
from art import (ACC, BLUE, CHECK, COL, FG0, FG1, FG2, GREEN, MARK_FRAME, OK, RING, WARN, Life, font, indicator,
                 letters, mark_bounds, raised, rrect, text, write)
from motion import Scene, num

W, H = 800, 520
T = 40.0
FIELD_BG, CTL, FLOAT, FLOAT_HI, BUBBLE = '#201e1c', '#262421', '#2c2a26', '#363430', '#342620'

# ---- places -----------------------------------------------------------------------------------------------------------
COL_X, COL_W, COL_Y = (24, 278, 532), 244, 136
QUEUE, WORK, DONE = 0, 1, 2
COL_NAMES = ('Очередь', 'В работе', 'Готово')
CW, CH, STEP = 224, 104, 114
CARDS_Y = COL_Y + 40
FX, FY, FW, FH = 24, 72, 752, 48            # the task field
TX, TY, TSIZE = 62, 102, 19                 # its text
HEAD = 60
SHIFT = 0.45                                # cards make room (FLIP)
FLY = 0.62                                  # a card changes its column
FADE = 0.22


def slot(col, i):
    return COL_X[col] + 10, CARDS_Y + i * STEP


# ---- the story ---------------------------------------------------------------------------------------------------------
TASKS = {'A': ('T-025', 'Таймер сна'), 'B': ('T-022', 'Громкость'), 'C': ('T-024', 'Обложки'),
         'D': ('T-021', 'Поиск треков'), 'E': ('T-023', 'Эквалайзер')}
RESIDENT = ('F', 'T-019', 'Плейлисты')     # a task in the queue for later: it only makes room
# columns before «Готово»: (column, from, to); «to» of the last one is the landing in «Готово»
STINTS = {
    'A': [(WORK, 2.15, 18.4)],
    'B': [(WORK, 24.65, 35.5)],
    'C': [(QUEUE, -1.0, 10.4), (WORK, 10.4, 21.0)],
    'D': [(WORK, 12.55, 30.0)],
    'E': [(WORK, 27.55, 43.6)],
}
TYPED = {'A': (0.6, 1.9), 'D': (11.0, 12.3), 'B': (22.0, 24.3), 'E': (26.0, 27.3)}   # typing starts, the button lets go
CHAR = 0.065                       # one letter
MENU = ('B', 23.2, 23.7)           # the right click on «В работу» opens the agents; Codex under the pointer
CODEX = 1                          # its row in the menu
DRAG = ('A', 14.8, 15.8)           # dragged into «Готово» and let go: Claude closes the task with its record
SCHEDULED = ('C', 9.8)             # its time has come: «запускается», then the card goes to work
QUESTION = 'Гасить звук плавно?'
ANSWER = ('A', 8.2, 9.2, 'Да, за 10 секунд')
# the session: (time, state, the first line of the agent's last message)
LINES = {
    'A': [(2.15, 'starting', None), (3.2, 'running', 'Читаю player.ts'), (5.8, 'waiting', QUESTION),
          (9.2, 'running', 'Пишу затухание'), (13.4, 'waiting', 'Можно проверять'), (16.4, 'running', 'Пишу запись решения')],
    'B': [(24.65, 'starting', None), (25.7, 'running', 'Читаю volume.ts'), (34.0, 'waiting', 'Тесты зелёные')],
    'C': [(10.4, 'starting', None), (11.4, 'running', 'Читаю covers.ts'), (19.6, 'waiting', 'Можно проверять')],
    'D': [(12.55, 'starting', None), (13.6, 'running', 'Читаю search.ts'), (28.6, 'waiting', 'Тесты зелёные')],
    'E': [(27.55, 'starting', None), (28.6, 'running', 'Читаю eq.ts'), (38.0, 'waiting', 'Тесты зелёные')],
}
CLOSING = 0.3      # the card turns closed this long before it flies


# ---- small parts ------------------------------------------------------------------------------------------------------
def icon(art, x, y, size, color, fill='none'):
    """An icon of the board's set (20-grid, stroke 1.75, round caps), its box at x, y."""
    return (f'<g transform="translate({num(x)} {num(y)}) scale({num(size / 20, 4)})" fill="{fill}" stroke="{color}" '
            f'stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">{art}</g>')


TERMINAL = '<rect x="2.5" y="3.5" width="15" height="13" rx="2.75"/><path d="M6 8l2.75 2.25L6 12.5M10.5 12.5H14"/>'
PLUS = '<path d="M10 4.5v11M4.5 10h11"/>'
CLOCK = '<circle cx="10" cy="10" r="7"/><path d="M10 6.5V10l2.5 1.5"/>'
PLAY = '<path d="M6.5 4.75v10.5L15.5 10z"/>'


def outline(x, y, w, h, r, color, width=1.5, opacity=1.0, dash=None):
    extra = (f' stroke-opacity="{num(opacity, 2)}"' if opacity != 1 else '') + (f' stroke-dasharray="{dash}"' if dash else '')
    return (f'<rect x="{num(x)}" y="{num(y)}" width="{num(w)}" height="{num(h)}" rx="{num(r)}" fill="none" '
            f'stroke="{color}" stroke-width="{num(width)}"{extra}/>')


def landed():
    """The double line of a card the server has closed (ok colour, two lines of 1 px)."""
    return outline(0.75, 0.75, CW - 1.5, CH - 1.5, 11.25, OK, 1.5) + outline(2.5, 2.5, CW - 5, CH - 5, 9.5, OK, 1, 0.45)


def spans(events, end):
    """[(t, value)] up to `end` -> {value: [(t0, t1)]}; neighbours with one value join, None is skipped."""
    out = {}
    for (t0, v), (t1, _) in zip(events, events[1:] + [(end, None)]):
        if v is None or t1 <= t0:
            continue
        runs = out.setdefault(v, [])
        if runs and abs(runs[-1][1] - t0) < 1e-9:
            runs[-1] = (runs[-1][0], t1)
        else:
            runs.append((t0, t1))
    return out


def seen(sc, svg, on, fade=FADE):
    """An element seen during the spans [(t0, t1)]: it fades in from t0 and out from t1."""
    life = Life(sc, o=0.0)
    for t0, t1 in on:
        life.to(t0, fade, 'out3', o=1.0)
        life.to(t1, fade, 'out3', o=0.0)
    return sc.anim(life.fold(), svg)


# ---- the board ---------------------------------------------------------------------------------------------------------
class Board:
    def __init__(self):
        self.sc = Scene(T)
        self.landing = {k: st[-1][2] for k, st in STINTS.items()}
        order = sorted(self.landing, key=lambda k: self.landing[k] % T)
        self.stints = {k: list(v) for k, v in STINTS.items()}
        for i, k in enumerate(order):     # a card in «Готово» stays until the second landing after its own
            land, nxt = self.landing[k], self.landing[order[(i + 2) % len(order)]]
            while nxt <= land:
                nxt += T
            self.stints[k].append((DONE, land, nxt))
        _, d0, d1 = DRAG
        self.drop_place = (d0 + 0.15, d1 + 0.15)    # the place for the drop at the top of «Готово»

    # ---- who is where -------------------------------------------------------------------------------------------
    def present(self, col, t):
        out = []
        for k, stints in self.stints.items():
            for c, t0, t1 in stints:
                for s in (-T, 0.0, T):
                    if c == col and t0 + s <= t < t1 + s:
                        out.append((t0 + s, k))
        if col == DONE:
            a, b = self.drop_place
            for s in (-T, 0.0, T):
                if a + s <= t < b + s:
                    out.append((a + s, '+'))
        if col == QUEUE:
            out.append((-1e9, RESIDENT[0]))
        return [k for _, k in sorted(out, reverse=True)]     # the newest on top

    def index(self, key, col, t):
        here = self.present(col, t)
        return here.index(key) if key in here else None

    def moves(self, key, col, t0, t1):
        """[(t, index)] when a card moves inside its column between t0 and t1."""
        times = set()
        for stints in self.stints.values():
            for c, a, b in stints:
                if c == col:
                    times.update({a % T, b % T})
        if col == DONE:
            times.update(v % T for v in self.drop_place)
        out, cur = [], self.index(key, col, t0 + 1e-6)
        for t in sorted(c + s for c in times for s in (-T, 0.0, T, 2 * T)):
            if t0 + 1e-6 < t < t1 - 1e-6:
                i = self.index(key, col, t + 1e-6)
                if i is not None and i != cur:
                    out.append((t, i))
                    cur = i
        return out

    def place(self, pos, body):
        """pos moves the card: x, y is its top left; it turns and scales about its centre."""
        return self.sc.anim(pos.fold(), body, at=(CW / 2, CH / 2))

    # ---- faces --------------------------------------------------------------------------------------------------
    def face(self, key, title=True, plate='#22201e'):
        number, name = TASKS[key]
        svg = raised(0, 0, CW, CH, 12, plate) + text(number, 16, 26, 14, FG1, 500, mono=True)
        return svg + (text(name, 16, 55, 20, FG0, 600, limit=CW - 56) if title else '')

    def closed(self, key):
        """A closed card: no state, one record of the decision."""
        return self.face(key) + indicator('idle', CW - 22, 20, 16) + text('1 решение', 16, 88, 14, FG1)

    # ---- the live card ------------------------------------------------------------------------------------------
    def live(self, key):
        sc = self.sc
        land = self.landing[key]
        shut = land - CLOSING
        events = LINES[key]
        number, name = TASKS[key]
        idw = font(500, True).width(number, 14)
        body = self.face(key, title=False)
        # the title: seen from the start; a typed one comes from the field and takes its place
        typed = key in TYPED
        t_title = STINTS[key][0][1] + 0.34 if typed else STINTS[key][0][1] - 0.2
        body += seen(sc, text(name, 16, 55, 20, FG0, 600), [(t_title, land + 1.0)], fade=0.2 if typed else 0.01)
        # «ждёт тебя»: the word after the number, the bar on the left grows from its middle
        waits = spans([(t, s == 'waiting' or None) for t, s, _ in events], shut).get(True, [])
        bar = Life(sc, sy=0.0)
        for t0, t1 in waits:
            bar.to(t0, 0.26, 'out', sy=1.0)
            bar.to(t1, 0.26, 'io', sy=0.0)
        bar_h = CH - 28
        body += (f'<g transform="translate(1.5 {num(CH / 2)})">'
                 + sc.anim(bar.fold(), f'<rect x="-1.5" y="{num(-bar_h / 2)}" width="3" height="{bar_h}" rx="1.5" fill="{WARN}"/>')
                 + '</g>')
        body += seen(sc, text('ждёт тебя', 16 + idw + 8, 26, 14, WARN, 500), waits)
        # the session indicator, then the closed one
        states = [(t, s) for t, s, _ in events] + [(shut, 'idle')]
        for state, sp in spans(states, land + 1.0).items():
            body += seen(sc, indicator(state, CW - 22, 20, 16), sp)
        # the agent's line: a plate, the terminal icon (the question's is warm), the first line of its last message
        lines = [(t, line) for t, _, line in events if line]
        if lines:
            body += seen(sc, rrect(10, 68, CW - 20, 28, 7, '#ffffff', ' fill-opacity=".055"'), [(lines[0][0], shut)])
            asks = spans([(t, line == QUESTION) for t, line in lines], shut)
            body += seen(sc, icon(TERMINAL, 16, 74, 16, FG2), asks.get(False, []))
            if True in asks:
                body += seen(sc, icon(TERMINAL, 16, 74, 16, WARN), asks[True])
            for line, sp in spans(lines, shut).items():
                body += seen(sc, text(line, 38, 87, 14, FG1), sp)
        body += seen(sc, text('1 решение', 16, 88, 14, FG1), [(shut, land + 1.0)])
        if key == SCHEDULED[0]:
            body += self.chips(key, idw)
        if key == ANSWER[0]:
            body += self.answer()
        # where the card is
        pos = Life(sc, x=0.0, y=0.0, o=0.0, s=1.0)
        col0, t_in, _ = STINTS[key][0]
        x0, y0 = slot(col0, 0)
        pos.set(t_in - 0.05, x=x0, y=y0, s=0.97)
        pos.to(t_in + 0.2, 0.3, 'out3', o=1.0, s=1.0)
        for n, (col, t0, t1) in enumerate(STINTS[key]):
            free = t0 + 0.52
            if n:     # changes column: to the top of the next one, after the cards there make room
                pos.to(t0 + 0.12, FLY, 'io', x=slot(col, 0)[0], y=slot(col, 0)[1])
                free = t0 + 0.12 + FLY
            for t, i in self.moves(key, col, t0, t1):
                start = max(t, free)
                pos.to(start, SHIFT, 'io', y=slot(col, i)[1])
                free = start + SHIFT
        if key == DRAG[0]:       # the ghost carries it; its own place is an empty dashed frame
            pos.set(DRAG[1], o=0.0)
            pos.set(DRAG[2] + 0.5, o=1.0)
        pos.set(land, o=0.0)
        return self.place(pos, body)

    def chips(self, key, idw):
        """The time of a task that waits for it, then «запускается» (ui/design/task-later.md)."""
        sc = self.sc
        _, t_go = SCHEDULED
        col, q0, q1 = STINTS[key][0]
        x = 16 + idw + 8
        words = 'сегодня в 10:00'
        w = 6 + 16 + 4 + font(400).width(words, 13) + 8
        chip = rrect(x, 9, w, 24, 6, '#ffffff', ' fill-opacity=".06"') + icon(CLOCK, x + 5, 12.5, 16, FG1) + text(words, x + 26, 25.5, 13, FG1)
        wa = 8 + font(400).width('запускается', 13) + 8
        go = rrect(x, 9, wa, 24, 6, ACC, ' fill-opacity=".16"') + text('запускается', x + 8, 25.5, 13, ACC)
        return seen(sc, chip, [(q0, t_go)]) + seen(sc, go, [(t_go, q1 + 0.4)])

    def answer(self):
        """The person's answer in the chat of the task, as its bubble."""
        sc = self.sc
        _, a0, a1, words = ANSWER
        bw = 15 + font(400).width(words, 15) + 15
        bx, by = CW - bw + 20, CH - 12
        b = Life(sc, o=0.0, y=8.0)
        b.to(a0, 0.34, 'out', o=1.0, y=0.0)
        b.to(a1 - 0.32, 0.32, 'io', o=0.0, y=-6.0)
        b.set(a1 + 0.2, y=8.0)
        svg = (rrect(bx + 1, by + 4, bw, 36, 15, '#000000', ' fill-opacity=".4"') + rrect(bx, by, bw, 36, 15, BUBBLE)
               + text(words, bx + 15, by + 23.5, 15, FG0))
        return sc.anim(b.fold(), svg)

    def resident(self):
        key, number, name = RESIDENT
        body = raised(0, 0, CW, CH, 12) + text(number, 16, 26, 14, FG1, 500, mono=True) + text(name, 16, 55, 20, FG0, 600)
        x, y = slot(QUEUE, self.index(key, QUEUE, 0.0))
        pos = Life(self.sc, x=x, y=y)
        free = 0.0
        for t, i in self.moves(key, QUEUE, 0.0, T):
            start = max(t, free)
            pos.to(start, SHIFT, 'io', y=slot(QUEUE, i)[1])
            free = start + SHIFT
        return self.place(pos, body)

    # ---- the copy above everything: the drag ghost and the flight into «Готово» ---------------------------------
    def above(self, key):
        sc = self.sc
        land = self.landing[key]
        idx = self.index(key, WORK, land - 1e-6)
        x0, y0 = slot(WORK, idx)
        x1, y1 = slot(DONE, 0)
        pos = Life(sc, x=x0, y=y0, o=0.0, s=1.0, r=0.0)
        body = ''
        if key == DRAG[0]:
            _, d0, d1 = DRAG
            hx, hy = slot(WORK, self.index(key, WORK, d0))
            pos.set(d0, x=hx, y=hy, o=1.0)
            pos.to(d0, 0.15, 'out3', s=1.02, r=1.0)
            pos.to(d0 + 0.15, 0.8, 'io', x=x1, y=y1)
            pos.to(d1, 0.48, 'io', x=hx, y=hy, s=1.0, r=0.0)
            pos.set(d1 + 0.5, o=0.0)
            # the ghost is the card as it was: waits for the person, its last line
            number, _ = TASKS[key]
            idw = font(500, True).width(number, 14)
            ghost = (rrect(2, 10, CW - 4, CH, 14, '#000000', ' fill-opacity=".38"') + self.face(key, plate=FLOAT)
                     + text('ждёт тебя', 16 + idw + 8, 26, 14, WARN, 500) + indicator('waiting', CW - 22, 20, 16)
                     + f'<rect x="0" y="14" width="3" height="{CH - 28}" rx="1.5" fill="{WARN}"/>'
                     + rrect(10, 68, CW - 20, 28, 7, '#ffffff', ' fill-opacity=".055"') + icon(TERMINAL, 16, 74, 16, FG2)
                     + text('Можно проверять', 38, 87, 14, FG1))
            body += seen(sc, ghost, [(d0 - 0.1, d1 + 0.55)], fade=0.01)
        pos.set(land, x=x0, y=y0, o=1.0)
        pos.to(land + 0.02, FLY, 'io', x=x1, y=y1)
        pos.set(land + FLY + 0.12, o=0.0)
        body += seen(sc, self.closed(key) + landed(), [(land - 0.1, land + FLY + 0.2)], fade=0.01)
        return self.place(pos, body)

    # ---- the card in «Готово» -----------------------------------------------------------------------------------
    def done(self, key):
        sc = self.sc
        land = self.landing[key]
        _, t0, t1 = self.stints[key][-1]
        x1, y1 = slot(DONE, 0)
        pos = Life(sc, x=x1, y=y1, o=0.0)
        arrive = land + FLY + 0.02
        pos.set(arrive, x=x1, y=y1, o=1.0)
        free = arrive
        for t, i in self.moves(key, DONE, t0, t1):
            start = max(t, free)
            pos.to(start, SHIFT, 'io', y=slot(DONE, i)[1])
            free = start + SHIFT
        last = self.index(key, DONE, t1 - 1e-6)
        pos.to(t1, 0.55, 'in3', y=slot(DONE, last + 1)[1] + 30, o=0.0)
        line = Life(sc, o=1.0)
        line.set(arrive - 0.01, o=1.0)
        line.to(arrive + 1.6, 0.3, 'out3', o=0.0)
        body = self.closed(key) + sc.anim(line.fold(), landed())
        return self.place(pos, body)

    # ---- around the cards ---------------------------------------------------------------------------------------
    def frame(self):
        """Header, field, columns: what does not move."""
        k = 26 / 49.25
        bx0, by0, bx1, _ = mark_bounds()
        mark = (f'<g transform="translate({num(24 - bx0 * k)} {num(HEAD / 2 - 13 - by0 * k)}) scale({num(k, 4)})">'
                f'<g transform="{MARK_FRAME}"><path fill="{BLUE}" d="{RING}"/><path fill="{GREEN}" d="{CHECK}"/></g></g>')
        head = (rrect(0, 0, W, HEAD, 0, COL) + f'<path d="M0 {HEAD - 0.5}H{W}" stroke="#000000" stroke-opacity=".5"/>'
                + mark + text('QED', 24 + (bx1 - bx0) * k + 10, HEAD / 2 + 7.7, 22, FG0, 700))
        field = (rrect(FX, FY, FW, FH, 12, FIELD_BG) + outline(FX + 0.5, FY + 0.5, FW - 1, FH - 1, 11.5, '#000000', 1, 0.3)
                 + f'<path d="M{FX + 12} {FY + 1.5}H{FX + FW - 12}" stroke="#000000" stroke-opacity=".35"/>'
                 + icon(PLUS, 36, FY + FH / 2 - 9, 18, FG2))
        cols = ''
        for x, name in zip(COL_X, COL_NAMES):
            cols += rrect(x, COL_Y, COL_W, H - COL_Y + 40, 16, COL)
            cols += text(name.upper(), x + 16, COL_Y + 27, 13, FG1, 600, tracking=0.06)
        return head, field, cols

    def typing(self):
        """The field: placeholder, the typed titles, the buttons, the menu of agents."""
        sc = self.sc
        busy = sorted((t0, self.flown(k)) for k, (t0, t1) in TYPED.items())
        placeholder = seen(sc, text('Название задачи…', TX, TY, TSIZE, FG2), self.gaps(busy), fade=0.12)
        words, covers = '', ''
        for key, (t_type, t_press) in TYPED.items():
            name = TASKS[key][1]
            glyphs, tw = letters(name, TX, TY, TSIZE, FG0, 400)
            col, t_in, _ = STINTS[key][0]
            cx, cy = slot(col, 0)
            # the typed title flies from the field to the title of its card
            life = Life(sc, x=0.0, y=0.0, s=1.0, o=0.0)
            life.set(t_type, o=1.0)
            life.to(t_press + 0.08, 0.52, 'io', x=cx + 16 - TX, y=cy + 55 - TY, s=20 / TSIZE)
            life.to(t_in + 0.36, 0.2, 'lin', o=0.0)
            life.set(t_in + 0.6, x=0.0, y=0.0, s=1.0)
            words += sc.anim(life.fold(), text(name, TX, TY, TSIZE, FG0, 400), at=(TX, TY))
            # a cover of the field's colour with the caret at its edge goes right, letter after letter
            cover = Life(sc, x=0.0, o=0.0)
            cover.set(t_type - 0.02, o=1.0, x=0.0)
            for j, (ch, _, left, right) in enumerate(glyphs):
                cover.set(t_type + (j + 1) * CHAR, x=right - TX)
            cover.set(t_press + 0.08, o=0.0)
            covers += sc.anim(cover.fold(), rrect(TX, FY + 8, tw + 8, FH - 16, 2, FIELD_BG)
                              + f'<rect x="{TX + 0.5}" y="{FY + 14}" width="2" height="{FH - 28}" rx="1" fill="{FG0}"/>')
        return placeholder + words + covers + self.buttons()

    def flown(self, key):
        return STINTS[key][0][1] + 0.3

    def gaps(self, busy):
        """The placeholder is seen while nothing is typed."""
        out = []
        for i, (t0, t1) in enumerate(busy):
            n0, _ = busy[(i + 1) % len(busy)]
            n0 = n0 + T if n0 <= t1 else n0
            out.append((t1, n0 - 0.12))
        return out

    def buttons(self):
        sc = self.sc
        f5, f6 = font(500), font(600)
        go_w = 14 + 16 + 6 + f6.width('В работу', 16) + 14
        go_x = FX + FW - 7 - go_w
        q_w = 14 + f5.width('В очередь', 16) + 14
        q_x = go_x - 6 - q_w
        by, bh = FY + 6, FH - 12
        queue = (rrect(q_x - 1, by - 1, q_w + 2, bh + 2, 10, '#0c0b0a') + rrect(q_x, by, q_w, bh, 9, CTL)
                 + text('В очередь', q_x + 14, by + bh / 2 + 5.6, 16, FG0, 500))
        press = Life(sc, s=1.0)
        for key, (t_type, t_press) in TYPED.items():
            t = MENU[1] if key == MENU[0] else t_press
            press.to(t - 0.16, 0.08, 'out3', s=0.95)
            press.to(t - 0.08, 0.16, 'out', s=1.0)
        go = sc.anim(press.fold(), rrect(go_x, by, go_w, bh, 9, ACC) + icon(TERMINAL, go_x + 14, by + bh / 2 - 8, 16, '#161513')
                     + text('В работу', go_x + 36, by + bh / 2 + 5.6, 16, '#161513', 600), at=(go_x + go_w / 2, by + bh / 2))
        on = [(t_type + CHAR, t_press + 0.1) for t_type, t_press in TYPED.values()]
        return seen(sc, queue + go, on, fade=0.16) + self.menu(go_x + go_w, by + bh + 6)

    def menu(self, right, top):
        """Agents for one launch: «В работу с …», the default one says so (components/AgentLaunchMenu.tsx)."""
        sc = self.sc
        key, t_open, t_hover = MENU
        t_pick = TYPED[key][1]
        items = [('В работу с Claude Code', 'По умолчанию'), ('В работу с Codex', None), ('В работу с Antigravity', None)]
        mw = 6 + 12 + 16 + 10 + max(font(500).width(a, 16) for a, _ in items) + 18 + 6
        x = right - mw
        y = top + 6
        rows, hi = '', ''
        for i, (label, sub) in enumerate(items):
            h = 54 if sub else 40
            if i == CODEX:
                hi = rrect(x + 6, y, mw - 12, h, 8, FLOAT_HI)
            rows += icon(PLAY, x + 18, y + (12 if sub else 12), 16, FG1)
            rows += text(label, x + 44, y + 25.5, 16, FG0, 500)
            if sub:
                rows += text(sub, x + 44, y + 44, 13, FG2)
            y += h
        mh = y + 6 - top
        box = (rrect(x + 2, top + 8, mw - 4, mh, 14, '#000000', ' fill-opacity=".45"') + rrect(x, top, mw, mh, 12, FLOAT)
               + f'<path d="M{num(x + 12)} {num(top + 0.75)}H{num(x + mw - 12)}" stroke="#ffffff" stroke-opacity=".07" stroke-width="1.5"/>')
        life = Life(sc, o=0.0, s=0.97)
        life.to(t_open, 0.16, 'out3', o=1.0, s=1.0)
        life.to(t_pick, 0.14, 'out3', o=0.0)
        life.set(t_pick + 0.2, s=0.97)
        inner = box + seen(sc, hi, [(t_hover, t_pick)], fade=0.08) + rows
        return sc.anim(life.fold(), inner, at=(right, top))

    def waiting_pill(self):
        """«Ждут тебя · 1» in the header while a session waits for the person (components/Header.tsx)."""
        sc = self.sc
        on = []
        for key, events in LINES.items():
            on += spans([(t, s == 'waiting' or None) for t, s, _ in events], self.landing[key] - CLOSING).get(True, [])
        on.sort()
        words = 'Ждут тебя · 1'
        pw = 14 + 8 + 8 + font(500).width(words, 15) + 14
        px, py, ph = W - 24 - pw, HEAD / 2 - 17, 34
        svg = (rrect(px - 1, py - 1, pw + 2, ph + 2, 10, '#0c0b0a') + rrect(px, py, pw, ph, 9, CTL)
               + f'<circle cx="{num(px + 18)}" cy="{num(py + ph / 2)}" r="4" fill="{WARN}"/>'
               + text(words, px + 30, py + 22.5, 15, FG0, 500))
        life = Life(sc, o=0.0, s=0.92)
        for t0, t1 in on:
            life.to(t0, 0.24, 'out', o=1.0, s=1.0)
            life.to(t1, 0.2, 'out3', o=0.0, s=0.92)
        return sc.anim(life.fold(), svg, at=(px + pw / 2, py + ph / 2))

    def drop_slot(self):
        """The place for the drop: «Claude закроет задачу записью решения» (ui/design/motion.md)."""
        a, b = self.drop_place
        x, y = slot(DONE, 0)
        svg = (rrect(x, y, CW, CH, 12, ACC, ' fill-opacity=".08"') + outline(x + 0.75, y + 0.75, CW - 1.5, CH - 1.5, 11.25, ACC, 1.5, 0.7, '7 5')
               + text('Claude закроет задачу', x + CW / 2, y + 47, 14, ACC, 500, anchor='middle')
               + text('записью решения', x + CW / 2, y + 67, 14, ACC, 500, anchor='middle'))
        return seen(self.sc, svg, [(a + 0.12, b - 0.1)], fade=0.18)

    def own_place(self):
        key, d0, d1 = DRAG
        x, y = slot(WORK, self.index(key, WORK, d0))
        return seen(self.sc, outline(x + 0.75, y + 0.75, CW - 1.5, CH - 1.5, 11.25, '#ffffff', 1.5, 0.24, '7 5'), [(d0, d1 + 0.5)], fade=0.12)

    def build(self):
        head, field, cols = self.frame()
        # the live layer: the card that changes column by itself is drawn last, so it passes over the others
        live_order = sorted(TASKS, key=lambda k: len(STINTS[k]))
        body = (head + self.waiting_pill() + cols
                + ''.join(self.done(k) for k in TASKS)
                + self.drop_slot() + self.own_place()
                + self.resident() + ''.join(self.live(k) for k in live_order)
                + field + self.typing()
                + ''.join(self.above(k) for k in TASKS))
        clip = f'<clipPath id="board"><rect width="{W}" height="{H}" rx="28"/></clipPath>'
        write('board', W, H, self.sc, 'Доска QED: задача одной строкой уходит в работу, агент спрашивает и получает ответ, '
              'карточка с доказанным решением приземляется в «Готово».', f'<defs>{clip}</defs><g clip-path="url(#board)">{body}</g>')


def board():
    Board().build()
