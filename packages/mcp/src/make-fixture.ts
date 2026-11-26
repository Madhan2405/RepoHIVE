/**
 * Test support: build the real index the tests read.
 *
 * Runs the engine (`indexProject`: parse, then group) over the checked-in
 * `fixtures/sample-java-project` and writes `graph.json` and `index/` under
 * `packages/mcp/.fixture/`; both names are git-ignored. It always rebuilds from
 * nothing, so a run cannot pass against an index left behind by an older engine.
 * The pipeline is deterministic, so the fixture is byte-identical wherever it is
 * built. Any failure exits non-zero, which stops the `test` script.
 */

import { rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describeEngineFailure, indexProject } from "@repohive/engine";

/** This package's directory: the module compiles to <package>/dist/make-fixture.js. */
const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const FIXTURE_PROJECT_DIR = resolve(PACKAGE_DIR, "..", "..", "fixtures", "sample-java-project");
export const FIXTURE_OUTPUT_DIR = join(PACKAGE_DIR, ".fixture");
export const FIXTURE_INDEX_DIR = join(FIXTURE_OUTPUT_DIR, "index");

export async function makeFixture(): Promise<number> {
  rmSync(FIXTURE_OUTPUT_DIR, { recursive: true, force: true });
  const built = await indexProject({
    projectDirectory: FIXTURE_PROJECT_DIR,
    outputDirectory: FIXTURE_OUTPUT_DIR,
  });
  if (!built.ok) {
    console.error(`make-fixture: ${describeEngineFailure(built)}`);
    return 1;
  }
  console.error(
    `make-fixture: wrote ${built.value.indexDirectory} ` +
      `(${built.value.groupingOutput.metadata.nodeCount} nodes, ${built.value.regionCount} regions)`,
  );
  return 0;
}

if (process.argv[1]?.endsWith("make-fixture.js")) {
  makeFixture()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((cause: unknown) => {
      console.error(`make-fixture: ${cause instanceof Error ? cause.message : String(cause)}`);
      process.exitCode = 1;
    });
}
