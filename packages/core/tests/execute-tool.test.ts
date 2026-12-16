import { describe, test, expect } from "bun:test";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeTool } from "../src/loop/tools/execute-tool";
import type { IToolContext } from "../src/loop/tools/execute-tool";

function ctx(cwd: string, files: string[]): IToolContext {
  return { cwd, files, task: "t", report: () => undefined };
}

test("create/edit are scope-enforced to the task's editable files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tsforge-exec-"));

  try {
    const r = await executeTool(
      { name: "create", arguments: { file: "secret.ts", content: "x" } },
      ctx(dir, ["impl.ts"])
    );

    expect(r).toContain("REJECTED");
    expect(await Bun.file(join(dir, "secret.ts")).exists()).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("scratch/ files are writable even when not in scope — for experiments", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tsforge-exec-"));

  try {
    await mkdir(join(dir, "scratch"), { recursive: true });

    const r = await executeTool(
      {
        name: "create",
        arguments: { file: "scratch/check.ts", content: "console.log(1);\n" },
      },
      ctx(dir, ["impl.ts"])
    );

    expect(r).not.toContain("REJECTED");
    expect(await Bun.file(join(dir, "scratch/check.ts")).exists()).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ALLOWS a large rewrite — no edit-size cap (forcing surgical edits traps the model)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tsforge-exec-"));

  try {
    const big = Array.from({ length: 60 }, (_, i) => `line${i}`).join("\n");
    const bigNew = Array.from({ length: 60 }, (_, i) => `new${i}`).join("\n");

    await Bun.write(join(dir, "impl.ts"), big);

    const r = await executeTool(
      {
        name: "edit",
        // big → big is a large rewrite; the model chooses edit size, not the harness.
        arguments: { file: "impl.ts", oldString: big, newString: bigNew },
      },
      ctx(dir, ["impl.ts"])
    );

    expect(r).not.toContain("REJECTED");
    expect(await Bun.file(join(dir, "impl.ts")).text()).toBe(bigNew); // applied
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ALLOWS deleting a large broken span (big old → empty new) — the cleanup escape", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tsforge-exec-"));

  try {
    // The exact trap from the live run: 60 orphaned lines the model must DELETE.
    const orphaned = Array.from({ length: 60 }, (_, i) => `orphan${i}`).join(
      "\n"
    );

    await Bun.write(join(dir, "impl.ts"), orphaned);

    const r = await executeTool(
      {
        name: "edit",
        arguments: { file: "impl.ts", oldString: orphaned, newString: "" },
      },
      ctx(dir, ["impl.ts"])
    );

    expect(r).not.toContain("REJECTED");
    expect(await Bun.file(join(dir, "impl.ts")).text()).toBe(""); // deleted
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("edit applies a multi-site batch in one call (per-site, not whole-file)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tsforge-exec-"));

  try {
    await Bun.write(
      join(dir, "impl.ts"),
      "const a = new Array(n).fill(0);\nconst b = new Array(n).fill(base);\n"
    );

    const r = await executeTool(
      {
        name: "edit",
        arguments: {
          file: "impl.ts",
          edits: [
            {
              oldString: "new Array(n).fill(0)",
              newString: "Array.from({ length: n }, () => 0)",
            },
            {
              oldString: "new Array(n).fill(base)",
              newString: "Array.from({ length: n }, () => base)",
            },
          ],
        },
      },
      ctx(dir, ["impl.ts"])
    );

    expect(r).toContain("2 changes");
    expect(await Bun.file(join(dir, "impl.ts")).text()).not.toContain(
      "new Array("
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a huge single-entry replacement is applied (no size cap on the edits[] form)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tsforge-exec-"));

  try {
    const big = Array.from({ length: 60 }, (_, i) => `line${i}`).join("\n");
    const bigNew = Array.from({ length: 60 }, (_, i) => `new${i}`).join("\n");

    await Bun.write(join(dir, "impl.ts"), big);

    const r = await executeTool(
      {
        name: "edit",
        arguments: {
          file: "impl.ts",
          edits: [{ oldString: big, newString: bigNew }],
        },
      },
      ctx(dir, ["impl.ts"])
    );

    expect(r).not.toContain("REJECTED");
    expect(await Bun.file(join(dir, "impl.ts")).text()).toBe(bigNew); // applied
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("edit on an EXISTING file with an unmatched oldString says the file exists + don't create", async () => {
  // Regression: the bare reason "not-found" read as "FILE not found", so the model
  // switched to `create` (rejected: already exists) and thrashed edit↔create for
  // ~4 turns. The message must disambiguate: file exists, read it, do NOT create.
  const dir = await mkdtemp(join(tmpdir(), "tsforge-exec-"));

  try {
    await Bun.write(join(dir, "impl.ts"), "const a = 1;\n");

    const r = await executeTool(
      {
        name: "edit",
        arguments: {
          file: "impl.ts",
          oldString: "const z = 99;",
          newString: "const z = 100;",
        },
      },
      ctx(dir, ["impl.ts"])
    );

    expect(r).toContain("REJECTED");
    expect(r).toContain("EXISTS");
    // Steer to a targeted edit on the current content — NOT to recreate/rewrite.
    expect(r).toContain("Do NOT recreate or rewrite");
    expect(r).toContain("targeted `edit`");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("create does NOT overwrite an existing file that PARSES — even one the model authored", async () => {
  // The whole-file-rewrite escape hatch is GONE for WORKING files. Rewriting a file
  // the model authored re-introduced errors it had already fixed (runs looped 45+
  // turns undoing their own progress). `create` rejects an existing PARSEABLE file
  // and steers to a surgical `edit` (a syntactically-BROKEN file is the exception —
  // see the next test); the file's current content is left untouched. `1 as any`
  // parses fine (it's a type error, not a syntax error), so this stays protected.
  const dir = await mkdtemp(join(tmpdir(), "tsforge-exec-"));

  try {
    await Bun.write(join(dir, "store.ts"), "export const x = 1 as any;\n");
    const touched = new Set<string>(["store.ts"]); // model wrote it earlier

    const r = await executeTool(
      {
        name: "create",
        arguments: { file: "store.ts", content: "export const x = 1;\n" },
      },
      {
        cwd: dir,
        files: ["store.ts"],
        task: "t",
        report: () => undefined,
        touched,
      }
    );

    expect(r).toContain("REJECTED");
    expect(r).toContain("edit");
    // Untouched — no whole-file rewrite happened.
    expect(await Bun.file(join(dir, "store.ts")).text()).toBe(
      "export const x = 1 as any;\n"
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("create OVERWRITES a syntactically-BROKEN file (the deadlock escape)", async () => {
  // A file that won't parse can't be surgically edited (line anchors are meaningless),
  // so create MUST be allowed to rewrite it — else the model deadlocks between "edit
  // too large" / "already exists" / "needs a hash anchor" (observed live, 27 turns).
  const dir = await mkdtemp(join(tmpdir(), "tsforge-exec-"));

  try {
    await Bun.write(join(dir, "broken.ts"), "export const x = ;\nfunction (\n");

    const r = await executeTool(
      {
        name: "create",
        arguments: { file: "broken.ts", content: "export const x = 1;\n" },
      },
      ctx(dir, ["broken.ts"])
    );

    expect(r).not.toContain("REJECTED");
    expect(r).toContain("rewrote");
    expect(await Bun.file(join(dir, "broken.ts")).text()).toBe(
      "export const x = 1;\n"
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("create OVERWRITES an empty file (wiped-file restore)", async () => {
  // Dogfood: edit_lines wiped index.css to 0 bytes (hash #5D05). create then hit
  // create:exists because empty was treated as "fine", and edit rejected empty
  // oldString — permanent deadlock while disk stayed empty.
  const dir = await mkdtemp(join(tmpdir(), "tsforge-exec-"));

  try {
    await Bun.write(join(dir, "index.css"), "");

    const restored =
      '@import "tailwindcss";\n@theme { --color-popover: #fff; }\n';
    const r = await executeTool(
      {
        name: "create",
        arguments: { file: "index.css", content: restored },
      },
      ctx(dir, ["index.css"])
    );

    expect(r).not.toContain("REJECTED");
    expect(r).toContain("rewrote");
    expect(await Bun.file(join(dir, "index.css")).text()).toBe(restored);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("edit with empty oldString rewrites an empty file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tsforge-exec-"));

  try {
    await Bun.write(join(dir, "index.css"), "");

    const restored = "body { margin: 0; }\n";
    const r = await executeTool(
      {
        name: "edit",
        arguments: {
          file: "index.css",
          oldString: "",
          newString: restored,
        },
      },
      ctx(dir, ["index.css"])
    );

    expect(r).not.toContain("REJECTED");
    expect(await Bun.file(join(dir, "index.css")).text()).toBe(restored);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("edit with empty oldString still REJECTS a non-empty file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tsforge-exec-"));

  try {
    const original = "keep me\n";

    await Bun.write(join(dir, "keep.ts"), original);

    const r = await executeTool(
      {
        name: "edit",
        arguments: {
          file: "keep.ts",
          oldString: "",
          newString: "wiped\n",
        },
      },
      ctx(dir, ["keep.ts"])
    );

    expect(r).toContain("REJECTED");
    expect(await Bun.file(join(dir, "keep.ts")).text()).toBe(original);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("create does NOT overwrite a file the model did NOT author this session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tsforge-exec-"));

  try {
    const original = "export const preexisting = true;\n";

    await Bun.write(join(dir, "config.ts"), original);

    const r = await executeTool(
      {
        name: "create",
        arguments: { file: "config.ts", content: "export const wiped = 1;\n" },
      },
      // touched is empty → not authored → must be refused, file preserved.
      {
        cwd: dir,
        files: ["config.ts"],
        task: "t",
        report: () => undefined,
        touched: new Set<string>(),
      }
    );

    expect(r).toContain("REJECTED");
    expect(await Bun.file(join(dir, "config.ts")).text()).toBe(original);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("run REJECTS a shell redirect that writes an in-scope project file", async () => {
  // The model escapes edit-tool friction with `cat > src/foo.tsx << EOF`, which
  // bypasses the write-guard + scope. It must be steered to create/edit instead.
  const dir = await mkdtemp(join(tmpdir(), "tsforge-exec-"));

  try {
    const r = await executeTool(
      {
        name: "run",
        arguments: {
          command:
            "cat > src/views/Dashboard/index.tsx << 'EOF'\nexport const x = 1;\nEOF",
        },
      },
      ctx(dir, ["src/**"])
    );

    expect(r).toContain("REJECTED");
    expect(r).toContain("create");
    // Nothing was written via the shell.
    expect(
      await Bun.file(join(dir, "src/views/Dashboard/index.tsx")).exists()
    ).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("run REJECTS `tee -a` writing an in-scope file (flag before the path)", async () => {
  // `tee -a src/foo.ts` — the guard must skip the `-a` option and still catch the
  // file, or the write slips past create/edit (the guard, lint moat, and scope).
  const dir = await mkdtemp(join(tmpdir(), "tsforge-exec-"));

  try {
    const r = await executeTool(
      {
        name: "run",
        arguments: {
          command:
            "echo 'export const x = 1;' | tee -a src/views/Dashboard/index.tsx",
        },
      },
      ctx(dir, ["src/**"])
    );

    expect(r).toContain("REJECTED");
    expect(
      await Bun.file(join(dir, "src/views/Dashboard/index.tsx")).exists()
    ).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("run ALLOWS shell redirects to /tmp and build-log targets (not project files)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tsforge-exec-"));

  try {
    const tmpWrite = await executeTool(
      {
        name: "run",
        arguments: { command: "echo hi > /tmp/tsforge-scratch.txt" },
      },
      ctx(dir, ["src/**"])
    );
    const logRedirect = await executeTool(
      { name: "run", arguments: { command: "echo build > /tmp/out.log 2>&1" } },
      ctx(dir, ["src/**"])
    );

    expect(tmpWrite).not.toContain("REJECTED");
    expect(logRedirect).not.toContain("REJECTED");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("edit on a MISSING file tells the model to use create", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tsforge-exec-"));

  try {
    const r = await executeTool(
      {
        name: "edit",
        arguments: { file: "impl.ts", oldString: "x", newString: "y" },
      },
      ctx(dir, ["impl.ts"])
    );

    expect(r).toContain("REJECTED");
    expect(r).toContain("does not exist");
    expect(r).toContain("`create`");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("run executes a command and returns its output + exit code", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tsforge-exec-"));

  try {
    const r = await executeTool(
      { name: "run", arguments: { command: "echo scratch-works" } },
      ctx(dir, [])
    );

    expect(r).toContain("scratch-works");
    expect(r).toContain("exit 0");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("run announces the command up-front (↳ run …) before the result event", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tsforge-exec-"));

  try {
    const events: { kind: string; message: string }[] = [];
    const capturing: IToolContext = {
      cwd: dir,
      files: [],
      task: "t",
      report: (e) => events.push({ kind: e.kind, message: e.message }),
    };

    await executeTool(
      { name: "run", arguments: { command: "echo hi" } },
      capturing
    );

    const announce = events.findIndex(
      (e) => e.kind === "tool" && e.message === "↳ run echo hi"
    );
    const result = events.findIndex((e) => e.kind === "run");

    // the command is shown the instant it starts (so a slow build isn't a frozen
    // screen), and BEFORE the run-result event that carries exit code + output
    expect(announce).toBeGreaterThanOrEqual(0);
    expect(result).toBeGreaterThan(announce);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("run condenses eslint JSON, aggregating a repeated rule into one line", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tsforge-exec-"));

  try {
    const eslintJson = JSON.stringify([
      {
        filePath: "/x/CompaniesList.tsx",
        messages: [
          {
            severity: 2,
            line: 24,
            ruleId: "padding-line-between-statements",
            message: "Expected blank line",
          },
          {
            severity: 2,
            line: 26,
            ruleId: "padding-line-between-statements",
            message: "Expected blank line",
          },
          {
            severity: 2,
            line: 77,
            ruleId: "no-restricted-syntax",
            message: "No as casts",
          },
        ],
      },
    ]);

    const r = await executeTool(
      { name: "run", arguments: { command: `echo '${eslintJson}'` } },
      ctx(dir, [])
    );

    // The repeated padding rule collapses to ONE aggregated line (×2, L24,26)…
    expect(r).toContain("(×2)");
    expect(r).toContain("L24,26");
    // …while the lone no-as error keeps its single file:line form.
    expect(r).toContain("CompaniesList.tsx:77");
    expect(r).toContain("eslint: 3 error(s)");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("run condenses a successful vite build's chunk table to one line", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tsforge-exec-"));

  try {
    const r = await executeTool(
      {
        name: "run",
        arguments: {
          command:
            'printf "%s\\n" "vite v6.4.3 building for production..." "✓ 212 modules transformed." "dist/assets/a.js 1kB" "dist/assets/b.js 2kB" "✓ built in 3.45s"',
        },
      },
      ctx(dir, [])
    );

    expect(r).toContain("vite build ✓");
    expect(r).toContain("212 modules");
    expect(r).toContain("2 chunks");
    expect(r).not.toContain("dist/assets/a.js"); // table elided
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("run does NOT condense a FAILED vite build — the model must see the error", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tsforge-exec-"));

  try {
    const r = await executeTool(
      {
        name: "run",
        arguments: {
          command:
            'printf "%s\\n" "✓ 100 modules transformed." "error: Could not resolve ./missing" "built in 1.0s"',
        },
      },
      ctx(dir, [])
    );

    expect(r).toContain("Could not resolve");
    expect(r).not.toContain("vite build ✓");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("run factors the shared directory prefix out of a file listing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tsforge-exec-"));

  try {
    const base = "/agjs/code/ant/evals/runs/x/src";
    // A LARGE listing (well past the 2,000-character floor): that is where
    // repeating the prefix on every line costs something.
    const files = [
      `${base}/routes/__root.tsx`,
      ...Array.from(
        { length: 59 },
        (_, i) => `${base}/lib/module-${String(i)}.ts`
      ),
    ];

    const r = await executeTool(
      {
        name: "run",
        arguments: {
          command: `printf "%s\\n" ${files.map((f) => `"${f}"`).join(" ")}`,
        },
      },
      ctx(dir, [])
    );

    // The long shared prefix appears ONCE as a header that says what it is…
    expect(r).toContain("60 paths, each prefixed with");
    expect(r).toContain("(prefix shown once):");
    // …and it does not call them "entries", which reads as a directory listing.
    expect(r).not.toContain("entries");
    expect(r).toContain("routes/__root.tsx");
    // …and the full absolute prefix is NOT repeated on every line.
    expect(r.match(new RegExp(base.replace(/\//g, "\\/"), "g"))?.length).toBe(
      1
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("run returns a SMALL path listing exactly as the command printed it", async () => {
  // Seen live: `ls` on six files in one folder came back as
  // "<folder>/ (6 entries):" plus bare names. The model read that as a listing
  // of the folder, not as its six files existing, and re-ran it forty times.
  const dir = await mkdtemp(join(tmpdir(), "tsforge-exec-"));

  try {
    const base = "src/Views/Reports/components/Configurator/ConfigJsonEditor";
    const files = [
      `${base}/ConfigJsonEditor.tsx`,
      `${base}/ConfigJsonEditor.hooks.ts`,
      `${base}/ConfigJsonEditor.hooks.test.ts`,
      `${base}/ConfigJsonEditor.test.tsx`,
      `${base}/ConfigJsonEditor.types.ts`,
      `${base}/index.ts`,
    ];
    const r = await executeTool(
      {
        name: "run",
        arguments: {
          command: `printf "%s\\n" ${files.map((f) => `"${f}"`).join(" ")}`,
        },
      },
      ctx(dir, [])
    );

    for (const file of files) {
      expect(r).toContain(file);
    }

    expect(r).not.toContain("entries");
    expect(r).not.toContain("prefix shown once");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("run leaves NON-path output untouched (no false-positive condensing)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tsforge-exec-"));

  try {
    const r = await executeTool(
      {
        name: "run",
        arguments: {
          command:
            'printf "%s\\n" "Tests:" "1 passed" "2 passed" "3 passed" "all green" "done"',
        },
      },
      ctx(dir, [])
    );

    expect(r).toContain("all green");
    expect(r).not.toContain("prefix shown once");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("run attaches rule-fix guidance when its output shows lint/type errors", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tsforge-exec-"));

  try {
    // A failing command whose output mentions TS2532 → guidance is appended.
    const r = await executeTool(
      {
        name: "run",
        arguments: {
          command:
            'echo "x.ts(1,1): error TS2532: possibly undefined" && exit 1',
        },
      },
      ctx(dir, [])
    );

    expect(r).toContain("Fix guidance");
    expect(r).toContain("const x = arr[i]");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("web_fetch dispatches to its handler and is permitted in plan mode", async () => {
  // readOnly (plan mode) + a bad URL: the result is web_fetch's own validation
  // message — proving the call reached the handler, NOT the plan-mode guard
  // (web tools are read-only, so plan mode allows them). No network is touched.
  const r = await executeTool(
    { name: "web_fetch", arguments: { url: "file:///etc/passwd" } },
    { cwd: ".", files: [], task: "t", report: () => undefined, readOnly: true }
  );

  expect(r).toContain("web_fetch");
  expect(r).not.toContain("plan mode");
});

test("web_search dispatches to its handler (empty query rejected, no network)", async () => {
  const r = await executeTool(
    { name: "web_search", arguments: { query: "" } },
    { cwd: ".", files: [], task: "t", report: () => undefined, readOnly: true }
  );

  expect(r).toContain("web_search");
  expect(r).not.toContain("plan mode");
});

test("package and browser research tools are permitted in plan mode", async () => {
  const ctx = {
    cwd: ".",
    files: [],
    task: "t",
    report: () => undefined,
    readOnly: true,
  };
  const info = await executeTool(
    { name: "package_info", arguments: { package: "../x" } },
    ctx
  );
  const docs = await executeTool(
    { name: "package_docs", arguments: { package: "../x" } },
    ctx
  );
  const browse = await executeTool(
    { name: "web_browse", arguments: { url: "file:///etc/passwd" } },
    ctx
  );

  expect(info).toContain("package_info");
  expect(docs).toContain("package_docs");
  expect(browse).toContain("web_browse");
  expect(`${info}\n${docs}\n${browse}`).not.toContain("plan mode");
});

test("edit not-found steers to a surgical edit on current content, never a rewrite", async () => {
  // The old escape hatch (offer create-rewrite for an authored file) is gone: a
  // full rewrite re-introduces already-fixed errors. On a stale anchor the message
  // re-feeds the file's CURRENT content and asks for a targeted edit — even for a
  // file the model authored this session.
  const dir = await mkdtemp(join(tmpdir(), "tsforge-exec-"));

  try {
    await Bun.write(join(dir, "mine.ts"), "const a = 1;\n");

    const r = await executeTool(
      {
        name: "edit",
        arguments: {
          file: "mine.ts",
          oldString: "const z = 99;",
          newString: "const z = 100;",
        },
      },
      {
        cwd: dir,
        files: ["mine.ts"],
        task: "t",
        report: () => undefined,
        touched: new Set<string>(["mine.ts"]), // authored this session
      }
    );

    expect(r).toContain("REJECTED");
    expect(r).toContain("Do NOT recreate or rewrite");
    expect(r).toContain("targeted `edit`");
    // The current content is re-fed so it can re-anchor without a `read`.
    expect(r).toContain("CURRENT content");
    expect(r).not.toMatch(/you may also `create`|fully rewrite/u);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── WS-G: the callable `check` tool must survive the policy layer ──────────────
// classifyAction/evaluatePolicy run BEFORE dispatch. `check` was born dead once:
// absent from KIND_BY_TOOL it classified `unknown` → default/non-interactive deny,
// so every call was rejected before doCheck. These pin the real end-to-end path.

test("check passes policy (default mode) and dispatches to doCheck — structured JSON", async () => {
  const r = await executeTool(
    { name: "check", arguments: {} },
    {
      cwd: "/workspace",
      files: [],
      task: "t",
      report: () => undefined,
      runCheck: async () => ({
        passed: false,
        errors: [
          {
            key: "a",
            file: "src/x.ts",
            line: 2,
            rule: "no-unused-vars",
            message: "'y' is unused",
          },
        ],
        output: "",
        autoFixed: [],
        autoFixSummary: [],
        command: "eslint .",
        packs: ["generic-ts"],
      }),
    }
  );

  // NOT a policy rejection — it reached doCheck and returned its JSON.
  expect(r).not.toContain("policy");
  expect(r).not.toContain("unrecognized action");
  expect(JSON.parse(r)).toEqual({
    passed: false,
    errorCount: 1,
    errors: [
      {
        file: "src/x.ts",
        line: 2,
        rule: "no-unused-vars",
        message: "'y' is unused",
      },
    ],
    command: "eslint .",
    packs: ["generic-ts"],
  });
});

test("check is rejected in PLAN mode (not read-only, not run) — the hard guard holds", async () => {
  const r = await executeTool(
    { name: "check", arguments: {} },
    {
      cwd: "/workspace",
      files: [],
      task: "t",
      report: () => undefined,
      readOnly: true,
      runCheck: async () => ({
        passed: true,
        errors: [],
        output: "",
        autoFixed: [],
        autoFixSummary: [],
        command: "",
        packs: [],
      }),
    }
  );

  expect(r).toContain("plan mode");
});

// ── WS-C1: ask_user must survive the policy layer (read_file kind) ─────────────
test("ask_user passes policy and dispatches to doAskUser (interactive → pause sentinel)", async () => {
  const r = await executeTool(
    { name: "ask_user", arguments: { question: "which db?" } },
    {
      cwd: "/workspace",
      files: [],
      task: "t",
      report: () => undefined,
      humanPresent: true,
    }
  );

  // NOT a policy rejection — it reached the handler.
  expect(r).not.toContain("policy");
  expect(r).not.toContain("unrecognized action");
  expect(r).toContain("which db?");
});

test("ask_user in an unattended run returns proceed-with-judgment (never hangs)", async () => {
  const r = await executeTool(
    { name: "ask_user", arguments: { question: "which db?" } },
    { cwd: "/workspace", files: [], task: "t", report: () => undefined }
  );

  expect(r).toContain("No human is available");
});

// resolveWritable (tool-context) is the single normalize-then-scope-check step
// behind every single-file write path. Centralising it means one regression there
// would silently move the scope boundary for all of them, so each call site is
// pinned here: an in-scope file addressed absolutely or as "./x" is ACCEPTED (the
// globs are workspace-relative), and a "../" escape is still REJECTED — normalizing
// must not become a way out of the workspace.
describe("resolveWritable behaves identically at every call site", () => {
  async function attempt(
    call: { name: string; arguments: Record<string, unknown> },
    scope: string[] = ["impl.ts"]
  ): Promise<{ out: string; dir: string }> {
    const dir = await mkdtemp(join(tmpdir(), "tsforge-scope-"));

    await Bun.write(join(dir, "impl.ts"), "export const a = 1;\n");

    const args = { ...call.arguments };
    const file = args.file;

    if (typeof file === "string" && file.startsWith("<abs>")) {
      args.file = join(dir, file.slice("<abs>".length));
    }

    const out = await executeTool(
      { ...call, arguments: args },
      ctx(dir, scope)
    );

    return { out, dir };
  }

  test("create accepts a new in-scope file addressed absolutely or as ./", async () => {
    // NOTE: `create` on an EXISTING file is refused by overwrite protection, not
    // scope — so this must target a file that does not exist yet, or it would
    // pass for the wrong reason.
    for (const file of ["<abs>new.ts", "./new.ts"]) {
      const { out, dir } = await attempt(
        {
          name: "create",
          arguments: { file, content: "export const b = 2;\n" },
        },
        ["impl.ts", "new.ts"]
      );

      try {
        expect({ file, rejected: out.includes("REJECTED") }).toEqual({
          file,
          rejected: false,
        });
        expect(await Bun.file(join(dir, "new.ts")).text()).toContain("b = 2");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  test("edit accepts an in-scope file addressed absolutely or as ./", async () => {
    for (const file of ["<abs>impl.ts", "./impl.ts"]) {
      const { out, dir } = await attempt({
        name: "edit",
        arguments: { file, oldString: "a = 1", newString: "a = 42" },
      });

      try {
        expect({ file, rejected: out.includes("REJECTED") }).toEqual({
          file,
          rejected: false,
        });
        expect(await Bun.file(join(dir, "impl.ts")).text()).toContain("a = 42");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  test("edit_lines accepts an in-scope file addressed absolutely or as ./", async () => {
    for (const file of ["<abs>impl.ts", "./impl.ts"]) {
      // edit_lines needs the hashline anchor from a prior `read`, so the file is
      // read through the same context before the edit is attempted.
      const dir0 = await mkdtemp(join(tmpdir(), "tsforge-scope-"));

      await Bun.write(join(dir0, "impl.ts"), "export const a = 1;\n");

      const c = ctx(dir0, ["impl.ts"]);
      const read = await executeTool(
        { name: "read", arguments: { file: "impl.ts" } },
        c
      );
      const anchor = /¶\S+/u.exec(read)?.[0] ?? "";
      const spelled = file.startsWith("<abs>")
        ? join(dir0, file.slice("<abs>".length))
        : file;
      const out = await executeTool(
        {
          name: "edit_lines",
          arguments: {
            file: spelled,
            input: `${anchor}\nreplace 1..1:\n+export const a = 42;`,
          },
        },
        c
      );
      const dir = dir0;

      try {
        expect({ file, rejected: out.includes("REJECTED") }).toEqual({
          file,
          rejected: false,
        });
        // The edit must actually land — a rejection-only test would pass even if
        // normalisation broke every valid path for this tool.
        expect(await Bun.file(join(dir, "impl.ts")).text()).toContain("a = 42");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  test("run steers an in-scope redirect back to the edit tools, however spelled", async () => {
    // NOTE what this does and does not guarantee. `run` is deliberately a shell:
    // its resolveWritable call exists to stop the model writing PROJECT files via
    // a redirect (which would skip the write guard, the per-file lint feedback and
    // hashline snapshots), NOT to sandbox the shell. Out-of-scope and traversal
    // targets execute — see the test below. The reach of `run` is governed by the
    // policy layer, not by the editable scope.
    for (const target of ["impl.ts", "./impl.ts", "<abs>impl.ts"]) {
      const dir = await mkdtemp(join(tmpdir(), "tsforge-scope-"));

      await Bun.write(join(dir, "impl.ts"), "export const a = 1;\n");

      const spelled = target.startsWith("<abs>")
        ? join(dir, target.slice("<abs>".length))
        : target;

      try {
        const out = await executeTool(
          { name: "run", arguments: { command: `echo x > ${spelled}` } },
          ctx(dir, ["impl.ts"])
        );

        expect({ target, steered: out.includes("REJECTED") }).toEqual({
          target,
          steered: true,
        });
        // Untouched: the redirect never ran.
        expect(await Bun.file(join(dir, "impl.ts")).text()).toContain("a = 1");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  test("a dotted-but-ordinary filename is editable when in scope", async () => {
    // "..secret.ts" is a normal workspace file. The scope must govern it like any
    // other: editable when in scope, and NOT creatable/overwritable via a shell
    // redirect when it is not.
    const dir = await mkdtemp(join(tmpdir(), "tsforge-dotted-"));

    await Bun.write(
      join(dir, "..secret.ts"),
      'export const KEY = "original";\n'
    );

    try {
      // In scope → the edit tool may change it.
      const edited = await executeTool(
        {
          name: "edit",
          arguments: {
            file: "..secret.ts",
            oldString: "original",
            newString: "changed",
          },
        },
        ctx(dir, ["..secret.ts"])
      );

      expect(edited).not.toContain("REJECTED");
      expect(await Bun.file(join(dir, "..secret.ts")).text()).toContain(
        "changed"
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("no EDIT TOOL lets a traversal path escape the workspace", async () => {
    // The sibling must EXIST and be genuinely editable, in a parent of our own:
    // against a nonexistent target every tool rejects for its own unrelated
    // reason (missing file, missing hashline anchor) and "nothing was written" is
    // vacuously true, so the test would pass with no scope enforcement at all.
    // A fixed /tmp parent could also collide with another process.
    const parent = await mkdtemp(join(tmpdir(), "tsforge-escape-"));
    const dir = join(parent, "ws");
    const escaped = join(parent, "escaped.ts");
    const ORIGINAL = "export const secret = 1;\n";

    await mkdir(dir, { recursive: true });
    await Bun.write(join(dir, "impl.ts"), "export const a = 1;\n");
    await Bun.write(escaped, ORIGINAL);

    const c = ctx(dir, ["impl.ts"]);

    try {
      // Reads are cwd-confined; a sibling outside the workspace is rejected before
      // any hashline anchor exists. Edit tools must still refuse on SCOPE even if
      // the model invents an anchor string.
      const read = await executeTool(
        { name: "read", arguments: { file: "../escaped.ts" } },
        c
      );

      expect(read).toContain("REJECTED");

      const CALLS: readonly [string, Record<string, unknown>][] = [
        [
          "edit",
          {
            file: "../escaped.ts",
            oldString: "secret = 1",
            newString: "secret = 2",
          },
        ],
        [
          "edit_lines",
          {
            file: "../escaped.ts",
            input: `¶deadbeef\nreplace 1..1:\n+export const secret = 2;`,
          },
        ],
        ["create", { file: "../new-escape.ts", content: "x" }],
      ];

      for (const [name, args] of CALLS) {
        const out = await executeTool({ name, arguments: args }, c);

        expect({ name, refused: out.includes("REJECTED") }).toEqual({
          name,
          refused: true,
        });
      }

      // The load-bearing assertions: the existing sibling is BYTE-UNCHANGED, and
      // no new file appeared outside the workspace.
      expect(await Bun.file(escaped).text()).toBe(ORIGINAL);
      expect(await Bun.file(join(parent, "new-escape.ts")).exists()).toBe(
        false
      );
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
});
