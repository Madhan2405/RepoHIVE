/**
 * scripts/smoke.mjs against the built server: it must reach all six tools on a
 * good index, and must exit non-zero when a call fails.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { FIXTURE_INDEX_DIR } from "./make-fixture.js";

const SMOKE = fileURLToPath(new URL("../scripts/smoke.mjs", import.meta.url));
const SERVER = fileURLToPath(new URL("./server.js", import.meta.url));

function smoke(indexDir: string): { status: number | null; lines: string[] } {
  const run = spawnSync(process.execPath, [SMOKE, indexDir, process.execPath, SERVER], {
    encoding: "utf8",
    timeout: 60_000,
  });
  return { status: run.status, lines: run.stdout.trimEnd().split("\n") };
}

test("the smoke script calls every tool and reports latency, size and error flag", () => {
  const { status, lines } = smoke(FIXTURE_INDEX_DIR);
  assert.equal(status, 0, lines.join("\n"));
  assert.match(lines[0]!, /^connect {2}latency=[\d.]+ ms$/);
  assert.equal(lines.at(-1), "smoke: ok");

  const calls = lines.slice(1, -1);
  for (const line of calls) {
    assert.match(line, / {2}latency=[\d.]+ ms {2}chars=\d+ {2}isError=false$/);
  }
  assert.deepEqual(
    calls.map((line) => line.slice(0, line.indexOf(" "))),
    [
      "repository_overview",
      "hierarchy_at_level",
      "find_node",
      "node_details",
      "blast_radius",
      "region_decisions",
      "region_decisions",
      "region_decisions",
    ],
  );
});

test("the smoke script exits non-zero when a call fails", () => {
  const { status, lines } = smoke(join(tmpdir(), "repohive-mcp-definitely-absent-71b4"));
  assert.equal(status, 1, lines.join("\n"));
  assert.ok(lines.some((line) => line.startsWith("FAIL repository_overview: index directory not found")));
  assert.equal(lines.at(-1), "smoke: 1 failure(s)");
});
