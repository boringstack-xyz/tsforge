/**
 * RULE-LEVEL lessons — which gate rules keep costing fix cycles.
 *
 * The snippet ledger (consolidate.ts) waits for the exact same line of code to
 * fail in two sessions of one project. Across 21 real projects it recorded 615
 * candidates and activated none: code does not repeat literally, and a project
 * rarely lives long enough to see anything twice.
 *
 * The same data, grouped by RULE, is anything but empty — one rule had failed
 * in 18 sessions across 14 projects. That is what a model can use: not "you
 * once wrote this line", but "this is the rule you trip most; get it right the
 * first time". So this ledger is keyed by rule and lives at the USER level,
 * where every project contributes to it.
 */
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tsforgeHome } from "../../config/user-settings";
import { isRecord } from "../../lib/guards";
import { ruleDoc } from "../feedback/rule-docs";
import { isLearnableRule } from "./mine";
import {
  DECAY_MS,
  type IRecurringRule,
  type IRuleLedger,
  type IRuleSighting,
  type IRuleTrips,
} from "./memory.types";

const RULE_LEDGER_FILE = "rule-lessons.json";

/** Sessions remembered per rule. The count only needs to rank rules, and a
 *  bound keeps the file small however long the harness is in use. */
const MAX_SESSIONS_PER_RULE = 40;

/** A rule must have failed in this many distinct sessions to be called out. */
export const MIN_SESSIONS_TO_SURFACE = 3;

/** How many rules the prompt names. Past a handful it is a list nobody reads. */
export const MAX_SURFACED_RULES = 5;

export const RULE_LESSONS_MARKER = "## Rules past sessions tripped most";

export const EMPTY_RULE_LEDGER: IRuleLedger = { version: 1, rules: {} };

/** A bare compiler code (`TS2322`). Real, but it names a symptom, not a habit:
 *  "type is not assignable" has no one-line way to get it right up front. */
const COMPILER_CODE = /^TS\d+$/u;

export function ruleLedgerPath(home: string = tsforgeHome()): string {
  return join(home, ".tsforge", RULE_LEDGER_FILE);
}

/**
 * Add sightings to the ledger. Idempotent: a (rule, session) pair counts once
 * however often it is recorded, so a project's old entries can be folded in on
 * every visit without inflating anything.
 */
export function recordSightings(
  ledger: IRuleLedger,
  sightings: readonly IRuleSighting[]
): IRuleLedger {
  const rules: Record<string, IRuleTrips> = { ...ledger.rules };

  for (const sighting of sightings) {
    if (!isLearnableRule(sighting.rule)) {
      continue;
    }

    const prior = rules[sighting.rule] ?? { sessions: [], lastSeen: 0 };
    const sessions = prior.sessions.includes(sighting.session)
      ? prior.sessions
      : [...prior.sessions, sighting.session].slice(-MAX_SESSIONS_PER_RULE);

    rules[sighting.rule] = {
      sessions,
      lastSeen: Math.max(prior.lastSeen, sighting.seen),
    };
  }

  return { version: 1, rules };
}

/** The rules worth naming up front: recurring, recent, and explainable. */
export function recurringRules(
  ledger: IRuleLedger,
  now: number
): IRecurringRule[] {
  return Object.entries(ledger.rules)
    .filter(
      ([rule, trips]) =>
        trips.sessions.length >= MIN_SESSIONS_TO_SURFACE &&
        now - trips.lastSeen < DECAY_MS &&
        !COMPILER_CODE.test(rule) &&
        ruleDoc(rule) !== undefined
    )
    .map(([rule, trips]) => ({ rule, sessions: trips.sessions.length }))
    .sort((a, b) =>
      b.sessions === a.sessions
        ? a.rule.localeCompare(b.rule)
        : b.sessions - a.sessions
    )
    .slice(0, MAX_SURFACED_RULES);
}

/** The system-prompt block, or "" when nothing has recurred yet. */
export function ruleLessonsBlock(ledger: IRuleLedger, now: number): string {
  const rules = recurringRules(ledger, now);

  if (rules.length === 0) {
    return "";
  }

  // No counts in the text: they change every session, and this block sits in
  // the prompt head that a resumed session compares byte-for-byte. The ORDER
  // carries the ranking.
  const lines = rules.map(
    (r) => `- \`${r.rule}\`: ${ruleDoc(r.rule)?.what ?? ""}`
  );

  return [
    RULE_LESSONS_MARKER,
    "These gate rules failed, and had to be fixed, in more earlier sessions than any others (most frequent first). Satisfy them in the first version you write:",
    ...lines,
  ].join("\n");
}

function parseTrips(value: unknown): IRuleTrips | null {
  if (
    !isRecord(value) ||
    !Array.isArray(value.sessions) ||
    typeof value.lastSeen !== "number"
  ) {
    return null;
  }

  return {
    sessions: value.sessions.filter((s): s is string => typeof s === "string"),
    lastSeen: value.lastSeen,
  };
}

/** Parse a stored ledger, tolerating any malformation (→ empty). */
export function parseRuleLedger(content: string): IRuleLedger {
  let parsed: unknown;

  try {
    parsed = JSON.parse(content);
  } catch {
    return EMPTY_RULE_LEDGER;
  }

  if (!isRecord(parsed) || !isRecord(parsed.rules)) {
    return EMPTY_RULE_LEDGER;
  }

  const rules: Record<string, IRuleTrips> = {};

  for (const [rule, value] of Object.entries(parsed.rules)) {
    const trips = parseTrips(value);

    if (trips !== null) {
      rules[rule] = trips;
    }
  }

  return { version: 1, rules };
}

export async function loadRuleLedger(
  home: string = tsforgeHome()
): Promise<IRuleLedger> {
  const file = Bun.file(ruleLedgerPath(home));

  if (!(await file.exists())) {
    return EMPTY_RULE_LEDGER;
  }

  return parseRuleLedger(await file.text());
}

/**
 * Record sightings in the user-level ledger and return the result. Writes only
 * when something changed, so opening a project with nothing new is read-only.
 */
export async function rememberRuleSightings(
  sightings: readonly IRuleSighting[],
  home: string = tsforgeHome()
): Promise<IRuleLedger> {
  const before = await loadRuleLedger(home);
  const after = recordSightings(before, sightings);

  if (JSON.stringify(after) !== JSON.stringify(before)) {
    const path = ruleLedgerPath(home);

    await mkdir(dirname(path), { recursive: true });
    await Bun.write(path, `${JSON.stringify(after, null, 2)}\n`);
  }

  return after;
}
