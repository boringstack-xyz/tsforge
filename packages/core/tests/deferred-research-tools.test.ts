/**
 * Research-only tools (the Hacker News / Stack Exchange readers) and their
 * playbook are held back until a session first searches the web.
 *
 * Drives a real Session and reads what each REQUEST carried — the tools
 * advertised and the system prompt — because that is the thing being changed.
 * A test of the filter alone would pass with the Session never calling it.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SOURCES_MARKER, TOOL_NAME } from "../src/agent/agent.constants";
import type {
  IChatMessage,
  ICompleteOptions,
  IModelResponse,
  IProvider,
} from "../src/inference";
import { isRecord } from "../src/lib/guards";
import { Session } from "../src/loop";
import { RESEARCH_DEFERRED_MARKER } from "../src/loop/session";

interface IRequest {
  readonly tools: string[];
  readonly system: string;
}

function toolName(tool: unknown): string {
  if (!isRecord(tool) || !isRecord(tool.function)) {
    return "";
  }

  return typeof tool.function.name === "string" ? tool.function.name : "";
}

/** A provider that records every request and replays scripted replies. */
function scripted(
  replies: readonly IModelResponse[],
  seen: IRequest[]
): IProvider {
  let turn = 0;

  return {
    complete(
      messages: IChatMessage[],
      opts?: ICompleteOptions
    ): Promise<IModelResponse> {
      const sys = messages.find((m) => m.role === "system");

      seen.push({
        tools: (opts?.tools ?? []).map(toolName),
        system: typeof sys?.content === "string" ? sys.content : "",
      });

      const reply = replies[turn] ?? { content: "done", toolCalls: [] };

      turn += 1;

      return Promise.resolve(reply);
    },
  };
}

const READERS = [
  TOOL_NAME.hnSearch,
  TOOL_NAME.hnThread,
  TOOL_NAME.seSearch,
  TOOL_NAME.seQuestion,
];
const ENV_KEYS = ["TSFORGE_WEB", "TSFORGE_NO_DEFER_TOOLS"] as const;
const saved = new Map<string, string | undefined>();
let dir = "";

beforeEach(async () => {
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
  }

  process.env.TSFORGE_WEB = "1";
  delete process.env.TSFORGE_NO_DEFER_TOOLS;
  dir = await mkdtemp(join(tmpdir(), "tsforge-defer-"));
});

afterEach(async () => {
  for (const key of ENV_KEYS) {
    const value = saved.get(key);

    if (value === undefined) {
      Reflect.deleteProperty(process.env, key);
    } else {
      process.env[key] = value;
    }
  }

  await rm(dir, { recursive: true, force: true });
});

test("a session that never searches is never sent the readers or their playbook", async () => {
  const seen: IRequest[] = [];
  const session = await Session.create({
    provider: scripted([], seen),
    cwd: dir,
    files: ["**/*"],
  });

  await session.send("what is 2 + 2?");

  const first = seen[0];

  expect(first).toBeDefined();
  // The general web tools stay: a coding session uses them for lookups.
  expect(first?.tools).toContain(TOOL_NAME.webSearch);
  expect(first?.tools).toContain(TOOL_NAME.webFetch);

  for (const reader of READERS) {
    expect(first?.tools).not.toContain(reader);
  }

  expect(first?.system).not.toContain(SOURCES_MARKER);
  expect(first?.system).not.toContain("## Researching Hacker News");
  // One line stands in for it, saying how the readers arrive.
  expect(first?.system).toContain(RESEARCH_DEFERRED_MARKER);
});

test("the first web call loads the readers and the playbook for the next request", async () => {
  const seen: IRequest[] = [];
  const session = await Session.create({
    provider: scripted(
      [
        {
          content: "",
          // An invalid URL is rejected locally — no network — but it is still
          // a web call, which is what marks the session as researching.
          toolCalls: [
            { id: "c1", name: TOOL_NAME.webFetch, arguments: { url: "nope" } },
          ],
        },
      ],
      seen
    ),
    cwd: dir,
    files: ["**/*"],
  });

  await session.send("research what people say about bun");

  const [before, after] = seen;

  expect(before?.tools).not.toContain(TOOL_NAME.hnSearch);
  expect(after).toBeDefined();

  for (const reader of READERS) {
    expect(after?.tools).toContain(reader);
  }

  expect(after?.system).toContain(SOURCES_MARKER);
  expect(after?.system).toContain("## Researching Hacker News");
  // The stand-in said the readers were still to come — it must be gone.
  expect(after?.system).not.toContain(RESEARCH_DEFERRED_MARKER);
});

test("TSFORGE_NO_DEFER_TOOLS=1 offers everything from the first turn", async () => {
  process.env.TSFORGE_NO_DEFER_TOOLS = "1";

  const seen: IRequest[] = [];
  const session = await Session.create({
    provider: scripted([], seen),
    cwd: dir,
    files: ["**/*"],
  });

  await session.send("hello");

  for (const reader of READERS) {
    expect(seen[0]?.tools).toContain(reader);
  }

  expect(seen[0]?.system).toContain(SOURCES_MARKER);
  expect(seen[0]?.system).not.toContain(RESEARCH_DEFERRED_MARKER);
});

test("a resumed session that already researched keeps its readers", async () => {
  const seenFirst: IRequest[] = [];
  const first = await Session.create({
    provider: scripted(
      [
        {
          content: "",
          toolCalls: [
            { id: "c1", name: TOOL_NAME.webFetch, arguments: { url: "nope" } },
          ],
        },
      ],
      seenFirst
    ),
    cwd: dir,
    files: ["**/*"],
  });

  await first.send("research bun");

  const seenResumed: IRequest[] = [];
  const resumed = await Session.create({
    provider: scripted([], seenResumed),
    cwd: dir,
    files: ["**/*"],
    history: [...first.messages],
  });

  await resumed.send("and deno?");

  for (const reader of READERS) {
    expect(seenResumed[0]?.tools).toContain(reader);
  }

  expect(seenResumed[0]?.system).toContain(SOURCES_MARKER);
});
