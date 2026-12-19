import { TOOL_NAME } from "../agent/agent.constants";
import type { EditTools } from "../inference";

/**
 * Which edit tool a model is offered.
 *
 * Two tools change a file in place: `edit` (find-and-replace) and `edit_lines`
 * (line-addressed, hash-anchored). Offering both to every model costs a
 * decision on every edit, and the line-addressed format is not a fit for every
 * model family — some address lines reliably, some drift by one and corrupt the
 * file. models.json `editTools` picks per model: `"replace"`, `"lines"`, or
 * `"both"` (the default — unchanged behaviour).
 *
 * Only what is ADVERTISED changes. A call to the withheld tool still runs: a
 * model that reaches for it anyway is not punished for it.
 */

const NONE: ReadonlySet<string> = new Set<string>();
const WITHHOLD_LINES: ReadonlySet<string> = new Set<string>([
  TOOL_NAME.editLines,
]);
const WITHHOLD_REPLACE: ReadonlySet<string> = new Set<string>([TOOL_NAME.edit]);

/** The edit tool names NOT to advertise under `mode`. */
export function withheldEditTools(
  mode: EditTools | undefined
): ReadonlySet<string> {
  if (mode === "replace") {
    return WITHHOLD_LINES;
  }

  return mode === "lines" ? WITHHOLD_REPLACE : NONE;
}

/** `tools` without the edit tool `mode` withholds. */
export function selectEditTools<T extends { function: { name: string } }>(
  tools: readonly T[],
  mode: EditTools | undefined
): T[] {
  const withheld = withheldEditTools(mode);

  return tools.filter((t) => !withheld.has(t.function.name));
}
