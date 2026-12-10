#!/usr/bin/env python3
"""Real-PTY guard: the transcript re-flows when the pane changes width.

A reply used to be cut into lines at the width it was written at, and only
those lines were kept. Open the sidebar, or resize the terminal, and each old
line was re-cut on its own: paragraphs kept stray short lines, card borders
wrapped into rows of dashes, and the top bar sliced words in half ("TSFO").

This drives the real UI: a reply is written while the pane is NARROW (the
sidebar is up at boot), then the sidebar is hidden and shown again and the
terminal is resized, and the visible screen is read each time.

Run:
  python3 scripts/e2e-reflow-pty.py
"""
import fcntl
import os
import signal
import struct
import sys
import tempfile
import termios

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "lib"))
from ptyharness import (  # noqa: E402
    Checker,
    content_chunks,
    drain,
    read_until,
    reap,
    spawn_tsforge,
    start_stub_server,
    visible_text,
)

ROWS, COLS = 30, 120
# One sentence, no newlines: 84 columns. Too wide for the main column while the
# sidebar is up, comfortably inside it once the sidebar is hidden.
SENTENCE = (
    "alpha bravo charlie delta echo foxtrot golf hotel india juliet "
    "kilo lima mike november"
)


def resize(pid, fd, rows, cols):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    os.kill(pid, signal.SIGWINCH)


def card_rows(screen):
    """Rows that belong to a transcript card: `│   │  text  │ …`."""
    return [r for r in screen.split("\n") if "alpha" in r or "november" in r or "kilo" in r]


def ragged_rules(screen):
    """A card rule that was WRAPPED shows up as a row of dashes with no corner
    on one side. The frame's own rules always sit between frame glyphs."""
    bad = []
    for row in screen.split("\n"):
        inner = row.strip().strip("│").strip()
        if inner and set(inner) <= {"─"} and len(inner) > 3:
            bad.append(row)
    return bad


def main():
    t = Checker()
    srv, port = start_stub_server(lambda _messages: content_chunks(SENTENCE))
    work = tempfile.mkdtemp(prefix="tsforge-reflow-")
    home = tempfile.mkdtemp(prefix="tsforge-reflow-home-")
    pid, m = spawn_tsforge(port, rows=ROWS, cols=COLS, cwd=work, home=home)

    try:
        got, buf = read_until(m, lambda b: "TSFORGE" in b, 40)
        t.check("REPL boots", got)
        buf = drain(m, 1.5, buf)
        t.check("the sidebar is up, so the main column is narrow", "Tasks" in visible_text(buf, ROWS, COLS))

        os.write(m, b"go\r")
        got, buf = read_until(m, lambda b: "november" in b, 40, buf)
        buf = drain(m, 1.5, buf)
        narrow = visible_text(buf, ROWS, COLS)
        t.check("the reply arrived", got and "alpha" in narrow)
        t.check(
            "narrow: the sentence is wrapped over several rows",
            not any(SENTENCE in r for r in narrow.split("\n")) and len(card_rows(narrow)) >= 2,
        )

        os.write(m, b"\x07")  # hide the sidebar → wide main column
        buf = drain(m, 1.2, buf)
        wide = visible_text(buf, ROWS, COLS)
        t.check("the sidebar is hidden", "Tasks" not in wide)
        t.check(
            "wide: the sentence written narrow is back on ONE row",
            any(SENTENCE in r for r in wide.split("\n")),
            detail=repr(card_rows(wide)),
        )
        t.check("wide: no card rule was wrapped into loose dashes", not ragged_rules(wide), detail=repr(ragged_rules(wide)))

        os.write(m, b"\x07")  # show it again → narrow
        buf = drain(m, 1.2, buf)
        again = visible_text(buf, ROWS, COLS)
        t.check(
            "narrow again: wrapped once more, nothing lost",
            not any(SENTENCE in r for r in again.split("\n"))
            and "alpha" in again
            and "november" in again,
        )
        t.check("narrow again: no card rule was wrapped", not ragged_rules(again), detail=repr(ragged_rules(again)))

        resize(pid, m, ROWS, 60)
        buf = drain(m, 1.5, buf)
        small = visible_text(buf, ROWS, 60)
        top = next((r for r in small.split("\n") if "TSFORGE" in r), "")
        t.check("60 columns: the brand is whole in the top bar", "▚ TSFORGE" in top, detail=repr(top))
        t.check("60 columns: the mode chip is whole", "NORMAL" in top, detail=repr(top))
        t.check(
            "60 columns: the path is whole or ends in an ellipsis",
            "tsforge-reflow-" in top or "…" in top,
            detail=repr(top),
        )
        t.check("60 columns: no card rule was wrapped", not ragged_rules(small), detail=repr(ragged_rules(small)))
        t.check(
            "60 columns: every card row is closed on the right",
            all(r.rstrip().endswith("│") for r in card_rows(small)),
            detail=repr(card_rows(small)),
        )
    finally:
        reap(pid, m)
        srv.shutdown()

    return t.finish()


if __name__ == "__main__":
    sys.exit(main())
