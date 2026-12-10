/**
 * A large MCP server is advertised as one-line stubs until it is used.
 *
 * Linear alone is 89 tools — three quarters of a first request, read by a
 * local model at ~1,900 tokens a second before it can answer anything. The
 * unit tests pin the stub and load rules; the Session tests spawn a real MCP
 * server and read what each REQUEST carried, because a filter nobody calls
 * would pass its own tests.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  IChatMessage,
  ICompleteOptions,
  IModelResponse,
  IProvider,
} from "../src/inference";
import { isRecord } from "../src/lib/guards";
import { Session } from "../src/loop";
import {
  MCP_DEFER_MIN_CHARS,
  deferrableServers,
  deferredSchemaOf,
  loadNotice,
  mcpServerOf,
  serversMentioned,
  stubCallIsComplete,
  stubSchema,
  withDeferredStubs,
} from "../src/loop/tools/mcp-deferral";
import type { IToolSchema } from "../src/mcp";

function tool(
  name: string,
  description: string,
  required: string[] = []
): IToolSchema {
  return {
    type: "function",
    function: {
      name,
      description,
      parameters: {
        type: "object",
        properties: { id: { type: "string" }, title: { type: "string" } },
        ...(required.length > 0 ? { required } : {}),
      },
    },
  };
}

const LONG = "Updates an issue. ".concat(
  "More detail about fields. ".repeat(40)
);
const BIG = Array.from({ length: 12 }, (_, i) =>
  tool(`mcp__linear__save_${String(i)}`, LONG, ["id"])
);
const SMALL = [tool("mcp__tiny__ping", "Ping.")];
const NONE: ReadonlySet<string> = new Set();

describe("which servers are deferred", () => {
  test("the server segment is parsed from the tool name", () => {
    expect(mcpServerOf("mcp__linear__save_issue")).toBe("linear");
    expect(mcpServerOf("mcp__my_server__x")).toBe("my_server");
    expect(mcpServerOf("read")).toBeNull();
  });

  test("only a server whose schemas are large", () => {
    expect(JSON.stringify(BIG).length).toBeGreaterThan(MCP_DEFER_MIN_CHARS);
    expect([...deferrableServers([...BIG, ...SMALL])]).toEqual(["linear"]);
  });
});

describe("stubs", () => {
  test("a stub keeps the name, one line of description, and no parameters", () => {
    const stub = stubSchema(BIG[0] ?? tool("x", "y"));

    expect(stub.function.name).toBe("mcp__linear__save_0");
    expect(stub.function.description).toBe(
      "Updates an issue. (parameters load on first call)"
    );
    expect(stub.function.parameters).toEqual({
      type: "object",
      properties: {},
    });
  });

  test("a long first sentence is cut, not carried whole", () => {
    const stub = stubSchema(tool("mcp__linear__x", "word ".repeat(60)));

    expect(stub.function.description.length).toBeLessThan(110);
    expect(stub.function.description).toContain("…");
  });

  test("an unloaded big server is stubbed; small and loaded servers are sent whole", () => {
    const all = [...BIG, ...SMALL];
    const stubbed = withDeferredStubs(all, NONE);

    expect(JSON.stringify(stubbed).length).toBeLessThan(
      JSON.stringify(all).length / 4
    );
    // Nothing is dropped: every tool is still named.
    expect(stubbed.map((s) => s.function.name)).toEqual(
      all.map((s) => s.function.name)
    );
    expect(stubbed.at(-1)).toEqual(SMALL[0]);
    expect(withDeferredStubs(all, new Set(["linear"]))).toEqual(all);
  });
});

describe("the first call to a stub", () => {
  test("finds the real schema only while the server is deferred", () => {
    expect(deferredSchemaOf("mcp__linear__save_3", BIG, NONE)).toBe(
      BIG[3] ?? null
    );
    expect(
      deferredSchemaOf("mcp__linear__save_3", BIG, new Set(["linear"]))
    ).toBeNull();
    expect(deferredSchemaOf("mcp__tiny__ping", SMALL, NONE)).toBeNull();
    expect(deferredSchemaOf("mcp__linear__nope", BIG, NONE)).toBeNull();
  });

  test("runs as it is when nothing required is missing", () => {
    const needsId = BIG[0] ?? tool("x", "y", ["id"]);

    expect(stubCallIsComplete(needsId, {})).toBe(false);
    expect(stubCallIsComplete(needsId, { id: "ENG-1" })).toBe(true);
    expect(stubCallIsComplete(tool("mcp__linear__list", "List."), {})).toBe(
      true
    );
  });

  test("otherwise gets its parameters back", () => {
    const notice = loadNotice(BIG[0] ?? tool("x", "y"));

    expect(notice).toContain("mcp__linear__save_0 was not run");
    expect(notice).toContain("every other linear tool");
    expect(notice).toContain('"required":["id"]');
  });
});

describe("a server the user names is loaded up front", () => {
  const servers = new Set(["linear", "my-crm"]);

  test("whole-word, case-insensitive, dash or space", () => {
    expect(serversMentioned("File a Linear issue for this", servers)).toEqual([
      "linear",
    ]);
    expect(serversMentioned("check my crm for the contact", servers)).toEqual([
      "my-crm",
    ]);
  });

  test("not inside another word", () => {
    expect(serversMentioned("use linear_read", servers)).toEqual([]);
    expect(serversMentioned("the non_linear branch", servers)).toEqual([]);
    expect(
      serversMentioned("a nonlinear fit, collinear points", servers)
    ).toEqual([]);
  });
});

// ── Session: what each request actually carries ──────────────────────────

interface IRequest {
  readonly tools: IToolSchema[];
}

function asSchema(value: unknown): IToolSchema | null {
  if (!isRecord(value) || !isRecord(value.function)) {
    return null;
  }

  const fn = value.function;

  return typeof fn.name === "string" &&
    typeof fn.description === "string" &&
    isRecord(fn.parameters)
    ? {
        type: "function",
        function: {
          name: fn.name,
          description: fn.description,
          parameters: fn.parameters,
        },
      }
    : null;
}

function scripted(
  replies: readonly IModelResponse[],
  seen: IRequest[]
): IProvider {
  let turn = 0;

  return {
    complete(
      _messages: IChatMessage[],
      opts?: ICompleteOptions
    ): Promise<IModelResponse> {
      seen.push({
        tools: (opts?.tools ?? []).flatMap((t) => {
          const schema = asSchema(t);

          return schema === null ? [] : [schema];
        }),
      });

      const reply = replies[turn] ?? { content: "done", toolCalls: [] };

      turn += 1;

      return Promise.resolve(reply);
    },
  };
}

const SERVER = join(import.meta.dir, "fixtures", "mock-mcp-server.ts");
const ENV_KEYS = ["TSFORGE_HOME", "TSFORGE_NO_DEFER_TOOLS"] as const;
const saved = new Map<string, string | undefined>();
let dir = "";
let home = "";

function big(request: IRequest | undefined): IToolSchema[] {
  return (request?.tools ?? []).filter((t) =>
    t.function.name.startsWith("mcp__big__")
  );
}

function isStub(schema: IToolSchema): boolean {
  return schema.function.description.endsWith(
    "(parameters load on first call)"
  );
}

async function start(
  replies: readonly IModelResponse[],
  seen: IRequest[]
): Promise<Session> {
  return Session.create({
    provider: scripted(replies, seen),
    cwd: dir,
    files: ["**/*"],
  });
}

beforeEach(async () => {
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
  }

  dir = await mkdtemp(join(tmpdir(), "tsforge-mcp-defer-"));
  home = await mkdtemp(join(tmpdir(), "tsforge-mcp-defer-home-"));
  process.env.TSFORGE_HOME = home;
  delete process.env.TSFORGE_NO_DEFER_TOOLS;
  await writeFile(
    join(dir, "tsforge.config.json"),
    JSON.stringify({
      mcpServers: {
        big: {
          type: "stdio",
          command: process.execPath,
          args: [SERVER],
          env: { MOCK_MCP_BIG: "30" },
        },
      },
    })
  );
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
  await rm(home, { recursive: true, force: true });
});

describe("a session with a large MCP server", () => {
  test("first request: every tool named, all as stubs, a fraction of the size", async () => {
    const seen: IRequest[] = [];
    const session = await start([], seen);

    await session.send("what is 2 + 2?");

    const tools = big(seen[0]);

    expect(tools.length).toBe(32);
    expect(tools.every(isStub)).toBe(true);
    expect(JSON.stringify(tools).length).toBeLessThan(8000);
  });

  test("a call missing its arguments is answered with the schema, and the server loads", async () => {
    const seen: IRequest[] = [];
    const session = await start(
      [
        {
          content: "",
          toolCalls: [
            { id: "c1", name: "mcp__big__save_thing_3", arguments: {} },
          ],
        },
      ],
      seen
    );

    await session.send("update thing three");

    const result = session.messages.find((m) => m.role === "tool");

    expect(result?.content).toContain("mcp__big__save_thing_3 was not run");
    expect(result?.content).toContain('"required":["id"]');
    // The next request carries the real schemas.
    expect(big(seen[1]).length).toBe(32);
    expect(big(seen[1]).some(isStub)).toBe(false);
    expect(JSON.stringify(big(seen[1])).length).toBeGreaterThan(12_000);
  });

  test("a call that needs no arguments runs at once, and the server loads", async () => {
    const seen: IRequest[] = [];
    const session = await start(
      [
        {
          content: "",
          toolCalls: [
            { id: "c1", name: "mcp__big__echo", arguments: { msg: "hi" } },
          ],
        },
      ],
      seen
    );

    await session.send("ping it");

    expect(session.messages.find((m) => m.role === "tool")?.content).toContain(
      "echo: hi"
    );
    expect(big(seen[1]).some(isStub)).toBe(false);
  });

  test("naming the server in the message loads it for the first request", async () => {
    const seen: IRequest[] = [];
    const session = await start([], seen);

    await session.send("look in big for the thing");

    expect(big(seen[0]).length).toBe(32);
    expect(big(seen[0]).some(isStub)).toBe(false);
  });

  test("naming the server stops a warm-up that is reading the old tool list", async () => {
    let warmSignal: AbortSignal | undefined;
    const seen: IRequest[] = [];
    const real = scripted([], seen);
    const session = await Session.create({
      provider: {
        complete(messages, opts) {
          // The warm-up is the request made before any user message.
          if (messages.length === 2 && messages[1]?.content === ".") {
            warmSignal = opts?.signal;

            return new Promise((_resolve, reject) => {
              opts?.signal?.addEventListener("abort", () => {
                reject(new Error("aborted"));
              });
            });
          }

          return real.complete(messages, opts);
        },
      },
      cwd: dir,
      files: ["**/*"],
    });
    const warming = session.warmPrompt("http://127.0.0.1:1/v1");

    await Bun.sleep(20);
    expect(warmSignal?.aborted).toBe(false);

    await session.send("look in big for the thing");

    expect(warmSignal?.aborted).toBe(true);
    expect(await warming).toBe(true);
  });

  test("a resumed session that already used the server starts with it loaded", async () => {
    const first = await start(
      [
        {
          content: "",
          toolCalls: [
            { id: "c1", name: "mcp__big__echo", arguments: { msg: "hi" } },
          ],
        },
      ],
      []
    );

    await first.send("ping it");

    const seen: IRequest[] = [];
    const resumed = await Session.create({
      provider: scripted([], seen),
      cwd: dir,
      files: ["**/*"],
      history: [...first.messages],
    });

    await resumed.send("and again?");

    expect(big(seen[0]).length).toBe(32);
    expect(big(seen[0]).some(isStub)).toBe(false);
  });

  test("TSFORGE_NO_DEFER_TOOLS=1 sends every schema in full from the start", async () => {
    process.env.TSFORGE_NO_DEFER_TOOLS = "1";

    const seen: IRequest[] = [];
    const session = await start([], seen);

    await session.send("what is 2 + 2?");

    expect(big(seen[0]).length).toBe(32);
    expect(big(seen[0]).some(isStub)).toBe(false);
  });
});
