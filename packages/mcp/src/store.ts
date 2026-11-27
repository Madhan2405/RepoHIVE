/**
 * IndexStore - the component of this package that reads the index (with
 * freshness.ts, which reads when and from what it was built). It loads the index through the engine's own `parseIndex`, so the
 * MCP server and the engine agree on exactly what constitutes a valid index.
 * `parseIndex` reads one format version; there is no reader for any other.
 *
 * Loads are cached against a size+mtime signature of the five index files, so
 * an unchanged index parses once per server lifetime while a re-run of the
 * group stage is picked up on the next tool call - a long-lived server never
 * silently serves a stale index. Which directory under the launch path holds
 * the index is also looked up on each call, so a project indexed for the first
 * time after launch needs no restart.
 */

import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describeError, INDEX_FILE_NAMES, parseIndex } from "@repohive/core";
import {
  originOf,
  projectDirectoryOf,
  stampOf,
  type IndexOrigin,
  type IndexStamp,
} from "./freshness.js";
import { buildIndexView, type IndexView } from "./view.js";

export type LoadResult =
  | { ok: true; view: IndexView; stamp: IndexStamp }
  | { ok: false; message: string };

type Loaded = { ok: true; view: IndexView; origin: IndexOrigin } | { ok: false; message: string };

export interface IndexStore {
  readonly indexDir: string;
  load(): LoadResult;
}

const PIPELINE_HINT =
  "To produce an index, run `repohive index <java-project>` (the RepoHIVE CLI), which writes " +
  "<java-project>/.repohive/index/. Without the CLI, from the RepoHIVE repository root run " +
  "`npm run parse -- <java-project>` then `npm run group -- <java-project>`, which write " +
  "<java-project>/graph.json and <java-project>/index/. Then point this server at that index " +
  "directory, or at a project directory that holds .repohive/index/. The server looks again on each " +
  "call, but only at the path it was launched with.";

const holdsIndex = (dir: string): boolean => existsSync(join(dir, "hierarchy.json"));

/**
 * The index directory a launch path names. The path may be an index directory
 * (it holds hierarchy.json) or a project directory (it holds
 * .repohive/index/hierarchy.json); the index directory wins when both match.
 * When neither matches, a path the user gave is kept as given, while the
 * working directory is read as a project: <cwd>/.repohive/index, which a later
 * pipeline run can still fill.
 */
export function locateIndexDir(path: string, from: "given" | "workingDirectory"): string {
  if (holdsIndex(path)) return path;
  const inProject = join(path, ".repohive", "index");
  return holdsIndex(inProject) || from === "workingDirectory" ? inProject : path;
}

/**
 * Size+mtime signature of the five index files. Any change (including a file
 * disappearing) changes the signature and invalidates the cached view.
 */
function signatureOf(indexDir: string): string {
  const parts: string[] = [];
  for (const name of INDEX_FILE_NAMES) {
    try {
      const stat = statSync(join(indexDir, name));
      parts.push(`${name}:${stat.size}:${stat.mtimeMs}`);
    } catch {
      parts.push(`${name}:absent`);
    }
  }
  return parts.join("|");
}

export function createIndexStore(dir: string): IndexStore {
  const indexDir = resolve(dir);
  let cached: { signature: string; outcome: Loaded } | null = null;

  const loadFresh = (indexDir: string): Loaded => {
    if (!existsSync(indexDir)) {
      return {
        ok: false,
        message:
          `index directory not found: ${indexDir}. Expected a RepoHIVE index/ directory ` +
          `containing ${INDEX_FILE_NAMES.join(", ")}. ${PIPELINE_HINT}`,
      };
    }
    const parsed = parseIndex(indexDir);
    if (!parsed.ok) {
      // An index from another format has no reader here: name the engine's
      // error code and say that rebuilding is the way out.
      const reason =
        parsed.error.code === "UNSUPPORTED_FORMAT_VERSION"
          ? `${parsed.error.code}: ${describeError(parsed.error)}. Re-run the pipeline to rebuild it`
          : describeError(parsed.error);
      return {
        ok: false,
        message: `could not load the RepoHIVE index at ${indexDir}: ${reason}. ${PIPELINE_HINT}`,
      };
    }
    const builtAtMs = statSync(join(indexDir, "metadata.json")).mtimeMs;
    const project = projectDirectoryOf(indexDir, parsed.value.hierarchy);
    return {
      ok: true,
      view: buildIndexView(indexDir, parsed.value, project),
      origin: originOf(project, builtAtMs),
    };
  };

  return {
    indexDir,
    load(): LoadResult {
      const current = locateIndexDir(indexDir, "given");
      const signature = `${current}|${signatureOf(current)}`;
      if (cached === null || cached.signature !== signature) {
        cached = { signature, outcome: loadFresh(current) };
      }
      const { outcome } = cached;
      return outcome.ok
        ? { ok: true, view: outcome.view, stamp: stampOf(outcome.origin) }
        : outcome;
    },
  };
}
