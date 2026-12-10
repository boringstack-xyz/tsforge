import type { IToolSchema } from "../../mcp";

/**
 * Load a large MCP server's tool schemas on demand.
 *
 * A connected server advertises every tool it has, in full, on every request.
 * Linear alone is 89 tools — about 35k tokens, three quarters of a first
 * request — and most sessions never touch it. On a local model that is the
 * difference between a 7 s and a 25 s first reply.
 *
 * Until a server is used, each of its tools is advertised as a STUB: the real
 * name, one line of description, no parameters. Nothing is taken away — the
 * model sees everything the server can do and can call any of it. The first
 * call loads the server: its full schemas are offered from the next request
 * on, and a call that could not have known its parameters gets them back
 * instead of running blind.
 */

/** Servers whose schemas are smaller than this are simply sent in full. */
export const MCP_DEFER_MIN_CHARS = 8000;

/** Longest description a stub carries. */
const STUB_DESCRIPTION_CHARS = 72;

const STUB_SUFFIX = " (parameters load on first call)";

const MCP_NAME = /^mcp__([a-zA-Z0-9-]+(?:_[a-zA-Z0-9-]+)*)__/u;

/** The server segment of an `mcp__<server>__<tool>` name, or null. */
export function mcpServerOf(name: string): string | null {
  return MCP_NAME.exec(name)?.[1] ?? null;
}

/** Servers worth deferring: those whose full schemas exceed the threshold. */
export function deferrableServers(
  schemas: readonly IToolSchema[]
): ReadonlySet<string> {
  const size = new Map<string, number>();

  for (const schema of schemas) {
    const server = mcpServerOf(schema.function.name);

    if (server !== null) {
      size.set(server, (size.get(server) ?? 0) + JSON.stringify(schema).length);
    }
  }

  return new Set(
    [...size]
      .filter(([, chars]) => chars >= MCP_DEFER_MIN_CHARS)
      .map(([s]) => s)
  );
}

function firstLine(text: string): string {
  const line = (text.split("\n", 1)[0] ?? "").trim();
  const sentence = /^.*?[.!?](?=\s|$)/u.exec(line)?.[0] ?? line;

  return sentence.length <= STUB_DESCRIPTION_CHARS
    ? sentence
    : `${sentence.slice(0, STUB_DESCRIPTION_CHARS - 1).trimEnd()}…`;
}

/** The name-and-one-line stand-in for a tool whose server is not loaded. */
export function stubSchema(schema: IToolSchema): IToolSchema {
  return {
    type: "function",
    function: {
      name: schema.function.name,
      description: `${firstLine(schema.function.description)}${STUB_SUFFIX}`,
      parameters: { type: "object", properties: {} },
    },
  };
}

/** `schemas` with the tools of every deferred, not-yet-loaded server stubbed. */
export function withDeferredStubs(
  schemas: readonly IToolSchema[],
  loaded: ReadonlySet<string>
): IToolSchema[] {
  const deferrable = deferrableServers(schemas);

  return schemas.map((schema) => {
    const server = mcpServerOf(schema.function.name);

    return server !== null && deferrable.has(server) && !loaded.has(server)
      ? stubSchema(schema)
      : schema;
  });
}

/** The full schema of `name` when its server is still deferred, else null. */
export function deferredSchemaOf(
  name: string,
  schemas: readonly IToolSchema[],
  loaded: ReadonlySet<string>
): IToolSchema | null {
  const server = mcpServerOf(name);

  if (server === null || loaded.has(server)) {
    return null;
  }

  if (!deferrableServers(schemas).has(server)) {
    return null;
  }

  return schemas.find((s) => s.function.name === name) ?? null;
}

/**
 * True when a call made against the STUB can run as it is: the tool requires
 * nothing, or every required argument was supplied anyway.
 */
export function stubCallIsComplete(
  schema: IToolSchema,
  args: Readonly<Record<string, unknown>>
): boolean {
  const required: unknown = schema.function.parameters.required;

  if (!Array.isArray(required)) {
    return true;
  }

  return required.every((key) => typeof key === "string" && key in args);
}

/** Tool result for a stub call that lacked its arguments: the real schema. */
export function loadNotice(schema: IToolSchema): string {
  const server = mcpServerOf(schema.function.name) ?? "this server";

  return [
    `${schema.function.name} was not run: its parameters had not been loaded yet.`,
    `They are loaded now, with every other ${server} tool, and stay available.`,
    "Call it again with these parameters:",
    "",
    schema.function.description,
    JSON.stringify(schema.function.parameters),
  ].join("\n");
}

/** Deferrable servers the text names outright ("create a Linear issue"). */
export function serversMentioned(
  text: string,
  servers: ReadonlySet<string>
): string[] {
  const lower = text.toLowerCase();

  return [...servers].filter((server) =>
    new RegExp(
      `(^|[^a-z0-9_])${server.toLowerCase().replace(/[-_]/gu, "[-_ ]")}([^a-z0-9_]|$)`,
      "u"
    ).test(lower)
  );
}
