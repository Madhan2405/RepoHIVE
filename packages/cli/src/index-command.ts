/**
 * `repohive index` - the product interface: parse, then group, in one call,
 * then write the viewer page from the grouping output in memory.
 *
 * The two stages stay separately invokable as `parse` and `group` because
 * algorithm spec Req 4.4 requires boundary sweeps without code changes, and
 * because running `parse` alone is the natural move when a graph looks wrong.
 * Those are the research and debugging interface. This is the one a user runs.
 *
 * The orchestration itself is not here. It is `indexProject` in
 * `@repohive/engine`, which the MCP server and the hosted service call as
 * well; if it lived in this package they would import a package called "cli".
 * This command is an argument surface and a renderer over that one call, and
 * takes the call itself as a parameter so the surface is testable without a
 * Java project.
 *
 * The page is not the engine's artifact. It is written here after a successful
 * group, and a failure to write it leaves the index in place.
 *
 * v1 always parses. Skipping a parse when `graph.json` looks current is the
 * snapshot-id seam; the cheap substitute is an mtime comparison, and a wrong
 * skip silently serves a stale index, which is far worse than a redundant
 * parse. The engine reports `parseSkipped: false` accordingly, and this
 * command passes that through rather than hiding it.
 *
 * The parse-stage exclusion flags (`--include-generated`, `--exclude`) are
 * deliberately not on this command in v1: the decided surface is `--out`,
 * `--json` and the grouping tuning flags. A project needing exclusion control
 * runs `parse` then `group`. Adding the flags later is additive and safe;
 * removing them would not be.
 */

import { statSync } from "node:fs";
import { join } from "node:path";
import {
  INDEX_FORMAT_VERSION,
  indexProject,
  type EngineOptions,
  type EngineResult,
  type EngineSuccess,
} from "@repohive/engine";
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE } from "./exit-codes.js";
import { GROUPING_FLAG_USAGE, parseGroupingArgv } from "./grouping-args.js";
import { consoleIo, type CliIo } from "./io.js";
import {
  emitJson,
  engineFailureDocument,
  engineFailureMessage,
  successDocument,
  usageFailureDocument,
  viewFailureDocument,
  type JsonDurations,
} from "./json.js";
import { resolveFromCwd } from "./paths.js";
import { fileCountStatus } from "./progress.js";
import {
  repositoryNameOf,
  VIEW_DIRECTORY_NAME,
  writeViewFromGroupingOutput,
  type ViewTarget,
  type ViewWriteResult,
} from "./view-page.js";

export const INDEX_SUMMARY = "parse, group and write the viewer into .repohive/";

const USAGE = `RepoHIVE index - parse then group a Java project, and write its viewer page

usage: repohive index <dir> [options]

options:
  --out <dir>                     output root for everything written
                                  (default <dir>/.repohive)
${GROUPING_FLAG_USAGE}
  --json                          machine-readable output on stdout
  --help                          show this message

writes <out>/graph.json, <out>/index/ (the five-file contract) and
<out>/view/index.html. <dir> is required. the parse-stage exclusion flags live
on \`repohive parse\`.`;

/** Everything a successful run reports: the engine's success fields and the page. */
export interface IndexResultJson {
  outputDirectory: string;
  graphPath: string;
  indexDirectory: string;
  /** The format version the index files were written in. */
  indexFormatVersion: number;
  /** Absolute path of `view/index.html`. */
  viewPath: string;
  /** Always false in v1: the engine always parses. */
  parseSkipped: boolean;
  nodeCount: number;
  edgeCount: number;
  regionCount: number;
  /** Raw decision counts; per-region detail lives in the index's metadata. */
  preserveCount: number;
  reconstructCount: number;
  hierarchyDepth: number;
  /** Omitted when the parse stage omits them, rather than defaulted to zero. */
  crossScopeAmbiguities?: number;
  excludedDirectoryCount?: number;
  /** Files the parse stage left out, with the reason for each. Omitted when none. */
  skippedFiles?: EngineSuccess["skippedFiles"];
  durationMs: JsonDurations;
}

/** The orchestration call, injectable so tests never touch a Java project. */
export type IndexRunner = (options: EngineOptions) => Promise<EngineResult>;

/** The viewer-page write, injectable for the same reason. */
export type ViewWriter = (
  output: EngineSuccess["groupingOutput"],
  target: ViewTarget,
) => ViewWriteResult;

/** Run the index CLI. Returns the process exit code. */
export async function main(
  argv: readonly string[],
  io: CliIo = consoleIo,
  run: IndexRunner = indexProject,
  writeView: ViewWriter = writeViewFromGroupingOutput,
): Promise<number> {
  const parsed = parseGroupingArgv(argv, {
    maxPositionals: 1,
    missingInputMessage: "a project directory is required",
  });
  const json = parsed.ok && "value" in parsed ? parsed.value.json : argv.includes("--json");

  if (!parsed.ok) {
    if (json) {
      emitJson(io, usageFailureDocument("index", parsed.message));
      return EXIT_USAGE;
    }
    io.error(`index: ${parsed.message}`);
    io.error(USAGE);
    return EXIT_USAGE;
  }
  if ("help" in parsed) {
    io.log(USAGE);
    return EXIT_OK;
  }

  const projectDirectory = resolveFromCwd(parsed.value.input);
  try {
    statSync(projectDirectory);
  } catch {
    const message = `path not found: ${projectDirectory}`;
    if (json) {
      emitJson(io, usageFailureDocument("index", message));
      return EXIT_USAGE;
    }
    io.error(`index: ${message}`);
    return EXIT_USAGE;
  }

  const grouping = parsed.value.config;
  // Progress is prose for a person watching: never under --json, and only where
  // there is a terminal to rewrite a line on.
  const status = json ? undefined : io.status?.bind(io);
  const parsing = status && fileCountStatus(status, "index: parsing");
  const options: EngineOptions = {
    projectDirectory,
    // The default, stated: `.repohive/graph.json` is part of the layout this
    // command promises, and `group` re-runs start from it.
    writeGraph: true,
    ...(parsed.value.outDir !== undefined
      ? { outputDirectory: resolveFromCwd(parsed.value.outDir) }
      : {}),
    // Omitted rather than passed empty, so the core applies its own defaults
    // through exactly the path an untuned run takes.
    ...(Object.keys(grouping).length > 0 ? { grouping } : {}),
    ...(status !== undefined
      ? {
          onProgress: (event) => {
            if (event.stage === "parse" && event.completed !== undefined && event.total !== undefined) {
              parsing?.(event.completed, event.total);
            } else if (event.stage === "group" && event.kind === "start") {
              status("index: grouping");
            }
          },
        }
      : {}),
  };
  let result: EngineResult;
  try {
    result = await run(options);
  } finally {
    // Erased before anything else is printed, however the run ended.
    status?.("");
  }

  if (!result.ok) {
    if (json) {
      emitJson(io, engineFailureDocument("index", result));
      return EXIT_FAILURE;
    }
    io.error(`index: ${engineFailureMessage(result)}`);
    return EXIT_FAILURE;
  }

  const { value } = result;

  const viewStartedAt = performance.now();
  const view = writeView(value.groupingOutput, {
    repositoryName: repositoryNameOf(projectDirectory),
    viewDirectory: join(value.outputDirectory, VIEW_DIRECTORY_NAME),
  });
  // Added to the engine's total, which ends before the page is written.
  const totalMs = value.durationMs.total + (performance.now() - viewStartedAt);

  if (!view.ok) {
    const message = `the viewer page was not written: ${view.message} (the index in ${value.indexDirectory} is complete)`;
    if (json) {
      emitJson(io, viewFailureDocument("index", message, view.error));
      return EXIT_FAILURE;
    }
    io.error(`index: ${message}`);
    return EXIT_FAILURE;
  }

  if (json) {
    const document: IndexResultJson = {
      outputDirectory: value.outputDirectory,
      // Optional on the engine's type only because a caller can switch the
      // write off. This one never does, so the fallback names the same file.
      graphPath: value.graphPath ?? join(value.outputDirectory, "graph.json"),
      indexDirectory: value.indexDirectory,
      indexFormatVersion: INDEX_FORMAT_VERSION,
      viewPath: view.viewPath,
      parseSkipped: value.parseSkipped,
      nodeCount: value.nodeCount,
      edgeCount: value.edgeCount,
      regionCount: value.regionCount,
      preserveCount: value.preserveCount,
      reconstructCount: value.reconstructCount,
      hierarchyDepth: value.hierarchyDepth,
      ...(value.crossScopeAmbiguities !== undefined
        ? { crossScopeAmbiguities: value.crossScopeAmbiguities }
        : {}),
      ...(value.excludedDirectoryCount !== undefined
        ? { excludedDirectoryCount: value.excludedDirectoryCount }
        : {}),
      ...(value.skippedFiles !== undefined && value.skippedFiles.length > 0
        ? { skippedFiles: value.skippedFiles }
        : {}),
      durationMs: {
        parse: value.durationMs.parse,
        group: value.durationMs.group,
        total: totalMs,
      },
    };
    emitJson(io, successDocument("index", document));
    return EXIT_OK;
  }

  const round = (ms: number): string => `${Math.round(ms)} ms`;
  io.log("RepoHIVE index - parse then group");
  io.log(`  project  : ${projectDirectory}`);
  io.log(`  graph    : ${value.nodeCount} nodes / ${value.edgeCount} edges`);
  io.log(
    `  regions  : ${value.regionCount} (preserve ${value.preserveCount} / reconstruct ${value.reconstructCount})`,
  );
  io.log(`  depth    : ${value.hierarchyDepth}`);
  io.log(`  output   : ${value.outputDirectory}`);
  io.log(`  index    : ${value.indexDirectory}`);
  io.log(`  view     : ${view.viewPath}`);
  io.log(
    `  timing   : parse ${round(value.durationMs.parse)}, group ${round(
      value.durationMs.group,
    )}, total ${round(totalMs)}`,
  );
  io.log("  result   : OK");
  return EXIT_OK;
}
