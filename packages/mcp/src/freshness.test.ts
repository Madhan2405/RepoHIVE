/**
 * The index stamp (build time and commits, read from outside the index) and the
 * per-call lookup that makes a first indexing visible without a restart.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIndexStore } from "./store.js";
import { FIXTURE_INDEX_DIR, FIXTURE_PROJECT_DIR } from "./make-fixture.js";
import type { IndexStamp } from "./freshness.js";

const BUILT = new Date("2026-03-01T12:00:00.500Z");
const BUILT_SECONDS = Math.floor(BUILT.getTime() / 1000);
const FIRST = "1".repeat(40);
const SECOND = "2".repeat(40);

const entry = (from: string, to: string, seconds: number): string =>
  `${from} ${to} A Person <a@example.com> ${seconds} +0530\tcommit: change\n`;

/** A temp directory holding the fixture's sources, removed afterwards. */
function withProject(run: (project: string) => void): void {
  assert.ok(existsSync(join(FIXTURE_INDEX_DIR, "metadata.json")), "fixture index missing");
  const project = mkdtempSync(join(tmpdir(), "repohive-mcp-stamp-"));
  try {
    cpSync(join(FIXTURE_PROJECT_DIR, "src"), join(project, "src"), { recursive: true });
    cpSync(join(FIXTURE_PROJECT_DIR, "Bootstrap.java"), join(project, "Bootstrap.java"));
    run(project);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/** Copy the fixture index to `dir`, as if written at {@link BUILT}. */
function putIndex(dir: string): void {
  cpSync(FIXTURE_INDEX_DIR, dir, { recursive: true });
  utimesSync(join(dir, "metadata.json"), BUILT, BUILT);
}

function putReflog(gitDir: string, text: string): void {
  mkdirSync(join(gitDir, "logs"), { recursive: true });
  writeFileSync(join(gitDir, "logs", "HEAD"), text, "utf8");
}

function stampFrom(path: string): IndexStamp {
  const loaded = createIndexStore(path).load();
  if (!loaded.ok) assert.fail(loaded.message);
  return loaded.stamp;
}

test("the stamp names the commit checked out at build time and the one checked out now", () => {
  withProject((project) => {
    putIndex(join(project, ".repohive", "index"));
    const reflog =
      entry("0".repeat(40), FIRST, BUILT_SECONDS - 60) + entry(FIRST, SECOND, BUILT_SECONDS + 60);
    putReflog(join(project, ".git"), reflog);
    assert.deepEqual(stampFrom(project), {
      builtAt: "2026-03-01T12:00:00Z",
      headAtBuild: FIRST.slice(0, 12),
      head: SECOND.slice(0, 12),
    });
  });
});

test("head follows later commits while the same index stays loaded", () => {
  withProject((project) => {
    putIndex(join(project, "index"));
    const before = entry("0".repeat(40), FIRST, BUILT_SECONDS - 60);
    putReflog(join(project, ".git"), before);
    const store = createIndexStore(join(project, "index"));
    const first = store.load();
    putReflog(join(project, ".git"), before + entry(FIRST, SECOND, BUILT_SECONDS + 60));
    const second = store.load();
    if (!first.ok || !second.ok) assert.fail("the index did not load");
    assert.equal(second.view, first.view);
    assert.equal(first.stamp.head, FIRST.slice(0, 12));
    assert.equal(second.stamp.head, SECOND.slice(0, 12));
    assert.equal(second.stamp.headAtBuild, FIRST.slice(0, 12));
  });
});

test("a linked worktree's reflog is found through its .git file", () => {
  withProject((project) => {
    putIndex(join(project, "index"));
    putReflog(join(project, "elsewhere"), entry("0".repeat(40), FIRST, BUILT_SECONDS - 60));
    writeFileSync(join(project, ".git"), "gitdir: elsewhere\n", "utf8");
    assert.equal(stampFrom(project + "/index").headAtBuild, FIRST.slice(0, 12));
  });
});

test("commits are null when they cannot be established", () => {
  // No checkout at all.
  withProject((project) => {
    putIndex(join(project, "index"));
    const stamp = stampFrom(join(project, "index"));
    assert.deepEqual([stamp.headAtBuild, stamp.head], [null, null]);
  });
  // Built before the reflog begins.
  withProject((project) => {
    putIndex(join(project, "index"));
    putReflog(join(project, ".git"), entry("0".repeat(40), FIRST, BUILT_SECONDS + 60));
    const stamp = stampFrom(join(project, "index"));
    assert.deepEqual([stamp.headAtBuild, stamp.head], [null, FIRST.slice(0, 12)]);
  });
  // An index copied into a checkout that does not hold its files.
  const other = mkdtempSync(join(tmpdir(), "repohive-mcp-unrelated-"));
  try {
    putIndex(join(other, "index"));
    putReflog(join(other, ".git"), entry("0".repeat(40), FIRST, BUILT_SECONDS - 60));
    const stamp = stampFrom(join(other, "index"));
    assert.deepEqual([stamp.headAtBuild, stamp.head], [null, null]);
  } finally {
    rmSync(other, { recursive: true, force: true });
  }
});
