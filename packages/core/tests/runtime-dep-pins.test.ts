import { expect, test } from "bun:test";
import { join } from "node:path";
import { isRecord } from "../src/lib/guards/guards";

// `bun install -g` ignores our lockfile, so a caret range hands users a version
// CI never ran. jsdom 31.3.0 calls an undici API Bun does not provide: every
// browser_read failed in the published package while the repo stayed green.
test("jsdom is pinned to an exact version", async () => {
  const pkg: unknown = await Bun.file(
    join(import.meta.dir, "..", "package.json")
  ).json();
  const deps = isRecord(pkg) ? pkg.dependencies : undefined;

  expect(isRecord(deps) ? deps.jsdom : undefined).toMatch(/^\d+\.\d+\.\d+$/u);
});
