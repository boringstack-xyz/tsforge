import { join, dirname } from "node:path";
import { rm, stat, rename, mkdir, unlink } from "node:fs/promises";
import type { IFileView } from "./fs.types";
import { runArgvCommand } from "./process";
import { scanGlob } from "./scan-glob";

/** True when the file exists on disk (the one place this check lives). */
export function fileExists(cwd: string, path: string): Promise<boolean> {
  return Bun.file(join(cwd, path)).exists();
}

/**
 * Write `content` to `abs` CRASH-ATOMICALLY: write a sibling temp file, then
 * `rename` it over the target (atomic on the same filesystem). The old
 * truncate-in-place `Bun.write` left the user's real source file half-written
 * or zero-length on an ENOSPC/crash mid-write, and the pre-edit bytes lived
 * only in memory — lost when the throw propagated. A reader now always sees
 * either the whole old file or the whole new one, never a torn write. The temp
 * is cleaned up on a failed rename so a botched write can't litter.
 */
export async function writeFileAtomic(
  abs: string,
  content: string | Uint8Array
): Promise<void> {
  await mkdir(dirname(abs), { recursive: true });

  // Same directory as the target so `rename` stays on one filesystem (a cross-
  // device rename would fall back to copy — non-atomic). A random suffix avoids
  // colliding with a concurrent write to the same path.
  const tmp = `${abs}.${Math.random().toString(36).slice(2)}.tmp`;

  try {
    await Bun.write(tmp, content);
    await rename(tmp, abs);
  } catch (err) {
    await unlink(tmp).catch(() => undefined);

    throw err;
  }
}

/** Directory segments never worth reading into context (deps, build output, vcs). */
const IGNORE_SEGMENTS = new Set([
  "node_modules",
  "dist",
  "build",
  ".git",
  "coverage",
  ".next",
  ".turbo",
  ".cache",
  ".vite",
]);
/** Skip files bigger than this — generated bundles, fixtures, data blobs. */
const MAX_FILE_BYTES = 131_072;
/** Bound a glob scan so a huge tree can't blow up context (the MAP handles the
 *  rest — see renderFileSection). */
const MAX_GLOB_FILES = 400;
/** Binary-ish extensions: reading these as text is meaningless. */
const BINARY_EXT =
  /\.(png|jpe?g|gif|webp|ico|svg|pdf|woff2?|ttf|eot|mp[34]|mov|zip|gz|tar|wasm|lockb|node|bin)$/i;

function isGlobPattern(path: string): boolean {
  return /[*?[\]{}]/.test(path);
}

/** True for binary-ish paths (images, fonts, archives…) — reading these as text
 *  is meaningless, so a content snapshot skips them (it would corrupt them on
 *  write-back). They're still tracked by path for rollback tombstoning. */
export function isBinaryPath(path: string): boolean {
  return BINARY_EXT.test(path);
}

/** In a dependency/build/vcs dir we never read OR mutate (so never tombstone). */
function inIgnoredDir(rel: string): boolean {
  return rel.split("/").some((seg) => IGNORE_SEGMENTS.has(seg));
}

function ignored(rel: string): boolean {
  return inIgnoredDir(rel) || BINARY_EXT.test(rel);
}

/** Expand a glob scope to the concrete files under `cwd` (sorted), capped at
 *  `limit` (default MAX_GLOB_FILES — the prompt-safety bound; pass `Infinity` when
 *  completeness matters more than prompt size). `skip` decides what to exclude:
 *  the default drops ignored dirs AND binaries (prompt/context use); rollback
 *  passes `inIgnoredDir` so it still SEES created assets (`.svg`, images) it must
 *  delete — filtering those out would leave them behind on a revert. */
async function expandGlob(
  cwd: string,
  pattern: string,
  limit = MAX_GLOB_FILES,
  skip: (rel: string) => boolean = ignored
): Promise<string[]> {
  const found: string[] = [];

  for await (const rel of scanGlob(pattern, {
    cwd,
    prune: (name) => IGNORE_SEGMENTS.has(name),
  })) {
    if (!skip(rel)) {
      found.push(rel);
    }

    if (found.length >= limit) {
      break;
    }
  }

  return found.sort();
}

/**
 * Read the given scope entries as {path, content} views. A literal path is read
 * directly; a GLOB (any entry with `*`/`?`/brackets, e.g. a recursive `src` star
 * pattern) is expanded to the matching files under `cwd` — without this, a glob
 * scope reads as zero files and a real project gets misclassified as an empty
 * scratch dir. Skips files over MAX_FILE_BYTES and de-dupes when patterns overlap.
 */
export async function readFiles(
  cwd: string,
  paths: readonly string[]
): Promise<IFileView[]> {
  const views: IFileView[] = [];
  const seen = new Set<string>();

  const take = async (path: string): Promise<void> => {
    if (seen.has(path)) {
      return;
    }

    seen.add(path);

    const file = Bun.file(join(cwd, path));

    if ((await file.exists()) && file.size <= MAX_FILE_BYTES) {
      views.push({ path, content: await file.text() });
    }
  };

  for (const path of paths) {
    if (isGlobPattern(path)) {
      for (const match of await expandGlob(cwd, path)) {
        await take(match);
      }
    } else {
      await take(path);
    }
  }

  return views;
}

/** One pending write in a batch. */
export interface IWriteFile {
  path: string;
  content: string;
}

/** Result of a batch write: the paths written on success, or the failure reason. */
export type IBatchWriteResult =
  { ok: true; written: string[] } | { ok: false; reason: string };

/** A file touched by the batch, with the bytes to restore it to on rollback
 *  (`null` = it didn't exist before, so rollback removes it). */
interface ITouched {
  abs: string;
  prior: Uint8Array | null;
}

/** Best-effort restore of a partial batch, newest first: bring each touched path
 *  back to its prior bytes, or remove it if it didn't exist before. A rollback
 *  failure is swallowed so it can't mask the original write error. */
async function rollback(done: readonly ITouched[]): Promise<void> {
  for (const entry of [...done].reverse()) {
    try {
      await (entry.prior === null
        ? rm(entry.abs, { force: true })
        : writeFileAtomic(entry.abs, entry.prior));
    } catch {
      // best-effort
    }
  }
}

/**
 * Write a batch of files ATOMICALLY: either all land, or NONE do. On any write
 * failure (e.g. EACCES), every file already written in THIS batch is rolled back
 * — a path that existed is RESTORED to its previous bytes (never deleted), one
 * that didn't is removed — so a partial mutation never reaches disk. This is the
 * contract the scaffolds + semantic edits rely on to emit `mutated` only once,
 * after a full success. Parent dirs are created as needed (via `Bun.write`).
 */
export async function writeFilesOrRollback(
  cwd: string,
  files: readonly IWriteFile[]
): Promise<IBatchWriteResult> {
  const done: ITouched[] = [];

  try {
    for (const file of files) {
      const abs = join(cwd, file.path);
      const handle = Bun.file(abs);
      const prior = (await handle.exists())
        ? new Uint8Array(await handle.arrayBuffer())
        : null;

      // Record BEFORE writing: a write that truncates-then-throws (disk full)
      // must still be rolled back to `prior`, so the entry has to exist already.
      done.push({ abs, prior });
      await writeFileAtomic(abs, file.content);
    }

    return { ok: true, written: files.map((f) => f.path) };
  } catch (err) {
    await rollback(done);

    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Resolve a scope (literal paths + globs) to the concrete file paths it covers,
 * de-duped. Literal entries pass through as-is; a glob entry (any `*`/`?`/bracket
 * pattern, e.g. a recursive `src` tree) expands to matching files under `cwd`.
 * Use this anywhere code iterates an editable scope by path — e.g. the
 * deterministic fixers — so a glob scope isn't silently skipped (a literal
 * `fileExists` on a glob pattern is always false).
 */
export async function resolveScopeFiles(
  cwd: string,
  paths: readonly string[],
  limit = MAX_GLOB_FILES
): Promise<string[]> {
  const out = new Set<string>();

  for (const path of paths) {
    if (isGlobPattern(path)) {
      for (const match of await expandGlob(cwd, path, limit)) {
        out.add(match);
      }
    } else {
      out.add(path);
    }
  }

  return [...out];
}

/**
 * Resolve a scope for ROLLBACK: every file under `cwd` (uncapped) excluding only
 * ignored dirs (node_modules, dist, .git…) — but INCLUDING binaries/assets the
 * prompt-facing resolver drops. A failed repair can create `icon.svg` under a
 * `**\/*` scope; rollback must see it to delete it, or it reports "reverted" while
 * leaving the file behind. Separate from `resolveScopeFiles` precisely so the
 * prompt/context filtering never silently narrows what a revert can clean up.
 */
export async function resolveScopeFilesForRollback(
  cwd: string,
  paths: readonly string[]
): Promise<string[]> {
  const out = new Set<string>();

  for (const path of paths) {
    if (isGlobPattern(path)) {
      const matches = await expandGlob(
        cwd,
        path,
        Number.POSITIVE_INFINITY,
        inIgnoredDir
      );

      for (const match of matches) {
        out.add(match);
      }
    } else {
      out.add(path);
    }
  }

  return [...out];
}

/**
 * All readable workspace files (same scope as the glob expansion above), ordered
 * MOST-RECENTLY-MODIFIED first. This is the source for the `@` file picker: a
 * recency order means the files you're actually working on surface at the top
 * instead of an alphabetical dump of the whole tree. Unstattable files sort last.
 */
/** Upper bound on picker candidates so a pathological repo can't stall the
 *  per-file mtime stat. Far above any real source tree (this one has ~840). */
const MAX_PICKER_FILES = 10_000;

/** Tracked + untracked-but-not-ignored files via git — respects `.gitignore`, so
 *  build output, eval-run artifacts, and other generated junk never reach the
 *  picker. Returns null outside a git repo (or if git is unavailable), so the
 *  caller can fall back to a glob walk. */
async function gitWorkspaceFiles(cwd: string): Promise<string[] | null> {
  const res = await runArgvCommand(cwd, [
    "git",
    "ls-files",
    "--cached",
    "--others",
    "--exclude-standard",
    "-z",
  ]);

  if (res.exitCode !== 0) {
    return null;
  }

  return res.stdout.split("\0").filter((f) => f.length > 0);
}

/** Workspace files for the `@`-mention picker, most-recently-modified first.
 *  Sourced from git (gitignore-aware, uncapped) when in a repo, else a glob walk
 *  (the 400-file prompt bound). Binaries are dropped either way. */
export async function listWorkspaceFiles(cwd: string): Promise<string[]> {
  const gitFiles = await gitWorkspaceFiles(cwd);
  const files = (gitFiles ?? (await resolveScopeFiles(cwd, ["**/*"])))
    .filter((f) => !isBinaryPath(f))
    .slice(0, MAX_PICKER_FILES);

  const stamped = await Promise.all(
    files.map(async (path) => {
      try {
        return { path, mtimeMs: (await stat(join(cwd, path))).mtimeMs };
      } catch {
        return { path, mtimeMs: 0 };
      }
    })
  );

  return stamped.sort((a, b) => b.mtimeMs - a.mtimeMs).map((f) => f.path);
}
