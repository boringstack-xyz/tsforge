#!/usr/bin/env python3
"""Real-PTY guard: tables, code and file links stay intact in the pane.

Three things in one reply used to wreck the transcript:

  * a markdown table wider than the pane was drawn at its natural width and
    then word-wrapped like prose — borders mid-row, rules as loose dashes;
  * the card rail collapsed every run of spaces, so table columns never lined
    up and code lost its indentation;
  * `file.ts:12` is a clickable OSC 8 link, and the link's hidden URL was
    measured as visible text — rows came out the wrong width, the URL and
    pieces of colour codes (`38;2;82;82;91m`) were printed, and scrolling
    left stale rows behind.

This drives the real UI with such a reply, narrow and wide, and scrolls it.

Run:
  python3 scripts/e2e-table-links-pty.py
"""
import os
import sys
import tempfile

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

ROWS, COLS = 40, 140
PATH = "src/API/AudienceNotifications/AudienceNotifications.router.ts"
REPLY = "\n".join(
    [
        "The cost is the surface:",
        "",
        "| Surface | Scale | Migration cost |",
        "|---|---|---|",
        "| Routes | ~460 (209 GET / 148 POST / 58 PUT / 46 DELETE) across ~100 router modules | Mechanical but wide |",
        "| Tests | 73 e2e + 42 integration files hitting a real running server over HTTP | Your biggest asset |",
        "",
        "```ts",
        "if (ready) {",
        "    return  start();",
        "}",
        "```",
        "",
        *[f"- {PATH}:{n}" for n in range(1, 31)],
        "",
        "zulu-end",
    ]
)


def table_rows(screen):
    return [r for r in screen.split("\n") if "Routes" in r or "Surface" in r or "Tests " in r]


def bar_columns(row):
    """Columns of the table's own bars: everything between the card rails."""
    inner_start = row.index("│", row.index("│") + 1) + 1  # past frame + card rail
    return [i for i, ch in enumerate(row) if ch == "│" and i >= inner_start]


def garbage(screen):
    return [
        r
        for r in screen.split("\n")
        if "file://" in r or "]8;;" in r or ";82;82;91m" in r or "\x1d" in r or "\x1f" in r
    ]


def open_rows(screen):
    """Rows inside the frame that are not closed by a frame/card glyph."""
    body = [r for r in screen.split("\n") if r.strip()]
    return [r for r in body[1:-1] if r.rstrip()[-1] not in "│┤╮╯┘┐"]


def main():
    t = Checker()
    srv, port = start_stub_server(lambda _messages: content_chunks(REPLY))
    work = tempfile.mkdtemp(prefix="tsforge-table-")
    home = tempfile.mkdtemp(prefix="tsforge-table-home-")
    pid, m = spawn_tsforge(port, rows=ROWS, cols=COLS, cwd=work, home=home)

    seen = []  # every screen passed on the way up

    def scroll_to_top(buf):
        for _ in range(8):
            os.write(m, b"\x1b[5~")  # PgUp
            buf = drain(m, 0.3, buf)
            seen.append(visible_text(buf, ROWS, COLS))
        return buf

    def check_table(label, screen, boxed):
        rows = table_rows(screen)
        t.check(f"{label}: the table is on screen", len(rows) >= 3, detail=repr(rows))
        t.check(f"{label}: nothing hidden is printed", not garbage(screen), detail=repr(garbage(screen)))
        t.check(f"{label}: every row is closed on the right", not open_rows(screen), detail=repr(open_rows(screen)))
        if boxed and len(rows) >= 3:
            cols = [bar_columns(r) for r in rows]
            t.check(
                f"{label}: the table's column bars line up on every row",
                all(c == cols[0] for c in cols) and len(cols[0]) >= 4,
                detail=repr(rows),
            )
            t.check(f"{label}: it is drawn as a box", "┌" in screen and "┼" in screen)
            # A table wrapped like prose pushes each row's last column onto
            # a row of its own, and splits every rule in two.
            pairs = (("Surface", "Migration cost"), ("Routes", "Mechanical but"), ("Tests ", "Your biggest"))
            t.check(
                f"{label}: each row's first and last column share a row",
                all(any(a in r and b in r for r in rows) for a, b in pairs),
                detail=repr(rows),
            )
            rules = [r for r in screen.split("\n") if "│  ┌" in r or "│  ├" in r or "│  └" in r or "│  ─" in r]
            t.check(
                f"{label}: every table rule is whole",
                len(rules) >= 3
                and all(r.count("┬") + r.count("┼") + r.count("┴") == 2 for r in rules),
                detail=repr(rules),
            )

    try:
        got, buf = read_until(m, lambda b: "TSFORGE" in b, 40)
        t.check("REPL boots", got)
        buf = drain(m, 1.5, buf)

        os.write(m, b"go\r")
        got, buf = read_until(m, lambda b: "zulu-end" in b, 40, buf)
        buf = drain(m, 1.5, buf)
        t.check("the reply arrived", got)

        bottom = visible_text(buf, ROWS, COLS)
        t.check("bottom: the file paths are shown", "AudienceNotifications" in bottom)
        t.check("bottom: nothing hidden is printed", not garbage(bottom), detail=repr(garbage(bottom)))
        t.check("bottom: every row is closed on the right", not open_rows(bottom), detail=repr(open_rows(bottom)))

        buf = scroll_to_top(buf)
        narrow = visible_text(buf, ROWS, COLS)
        check_table("narrow", narrow, boxed=True)
        t.check(
            "narrow: code keeps its indentation and inner spacing",
            any("│      return  start();" in screen for screen in seen),
            detail=repr([r for screen in seen for r in screen.split("\n") if "return" in r]),
        )

        os.write(m, b"\x07")  # hide the sidebar → wide main column
        buf = drain(m, 1.2, buf)
        buf = scroll_to_top(buf)
        wide = visible_text(buf, ROWS, COLS)
        t.check("the sidebar is hidden", "Tasks" not in wide)
        check_table("wide", wide, boxed=True)
        t.check(
            "wide: the table re-flowed — the long cell is on one row now",
            any("across ~100 router modules" in r and "~460" in r for r in wide.split("\n")),
            detail=repr(table_rows(wide)),
        )

        # Scroll down and back up through the linked paths: no stale rows.
        for key in (b"\x1b[6~", b"\x1b[6~", b"\x1b[5~", b"\x1b[6~", b"\x1b[5~", b"\x1b[5~"):
            os.write(m, key)
            buf = drain(m, 0.3, buf)
        scrolled = visible_text(buf, ROWS, COLS)
        t.check("after scrolling: nothing hidden is printed", not garbage(scrolled), detail=repr(garbage(scrolled)))
        t.check("after scrolling: every row is closed", not open_rows(scrolled), detail=repr(open_rows(scrolled)))
        paths = [r for r in scrolled.split("\n") if "router.ts:" in r]
        t.check(
            "after scrolling: each path row shows one whole path",
            all(r.count(PATH) == 1 for r in paths),
            detail=repr(paths),
        )
    finally:
        reap(pid, m)
        srv.shutdown()

    return t.finish()


if __name__ == "__main__":
    sys.exit(main())
