#!/usr/bin/env node
/**
 * repohive-mcp - read-only MCP server (stdio) over one produced RepoHIVE
 * index/ directory.
 *
 * One server serves one index, fixed at launch (`--index <path>`, a positional
 * path, the REPOHIVE_INDEX environment variable, or else the working
 * directory; a path may name the index directory or its project directory).
 * Every result starts with an `index` stamp saying how old the index is.
 * That matches how agent hosts configure MCP servers (one entry per project),
 * keeps every tool call free of repeated path arguments, and means the process
 * can never be steered into reading arbitrary filesystem paths at tool-call
 * time.
 *
 * stdout carries the MCP protocol; every diagnostic goes to stderr. The one
 * exception is --help and --version: they print to stdout and exit without
 * starting the transport, because no client is attached then.
 */

import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { IndexStamp } from "./freshness.js";
import { createIndexStore, locateIndexDir, type IndexStore } from "./store.js";
import {
  blastRadius,
  findNode,
  hierarchyAtLevel,
  LIMITS,
  nodeDetails,
  regionDecisions,
  repositoryOverview,
  serializeResult,
  type ToolResult,
} from "./tools.js";
import type { IndexView } from "./view.js";

const SERVER_NAME = "repohive";
const SERVER_VERSION = (createRequire(import.meta.url)("../package.json") as { version: string })
  .version;

const USAGE = `repohive-mcp - read-only MCP server (stdio) over one RepoHIVE index

usage: repohive-mcp [[--index] <path>]
       REPOHIVE_INDEX=<path> repohive-mcp
       repohive-mcp --help | --version

<path> is an index directory (repository.json, hierarchy.json, nodes.json,
edges.json, metadata.json) or a project directory that holds .repohive/index/.
The index directory wins when both match. A path argument wins over
REPOHIVE_INDEX; with neither, the working directory is read as <path>. The
path is chosen once, at startup. Relative paths resolve against the working
directory; prefer an absolute path in MCP client configuration. Re-indexing
into the same place is picked up on the next call, with no restart.

  -h, --help   print this help and exit
  --version    print the version and exit`;

/**
 * Sent to the client at initialisation: when to use these tools, and how. This
 * and the tool list are in the agent's context on every turn, so each sentence
 * has to prevent a wrong call or a wrong claim (stdio.test.ts holds the size).
 */
const INSTRUCTIONS = [
  "Read-only index of one Java repository's dependencies; edits made after its index.builtAt are not in it.",
  "For what depends on a class or file, call blast_radius; node_details gives direct dependencies, find_node ids.",
  "To search or read code, use your own search and file tools instead.",
  "For architecture, call repository_overview, then hierarchy_at_level.",
  "Quote preserve/reconstruct decisions only from region_decisions, reading its assessed field before any " +
    "score or confidence.",
].join(" ");

/** Every tool only reads the one index the server was launched with. */
const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

/** Where the launch path came from. */
export type LaunchSource = "argv" | "env" | "cwd";

const SOURCE_LABELS: Record<LaunchSource, string> = {
  argv: "argv",
  env: "env REPOHIVE_INDEX",
  cwd: "working directory",
};

export type ResolveArgsResult =
  | { ok: true; indexDir: string; source: LaunchSource }
  | { ok: true; help: true }
  | { ok: true; version: true }
  | { ok: false; message: string };

/**
 * Resolve the index directory from argv (`--index <path>` or positional), else
 * REPOHIVE_INDEX, else the working directory (see `locateIndexDir`).
 */
export function resolveIndexDirFromArgs(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
): ResolveArgsResult {
  const positionals: string[] = [];
  let indexFlag: string | undefined;
  let help = false;
  let version = false;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--help" || token === "-h") {
      help = true;
      continue;
    }
    if (token === "--version") {
      version = true;
      continue;
    }
    if (token === "--index") {
      const value = argv[++i];
      if (value === undefined || value.startsWith("-")) {
        return { ok: false, message: "--index requires a directory path" };
      }
      indexFlag = value;
      continue;
    }
    if (token.startsWith("-")) {
      return { ok: false, message: `unknown option: ${token}` };
    }
    positionals.push(token);
  }
  if (help) return { ok: true, help: true };
  if (version) return { ok: true, version: true };
  if (positionals.length > 1) {
    return { ok: false, message: `unexpected extra argument: ${positionals[1]}` };
  }
  if (indexFlag !== undefined && positionals.length > 0) {
    return { ok: false, message: "pass the index directory either as --index or positionally, not both" };
  }
  const fromArgv = (indexFlag ?? positionals[0])?.trim();
  if (fromArgv === "") {
    return { ok: false, message: "the index path is empty" };
  }
  // An empty or blank variable counts as unset.
  const fromEnv = env["REPOHIVE_INDEX"]?.trim() || undefined;
  const given = fromArgv ?? fromEnv;
  const source: LaunchSource =
    fromArgv !== undefined ? "argv" : fromEnv !== undefined ? "env" : "cwd";
  const indexDir =
    given === undefined
      ? locateIndexDir(resolve(cwd), "workingDirectory")
      : locateIndexDir(resolve(cwd, given), "given");
  return { ok: true, indexDir, source };
}

/** Serialize a handler outcome as an MCP tool result (JSON text on success). */
function toCallResult(outcome: ToolResult<object>, index: IndexStamp): CallToolResult {
  if (!outcome.ok) {
    return { isError: true, content: [{ type: "text", text: outcome.message }] };
  }
  return { content: [{ type: "text", text: serializeResult({ index, ...outcome.value }) }] };
}

/** Load the index, then run the handler over the loaded view. */
function withView<A, T extends object>(
  store: IndexStore,
  handler: (view: IndexView, args: A) => ToolResult<T>,
): (args: A) => CallToolResult {
  return (args: A) => {
    const loaded = store.load();
    if (!loaded.ok) {
      return { isError: true, content: [{ type: "text", text: loaded.message }] };
    }
    return toCallResult(handler(loaded.view, args), loaded.stamp);
  };
}

/**
 * Schemas carry types only: the handlers check every bound and say what was
 * wrong, and a bound spelled out here would cost context on every turn.
 */
const NODE_KIND = z.enum(["file", "class", "function", "group", "repository"]);
const COUNT = z.number().int().optional();

/** Build the MCP server with all six tools registered over `store`. */
export function buildServer(store: IndexStore): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: INSTRUCTIONS },
  );

  server.registerTool(
    "repository_overview",
    {
      title: "Repository overview",
      description:
        "Counts, hierarchy depth, grouping parameters and region decisions summarised over assessed regions.",
      annotations: READ_ONLY,
      inputSchema: {},
    },
    withView(store, (view) => repositoryOverview(view)),
  );

  server.registerTool(
    "hierarchy_at_level",
    {
      title: "Hierarchy at level",
      description:
        "The nodes at one level (0 repository, 1 top-level architecture); groups carry their region, decision " +
        "and package prefix. Page on with offset + returned.",
      annotations: READ_ONLY,
      inputSchema: {
        level: z.number().int(),
        offset: COUNT,
        limit: COUNT.describe(`default ${LIMITS.hierarchyNodes.default}`),
      },
    },
    withView(store, hierarchyAtLevel),
  );

  server.registerTool(
    "find_node",
    {
      title: "Find node",
      description:
        "Node ids matching part of a path, name, package or region id, to pass to the other tools; not a code " +
        "search. Page on with offset + returned.",
      annotations: READ_ONLY,
      inputSchema: {
        query: z.string(),
        kind: NODE_KIND.optional(),
        offset: COUNT,
        limit: COUNT.describe(`default ${LIMITS.findMatches.default}`),
      },
    },
    withView(store, findNode),
  );

  server.registerTool(
    "node_details",
    {
      title: "Node details",
      description:
        "One node's ancestors, children, region and direct edges: a file's dependencies, a class's dependents, " +
        "a group's links to groups. Page on with edgeOffset + edgesReturned.",
      annotations: READ_ONLY,
      inputSchema: {
        nodeId: z.string().describe("Node id, class qualified name or file path"),
        edgeOffset: COUNT,
        edgeLimit: COUNT.describe(`default ${LIMITS.detailEdges.default}`),
      },
    },
    withView(store, nodeDetails),
  );

  server.registerTool(
    "blast_radius",
    {
      title: "Blast radius",
      description:
        "Paths of all files depending on a class, file or group; call it before changing one. depth above 1 " +
        "adds users of those files' classes (an upper bound). detail full adds groups and reference counts. " +
        "Sees only dependencies visible in Java source and Spring annotation injection: not XML, reflection or " +
        "string wiring, or some same-package static calls and casts, so search too when the list must be complete. " +
        "Page on with offset + returned.",
      annotations: READ_ONLY,
      inputSchema: {
        nodeId: z.string().describe("Class qualified name or id, file path or group id"),
        depth: COUNT.describe(`default ${LIMITS.blastDepth.default}`),
        detail: z.enum(["summary", "full"]).optional(),
        offset: COUNT,
        limit: COUNT.describe(`default all; ${LIMITS.blastNodes.fullDefault} with detail full`),
      },
    },
    withView(store, blastRadius),
  );

  server.registerTool(
    "region_decisions",
    {
      title: "Region decisions",
      description:
        "Recorded preserve/reconstruct decision per region, with scores and groups. Read assessed first: false " +
        "means never measured, so its confidence is not evidence. Page on with offset + returned.",
      annotations: READ_ONLY,
      inputSchema: {
        action: z.enum(["preserve", "reconstruct"]).optional(),
        assessed: z.boolean().optional(),
        regionId: z.string().optional().describe('e.g. "pkg:com.example.orders"'),
        groupId: z.string().optional().describe("The decision that produced this group"),
        offset: COUNT,
        limit: COUNT.describe(`default ${LIMITS.regionDecisions.default}`),
      },
    },
    withView(store, regionDecisions),
  );

  return server;
}

async function main(): Promise<void> {
  const resolved = resolveIndexDirFromArgs(process.argv.slice(2), process.env, process.cwd());
  if (!resolved.ok) {
    console.error(`repohive-mcp: ${resolved.message}`);
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  // No client is attached for these two, so they answer on stdout.
  if ("help" in resolved) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  if ("version" in resolved) {
    process.stdout.write(`${SERVER_VERSION}\n`);
    return;
  }

  console.error(
    `repohive-mcp: index directory ${resolved.indexDir} (from ${SOURCE_LABELS[resolved.source]})`,
  );
  const store = createIndexStore(resolved.indexDir);
  const probe = store.load();
  if (probe.ok) {
    console.error(
      `repohive-mcp: serving ${probe.view.metadata.nodeCount} nodes, ` +
        `${probe.view.summary.totalRegions} regions`,
    );
  } else {
    // Not fatal: the index may be generated after launch; tools report the
    // same error with guidance until it appears.
    console.error(`repohive-mcp: warning: ${probe.message}`);
  }

  const server = buildServer(store);
  await server.connect(new StdioServerTransport());
}

/**
 * Whether this module is the script Node was started with, directly or through
 * the bin link. Compared by real path, not by name: a program that imports this
 * package must not find a server taking over its stdio.
 */
function isEntryScript(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryScript()) {
  main().catch((cause: unknown) => {
    console.error(
      `repohive-mcp: fatal: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    process.exitCode = 1;
  });
}
