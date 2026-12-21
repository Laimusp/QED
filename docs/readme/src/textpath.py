"""Text -> SVG path outlines from a font of the repository, so a README picture needs no font where it is shown.

    from textpath import Font
    golos = Font('ui/src/fonts/GolosText.woff2', wght=600)
    d, width = golos.path('Таймер сна', size=30, x=0, y=40)
    golos.glyph_d('a')    # one glyph at 1000 units per em, for a picture that places each glyph once in <defs>

Variable fonts are instanced once per weight. Pair kerning comes from the instanced GPOS 'kern' lookups (PairPos
formats 1 and 2); other layout features are not applied. Every glyph is checked: a missing one is an error, not a box.
"""
from fontTools.pens.boundsPen import BoundsPen
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont


def _num(v):
    s = f'{v:.2f}'.rstrip('0').rstrip('.')
    return '0' if s == '-0' else s


class Font:
    def __init__(self, file, wght=None):
        font = TTFont(file)
        if wght is not None and 'fvar' in font:
            font = instantiateVariableFont(font, {'wght': wght})
        self.font = font
        self.key = (str(file), wght)
        self.cmap = font.getBestCmap()
        self.glyphs = font.getGlyphSet()
        self.upm = font['head'].unitsPerEm
        self.hmtx = font['hmtx']
        os2 = font['OS/2']
        self.cap = getattr(os2, 'sCapHeight', 0) / self.upm
        self.xheight = getattr(os2, 'sxHeight', 0) / self.upm
        self._kern = self._kern_lookups()

    def _kern_lookups(self):
        if 'GPOS' not in self.font:
            return []
        table = self.font['GPOS'].table
        index = set()
        for record in table.FeatureList.FeatureRecord:
            if record.FeatureTag == 'kern':
                index.update(record.Feature.LookupListIndex)
        out = []
        for i in sorted(index):
            lookup = table.LookupList.Lookup[i]
            for sub in lookup.SubTable:
                if lookup.LookupType == 9:
                    sub = sub.ExtSubTable
                if getattr(sub, 'LookupType', 2) == 2:
                    out.append(sub)
        return out

    def kern(self, left, right):
        """Horizontal adjustment between two glyph names, in font units."""
        for sub in self._kern:
            cov = sub.Coverage.glyphs
            if left not in cov:
                continue
            if sub.Format == 1:
                pairs = sub.PairSet[cov.index(left)].PairValueRecord
                for rec in pairs:
                    if rec.SecondGlyph == right:
                        return getattr(rec.Value1, 'XAdvance', 0) or 0 if rec.Value1 else 0
            elif sub.Format == 2:
                c1 = sub.ClassDef1.classDefs.get(left, 0)
                c2 = sub.ClassDef2.classDefs.get(right, 0)
                rec = sub.Class1Record[c1].Class2Record[c2]
                if rec.Value1 is not None:
                    v = getattr(rec.Value1, 'XAdvance', 0) or 0
                    if v:
                        return v
        return 0

    def _names(self, text):
        names = []
        for ch in text:
            name = self.cmap.get(ord(ch))
            if name is None:
                raise ValueError(f'No glyph for {ch!r} in {text!r}')
            names.append(name)
        return names

    def layout(self, text, size, tracking=0.0):
        """Pen positions: [(char, glyph name, x offset, advance)] and the total width, all in px."""
        scale = size / self.upm
        names = self._names(text)
        out, x = [], 0.0
        for i, (ch, name) in enumerate(zip(text, names)):
            adv = self.hmtx[name][0] * scale
            out.append((ch, name, x, adv))
            x += adv
            if i + 1 < len(names):
                x += self.kern(name, names[i + 1]) * scale + tracking * size
        return out, x

    def width(self, text, size, tracking=0.0):
        return self.layout(text, size, tracking)[1]

    def _start(self, x, w, anchor):
        return x - w / 2 if anchor == 'middle' else x - w if anchor == 'end' else x

    def path(self, text, size, x=0.0, y=0.0, tracking=0.0, anchor='start'):
        """SVG path data for `text` with its baseline at y; anchor start | middle | end."""
        items, w = self.layout(text, size, tracking)
        x0 = self._start(x, w, anchor)
        scale = size / self.upm
        pen = SVGPathPen(self.glyphs, ntos=_num)
        for _, name, dx, _ in items:
            self.glyphs[name].draw(TransformPen(pen, (scale, 0, 0, -scale, x0 + dx, y)))
        return pen.getCommands(), w

    def glyph_paths(self, text, size, x=0.0, y=0.0, tracking=0.0, anchor='start'):
        """One path per character, for typing: [(char, d, left, right)]; blank characters get d = ''."""
        items, w = self.layout(text, size, tracking)
        x0 = self._start(x, w, anchor)
        scale = size / self.upm
        out = []
        for ch, name, dx, adv in items:
            pen = SVGPathPen(self.glyphs, ntos=_num)
            self.glyphs[name].draw(TransformPen(pen, (scale, 0, 0, -scale, x0 + dx, y)))
            out.append((ch, pen.getCommands(), x0 + dx, x0 + dx + adv))
        return out, w

    def glyph_d(self, name, units=1000):
        """One glyph at `units` per em, pen at 0 on the baseline, y down, whole numbers; '' for a blank glyph."""
        scale = units / self.upm
        pen = SVGPathPen(self.glyphs, ntos=lambda v: str(round(v)))
        self.glyphs[name].draw(TransformPen(pen, (scale, 0, 0, -scale, 0, 0)))
        return pen.getCommands()

    def ink(self, text, size, tracking=0.0):
        """Ink bounds (left, top, right, bottom) relative to the pen start and the baseline, y down."""
        items, _ = self.layout(text, size, tracking)
        scale = size / self.upm
        pen = BoundsPen(self.glyphs)
        for _, name, dx, _ in items:
            self.glyphs[name].draw(TransformPen(pen, (scale, 0, 0, -scale, dx, 0)))
        return pen.bounds
