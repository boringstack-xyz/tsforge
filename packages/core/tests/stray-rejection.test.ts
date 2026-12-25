import { expect, test } from "bun:test";
import { join } from "node:path";

const MODULE = join(import.meta.dir, "..", "src", "cli", "stray-rejection.ts");

async function runChild(
  guarded: boolean
): Promise<{ code: number; out: string }> {
  const script = `
    import { surviveStrayRejections } from ${JSON.stringify(MODULE)};
    const stop = ${String(guarded)}
      ? surviveStrayRejections((m) => console.log("reported: " + m))
      : () => {};
    // Like the CLI: the failure lands from a timer, well after start-up.
    setTimeout(() => {
      void Promise.reject(new Error("EPERM: background scan"));
    }, 5);
    // Bun runs one more tick after an unhandled rejection before it exits, so
    // keep ticking: only a surviving process reaches the last timer.
    const ticks = setInterval(() => {}, 10);
    setTimeout(() => {
      clearInterval(ticks);
      console.log("still running");
      stop();
      console.log("listeners: " + process.listenerCount("unhandledRejection"));
    }, 200);
  `;
  const child = Bun.spawn(["bun", "-e", script], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const out = await new Response(child.stdout).text();

  return { code: await child.exited, out };
}

test("a rejected background task is reported and the process keeps running", async () => {
  const { code, out } = await runChild(true);

  expect(out).toContain("reported: EPERM: background scan");
  expect(out).toContain("still running");
  expect(out).toContain("listeners: 0");
  expect(code).toBe(0);
});

test("without the guard the same rejection ends the process", async () => {
  const { code, out } = await runChild(false);

  expect(out).not.toContain("still running");
  expect(code).not.toBe(0);
});
