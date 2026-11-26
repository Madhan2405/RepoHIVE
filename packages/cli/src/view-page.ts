/**
 * `view/index.html`: the viewer page filled from an index and written to disk.
 *
 * The same index gives the same bytes. Nothing here reads a clock or a random
 * source, and the only thing taken from the machine is the base name of a
 * directory: no absolute path reaches the page.
 */

import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { INDEX_FORMAT_VERSION, type GroupingError, type GroupingOutput } from "@repohive/core";
import { adaptIndexToZoomMap, fromGroupingOutput, type ViewIndex } from "@repohive/views";
import { readVersion } from "./version.js";
import { renderViewerPage } from "./viewer-template.js";

export const VIEW_DIRECTORY_NAME = "view";
export const VIEW_FILE_NAME = "index.html";

/**
 * Why there is no page. The core's own codes pass through when the index cannot
 * be read; `INTERNAL_ERROR` is one of them and also covers an unexpected throw.
 */
export type ViewError =
  | GroupingError
  | { code: "NO_INDEX"; path: string }
  | { code: "VIEWER_TEMPLATE_UNUSABLE"; detail: string }
  | { code: "VIEW_UNWRITABLE"; path: string; detail: string };

export interface ViewFailure {
  ok: false;
  message: string;
  error: ViewError;
}

export type ViewWriteResult = { ok: true; viewPath: string } | ViewFailure;

/** Where the page goes and what it calls the repository. */
export interface ViewTarget {
  repositoryName: string;
  /** The directory that receives `index.html`. */
  viewDirectory: string;
  /** The built template. Defaults to the one beside this module. */
  templateUrl?: URL;
}

/** The name a page shows for a project directory: its base name, never a path. */
export function repositoryNameOf(directory: string): string {
  // Resolved first, so `x/.` is named after `x`. A filesystem root has no base name.
  return basename(resolve(directory)) || "repository";
}

/**
 * The name for an index read from disk: that of the directory holding
 * `.repohive/`, or, where there is no `.repohive`, of the directory holding the
 * `index/` directory (or the index files themselves).
 */
export function repositoryNameForIndex(indexDirectory: string): string {
  let holder = resolve(indexDirectory);
  if (basename(holder) === "index") {
    holder = dirname(holder);
  }
  if (basename(holder) === ".repohive") {
    holder = dirname(holder);
  }
  return repositoryNameOf(holder);
}

function failure(message: string, error: ViewError): ViewFailure {
  return { ok: false, message, error };
}

function detailOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * Write through a temporary file and a rename, so a failure leaves an earlier
 * page whole and nothing but `index.html` behind.
 */
function writeWhole(viewDirectory: string, html: string): ViewWriteResult {
  const viewPath = join(viewDirectory, VIEW_FILE_NAME);
  const temporary = `${viewPath}.${process.pid}.tmp`;
  try {
    mkdirSync(viewDirectory, { recursive: true });
    writeFileSync(temporary, html, "utf8");
    renameSync(temporary, viewPath);
  } catch (cause: unknown) {
    try {
      rmSync(temporary, { force: true });
    } catch {
      // The write failure is the one to report.
    }
    const detail = detailOf(cause);
    return failure(`could not write ${viewPath}: ${detail}`, {
      code: "VIEW_UNWRITABLE",
      path: viewPath,
      detail,
    });
  }
  return { ok: true, viewPath };
}

function write(index: ViewIndex, target: ViewTarget): ViewWriteResult {
  const page = renderViewerPage(
    {
      repository: { name: target.repositoryName },
      zoomMap: adaptIndexToZoomMap(index.hierarchy, index.metadata, target.repositoryName),
      meta: { cliVersion: readVersion(), indexFormatVersion: INDEX_FORMAT_VERSION },
    },
    target.templateUrl,
  );
  if (!page.ok) {
    return failure(page.message, { code: "VIEWER_TEMPLATE_UNUSABLE", detail: page.message });
  }
  return writeWhole(target.viewDirectory, page.html);
}

/** A throw while building the page is a failure value like any other. */
function guarded(run: () => ViewWriteResult): ViewWriteResult {
  try {
    return run();
  } catch (cause: unknown) {
    const detail = detailOf(cause);
    return failure(`internal error: ${detail}`, { code: "INTERNAL_ERROR", detail });
  }
}

/** The page for an index in the shape `parseIndex` returns. Never throws. */
export function writeViewPage(index: ViewIndex, target: ViewTarget): ViewWriteResult {
  return guarded(() => write(index, target));
}

/** The page for what the group stage just produced, without reading it back. Never throws. */
export function writeViewFromGroupingOutput(
  output: GroupingOutput,
  target: ViewTarget,
): ViewWriteResult {
  return guarded(() => write(fromGroupingOutput(output), target));
}
