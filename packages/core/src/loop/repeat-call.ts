import type { IToolCall } from "../inference";

/**
 * Telling a model it is repeating itself.
 *
 * Seen live (DeepSeek-V4.1-Flash, plan mode): the model ran the same `ls`
 * about forty times in a row. Each result was identical, the model read each
 * one as "that did not tell me what I need", and nothing in the harness ever
 * said "you already ran this and got exactly this". The read-only streak
 * guard is about turns that do not write; it does not look at WHAT was
 * called. This looks at exactly that: the same call, the same result.
 *
 * It only speaks. The result is still returned in full, with a note appended
 * from the third identical call on.
 */

/** Identical calls (same result) before the note is appended. */
export const REPEAT_NOTICE_AT = 3;

/** Distinct calls remembered per task/session. */
const MAX_TRACKED = 200;

export interface IRepeatEntry {
  result: string;
  count: number;
}

export type RepeatLog = Map<string, IRepeatEntry>;

/** One call as a comparable string (name and arguments; ids differ per turn). */
export function callFingerprint(call: IToolCall): string {
  return JSON.stringify([call.name, call.arguments]);
}

/**
 * Record one call's result; returns how many times this exact call
 * has now produced this exact result (other calls in between do not count
 * against it). A different result — the world changed —
 * starts the count over.
 */
export function recordCall(
  log: RepeatLog,
  call: IToolCall,
  result: string
): number {
  const key = callFingerprint(call);
  const previous = log.get(key);
  const count = previous?.result === result ? previous.count + 1 : 1;

  // Re-insert so the map's order is recency, then drop the oldest.
  log.delete(key);
  log.set(key, { result, count });

  if (log.size > MAX_TRACKED) {
    const oldest = log.keys().next();

    if (oldest.done !== true) {
      log.delete(oldest.value);
    }
  }

  return count;
}

/** The note appended to the result, or "" below the threshold. */
export function repeatNotice(count: number): string {
  if (count < REPEAT_NOTICE_AT) {
    return "";
  }

  return (
    `\n\n[repeat ×${String(count)}] You have made this exact call ${String(count)} times ` +
    "and received this exact output every time. Calling it again will not " +
    "change it. Either use what it says, or do something different: " +
    "different arguments, or a different tool (e.g. `read` the file)."
  );
}
