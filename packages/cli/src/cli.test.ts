/**
 * Tests for the built binary, spawned as a user would run it.
 *
 * The other suites call each command's `main` in process. These cover what only
 * a real process can show: the shebang and the unconditional entry, which
 * directory relative paths resolve against, what actually reaches stdout and
 * stderr, the exit status, and that a refused command line leaves the disk as
 * it was.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const binPath = fileURLToPath(new URL("./cli.js", import.meta.url));

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}

function repohive(cwd: string, argv: readonly string[], entry = binPath): Run {
  const child = spawnSync(process.execPath, [entry, ...argv], {
    cwd,
    encoding: "utf8",
    // Set the way an unrelated npm script would set it: it must be ignored.
    env: { ...process.env, INIT_CWD: tmpdir() },
  });
  return { status: child.status, stdout: child.stdout, stderr: child.stderr };
}

/** A working directory holding one small Java project in `app/`. */
function workspace(): { dir: string; cleanup(): void } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "repohive-bin-")));
  mkdirSync(join(dir, "app", "p"), { recursive: true });
  writeFileSync(join(dir, "app", "p", "A.java"), "package p; public class A { B b; }\n", "utf8");
  writeFileSync(join(dir, "app", "p", "B.java"), "package p; public class B {}\n", "utf8");
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Every path under `dir`, so "nothing was created" is checked exactly. */
function tree(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" }).sort();
}

/** Stdout must be one JSON document and nothing else. */
function document(run: Run): Record<string, unknown> {
  assert.equal(run.stderr, "", "a --json run writes nothing to stderr");
  return JSON.parse(run.stdout) as Record<string, unknown>;
}

test("the entry point carries a shebang and runs through a bin shim", (t) => {
  assert.equal(readFileSync(binPath, "utf8").split("\n")[0], "#!/usr/bin/env node");

  const work = workspace();
  try {
    const shim = join(work.dir, "repohive");
    try {
      symlinkSync(binPath, shim);
    } catch {
      t.skip("symlinks are not permitted here");
      return;
    }
    const run = repohive(work.dir, ["--version"], shim);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /^\d+\.\d+\.\d+\n$/);
  } finally {
    work.cleanup();
  }
});

test("every command line that cannot become a request exits 2 and writes nothing", () => {
  const work = workspace();
  try {
    const before = tree(work.dir);
    const refused: string[][] = [
      [],
      ["describe", "app"],
      ["--bogus"],
      ["view", "app"],
    ];
    for (const command of ["index", "parse", "group"]) {
      refused.push(
        [command],
        [command, "app", "--bogus"],
        [command, "app", "--out"],
        [command, "app", "--out", ""],
        [command, "app", "one", "two"],
        [command, "missing"],
        [command, "missing", "--out", "out"],
      );
    }

    for (const argv of refused) {
      const prose = repohive(work.dir, argv);
      assert.equal(prose.status, 2, `${argv.join(" ")}: ${prose.stderr}`);
      assert.equal(prose.stdout, "", argv.join(" "));
      assert.notEqual(prose.stderr, "", argv.join(" "));

      const json = repohive(work.dir, [...argv, "--json"]);
      assert.equal(json.status, 2, argv.join(" "));
      const failure = document(json);
      assert.equal(failure["schemaVersion"], 1);
      assert.equal(failure["ok"], false);
      assert.equal(failure["stage"], "usage");
      assert.ok("command" in failure);
      assert.equal(typeof failure["message"], "string");
    }
    assert.deepEqual(tree(work.dir), before);
  } finally {
    work.cleanup();
  }
});

test("relative paths resolve against the working directory", () => {
  const work = workspace();
  try {
    const run = repohive(work.dir, ["index", "app", "--json"]);
    assert.equal(run.status, 0, run.stdout);
    const success = document(run);
    assert.equal(success["schemaVersion"], 1);
    assert.equal(success["command"], "index");
    assert.equal(success["ok"], true);
    const result = success["result"] as Record<string, unknown>;
    assert.equal(result["outputDirectory"], join(work.dir, "app", ".repohive"));
    assert.equal(result["graphPath"], join(work.dir, "app", ".repohive", "graph.json"));
    assert.equal(result["indexDirectory"], join(work.dir, "app", ".repohive", "index"));

    const redirected = repohive(work.dir, ["index", "app", "--out", "elsewhere", "--json"]);
    assert.equal(redirected.status, 0, redirected.stdout);
    assert.ok(existsSync(join(work.dir, "elsewhere", "graph.json")));
    assert.ok(existsSync(join(work.dir, "elsewhere", "index", "hierarchy.json")));
  } finally {
    work.cleanup();
  }
});

test("a stage that fails exits 1 with one document and nothing on stderr", () => {
  const work = workspace();
  try {
    mkdirSync(join(work.dir, "empty"));
    writeFileSync(join(work.dir, "broken.json"), "{", "utf8");
    for (const [argv, stage] of [
      [["index", "empty"], "parse"],
      [["parse", "empty"], "parse"],
      [["group", "broken.json"], "group"],
      [["index", "app", "--squash-k", "0"], "group"],
    ] as const) {
      const run = repohive(work.dir, [...argv, "--json"]);
      assert.equal(run.status, 1, argv.join(" "));
      const failure = document(run);
      assert.equal(failure["schemaVersion"], 1);
      assert.equal(failure["command"], argv[0]);
      assert.equal(failure["ok"], false);
      assert.equal(failure["stage"], stage);
      assert.equal(typeof failure["message"], "string");
      assert.ok("error" in failure || "errors" in failure);

      const prose = repohive(work.dir, argv);
      assert.equal(prose.status, 1, argv.join(" "));
      assert.equal(prose.stdout, "", "a failure is not printed as a result");
      assert.notEqual(prose.stderr, "");
    }
  } finally {
    work.cleanup();
  }
});
