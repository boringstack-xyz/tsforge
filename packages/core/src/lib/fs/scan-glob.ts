import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { IScanGlobOptions } from "./fs.types";

const GLOB_CHARS = /[*?[\]{}!\\]/u;
/** A segment that names a dot entry outright (`.github`, `{.a,b}`). */
const EXPLICIT_DOT = /(?:^|[/{,])\./u;

/** Entries of `dir` by name (dot entries only when `dots`), or none when it cannot be read. macOS refuses some
 *  folders under ~/Library even to their owner, and a directory can vanish
 *  mid-walk; neither may cost the caller every other file. */
async function readable(dir: string, dots: boolean): Promise<Dirent[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });

    return entries
      .filter((e) => dots || !e.name.startsWith("."))
      .sort((a, b) => (a.name < b.name ? -1 : 1));
  } catch {
    return [];
  }
}

/** Split off the leading literal segments, so `src/**` starts walking in `src`.
 *  The last segment always stays in the pattern: it names the file. */
function splitPattern(pattern: string): { base: string; rest: string } {
  const segments = pattern.split("/");
  const firstGlob = segments.findIndex((s) => GLOB_CHARS.test(s));
  const cut = firstGlob === -1 ? segments.length - 1 : firstGlob;

  return {
    base: segments
      .slice(0, cut)
      .map((s) => `${s}/`)
      .join(""),
    rest: segments.slice(cut).join("/"),
  };
}

/**
 * Files under `cwd` matching `pattern`: what `Bun.Glob.scan` yields with
 * `onlyFiles` (no dot entries unless named, no symlinks followed), except that
 *  - an unreadable directory is skipped; Bun's scan rejects on the first one;
 *  - it is lazy and breadth-first, so a caller that stops early stops the walk;
 *  - `prune`d directories are never entered.
 */
export async function* scanGlob(
  pattern: string,
  opts: IScanGlobOptions
): AsyncGenerator<string> {
  const { base, rest } = splitPattern(pattern);
  const glob = new Bun.Glob(rest);
  const dots = EXPLICIT_DOT.test(rest);
  const maxDepth = rest.includes("**")
    ? Number.POSITIVE_INFINITY
    : rest.split("/").length;
  const root = base.startsWith("/") ? base : join(opts.cwd, base);
  let level = [""];

  for (let depth = 1; level.length > 0 && depth <= maxDepth; depth += 1) {
    const next: string[] = [];

    for (const dir of level) {
      for (const entry of await readable(join(root, dir), dots)) {
        const rel = `${dir}${entry.name}`;

        if (entry.isDirectory() && opts.prune?.(entry.name) !== true) {
          next.push(`${rel}/`);
        } else if (entry.isFile() && glob.match(rel)) {
          yield `${base}${rel}`;
        }
      }
    }

    level = next;
  }
}
