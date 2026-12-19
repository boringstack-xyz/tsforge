import { isArray, isRecord } from "../lib/guards";
import { matchesAnyGlobPattern } from "../rule-packs/utils";

/**
 * A TTSR rule — triggers on matching stream text, aborts generation, and injects
 * corrective guidance on retry. Rules watch specific channels (prose vs tool args)
 * and optionally scope to files matching a glob.
 */
export interface ITtsrRule {
  readonly name: string;
  /** Regex patterns (as source strings for JSON, or RegExp objects for code).
   *  Compiled once at manager init. Each is OR'd; any match fires. */
  readonly condition: readonly (string | RegExp)[];
  /** Which stream channel(s) to monitor: "content" (prose), "tool-args" (tool call
   *  arguments being assembled), or "both". */
  readonly scope: "content" | "tool-args" | "both";
  /** Optional file globs: for tool-args scope, only match when the edit/create
   *  targets a file path matching one of these globs. */
  readonly fileGlobs?: readonly string[];
  /** Guidance text (≤300 chars) appended to the corrective message on retry. */
  readonly guidance: string;
  /** "once" = fires at most once per session; "cooldown" = re-arms after repeatGap
   *  turns without a match. */
  readonly repeatMode: "once" | "cooldown";
  /** Gap (in completed turns) before a "cooldown"-mode rule can re-fire. */
  readonly repeatGap?: number;
  /** What a match does. `"abort"` (the default) stops generation and retries
   *  with the guidance. `"remind"` lets the model finish — the write it was
   *  making is kept and runs — and delivers the guidance as a note before the
   *  next model call. Use it where the pattern is worth correcting but not
   *  worth throwing a whole file write away for. */
  readonly interrupt?: "abort" | "remind";
}

/** Match context: information about the stream being monitored. */
export interface IMatchContext {
  source: "content" | "tool-args";
  /** Current file being edited/created (when tool-args scope), if available. */
  currentFile?: string;
}

/**
 * Manages TTSR rule matching and firing. Keeps a rolling buffer per scope/channel
 * to catch patterns spanning chunk boundaries; respects repeat policy + scope gates.
 */
export class TtsrManager {
  private disabled = false;

  private readonly rules: Map<string, ITtsrRule> = new Map<string, ITtsrRule>();
  private readonly compiledConditions: Map<string, RegExp[]> = new Map<
    string,
    RegExp[]
  >();
  private readonly interruptCounts: Map<string, number> = new Map<
    string,
    number
  >();
  private readonly silencedRules: Set<string> = new Set<string>();
  private buffers: Record<"content" | "tool-args", string> = {
    content: "",
    "tool-args": "",
  };
  private readonly turnCounts: Map<string, number> = new Map<string, number>();
  private messageCount = 0;
  /** Remind-mode rules that matched and have not been delivered yet. */
  private reminders: ITtsrRule[] = [];

  /** Max chars to retain in rolling buffer (patterns spanning ~10 chunks). */
  private readonly BUFFER_SIZE = 512;

  /**
   * Register a rule. Validates regex conditions; skips invalid or duplicate rules.
   * Returns true if registered, false if skipped.
   */
  addRule(rule: ITtsrRule): boolean {
    if (this.rules.has(rule.name)) {
      return false;
    }

    const compiled: RegExp[] = [];

    for (const pattern of rule.condition) {
      try {
        if (pattern instanceof RegExp) {
          compiled.push(pattern);
        } else {
          compiled.push(new RegExp(pattern));
        }
      } catch {
        // Invalid regex — skip this rule entirely.
        return false;
      }
    }

    if (compiled.length === 0) {
      return false;
    }

    this.rules.set(rule.name, rule);
    this.compiledConditions.set(rule.name, compiled);

    return true;
  }

  /** Feed a delta into the rolling buffer and check all rules. Returns the first
   *  matching rule or null. Accumulates text into buffers per source channel. */
  /** Permanently stop matching (used when the per-task interrupt cap is hit). */
  disable(): void {
    this.disabled = true;
  }

  /** Per-rule interrupt cap: a rule still firing after this many corrective
   *  retries isn't teaching the model anything — silence IT, not the manager,
   *  so the other rules keep watching the stream. */
  private readonly RULE_INTERRUPT_CAP = 2;

  /**
   * Record an interrupt attributed to `ruleName`. Once the same rule has
   * interrupted RULE_INTERRUPT_CAP times it is silenced for the rest of the
   * task. Returns true when this call silenced the rule.
   */
  recordInterrupt(ruleName: string): boolean {
    const count = (this.interruptCounts.get(ruleName) ?? 0) + 1;

    this.interruptCounts.set(ruleName, count);
    // Arm the repeat policy here, at the one place every interrupt passes
    // through: `repeatMode`/`repeatGap` did nothing while this was left to a
    // caller that never made the call.
    this.markFired(ruleName, this.messageCount);

    if (count >= this.RULE_INTERRUPT_CAP && !this.silencedRules.has(ruleName)) {
      this.silencedRules.add(ruleName);

      return true;
    }

    return false;
  }

  /**
   * Clear all interrupt counters and silenced rules, and re-enable the manager.
   * The manager instance is retained for the whole interactive session
   * (session.ts), so without a per-send reset a rule silenced — or the manager
   * globally disabled — during one user message would stay off for every later,
   * unrelated prompt. The headless loop (run.ts) builds a fresh manager per run
   * and never needs this.
   */
  resetInterrupts(): void {
    this.interruptCounts.clear();
    this.silencedRules.clear();
    this.disabled = false;
    // A note about the previous send's output has nothing to attach to now.
    this.reminders = [];
  }

  checkDelta(text: string, context: IMatchContext): ITtsrRule | null {
    if (this.disabled) {
      return null;
    }

    const bufferKey = context.source;

    this.buffers[bufferKey] += text;

    // Trim buffer to max size, keeping the tail (so patterns spanning boundaries match).
    if (this.buffers[bufferKey].length > this.BUFFER_SIZE) {
      this.buffers[bufferKey] = this.buffers[bufferKey].slice(
        -this.BUFFER_SIZE
      );
    }

    const buf = this.buffers[bufferKey];

    // Check all rules; return first match that passes repeat policy and scope gates.
    for (const [ruleName, rule] of this.rules) {
      if (this.silencedRules.has(ruleName)) {
        continue;
      }

      if (!this.isScopeActive(rule, context)) {
        continue;
      }

      if (!this.isFileScopeSatisfied(rule, context)) {
        continue;
      }

      if (!this.isRepeatEligible(ruleName, rule)) {
        continue;
      }

      if (!this.doesMatch(ruleName, buf)) {
        continue;
      }

      if (rule.interrupt !== "remind") {
        return rule;
      }

      // Queue it and keep scanning: an abort rule may still match this delta.
      // Arming the repeat policy now is what stops the SAME stream queueing it
      // again on the next delta.
      this.reminders.push(rule);
      this.markFired(ruleName, this.messageCount);
    }

    return null;
  }

  /** The remind-mode rules that matched since the last call, oldest first.
   *  Draining: each is handed over once. */
  takeReminders(): ITtsrRule[] {
    const taken = this.reminders;

    this.reminders = [];

    return taken;
  }

  /** Mark a rule as fired at the current turn (for repeat policy tracking). */
  markFired(ruleName: string, turn: number): void {
    this.turnCounts.set(ruleName, turn);
  }

  /** Increment message count (call on turn_end for cooldown gap accounting). */
  incrementTurnCount(): void {
    this.messageCount += 1;
  }

  /** Reset the rolling buffers (call on turn start so each turn's patterns start fresh). */
  resetBuffer(): void {
    this.buffers.content = "";
    this.buffers["tool-args"] = "";
  }

  /** fileGlobs constrain tool-args matches to edits of matching files. An
   *  unknown target (path not yet streamed) holds fire — conservative. */
  private isFileScopeSatisfied(
    rule: ITtsrRule,
    context: IMatchContext
  ): boolean {
    if (rule.fileGlobs === undefined || rule.fileGlobs.length === 0) {
      return true;
    }

    if (context.source !== "tool-args") {
      return true;
    }

    if (context.currentFile === undefined) {
      return false;
    }

    return matchesAnyGlobPattern(context.currentFile, rule.fileGlobs);
  }

  /** Check if a rule's scope includes the current source. */
  private isScopeActive(rule: ITtsrRule, context: IMatchContext): boolean {
    if (rule.scope === "both") {
      return true;
    }

    return rule.scope === context.source;
  }

  /** Check if a rule is eligible to fire based on repeat policy. */
  private isRepeatEligible(ruleName: string, rule: ITtsrRule): boolean {
    const lastFired = this.turnCounts.get(ruleName);

    if (lastFired === undefined) {
      return true; // Never fired before.
    }

    if (rule.repeatMode === "once") {
      return false; // Fired once, never again.
    }

    const gap = rule.repeatGap ?? 1;

    return this.messageCount - lastFired >= gap;
  }

  /** Check if any regex condition matches the buffer. */
  private doesMatch(ruleName: string, buf: string): boolean {
    const conditions = this.compiledConditions.get(ruleName);

    if (!conditions) {
      return false;
    }

    return conditions.some((re) => re.test(buf));
  }
}

/** Extract scope from parsed item, validating the value. */
function extractScope(scopeValue: unknown): "content" | "tool-args" | "both" {
  if (
    scopeValue === "tool-args" ||
    scopeValue === "content" ||
    scopeValue === "both"
  ) {
    return scopeValue;
  }

  return "content";
}

/** Extract conditions (regex patterns) from parsed item. */
function extractConditions(conditionValue: unknown): string[] {
  if (isArray(conditionValue)) {
    return conditionValue.filter((x) => typeof x === "string");
  }

  if (typeof conditionValue === "string") {
    return [conditionValue];
  }

  return [];
}

/** Extract optional file globs from parsed item. */
function extractFileGlobs(fileGlobsValue: unknown): string[] | undefined {
  if (!isArray(fileGlobsValue)) {
    return undefined;
  }

  const globs = fileGlobsValue.filter((x) => typeof x === "string");

  return globs.length > 0 ? globs : undefined;
}

/** Parse .tsforge/rules.json (optional project rules). */
export function parseProjectRules(content: string): ITtsrRule[] {
  let parsed: unknown;

  try {
    parsed = JSON.parse(content);
  } catch {
    return [];
  }

  if (!isArray(parsed)) {
    return [];
  }

  const rules: ITtsrRule[] = [];

  for (const item of parsed) {
    if (!isRecord(item) || typeof item.name !== "string") {
      continue;
    }

    const condition = extractConditions(item.condition);
    const guidance = typeof item.guidance === "string" ? item.guidance : "";

    if (condition.length === 0 || guidance.length === 0) {
      continue;
    }

    const scope = extractScope(item.scope);
    const repeatMode = item.repeatMode === "cooldown" ? "cooldown" : "once";
    const repeatGap =
      typeof item.repeatGap === "number" && item.repeatGap >= 0
        ? Math.floor(item.repeatGap)
        : undefined;
    const fileGlobs = extractFileGlobs(item.fileGlobs);

    const rule = createRule(
      item.name,
      condition,
      scope,
      guidance,
      repeatMode,
      repeatGap,
      fileGlobs
    );

    rules.push(
      item.interrupt === "remind" ? { ...rule, interrupt: "remind" } : rule
    );
  }

  return rules;
}

/** Create a rule from parsed/validated components. */
function createRule(
  name: string,
  condition: readonly (string | RegExp)[],
  scope: "content" | "tool-args" | "both",
  guidance: string,
  repeatMode: "once" | "cooldown",
  repeatGap: number | undefined,
  fileGlobs: string[] | undefined
): ITtsrRule {
  return {
    name,
    condition,
    scope,
    guidance,
    repeatMode,
    ...(fileGlobs && fileGlobs.length > 0 ? { fileGlobs } : {}),
    ...(repeatGap !== undefined && repeatGap > 0 ? { repeatGap } : {}),
  };
}
