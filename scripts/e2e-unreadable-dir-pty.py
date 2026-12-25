#!/usr/bin/env python3
"""Real-PTY guard: a folder the OS will not let us read must not end the session.

Started in a home directory, the `@` file list walked into a protected folder
under ~/Library, its promise rejected with nobody listening, and Bun exited the
process mid-turn. It looked like the browser tools crashed tsforge, because the
scan took long enough to die while the model was using them.

Run:
  python3 scripts/e2e-unreadable-dir-pty.py
"""
import os
import shutil
import sys
import tempfile

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "lib"))
from ptyharness import (  # noqa: E402
    Checker,
    alive,
    content_chunks,
    drain,
    read_until,
    reap,
    spawn_tsforge,
    start_stub_server,
    visible_text,
)

ROWS, COLS = 40, 120


def main():
    t = Checker()
    srv, port = start_stub_server(lambda _messages: content_chunks("still here"))
    work = tempfile.mkdtemp(prefix="tsforge-unreadable-")
    home = tempfile.mkdtemp(prefix="tsforge-unreadable-home-")
    locked = os.path.join(work, "locked")
    os.mkdir(locked)
    with open(os.path.join(work, "visible-file.ts"), "w") as f:
        f.write("export const x = 1;\n")
    os.chmod(locked, 0)

    pid, m = spawn_tsforge(port, rows=ROWS, cols=COLS, cwd=work, home=home)

    try:
        got, buf = read_until(m, lambda b: "TSFORGE" in b, 40)
        t.check("REPL boots next to an unreadable folder", got)
        buf = drain(m, 2.0, buf)
        if not t.check("the background file scan did not end the process", alive(pid)):
            return t.finish()

        os.write(m, b"hello\r")
        got, buf = read_until(m, lambda b: "still here" in b, 20, buf)
        t.check("a turn completes", got)

        os.write(m, b"@visible")
        buf = drain(m, 1.5, buf)
        screen = visible_text(buf, rows=ROWS, cols=COLS)
        t.check("`@` still offers the readable files", "visible-file.ts" in screen)
        t.check("no error was painted on the screen", "EACCES" not in buf)
    finally:
        reap(pid, m)
        srv.shutdown()
        os.chmod(locked, 0o755)
        shutil.rmtree(work, ignore_errors=True)
        shutil.rmtree(home, ignore_errors=True)

    return t.finish()


if __name__ == "__main__":
    sys.exit(main())
