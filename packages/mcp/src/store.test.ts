/**
 * IndexStore and server argument resolution: error paths over temp
 * directories, plus load caching and change detection over the real fixture.
 *
 * The fixture index is built by make-fixture.ts, which the `test` script runs
 * first; these tests fail loudly when it is absent rather than passing vacuously.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INDEX_FILE_NAMES } from "@repohive/core";
import { createIndexStore } from "./store.js";
import { resolveIndexDirFromArgs } from "./server.js";
import { FIXTURE_INDEX_DIR } from "./make-fixture.js";

function requireFixture(): void {
  assert.ok(
    existsSync(join(FIXTURE_INDEX_DIR, "metadata.json")),
    `fixture index missing at ${FIXTURE_INDEX_DIR} - run \`npm test --workspace @repohive/mcp\`, which builds it`,
  );
}

test("load fails with a guiding message when the index directory does not exist", () => {
  const store = createIndexStore(join(tmpdir(), "repohive-mcp-definitely-absent-2f9c"));
  const outcome = store.load();
  assert.equal(outcome.ok, false);
  if (!outcome.ok) {
    assert.match(outcome.message, /index directory not found/);
    assert.match(outcome.message, /repository\.json/);
    // The CLI is named first, then the commands that work from a checkout.
    assert.match(outcome.message, /`repohive index <java-project>`.*\.repohive\/index\/.*npm run parse.*npm run group/);
  }
});

test("an index in another format is a load error naming UNSUPPORTED_FORMAT_VERSION", () => {
  requireFixture();
  const dir = mkdtempSync(join(tmpdir(), "repohive-mcp-old-format-"));
  try {
    // The earlier layout carried no formatVersion at all and was pretty-printed.
    for (const name of INDEX_FILE_NAMES) {
      const document = JSON.parse(readFileSync(join(FIXTURE_INDEX_DIR, name), "utf8")) as Record<string, unknown>;
      delete document["formatVersion"];
      writeFileSync(join(dir, name), JSON.stringify(document, null, 2), "utf8");
    }
    const outcome = createIndexStore(dir).load();
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      assert.match(outcome.message, /UNSUPPORTED_FORMAT_VERSION/);
      assert.match(outcome.message, /format version missing/);
      assert.match(outcome.message, /Re-run the pipeline/);
      assert.match(outcome.message, /repohive index/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("load reports every missing index file for an empty directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "repohive-mcp-empty-"));
  try {
    const outcome = createIndexStore(dir).load();
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      assert.match(outcome.message, /missing index files/);
      for (const name of [
        "repository.json",
        "hierarchy.json",
        "nodes.json",
        "edges.json",
        "metadata.json",
      ]) {
        assert.ok(outcome.message.includes(name), `message should name ${name}`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("load names the malformed file when one index member is corrupt", () => {
  requireFixture();
  const dir = mkdtempSync(join(tmpdir(), "repohive-mcp-corrupt-"));
  try {
    cpSync(FIXTURE_INDEX_DIR, dir, { recursive: true });
    writeFileSync(join(dir, "edges.json"), "{ not json", "utf8");
    const outcome = createIndexStore(dir).load();
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      assert.match(outcome.message, /malformed index file edges\.json/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("load parses the real fixture and caches the view until a file changes", () => {
  requireFixture();
  const dir = mkdtempSync(join(tmpdir(), "repohive-mcp-cache-"));
  try {
    cpSync(FIXTURE_INDEX_DIR, dir, { recursive: true });
    const store = createIndexStore(dir);
    const first = store.load();
    assert.equal(first.ok, true);
    const second = store.load();
    assert.equal(second.ok, true);
    if (first.ok && second.ok) {
      assert.equal(second.view, first.view, "unchanged index must return the cached view object");
      assert.equal(first.view.hierarchy.repositoryId.startsWith("r_"), true);
    }

    // A changed mtime invalidates the cache; the reloaded view is a new
    // object over identical data.
    const later = new Date(Date.now() + 5_000);
    utimesSync(join(dir, "metadata.json"), later, later);
    const third = store.load();
    assert.equal(third.ok, true);
    if (first.ok && third.ok) {
      assert.notEqual(third.view, first.view, "changed file must invalidate the cached view");
      assert.equal(third.view.metadata.nodeCount, first.view.metadata.nodeCount);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveIndexDirFromArgs accepts --index, a positional, or the environment", () => {
  const cwd = "/work/project";

  // None of these paths exists, so a given path is kept as given.
  const flag = resolveIndexDirFromArgs(["--index", "out/index"], {}, cwd);
  assert.deepEqual(flag, { ok: true, indexDir: "/work/project/out/index", source: "argv" });

  const positional = resolveIndexDirFromArgs(["/abs/index"], {}, cwd);
  assert.deepEqual(positional, { ok: true, indexDir: "/abs/index", source: "argv" });

  const env = resolveIndexDirFromArgs([], { REPOHIVE_INDEX: "elsewhere" }, cwd);
  assert.deepEqual(env, { ok: true, indexDir: "/work/project/elsewhere", source: "env" });

  // argv wins over the environment.
  const both = resolveIndexDirFromArgs(["--index", "/a"], { REPOHIVE_INDEX: "/b" }, cwd);
  assert.deepEqual(both, { ok: true, indexDir: "/a", source: "argv" });
});

test("with no path, or a blank variable, the working directory's .repohive/index is served", () => {
  const expected = { ok: true, indexDir: "/work/project/.repohive/index", source: "cwd" };
  assert.deepEqual(resolveIndexDirFromArgs([], {}, "/work/project"), expected);
  assert.deepEqual(resolveIndexDirFromArgs([], { REPOHIVE_INDEX: "  " }, "/work/project"), expected);
});

test("a launch path may be an index directory or a project directory, from any source", () => {
  const root = mkdtempSync(join(tmpdir(), "repohive-mcp-launch-"));
  // Resolution looks only for hierarchy.json; loading is a separate step.
  const putIndex = (dir: string): void => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "hierarchy.json"), "{}", "utf8");
  };
  try {
    const project = join(root, "project");
    const projectIndex = join(project, ".repohive", "index");
    putIndex(projectIndex);

    const cases = [
      { argv: ["--index", project], env: {}, cwd: root, source: "argv" },
      { argv: [project], env: {}, cwd: root, source: "argv" },
      { argv: ["project"], env: {}, cwd: root, source: "argv" },
      { argv: [], env: { REPOHIVE_INDEX: project }, cwd: root, source: "env" },
      { argv: [], env: {}, cwd: project, source: "cwd" },
      { argv: [projectIndex], env: {}, cwd: root, source: "argv" },
      { argv: [], env: {}, cwd: projectIndex, source: "cwd" },
    ];
    for (const { argv, env, cwd, source } of cases) {
      assert.deepEqual(
        resolveIndexDirFromArgs(argv, env, cwd),
        { ok: true, indexDir: projectIndex, source },
        `argv ${JSON.stringify(argv)} env ${JSON.stringify(env)} cwd ${cwd}`,
      );
    }

    // An index directory wins when the path also holds .repohive/index.
    putIndex(project);
    assert.deepEqual(resolveIndexDirFromArgs([project], {}, root), {
      ok: true,
      indexDir: project,
      source: "argv",
    });
    assert.deepEqual(resolveIndexDirFromArgs([], {}, project), {
      ok: true,
      indexDir: project,
      source: "cwd",
    });

    // Neither matches: a given path stays as given.
    const empty = join(root, "empty");
    mkdirSync(empty);
    assert.deepEqual(resolveIndexDirFromArgs([empty], {}, root), {
      ok: true,
      indexDir: empty,
      source: "argv",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveIndexDirFromArgs rejects bad invocations with specific messages", () => {
  const cwd = "/work";
  for (const argv of [[""], ["--index", " "]]) {
    const empty = resolveIndexDirFromArgs(argv, { REPOHIVE_INDEX: "/b" }, cwd);
    assert.equal(empty.ok, false);
    if (!empty.ok) assert.match(empty.message, /index path is empty/);
  }

  const dangling = resolveIndexDirFromArgs(["--index"], {}, cwd);
  assert.equal(dangling.ok, false);
  if (!dangling.ok) assert.match(dangling.message, /--index requires/);

  const unknown = resolveIndexDirFromArgs(["--frobnicate"], {}, cwd);
  assert.equal(unknown.ok, false);
  if (!unknown.ok) assert.match(unknown.message, /unknown option/);

  const extra = resolveIndexDirFromArgs(["/a", "/b"], {}, cwd);
  assert.equal(extra.ok, false);

  const conflicting = resolveIndexDirFromArgs(["--index", "/a", "/b"], {}, cwd);
  assert.equal(conflicting.ok, false);

  assert.deepEqual(resolveIndexDirFromArgs(["--help"], {}, cwd), { ok: true, help: true });
  assert.deepEqual(resolveIndexDirFromArgs(["-h"], {}, cwd), { ok: true, help: true });
  assert.deepEqual(resolveIndexDirFromArgs(["--version"], {}, cwd), { ok: true, version: true });

  // An unknown flag is an error wherever it stands, and is never read as a path.
  for (const argv of [["--help", "--frobnicate"], ["--version", "-x"], ["--index", "-x"]]) {
    assert.equal(resolveIndexDirFromArgs(argv, {}, cwd).ok, false, argv.join(" "));
  }
});

test("a project indexed for the first time after launch is picked up", () => {
  requireFixture();
  const project = mkdtempSync(join(tmpdir(), "repohive-mcp-late-"));
  try {
    const store = createIndexStore(project);
    assert.equal(store.load().ok, false);
    cpSync(FIXTURE_INDEX_DIR, join(project, ".repohive", "index"), { recursive: true });
    const loaded = store.load();
    if (!loaded.ok) assert.fail(loaded.message);
    assert.equal(loaded.view.indexDir, join(project, ".repohive", "index"));
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});
