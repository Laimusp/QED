"""The README pictures: python -B docs/readme/src/build-svg.py (Python 3.11+, fontTools with brotli).

    hero.svg      tasks of three agents end in the mark: each proved task writes its check
    board.svg     the board: a task in one line, the agent's question, «Готово» and the proof
    branches.svg  branches of parallel tasks, the warning about one place, merges and the memory of decisions
    mark.svg      the mark «Росчерк» as it is

All words are outlines of the fonts in ui/src/fonts (Golos Text, Cascadia Mono): a picture needs no font where it is
shown. Motion is CSS inside the SVG and runs only with prefers-reduced-motion: no-preference; the first frame is also
written as attributes, so the still picture is that frame. Check frames with node docs/readme/src/frames.mjs.
"""
import sys

[s.reconfigure(encoding='utf-8', errors='backslashreplace') for s in (sys.stdout, sys.stderr) if hasattr(s, 'reconfigure')]

from art import mark
from board import board
from branches import branches
from hero import hero

if __name__ == '__main__':
    mark()
    hero()
    board()
    branches()
