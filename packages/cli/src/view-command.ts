/**
 * `repohive view` - (re)write the viewer page from an existing index and open
 * it. There is no server and no port: the page is a file.
 *
 * `main(argv, io, deps)` takes the opener, so tests never start a browser. An
 * opener that fails is not a failed command: the page is written, and its path
 * is what the user needs.
 */

import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describeError, parseIndex } from "@repohive/core";
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE } from "./exit-codes.js";
import { consoleIo, type CliIo } from "./io.js";
import { emitJson, successDocument, usageFailureDocument, viewFailureDocument } from "./json.js";
import { openInBrowser, type Opener } from "./open-browser.js";
import { resolveFromCwd } from "./paths.js";
import {
  repositoryNameForIndex,
  VIEW_DIRECTORY_NAME,
  writeViewPage,
  type ViewError,
} from "./view-page.js";

export const VIEW_SUMMARY = "write the viewer page from an index and open it";

const USAGE = `RepoHIVE view - write the viewer page from an index and open it

usage: repohive view [dir] [options]

options:
  --out <dir>                     directory to write index.html into
                                  (default view/, beside the index directory)
  --no-open                       write the page without opening it
  --json                          machine-readable output on stdout
  --help                          show this message

[dir] defaults to the current directory. the index is looked for in
<dir>/.repohive/index, then <dir>/index, then <dir> itself.`;

export interface ViewArgs {
  directory: string;
  outDir?: string;
  open: boolean;
  json: boolean;
}

export type ViewArgsResult =
  | { ok: true; value: ViewArgs }
  | { ok: true; help: true }
  | { ok: false; message: string };

/** What a successful run reports. */
export interface ViewResultJson {
  viewPath: string;
  indexDirectory: string;
  opened: boolean;
  /** Only when opening was tried and failed. */
  openError?: string;
}

export interface ViewDeps {
  open: Opener;
  /** The built template. Defaults to the one the package carries. */
  templateUrl?: URL;
}

export function parseViewArgs(argv: readonly string[]): ViewArgsResult {
  const positionals: string[] = [];
  let outFlag: string | undefined;
  let open = true;
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;

    if (token === "--help" || token === "-h") {
      return { ok: true, help: true };
    }
    if (token === "--json") {
      json = true;
      continue;
    }
    if (token === "--no-open") {
      open = false;
      continue;
    }
    if (token === "--out") {
      const value = argv[++i];
      // An empty value is a missing one: an empty path would resolve to the
      // working directory.
      if (value === undefined || value === "" || value.startsWith("--")) {
        return { ok: false, message: `${token} requires a value` };
      }
      outFlag = value;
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

  if (positionals.length > 1) {
    return { ok: false, message: `unexpected extra argument: ${positionals[1]}` };
  }

  return {
    ok: true,
    value: {
      directory: positionals[0] ?? ".",
      ...(outFlag !== undefined ? { outDir: outFlag } : {}),
      open,
      json,
    },
  };
}

/**
 * The index a directory argument means: the first of `<dir>/.repohive/index`,
 * `<dir>/index` and `<dir>` that holds `hierarchy.json`.
 */
export function findIndexDirectory(directory: string): string | undefined {
  // Normalized: the page goes beside this directory, and the parent of
  // `x/index/.` read as text is `x/index`.
  const base = resolve(directory);
  return [join(base, ".repohive", "index"), join(base, "index"), base].find((candidate) =>
    existsSync(join(candidate, "hierarchy.json")),
  );
}

/** Run the view CLI. Returns the process exit code. */
export async function main(
  argv: readonly string[],
  io: CliIo = consoleIo,
  deps: ViewDeps = { open: openInBrowser },
): Promise<number> {
  const parsed = parseViewArgs(argv);
  const json = parsed.ok && "value" in parsed ? parsed.value.json : argv.includes("--json");

  if (!parsed.ok) {
    if (json) {
      emitJson(io, usageFailureDocument("view", parsed.message));
      return EXIT_USAGE;
    }
    io.error(`view: ${parsed.message}`);
    io.error(USAGE);
    return EXIT_USAGE;
  }
  if ("help" in parsed) {
    io.log(USAGE);
    return EXIT_OK;
  }

  const directory = resolveFromCwd(parsed.value.directory);
  try {
    statSync(directory);
  } catch {
    const message = `path not found: ${directory}`;
    if (json) {
      emitJson(io, usageFailureDocument("view", message));
      return EXIT_USAGE;
    }
    io.error(`view: ${message}`);
    return EXIT_USAGE;
  }

  const fail = (message: string, error: ViewError): number => {
    if (json) {
      emitJson(io, viewFailureDocument("view", message, error));
      return EXIT_FAILURE;
    }
    io.error(`view: ${message}`);
    return EXIT_FAILURE;
  };

  const indexDirectory = findIndexDirectory(directory);
  if (indexDirectory === undefined) {
    return fail(`no index found in ${directory}; run \`repohive index <dir>\` first`, {
      code: "NO_INDEX",
      path: directory,
    });
  }

  const index = parseIndex(indexDirectory);
  if (!index.ok) {
    return fail(
      `the index in ${indexDirectory} could not be read: ${describeError(index.error)}; run \`repohive index <dir>\` again`,
      index.error,
    );
  }

  const written = writeViewPage(index.value, {
    repositoryName: repositoryNameForIndex(indexDirectory),
    viewDirectory:
      parsed.value.outDir !== undefined
        ? resolveFromCwd(parsed.value.outDir)
        : join(dirname(indexDirectory), VIEW_DIRECTORY_NAME),
    ...(deps.templateUrl !== undefined ? { templateUrl: deps.templateUrl } : {}),
  });
  if (!written.ok) {
    return fail(written.message, written.error);
  }

  let opened = false;
  let openError: string | undefined;
  if (parsed.value.open) {
    try {
      await deps.open(written.viewPath);
      opened = true;
    } catch (cause: unknown) {
      // One line: prose promises exactly one on stderr.
      openError = (cause instanceof Error ? cause.message : String(cause)).replace(/\s+/g, " ");
    }
  }

  if (json) {
    const result: ViewResultJson = {
      viewPath: written.viewPath,
      indexDirectory,
      opened,
      ...(openError !== undefined ? { openError } : {}),
    };
    emitJson(io, successDocument("view", result));
    return EXIT_OK;
  }

  io.log("RepoHIVE view - hierarchical viewer");
  io.log(`  index    : ${indexDirectory}`);
  io.log(`  view     : ${written.viewPath}`);
  io.log(`  opened   : ${opened ? "yes" : "no"}`);
  io.log("  result   : OK");
  if (openError !== undefined) {
    io.error(`view: could not open a browser (${openError}); open ${written.viewPath} yourself`);
  }
  return EXIT_OK;
}
