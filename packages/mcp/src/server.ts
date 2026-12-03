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
  MAX_PAGE_CHARS,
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

/** Sent to the client at initialisation: when to use these tools, and how. */
const INSTRUCTIONS = [
  "RepoHIVE is a read-only index of one Java repository's dependencies, grouped into a hierarchy " +
    "(repository, groups, files, classes, functions) and served as recorded.",
  "Use it for impact (what depends on this), architecture and grouping questions; to find where " +
    "something is defined, or to search or read code, use your own search and file tools instead.",
  "For impact, pass blast_radius a class's qualified name or a file path (other ids come from " +
    "find_node: file:, class:, func:, g_ for a group, r_ for the repository); node_details gives one " +
    "node's direct dependencies.",
  "For architecture, call repository_overview, then hierarchy_at_level from level 1.",
  "Each result's index field says when the index was built, so it does not reflect edits made after that.",
  "Quote preserve/reconstruct decisions only through region_decisions, and read its assessed field " +
    "before any score or confidence, because a region with assessed: false was never measured.",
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

const PAGE_CUT = `a result also ends at ${MAX_PAGE_CHARS.toLocaleString("en-US")} characters`;

const NODE_KIND = z.enum(["file", "class", "function", "group", "repository"]);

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
        "Returns the repository's shape (node and edge counts, hierarchy depth, per-level counts), the " +
        "grouping run's parameters, and a summary of the recorded preserve/reconstruct region decisions, " +
        "split over assessed regions only. No parameters. Call this first, then hierarchy_at_level " +
        "with level 1.",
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
        "Returns the nodes at one hierarchy level in canonical order (0 = repository, 1 = top-level " +
        "architecture, deeper levels hold groups, files, classes and functions), each with its parent, " +
        "child and file counts, region provenance and, for groups, the recorded decision and the " +
        "package prefix. Pages with " +
        `offset and limit (${PAGE_CUT}): while truncated is true, call again with ` +
        "offset + returned. Then call node_details on a node, or read the next level.",
      annotations: READ_ONLY,
      inputSchema: {
        level: z.number().int().min(0).describe("Hierarchy level to list (0 = repository node)"),
        offset: z.number().int().min(0).optional().describe("Skip this many nodes (default 0)"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(LIMITS.hierarchyNodes.max)
          .optional()
          .describe(`Maximum nodes to return (default ${LIMITS.hierarchyNodes.default})`),
      },
    },
    withView(store, hierarchyAtLevel),
  );

  server.registerTool(
    "find_node",
    {
      title: "Find node",
      description:
        "Returns the node ids matching a name you know (path, class or function name, package, region " +
        "id): case-insensitive substring over id, packagePath, directoryPath, group package prefix and " +
        "regionId, exact id matches first. It is for getting ids to pass to the other tools, not for " +
        "searching code. A class or function match names its file in definedInFile. " +
        `Pages with offset and limit (${PAGE_CUT}): when truncated is true, narrow the query, set ` +
        "kind or call again with offset + returned. Pass an id to node_details or blast_radius.",
      annotations: READ_ONLY,
      inputSchema: {
        query: z.string().min(1).describe("Substring to search for (path, package, class name, id)"),
        kind: NODE_KIND.optional().describe("Restrict matches to one node kind"),
        offset: z.number().int().min(0).optional().describe("Skip this many matches (default 0)"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(LIMITS.findMatches.max)
          .optional()
          .describe(`Maximum matches to return (default ${LIMITS.findMatches.default})`),
      },
    },
    withView(store, findNode),
  );

  server.registerTool(
    "node_details",
    {
      title: "Node details",
      description:
        "Returns what the index records about one node: ancestors, children (the first 50), leaf " +
        "attributes, region provenance, a group's full decision, and direct dependency edges both ways " +
        "(cross-group edges for a group). Edges run from a file to a class it uses, so a file has " +
        "dependencies (each naming the target's file), a class has dependents and a function neither. " +
        "Pages each direction with " +
        `edgeOffset and edgeLimit (${PAGE_CUT}): while a direction is truncated, call again with ` +
        "edgeOffset + edgesReturned. For what depends on a node, use blast_radius.",
      annotations: READ_ONLY,
      inputSchema: {
        nodeId: z
          .string()
          .min(1)
          .describe("Node id (from find_node or hierarchy_at_level), class qualified name or file path"),
        edgeOffset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Skip this many edges in each direction (default 0)"),
        edgeLimit: z
          .number()
          .int()
          .min(1)
          .max(LIMITS.detailEdges.max)
          .optional()
          .describe(`Maximum edges per direction (default ${LIMITS.detailEdges.default})`),
      },
    },
    withView(store, nodeDetails),
  );

  server.registerTool(
    "blast_radius",
    {
      title: "Blast radius",
      description:
        "Returns which files depend on a class, file or group: every affected file's path, how many, and how " +
        "many groups hold them. Use it before changing code, to see how far a change reaches. depth 1 (the " +
        "default) is direct users; a higher depth also takes the users of the classes those files declare, " +
        'an upper bound on indirect impact. detail "full" adds the groups and each file\'s reference counts, ' +
        `${LIMITS.blastNodes.fullDefault} files at a time. Pages with offset and limit (${PAGE_CUT}). Dependencies are those visible in Java ` +
        "source, including Spring annotation injection (from the injecting file to the implementation): " +
        "XML, reflective and string wiring are not included, and a few syntax forms (X.class in " +
        "annotations, X.VALUE) are missed, so search as well when the list must be complete.",
      annotations: READ_ONLY,
      inputSchema: {
        nodeId: z
          .string()
          .min(1)
          .describe("What is about to change: a class's qualified name or id, a file path, or a group id"),
        depth: z
          .number()
          .int()
          .min(1)
          .max(LIMITS.blastDepth.max)
          .optional()
          .describe(`How many steps of users to follow (default ${LIMITS.blastDepth.default})`),
        detail: z
          .enum(["summary", "full"])
          .optional()
          .describe("summary (default): file paths; full: a record per file, and the groups"),
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Skip this many entries in each list (default 0)"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(LIMITS.blastNodes.max)
          .optional()
          .describe(
            `Maximum entries per list (default ${LIMITS.blastNodes.default}, ` +
              `${LIMITS.blastNodes.fullDefault} with detail full)`,
          ),
      },
    },
    withView(store, blastRadius),
  );

  server.registerTool(
    "region_decisions",
    {
      title: "Region decisions",
      description:
        "Returns the recorded preserve/reconstruct decision per region: action, structural-quality " +
        "score, cohesion, coupling, confidence, override status and the groups it produced, plus a " +
        "summary over assessed regions only. Read assessed first: false means the region was never " +
        "measured, so its decisionConfidence is not evidence. Filters: action, assessed, regionId, " +
        `groupId. Pages with offset and limit (${PAGE_CUT}): while truncated is true, call ` +
        "again with offset + returned. Then call node_details on one of its groupIds.",
      annotations: READ_ONLY,
      inputSchema: {
        action: z.enum(["preserve", "reconstruct"]).optional().describe("Filter by recorded action"),
        assessed: z
          .boolean()
          .optional()
          .describe("true = assessed regions only; false = unassessed only; omit for all"),
        regionId: z.string().min(1).optional().describe('Exact region id (e.g. "pkg:com.example.orders")'),
        groupId: z
          .string()
          .min(1)
          .optional()
          .describe("Return only the decision that produced this group node"),
        offset: z.number().int().min(0).optional().describe("Skip this many regions (default 0)"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(LIMITS.regionDecisions.max)
          .optional()
          .describe(`Maximum regions to return (default ${LIMITS.regionDecisions.default})`),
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
