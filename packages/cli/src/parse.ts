/**
 * `repohive parse` - stage 1 alone: Java sources to `.repohive/graph.json`.
 *
 * Unknown flags and extra positionals are rejected, and there is no default
 * project directory: a binary run with no argument that silently indexed
 * something would be indistinguishable from a broken install.
 *
 * `--out` is the one way to redirect output, as it is for every command.
 * `main(argv, io, run)` takes the parse function, so the argument surface is
 * testable without touching a Java project.
 */

import { mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_EXCLUDED_SEGMENTS,
  parseProject,
  type ParseError,
  type ParseOptions,
  type ParseSuccess,
  type Result,
} from "@repohive/parser";
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE } from "./exit-codes.js";
import { consoleIo, type CliIo } from "./io.js";
import {
  emitJson,
  parseFailureDocument,
  successDocument,
  usageFailureDocument,
  type JsonDurations,
} from "./json.js";
import { resolveFromCwd } from "./paths.js";
import { fileCountStatus } from "./progress.js";

export const PARSE_SUMMARY = "stage 1 alone: Java sources to .repohive/graph.json";

/** The output root's name under the project directory, per the decided layout. */
const OUTPUT_ROOT_NAME = ".repohive";

const GRAPH_FILE_NAME = "graph.json";

const USAGE = `RepoHIVE parse - Java sources to a dependency graph

usage: repohive parse <dir> [options]

options:
  --out <dir>                     directory to write graph.json into
                                  (default <dir>/.repohive)
  --include-generated             turn the default exclusions off and collect
                                  every .java file found
  --exclude a,b,c                 extra directory-name segments to exclude,
                                  added to the default list
  --json                          machine-readable output on stdout
  --help                          show this message

<dir> is required. there is no default project directory.`;

export interface ParsedArgs {
  projectDirectory: string;
  outDir?: string;
  includeGenerated: boolean;
  extraExcludes: readonly string[];
  json: boolean;
}

export type ArgsResult =
  | { ok: true; value: ParsedArgs }
  | { ok: true; help: true }
  | { ok: false; message: string };

/** What a successful parse reports. Mirrors the parser's own success fields. */
export interface ParseResultJson {
  outputDirectory: string;
  graphPath: string;
  nodeCount: number;
  edgeCount: number;
  /** Omitted when the parser omits it, rather than defaulted to zero. */
  crossScopeAmbiguities?: number;
  excludedDirectoryCount?: number;
  durationMs: JsonDurations;
}

/** The parse function, injectable so tests never touch a Java project. */
export type ParseRunner = (
  options: ParseOptions,
) => Promise<Result<ParseSuccess, ParseError>>;

/**
 * Parse the CLI arguments.
 *
 * Unknown flags and extra positionals are errors, for the reason the group
 * command already records: silently ignoring them turns a typo into a run at
 * defaults that looks successful.
 */
export function parseParseArgs(argv: readonly string[]): ArgsResult {
  const positionals: string[] = [];
  const extraExcludes: string[] = [];
  let includeGenerated = false;
  let json = false;
  let outFlag: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;

    if (token === "--help" || token === "-h") {
      return { ok: true, help: true };
    }

    if (token === "--json") {
      json = true;
      continue;
    }

    if (token === "--include-generated") {
      includeGenerated = true;
      continue;
    }

    if (token === "--out" || token === "--exclude") {
      const value = argv[++i];
      // An empty value is a missing one: an empty path would resolve to the
      // working directory.
      if (value === undefined || value === "" || value.startsWith("--")) {
        return { ok: false, message: `${token} requires a value` };
      }
      if (token === "--out") {
        outFlag = value;
        continue;
      }
      const segments = value
        .split(",")
        .map((segment) => segment.trim())
        .filter((segment) => segment.length > 0);
      if (segments.length === 0) {
        return { ok: false, message: "--exclude requires at least one directory name" };
      }
      extraExcludes.push(...segments);
      continue;
    }

    if (token.startsWith("-")) {
      return { ok: false, message: `unknown option: ${token}` };
    }

    if (token === "") {
      return { ok: false, message: "an argument is empty" };
    }

    positionals.push(token);
  }

  if (positionals.length === 0) {
    return { ok: false, message: "a project directory is required" };
  }
  if (positionals.length > 1) {
    return { ok: false, message: `unexpected extra argument: ${positionals[1]}` };
  }
  if (includeGenerated && extraExcludes.length > 0) {
    return {
      ok: false,
      message: "--include-generated turns exclusions off, so --exclude cannot be combined with it",
    };
  }

  return {
    ok: true,
    value: {
      projectDirectory: positionals[0]!,
      ...(outFlag !== undefined ? { outDir: outFlag } : {}),
      includeGenerated,
      extraExcludes,
      json,
    },
  };
}

/**
 * Resolve the exclusion set.
 *
 * `undefined` means the collector's default list; an empty set means include
 * everything. The two are different instructions, not two spellings of one.
 */
function resolveExcludedSegments(args: ParsedArgs): ReadonlySet<string> | undefined {
  if (args.includeGenerated) {
    return new Set();
  }
  if (args.extraExcludes.length > 0) {
    return new Set([...DEFAULT_EXCLUDED_SEGMENTS, ...args.extraExcludes]);
  }
  return undefined;
}

function reportFailure(io: CliIo, json: boolean, errors: readonly ParseError[]): number {
  const message = errors
    .map((error) => `${error.reason}: ${error.message}${error.path ? ` (${error.path})` : ""}`)
    .join("; ");
  if (json) {
    emitJson(io, parseFailureDocument("parse", message, errors));
    return EXIT_FAILURE;
  }
  io.error("RepoHIVE parse - FAILED");
  for (const error of errors) {
    io.error(`    - ${error.reason}: ${error.message}${error.path ? ` (${error.path})` : ""}`);
  }
  return EXIT_FAILURE;
}

/** Run the parse CLI. Returns the process exit code. */
export async function main(
  argv: readonly string[],
  io: CliIo = consoleIo,
  run: ParseRunner = parseProject,
): Promise<number> {
  const startedAt = performance.now();
  const parsed = parseParseArgs(argv);
  const json = parsed.ok && "value" in parsed ? parsed.value.json : argv.includes("--json");

  if (!parsed.ok) {
    if (json) {
      emitJson(io, usageFailureDocument("parse", parsed.message));
      return EXIT_USAGE;
    }
    io.error(`parse: ${parsed.message}`);
    io.error(USAGE);
    return EXIT_USAGE;
  }
  if ("help" in parsed) {
    io.log(USAGE);
    return EXIT_OK;
  }

  const projectDirectory = resolveFromCwd(parsed.value.projectDirectory);
  let isDirectory: boolean;
  try {
    isDirectory = statSync(projectDirectory).isDirectory();
  } catch {
    const message = `path not found: ${projectDirectory}`;
    if (json) {
      emitJson(io, usageFailureDocument("parse", message));
      return EXIT_USAGE;
    }
    io.error(`parse: ${message}`);
    return EXIT_USAGE;
  }

  const outputDirectory =
    parsed.value.outDir !== undefined
      ? resolveFromCwd(parsed.value.outDir)
      : join(projectDirectory, OUTPUT_ROOT_NAME);
  const graphPath = join(outputDirectory, GRAPH_FILE_NAME);

  // The parser writes graph.json but does not create the directory holding it,
  // and the output root only exists once something has written there. Created
  // only for a real directory: for anything else the parser must get to report
  // its own input error, and nothing may be fabricated on the way there.
  if (isDirectory) {
    try {
      mkdirSync(outputDirectory, { recursive: true });
    } catch (cause: unknown) {
      return reportFailure(io, json, [
        {
          reason: "output-unwritable",
          message: cause instanceof Error ? cause.message : String(cause),
          path: outputDirectory,
        },
      ]);
    }
  }

  const excludedSegments = resolveExcludedSegments(parsed.value);
  // A line for a person watching a terminal; never under --json.
  const status = json ? undefined : io.status?.bind(io);
  let result: Awaited<ReturnType<ParseRunner>>;
  try {
    result = await run({
      projectDirectory,
      outputPath: graphPath,
      // The default, stated: writing the graph is the whole of this command.
      writeGraph: true,
      ...(excludedSegments !== undefined ? { excludedSegments } : {}),
      ...(status !== undefined ? { onProgress: fileCountStatus(status, "parse: parsing") } : {}),
    });
  } finally {
    status?.("");
  }

  if (!result.ok) {
    return reportFailure(io, json, result.errors);
  }

  const finishedAt = performance.now();
  const { value } = result;
  // Optional on the parser's type only because a caller can switch the write
  // off. This one never does, so the fallback names the file it asked for.
  const writtenPath = value.outputPath ?? graphPath;

  if (json) {
    const document: ParseResultJson = {
      outputDirectory,
      graphPath: writtenPath,
      nodeCount: value.nodeCount,
      edgeCount: value.edgeCount,
      ...(value.crossScopeAmbiguities !== undefined
        ? { crossScopeAmbiguities: value.crossScopeAmbiguities }
        : {}),
      ...(value.excludedDirectoryCount !== undefined
        ? { excludedDirectoryCount: value.excludedDirectoryCount }
        : {}),
      durationMs: { parse: finishedAt - startedAt, total: finishedAt - startedAt },
    };
    emitJson(io, successDocument("parse", document));
    return EXIT_OK;
  }

  io.log("RepoHIVE parse - Java sources to a dependency graph");
  io.log(`  project : ${projectDirectory}`);
  io.log(`  nodes   : ${value.nodeCount}`);
  io.log(`  edges   : ${value.edgeCount}`);
  if (value.crossScopeAmbiguities) {
    io.log(
      `  x-scope : ${value.crossScopeAmbiguities} cross-root ambiguit${
        value.crossScopeAmbiguities === 1 ? "y" : "ies"
      } (byte-first pick, recorded)`,
    );
  }
  io.log(
    parsed.value.includeGenerated
      ? "  exclude : off (--include-generated)"
      : `  exclude : ${value.excludedDirectoryCount ?? 0} dir(s) skipped (build/VCS/generated)`,
  );
  io.log(`  output  : ${writtenPath}`);
  io.log("  result  : OK");
  return EXIT_OK;
}
