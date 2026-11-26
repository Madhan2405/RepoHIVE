/**
 * Tests for the index command's argument surface and result rendering.
 *
 * The orchestration call is injected, so these assert what the CLI does with
 * an engine result rather than re-testing the engine, which has its own
 * suites. The real pipeline is covered end to end in `pipeline.test.ts`.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  INDEX_FORMAT_VERSION,
  type EngineOptions,
  type EngineResult,
  type EngineSuccess,
} from "@repohive/engine";
import { main, type IndexRunner, type ViewWriter } from "./index-command.js";
import type { ViewTarget } from "./view-page.js";

function captureIo(): { io: { log(m: string): void; error(m: string): void }; out: string[]; errs: string[] } {
  const out: string[] = [];
  const errs: string[] = [];
  return { io: { log: (m) => out.push(m), error: (m) => errs.push(m) }, out, errs };
}

function soleJsonDocument(out: readonly string[]): Record<string, unknown> {
  assert.equal(out.length, 1, `expected one stdout document, got ${out.length}`);
  return JSON.parse(out[0]!) as Record<string, unknown>;
}

const success: EngineSuccess = {
  outputDirectory: "/project/.repohive",
  graphPath: "/project/.repohive/graph.json",
  indexDirectory: "/project/.repohive/index",
  parseSkipped: false,
  // Not read by anything asserted here.
  groupingOutput: {} as EngineSuccess["groupingOutput"],
  durationMs: { parse: 21, group: 9, total: 30 },
  nodeCount: 29,
  edgeCount: 40,
  regionCount: 4,
  preserveCount: 0,
  reconstructCount: 4,
  hierarchyDepth: 4,
  excludedDirectoryCount: 3,
};

/** An orchestration call that records its options and reports a fixed run. */
function recordingRunner(result: EngineResult = { ok: true, value: success }): {
  run: IndexRunner;
  seen: EngineOptions[];
} {
  const seen: EngineOptions[] = [];
  const run: IndexRunner = async (options) => {
    seen.push(options);
    return result;
  };
  return { run, seen };
}

/** A page write that records where it was asked to write, and writes nothing. */
function recordingWriter(): { write: ViewWriter; seen: ViewTarget[] } {
  const seen: ViewTarget[] = [];
  const write: ViewWriter = (_output, target) => {
    seen.push(target);
    return { ok: true, viewPath: join(target.viewDirectory, "index.html") };
  };
  return { write, seen };
}

function tempDirectory(): { dir: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), "repohive-index-cli-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("no directory is a usage error and nothing is orchestrated", async () => {
  const { io, errs } = captureIo();
  const { run, seen } = recordingRunner();
  assert.equal(await main([], io, run), 2);
  assert.equal(seen.length, 0);
  assert.ok(errs.some((line) => line.includes("a project directory is required")));
});

test("--help prints usage naming the artifacts it writes", async () => {
  const { io, out } = captureIo();
  assert.equal(await main(["--help"], io, recordingRunner().run), 0);
  const text = out.join("\n");
  assert.ok(text.includes("graph.json"), text);
  assert.ok(text.includes("--boundary"), "the grouping flags pass through");
});

test("unknown flags and a second positional are rejected", async () => {
  for (const argv of [["dir", "--bogus"], ["dir", "-x"], ["dir", "also-dir"], ["dir", "--boundary"]]) {
    const { io, errs } = captureIo();
    const { run, seen } = recordingRunner();
    assert.equal(await main(argv, io, run), 2, argv.join(" "));
    assert.equal(seen.length, 0, "a rejected command line must not reach the engine");
    assert.ok(errs.length > 0);
  }
});

test("a nonexistent directory is a usage error, not a failed run", async () => {
  const { io, errs } = captureIo();
  const { run, seen } = recordingRunner();
  assert.equal(await main([join(tmpdir(), "repohive-index-missing")], io, run), 2);
  assert.equal(seen.length, 0);
  assert.ok(errs.some((line) => line.includes("path not found")));
});

test("the engine is asked for graph.json and left its own defaults otherwise", async () => {
  const project = tempDirectory();
  try {
    const { run, seen } = recordingRunner();
    const { io } = captureIo();
    assert.equal(await main([project.dir], io, run, recordingWriter().write), 0);
    assert.equal(seen[0]?.writeGraph, true);
    assert.deepEqual(Object.keys(seen[0]!).sort(), ["projectDirectory", "writeGraph"]);
  } finally {
    project.cleanup();
  }
});

test("--out maps to outputDirectory and the tuning flags to grouping", async () => {
  const project = tempDirectory();
  try {
    const { run, seen } = recordingRunner();
    const { io } = captureIo();

    assert.equal(await main([project.dir], io, run, recordingWriter().write), 0);
    assert.equal(seen[0]?.projectDirectory, project.dir);
    assert.equal(seen[0]?.outputDirectory, undefined, "the engine supplies the default root");
    assert.equal(seen[0]?.grouping, undefined, "an untuned run passes no config at all");

    assert.equal(
      await main(
        [project.dir, "--out", "elsewhere", "--boundary", "0.25", "--seed", "7"],
        io,
        run,
        recordingWriter().write,
      ),
      0,
    );
    assert.equal(seen[1]?.outputDirectory, join(process.cwd(), "elsewhere"));
    assert.equal(seen[1]?.grouping?.structuralQualityBoundary, 0.25);
    assert.equal(seen[1]?.grouping?.communityDetectionSeed, 7);
  } finally {
    project.cleanup();
  }
});

test("--json carries every engine result field, including parseSkipped", async () => {
  const project = tempDirectory();
  try {
    const { io, out, errs } = captureIo();
    assert.equal(await main([project.dir, "--json"], io, recordingRunner().run, recordingWriter().write), 0);
    assert.equal(errs.length, 0, "a --json run writes only to stdout");

    const document = soleJsonDocument(out);
    assert.equal(document["schemaVersion"], 1);
    assert.equal(document["command"], "index");
    assert.equal(document["ok"], true);

    const result = document["result"] as Record<string, unknown>;
    assert.equal(result["outputDirectory"], success.outputDirectory);
    assert.equal(result["graphPath"], success.graphPath);
    assert.equal(result["indexDirectory"], success.indexDirectory);
    assert.equal(result["indexFormatVersion"], INDEX_FORMAT_VERSION);
    assert.equal(result["viewPath"], join(success.outputDirectory, "view", "index.html"));
    assert.ok(!("skippedFiles" in result), "omitted when the engine reports none");
    assert.equal(result["parseSkipped"], false, "v1 always parses");
    assert.equal(result["nodeCount"], 29);
    assert.equal(result["edgeCount"], 40);
    assert.equal(result["regionCount"], 4);
    assert.equal(result["preserveCount"], 0);
    assert.equal(result["reconstructCount"], 4);
    assert.equal(result["hierarchyDepth"], 4);
    assert.equal(result["excludedDirectoryCount"], 3);
    assert.ok(!("crossScopeAmbiguities" in result), "omitted, not defaulted to zero");
    const durations = result["durationMs"] as Record<string, number>;
    assert.equal(durations["parse"], 21);
    assert.equal(durations["group"], 9);
    assert.ok(durations["total"]! >= 30, "the engine's total plus the page write");
  } finally {
    project.cleanup();
  }
});

test("skipped files are reported only when the engine reports some", async () => {
  const project = tempDirectory();
  const skipped = [{ reason: "file-unreadable" as const, message: "could not read", path: "A.java" }];
  try {
    for (const [reported, expected] of [
      [skipped, skipped],
      [[], undefined],
    ] as const) {
      const { io, out } = captureIo();
      const runner = recordingRunner({ ok: true, value: { ...success, skippedFiles: reported } });
      assert.equal(await main([project.dir, "--json"], io, runner.run, recordingWriter().write), 0);
      const result = soleJsonDocument(out)["result"] as Record<string, unknown>;
      assert.deepEqual(result["skippedFiles"], expected);
      assert.equal("skippedFiles" in result, expected !== undefined);
    }
  } finally {
    project.cleanup();
  }
});

test("prose is a rendering of the same fields", async () => {
  const project = tempDirectory();
  try {
    const { io, out, errs } = captureIo();
    assert.equal(await main([project.dir], io, recordingRunner().run, recordingWriter().write), 0);
    assert.equal(errs.length, 0);
    const text = out.join("\n");
    assert.ok(text.includes("29 nodes / 40 edges"), text);
    assert.ok(text.includes("4 (preserve 0 / reconstruct 4)"), text);
    assert.ok(text.includes(success.indexDirectory), text);
    assert.ok(text.includes(join(success.outputDirectory, "view", "index.html")), text);
  } finally {
    project.cleanup();
  }
});

test("a group failure that names no graph omits graphPath", async () => {
  const project = tempDirectory();
  try {
    const { io, out } = captureIo();
    const failure: EngineResult = { ok: false, stage: "group", error: { code: "EMPTY_GRAPH" } };
    assert.equal(await main([project.dir, "--json"], io, recordingRunner(failure).run), 1);
    const document = soleJsonDocument(out);
    assert.equal(document["stage"], "group");
    assert.ok(!("graphPath" in document), "omitted, not null");
  } finally {
    project.cleanup();
  }
});

test("a failure arm or error code the CLI does not know is still a failure document", async () => {
  const project = tempDirectory();
  const unknown = [
    { ok: false, stage: "publish", detail: "from a newer engine" },
    { ok: false, stage: "engine", error: { code: "SOMETHING_NEW" } },
    { ok: false, stage: "group", error: { code: "SOMETHING_NEW" } },
  ] as unknown as EngineResult[];
  try {
    for (const failure of unknown) {
      const { io, out, errs } = captureIo();
      assert.equal(await main([project.dir, "--json"], io, recordingRunner(failure).run), 1);
      assert.equal(errs.length, 0);
      const document = soleJsonDocument(out);
      assert.equal(document["schemaVersion"], 1);
      assert.equal(document["command"], "index");
      assert.equal(document["ok"], false);
      assert.ok(["engine", "group"].includes(String(document["stage"])));
      assert.ok(String(document["message"]).length > 0);
      assert.equal(typeof (document["error"] as Record<string, unknown>)["code"], "string");

      const prose = captureIo();
      assert.equal(await main([project.dir], prose.io, recordingRunner(failure).run), 1);
      assert.ok(!prose.errs.join("\n").includes("undefined"), prose.errs.join("\n"));
    }
  } finally {
    project.cleanup();
  }
});

test("a usage error creates nothing under the project", async () => {
  const project = tempDirectory();
  try {
    const { run } = recordingRunner();
    const { io } = captureIo();
    assert.equal(await main([project.dir, "--bogus"], io, run), 2);
    assert.deepEqual(readdirSync(project.dir), []);
  } finally {
    project.cleanup();
  }
});

test("each engine failure stage keeps its own error shape and exits 1", async () => {
  const project = tempDirectory();
  const failures: readonly EngineResult[] = [
    { ok: false, stage: "engine", error: { code: "INVALID_OPTIONS", field: "concurrency", detail: "must be >= 1" } },
    {
      ok: false,
      stage: "parse",
      errors: [{ reason: "no-java-files", message: "no .java files were found" }],
    },
    {
      ok: false,
      stage: "group",
      error: { code: "EMPTY_GRAPH" },
      graphPath: "/project/.repohive/graph.json",
    },
  ];

  try {
    for (const failure of failures) {
      assert.ok(!failure.ok);
      const { io, out, errs } = captureIo();
      assert.equal(await main([project.dir, "--json"], io, recordingRunner(failure).run), 1);
      assert.equal(errs.length, 0);

      const document = soleJsonDocument(out);
      assert.equal(document["ok"], false);
      assert.equal(document["command"], "index");
      assert.equal(document["stage"], failure.stage);
      assert.equal(typeof document["message"], "string");

      if (failure.stage === "parse") {
        const errors = document["errors"] as Record<string, unknown>[];
        assert.equal(errors[0]?.["reason"], "no-java-files");
      } else if (failure.stage === "group") {
        assert.equal((document["error"] as Record<string, unknown>)["code"], "EMPTY_GRAPH");
        assert.equal(document["graphPath"], "/project/.repohive/graph.json");
      } else {
        assert.equal((document["error"] as Record<string, unknown>)["code"], "INVALID_OPTIONS");
      }

      // The same failure without --json is prose on stderr and nothing on stdout.
      const prose = captureIo();
      assert.equal(await main([project.dir], prose.io, recordingRunner(failure).run), 1);
      assert.equal(prose.out.length, 0);
      assert.ok(prose.errs.length > 0);
    }
  } finally {
    project.cleanup();
  }
});

test("the page goes under the output root, named after the project directory", async () => {
  const project = tempDirectory();
  try {
    const { write, seen } = recordingWriter();
    // `x/.` is the directory `x`, not a directory called ".".
    assert.equal(await main([`${project.dir}/.`], captureIo().io, recordingRunner().run, write), 0);
    assert.deepEqual(seen, [
      {
        repositoryName: basename(project.dir),
        viewDirectory: join(success.outputDirectory, "view"),
      },
    ]);
  } finally {
    project.cleanup();
  }
});

test("a failed run writes no page", async () => {
  const project = tempDirectory();
  try {
    const { write, seen } = recordingWriter();
    const failure: EngineResult = { ok: false, stage: "group", error: { code: "EMPTY_GRAPH" } };
    assert.equal(await main([project.dir], captureIo().io, recordingRunner(failure).run, write), 1);
    assert.equal(seen.length, 0);
  } finally {
    project.cleanup();
  }
});

test("a page that cannot be written is stage view, exit 1, and says the index stands", async () => {
  const project = tempDirectory();
  const failing: ViewWriter = () => ({
    ok: false,
    message: "could not write the page: denied",
    error: { code: "VIEW_UNWRITABLE", path: "/project/.repohive/view/index.html", detail: "denied" },
  });
  try {
    const { io, out, errs } = captureIo();
    assert.equal(await main([project.dir, "--json"], io, recordingRunner().run, failing), 1);
    assert.equal(errs.length, 0);
    const document = soleJsonDocument(out);
    assert.equal(document["schemaVersion"], 1);
    assert.equal(document["command"], "index");
    assert.equal(document["ok"], false);
    assert.equal(document["stage"], "view");
    assert.equal((document["error"] as Record<string, unknown>)["code"], "VIEW_UNWRITABLE");
    assert.ok(String(document["message"]).includes(success.indexDirectory), String(document["message"]));

    const prose = captureIo();
    assert.equal(await main([project.dir], prose.io, recordingRunner().run, failing), 1);
    assert.equal(prose.out.length, 0, "a failure is not printed as a result");
    assert.ok(prose.errs.join("\n").includes("denied"));
  } finally {
    project.cleanup();
  }
});
