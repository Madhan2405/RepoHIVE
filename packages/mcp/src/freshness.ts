/**
 * How old the served index is, so an agent can judge whether to trust it after
 * edits of its own.
 *
 * The index records neither a build time nor a commit: identical input must
 * produce identical bytes. Both are therefore read from outside it - the time
 * from metadata.json's modification time, the commits from git's HEAD reflog,
 * read as a file (no git process is run). A value that cannot be established is
 * null, never guessed.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { Hierarchy } from "@repohive/core";

export interface IndexStamp {
  /** When metadata.json, the last file the engine writes, was written (UTC). */
  builtAt: string;
  /**
   * The commit checked out when the index was written, per the reflog. It says
   * nothing about uncommitted changes the index may include.
   */
  headAtBuild: string | null;
  /** The commit checked out now. */
  head: string | null;
}

/** Where the index came from, settled once per load. */
export interface IndexOrigin {
  builtAtMs: number;
  /** The project's HEAD reflog; null when the project is not in a git checkout. */
  reflog: string | null;
}

const SAMPLED_FILES = 5;
const HASH_LENGTH = 12;

/**
 * The project directory an index directory belongs to, by the two layouts the
 * pipeline writes (<project>/index and <project>/.repohive/index). Confirmed by
 * finding some of the index's own files there, so that an index copied
 * elsewhere is never credited with an unrelated checkout's commits.
 */
function projectDirectoryOf(indexDir: string, hierarchy: Hierarchy): string | null {
  if (basename(indexDir) !== "index") return null;
  const parent = dirname(indexDir);
  const project = basename(parent) === ".repohive" ? dirname(parent) : parent;
  let sampled = 0;
  for (const node of hierarchy.nodes.values()) {
    if (node.kind !== "file") continue;
    if (existsSync(join(project, node.id.slice("file:".length)))) return project;
    if (++sampled === SAMPLED_FILES) break;
  }
  return null;
}

/** The HEAD reflog of the git checkout holding `directory`, if there is one. */
function reflogOf(directory: string): string | null {
  for (let current = directory; ; current = dirname(current)) {
    const dotGit = join(current, ".git");
    if (existsSync(dotGit)) {
      if (statSync(dotGit).isDirectory()) return join(dotGit, "logs", "HEAD");
      // A linked worktree or submodule: .git is a file naming the git directory.
      const named = /^gitdir: (.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1];
      return named === undefined ? null : join(resolve(current, named.trim()), "logs", "HEAD");
    }
    if (dirname(current) === current) return null;
  }
}

export function originOf(indexDir: string, hierarchy: Hierarchy, builtAtMs: number): IndexOrigin {
  try {
    const project = projectDirectoryOf(indexDir, hierarchy);
    return { builtAtMs, reflog: project === null ? null : reflogOf(project) };
  } catch {
    return { builtAtMs, reflog: null };
  }
}

/** One reflog line: old hash, new hash, who, unix time, zone, then the message. */
const REFLOG_LINE = /^[0-9a-f]+ ([0-9a-f]+) [^\t]*> (\d+) [+-]\d{4}(?:\t|$)/;

/** The stamp for now. The reflog is re-read each time, so `head` follows commits. */
export function stampOf(origin: IndexOrigin): IndexStamp {
  let headAtBuild: string | null = null;
  let head: string | null = null;
  if (origin.reflog !== null) {
    try {
      for (const line of readFileSync(origin.reflog, "utf8").split("\n")) {
        const entry = REFLOG_LINE.exec(line);
        if (entry === null) continue;
        head = entry[1]!.slice(0, HASH_LENGTH);
        if (Number(entry[2]) * 1000 <= origin.builtAtMs) headAtBuild = head;
      }
    } catch {
      // No reflog (it can be disabled): both stay null.
    }
  }
  const builtAt = new Date(origin.builtAtMs).toISOString().replace(/\.\d{3}Z$/, "Z");
  return { builtAt, headAtBuild, head };
}
