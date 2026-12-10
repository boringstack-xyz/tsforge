import { setDefaultTimeout } from "bun:test";

// Preloaded (see bunfig.toml [test].preload) before any test file runs.
//
// Bun's default per-test timeout is 5 s. A good part of this suite runs the
// real gate — it spawns ESLint and the TypeScript checker — and those tests
// finish in 1–3 s on an idle machine but cross 5 s on a loaded one (a laptop
// in a video call, a CI runner sharing a host). The failures were never the
// same test twice, which is the mark of a deadline set too close to the
// work, not of a bug in any one of them.
//
// One suite-wide deadline instead of a number on each spawning test: the next
// such test gets it without anyone remembering to add it. A genuinely hung
// test still fails, four times later. A test that needs longer still passes
// its own timeout as the third argument, which wins over this default.
export const SUITE_TEST_TIMEOUT_MS = 20_000;

setDefaultTimeout(SUITE_TEST_TIMEOUT_MS);
