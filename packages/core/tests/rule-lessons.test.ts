/**
 * Rule-level lessons: which gate rules keep costing fix cycles, remembered
 * per USER (across projects) and named in the build prompt.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IChatMessage, IProvider } from "../src/inference";
import { Session } from "../src/loop";
import {
  DECAY_MS,
  EMPTY_RULE_LEDGER,
  MAX_SURFACED_RULES,
  MIN_SESSIONS_TO_SURFACE,
  RULE_LESSONS_MARKER,
  consolidate,
  loadRuleLedger,
  parseRuleLedger,
  recordSightings,
  recurringRules,
  rememberRuleSightings,
  ruleLedgerPath,
  ruleLessonsBlock,
  type IRuleLedger,
  type IRuleSighting,
} from "../src/loop/memory";

const NOW = 1_800_000_000_000;
const CAST = "@typescript-eslint/consistent-type-assertions";
const NON_NULL = "@typescript-eslint/no-non-null-assertion";
const UNSAFE = "@typescript-eslint/no-unsafe-assignment";

function sightings(rule: string, count: number, seen = NOW): IRuleSighting[] {
  return Array.from({ length: count }, (_, i) => ({
    rule,
    session: `${rule}-s${String(i)}`,
    seen,
  }));
}

function ledgerOf(...groups: IRuleSighting[][]): IRuleLedger {
  return recordSightings(EMPTY_RULE_LEDGER, groups.flat());
}

describe("recordSightings", () => {
  test("counts DISTINCT sessions, and re-recording the same ones changes nothing", () => {
    const once = ledgerOf(sightings(CAST, 3));
    const twice = recordSightings(once, sightings(CAST, 3));

    expect(once.rules[CAST]?.sessions).toHaveLength(3);
    // Idempotent — this is what lets a project's old entries be folded in on
    // every visit without inflating the count.
    expect(twice).toEqual(once);
  });

  test("a new session for a known rule adds one", () => {
    const base = ledgerOf(sightings(CAST, 2));
    const next = recordSightings(base, [
      { rule: CAST, session: "another", seen: NOW + 5 },
    ]);

    expect(next.rules[CAST]?.sessions).toHaveLength(3);
    expect(next.rules[CAST]?.lastSeen).toBe(NOW + 5);
  });

  test("verdicts that are not code patterns are never recorded", () => {
    const ledger = ledgerOf(sightings("syntax", 5), sightings("bun-test", 5));

    expect(ledger.rules).toEqual({});
  });
});

describe("recurringRules", () => {
  test("a rule surfaces only once it failed in enough distinct sessions", () => {
    expect(
      recurringRules(
        ledgerOf(sightings(CAST, MIN_SESSIONS_TO_SURFACE - 1)),
        NOW
      )
    ).toEqual([]);
    expect(
      recurringRules(ledgerOf(sightings(CAST, MIN_SESSIONS_TO_SURFACE)), NOW)
    ).toEqual([{ rule: CAST, sessions: MIN_SESSIONS_TO_SURFACE }]);
  });

  test("most-tripped first", () => {
    const ledger = ledgerOf(
      sightings(NON_NULL, 3),
      sightings(CAST, 7),
      sightings(UNSAFE, 5)
    );

    expect(recurringRules(ledger, NOW).map((r) => r.rule)).toEqual([
      CAST,
      UNSAFE,
      NON_NULL,
    ]);
  });

  test("a bare compiler code is not surfaced, however often it failed", () => {
    expect(recurringRules(ledgerOf(sightings("TS2322", 30)), NOW)).toEqual([]);
  });

  test("a rule with no documented fix is not surfaced", () => {
    expect(
      recurringRules(ledgerOf(sightings("no-such/rule-anywhere", 9)), NOW)
    ).toEqual([]);
  });

  test("a rule not seen within the decay window retires", () => {
    const stale = ledgerOf(sightings(CAST, 9, NOW - DECAY_MS - 1));

    expect(recurringRules(stale, NOW)).toEqual([]);
  });

  test("at most a handful are named", () => {
    const many = [
      CAST,
      NON_NULL,
      UNSAFE,
      "@typescript-eslint/no-unsafe-member-access",
      "@typescript-eslint/no-unsafe-call",
      "@typescript-eslint/no-unsafe-argument",
      "@typescript-eslint/no-explicit-any",
    ];
    const ledger = ledgerOf(...many.map((rule) => sightings(rule, 4)));

    expect(recurringRules(ledger, NOW).length).toBe(MAX_SURFACED_RULES);
  });
});

describe("ruleLessonsBlock", () => {
  test("empty when nothing recurs", () => {
    expect(ruleLessonsBlock(EMPTY_RULE_LEDGER, NOW)).toBe("");
  });

  test("names each rule with what it requires, and no counts", () => {
    const block = ruleLessonsBlock(
      ledgerOf(sightings(CAST, 7), sightings(NON_NULL, 3)),
      NOW
    );

    expect(block.startsWith(RULE_LESSONS_MARKER)).toBe(true);
    expect(block).toContain(`- \`${CAST}\`: `);
    expect(block).toContain(`- \`${NON_NULL}\`: `);
    expect(block.indexOf(CAST)).toBeLessThan(block.indexOf(NON_NULL));
    // Counts would change the text every session; the build prompt head is
    // compared byte-for-byte on resume.
    expect(block).not.toMatch(/\d+ sessions?/u);
    expect(
      ruleLessonsBlock(
        ledgerOf(sightings(CAST, 9), sightings(NON_NULL, 4)),
        NOW
      )
    ).toBe(block);
  });
});

describe("the user-level ledger on disk", () => {
  let home = "";
  let project = "";
  let savedHome: string | undefined;

  beforeEach(async () => {
    savedHome = process.env.TSFORGE_HOME;
    home = await mkdtemp(join(tmpdir(), "tsforge-lessons-home-"));
    project = await mkdtemp(join(tmpdir(), "tsforge-lessons-proj-"));
    process.env.TSFORGE_HOME = home;
  });

  afterEach(async () => {
    if (savedHome === undefined) {
      delete process.env.TSFORGE_HOME;
    } else {
      process.env.TSFORGE_HOME = savedHome;
    }

    await rm(home, { recursive: true, force: true });
    await rm(project, { recursive: true, force: true });
  });

  test("a malformed file reads as empty instead of throwing", () => {
    expect(parseRuleLedger("{not json")).toEqual(EMPTY_RULE_LEDGER);
    expect(parseRuleLedger('{"rules":{"x":{"sessions":"no"}}}')).toEqual(
      EMPTY_RULE_LEDGER
    );
  });

  test("remembering writes ~/.tsforge/rule-lessons.json and reads it back", async () => {
    await rememberRuleSightings(sightings(CAST, 3));

    expect(ruleLedgerPath()).toBe(join(home, ".tsforge", "rule-lessons.json"));
    expect((await loadRuleLedger()).rules[CAST]?.sessions).toHaveLength(3);
  });

  test("consolidating a run in ANY project feeds the same user-level ledger", async () => {
    const lesson = (n: number) => ({
      rule: CAST,
      file: "src/a.ts",
      before: `const v${String(n)} = input as Thing;`,
      after: `const v${String(n)} = parse(input);`,
    });
    const other = await mkdtemp(join(tmpdir(), "tsforge-lessons-proj2-"));

    try {
      // Three sessions, two projects — the case the per-project snippet ledger
      // could never count: no line repeats, no project sees it twice.
      await consolidate(project, [lesson(1)], "session-a", NOW);
      await consolidate(other, [lesson(2)], "session-b", NOW);
      await consolidate(other, [lesson(3)], "session-c", NOW);
    } finally {
      await rm(other, { recursive: true, force: true });
    }

    const ledger = await loadRuleLedger();

    expect(ledger.rules[CAST]?.sessions).toEqual([
      "session-a",
      "session-b",
      "session-c",
    ]);
    expect(recurringRules(ledger, NOW).map((r) => r.rule)).toEqual([CAST]);
  });

  function capturing(cap: { system: string }): IProvider {
    return {
      complete(messages: IChatMessage[]) {
        const sys = messages.find((m) => m.role === "system");

        cap.system = typeof sys?.content === "string" ? sys.content : "";

        return Promise.resolve({ content: "done", toolCalls: [] });
      },
    };
  }

  test("a BUILD session's prompt names the recurring rules; a chat session's does not", async () => {
    await rememberRuleSightings(sightings(CAST, 4, Date.now()));

    const build = { system: "" };
    const chat = { system: "" };
    const buildSession = await Session.create({
      provider: capturing(build),
      cwd: project,
      files: ["**/*"],
      accept: "true",
      executionMode: "drive-to-green",
    });
    const chatSession = await Session.create({
      provider: capturing(chat),
      cwd: project,
      files: ["**/*"],
    });

    await buildSession.send("go");
    await chatSession.send("hi");

    expect(build.system).toContain(RULE_LESSONS_MARKER);
    expect(build.system).toContain(`\`${CAST}\``);
    expect(chat.system).not.toContain(RULE_LESSONS_MARKER);
  });

  test("TSFORGE_NO_RULE_LESSONS=1 leaves the build prompt untouched", async () => {
    await rememberRuleSightings(sightings(CAST, 4, Date.now()));

    const saved = process.env.TSFORGE_NO_RULE_LESSONS;

    process.env.TSFORGE_NO_RULE_LESSONS = "1";

    try {
      const cap = { system: "" };
      const session = await Session.create({
        provider: capturing(cap),
        cwd: project,
        files: ["**/*"],
        accept: "true",
        executionMode: "drive-to-green",
      });

      await session.send("go");
      expect(cap.system).not.toContain(RULE_LESSONS_MARKER);
    } finally {
      if (saved === undefined) {
        delete process.env.TSFORGE_NO_RULE_LESSONS;
      } else {
        process.env.TSFORGE_NO_RULE_LESSONS = saved;
      }
    }
  });

  test("opening an old project folds what it learned into the user-level ledger", async () => {
    // Three earlier sessions left snippet entries in this project's ledger.
    await consolidate(
      project,
      [{ rule: NON_NULL, file: "a.ts", before: "a[0]!", after: "a[0]" }],
      "old-1",
      Date.now()
    );
    await rm(ruleLedgerPath(), { force: true });

    const cap = { system: "" };
    const session = await Session.create({
      provider: capturing(cap),
      cwd: project,
      files: ["**/*"],
      accept: "true",
      executionMode: "drive-to-green",
    });

    await session.send("go");

    expect((await loadRuleLedger()).rules[NON_NULL]?.sessions).toEqual([
      "old-1",
    ]);
  });
});
