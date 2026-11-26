/**
 * The progress line: what it says, and that it appears only on a terminal and
 * never under --json.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { EngineOptions, EngineResult } from "@repohive/engine";
import type { ParseOptions } from "@repohive/parser";
import { main as index } from "./index-command.js";
import { terminalStatus, type CliIo } from "./io.js";
import { main as parse } from "./parse.js";
import { fileCountStatus } from "./progress.js";

/** An io that records every write in order, with a status line when `terminal`. */
function recordingIo(terminal: boolean): { io: CliIo; writes: string[] } {
  const writes: string[] = [];
  return {
    io: {
      log: (message) => writes.push(`out ${message}`),
      error: (message) => writes.push(`err ${message}`),
      ...(terminal ? { status: (line: string) => writes.push(`status ${line}`) } : {}),
    },
    writes,
  };
}

async function inTemporaryProject(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "repohive-progress-"));
  try {
    await run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const failed: EngineResult = { ok: false, stage: "parse", errors: [] };

test("a stream that is not a terminal gets no status writer", () => {
  assert.equal(terminalStatus({ write: () => true }), undefined);
  assert.equal(terminalStatus({ isTTY: false, write: () => true }), undefined);
});

test("the status line overwrites itself, never wraps, and erases", () => {
  const written: string[] = [];
  const status = terminalStatus({ isTTY: true, columns: 12, write: (text) => written.push(text) })!;

  status("a long enough line");
  status("short");
  status("");

  assert.deepEqual(written, ["\ra long enou", "\rshort      ", "\r     \r"]);
});

test("file counts are rewritten once per whole percent and end at the total", () => {
  const lines: string[] = [];
  const report = fileCountStatus((line) => lines.push(line), "parse: parsing");

  for (let completed = 0; completed <= 1000; completed++) {
    report(completed, 1000);
  }

  assert.equal(lines.length, 101);
  assert.equal(lines[0], "parse: parsing 0/1000 files");
  assert.equal(lines.at(-1), "parse: parsing 1000/1000 files");
});

test("index shows stage and file counts, and erases the line before its report", async () => {
  await inTemporaryProject(async (directory) => {
    const { io, writes } = recordingIo(true);
    const run = async (options: EngineOptions): Promise<EngineResult> => {
      options.onProgress?.({ stage: "parse", kind: "start" });
      options.onProgress?.({ stage: "parse", kind: "progress", completed: 1, total: 2 });
      options.onProgress?.({ stage: "parse", kind: "complete" });
      options.onProgress?.({ stage: "group", kind: "start" });
      options.onProgress?.({ stage: "group", kind: "progress", substage: "assess" });
      return failed;
    };

    assert.equal(await index([directory], io, run), 1);
    assert.deepEqual(writes.slice(0, 3), [
      "status index: parsing 1/2 files",
      "status index: grouping",
      "status ",
    ]);
    assert.ok(writes.slice(3).every((write) => write.startsWith("err ")), writes.join("\n"));
  });
});

test("parse shows file counts on a terminal and erases them", async () => {
  await inTemporaryProject(async (directory) => {
    const { io, writes } = recordingIo(true);
    const code = await parse([directory], io, async (options) => {
      options.onProgress?.(2, 2);
      return { ok: false, errors: [] };
    });

    assert.equal(code, 1);
    assert.deepEqual(writes.slice(0, 2), ["status parse: parsing 2/2 files", "status "]);
  });
});

test("no progress is asked for under --json or without a terminal", async () => {
  await inTemporaryProject(async (directory) => {
    for (const [terminal, extra] of [
      [true, ["--json"]],
      [false, []],
    ] as const) {
      const seen: (EngineOptions | ParseOptions)[] = [];
      const { io, writes } = recordingIo(terminal);

      await index([directory, ...extra], io, async (options) => {
        seen.push(options);
        return failed;
      });
      await parse([directory, ...extra], io, async (options) => {
        seen.push(options);
        return { ok: false, errors: [] };
      });

      assert.equal(seen.length, 2);
      assert.ok(seen.every((options) => !("onProgress" in options)));
      assert.ok(!writes.some((write) => write.startsWith("status")), writes.join("\n"));
    }
  });
});
