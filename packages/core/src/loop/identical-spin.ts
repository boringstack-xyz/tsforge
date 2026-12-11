import type { IToolCall } from "../inference";

/**
 * The identical-write spin: the model sends the SAME write call, it changes
 * nothing, and it sends it again — forever.
 *
 * Seen live at temperature 0: 960 consecutive turns of one `edit` call on one
 * file, 1.4 s each, 24 minutes, ended only by the 1,000-turn crash guard. No
 * other guard could see it. It is not a read-only streak (the turn attempts a
 * write), not a history-meta reject, and the gate never runs because nothing
 * was written, so the stall counters never move. A deterministic model given
 * the same context and the same tool result produces the same call; once two
 * turns match, every later one will.
 */

/** Consecutive identical failed-write turns before the task is stopped. Far
 *  above anything a working run produces (a retry or two after a rejected
 *  edit), far below the crash guard. */
export const IDENTICAL_WRITE_LIMIT = 8;

/** On the second identical failed write the model is told, once, that it is
 *  repeating itself and what is actually still wrong. */
export const IDENTICAL_WRITE_RESTEER_AT = 2;

/** How many open gate errors the re-steer quotes. */
const RESTEER_ERRORS = 3;

export interface IIdenticalStreak {
  readonly fingerprint: string;
  readonly count: number;
}

export const NO_IDENTICAL_STREAK: IIdenticalStreak = {
  fingerprint: "",
  count: 0,
};

/** A turn's tool calls as one comparable string (names and arguments; call
 *  ids differ every turn and are left out). */
export function turnFingerprint(calls: readonly IToolCall[]): string {
  return JSON.stringify(calls.map((c) => [c.name, c.arguments]));
}

/**
 * The streak after this turn. Only a turn that TRIED to write and wrote
 * nothing can extend it; a successful write, a read-only turn or a different
 * call starts over.
 */
export function nextIdenticalStreak(args: {
  previous: IIdenticalStreak;
  calls: readonly IToolCall[];
  attemptedWrite: boolean;
  successfulWrite: boolean;
}): IIdenticalStreak {
  if (!args.attemptedWrite || args.successfulWrite) {
    return NO_IDENTICAL_STREAK;
  }

  const fingerprint = turnFingerprint(args.calls);

  return fingerprint === args.previous.fingerprint
    ? { fingerprint, count: args.previous.count + 1 }
    : { fingerprint, count: 1 };
}

/** True on exactly the turn the re-steer is due (so it is sent once). */
export function identicalWriteResteerDue(streak: IIdenticalStreak): boolean {
  return streak.count === IDENTICAL_WRITE_RESTEER_AT;
}

/**
 * What to tell a model that just sent the same write twice and changed
 * nothing. Recorded live: the tool answered "no change — already applied …
 * run the gate", the model had no way to run the gate, learned nothing new,
 * and sent the identical edit again — eight times, then the task was stopped.
 * The missing piece is what is STILL failing, so that is what this carries.
 */
export function identicalWriteResteer(openErrors: readonly string[]): string {
  const shown = openErrors.slice(0, RESTEER_ERRORS);
  const more = openErrors.length - shown.length;
  const still =
    shown.length === 0
      ? "The gate has not passed."
      : `The gate still reports:\n${shown.map((e) => `- ${e}`).join("\n")}${more > 0 ? `\n- …and ${String(more)} more` : ""}`;

  return (
    "You just sent the same write twice and the file did not change either " +
    "time: that edit is already in the file, so it is not what is failing. " +
    "Do NOT send it again.\n\n" +
    `${still}\n\n` +
    "Read the file at the line the error names and fix THAT, or fix a " +
    "different file. A different change is required to make progress."
  );
}

export function identicalWriteSpun(streak: IIdenticalStreak): boolean {
  return streak.count >= IDENTICAL_WRITE_LIMIT;
}
