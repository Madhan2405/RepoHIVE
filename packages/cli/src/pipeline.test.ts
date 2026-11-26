/**
 * End to end over the tracked sample project: the real parser, core and engine
 * behind the commands, with the artifacts compared against their recorded
 * digests. The sample is copied to a temporary directory, so nothing is written
 * into the repository.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseIndex } from "@repohive/core";
import { adaptIndexToZoomMap } from "@repohive/views";
import { main, readVersion } from "./main.js";
import type { ViewerData } from "./viewer-data.js";

const sampleDirectory = fileURLToPath(
  new URL("../../../fixtures/sample-java-project", import.meta.url),
);

/** SHA-256 of each artifact the sample produces under the default configuration. */
const SAMPLE_GRAPH = "a603b667abf1d7c903280a5ea661cae7087ecc90b9bafcfa9fbae25e7a6cccbc";
const SAMPLE_INDEX: Record<string, string> = {
  "edges.json": "7e0899bd00252c8e7b89f339f824b85fab73443371eca5fa4c8169e476ecb828",
  "hierarchy.json": "715c7832a23820657572f18fbea97a3fe28236500603adfe331396eb512b321b",
  "metadata.json": "42fcfe9b54aa27bf0b5f902f7ab4b4c6b204dd33c16a62ac98b70857490737b6",
  "nodes.json": "32cf2896f248b116778c95580e224d93ae9f472390e0a8dba0be0994a96922ff",
  "repository.json": "568fe17390b60ea67309c68aa5e252a90a183a9a8ae5712c57a7c46f0ae37351",
};

function captureIo(): { io: { log(m: string): void; error(m: string): void }; out: string[]; errs: string[] } {
  const out: string[] = [];
  const errs: string[] = [];
  return { io: { log: (m) => out.push(m), error: (m) => errs.push(m) }, out, errs };
}

/** A temporary directory holding a copy of the sample's sources. */
function sampleCopy(): { dir: string; project: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), "repohive-sample-"));
  const project = join(dir, "project");
  cpSync(sampleDirectory, project, {
    recursive: true,
    // Leave behind anything an earlier run generated beside the sources.
    filter: (source) =>
      !["graph.json", "index", ".repohive"].includes(
        relative(sampleDirectory, source).split(sep)[0]!,
      ),
  });
  return { dir, project, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Relative path to digest, for every file under `dir`. */
function digests(dir: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      const path = join(entry.parentPath, entry.name);
      result[relative(dir, path).split(sep).join("/")] = sha256(path);
    }
  }
  return result;
}

const expected: Record<string, string> = {
  "graph.json": SAMPLE_GRAPH,
  ...Object.fromEntries(
    Object.entries(SAMPLE_INDEX).map(([name, digest]) => [`index/${name}`, digest]),
  ),
};

/** The page's digest is compared between runs; the rest against the recorded values. */
const VIEW_PAGE = "view/index.html";

test("index writes the graph, the five files and the page, identically on every run", async () => {
  const sample = sampleCopy();
  try {
    const runs: Record<string, string>[] = [];
    for (const name of ["first", "second"]) {
      const output = join(sample.dir, name);
      const { io, out, errs } = captureIo();
      assert.equal(await main(["index", sample.project, "--out", output, "--json"], io), 0, out[0]);
      assert.equal(errs.length, 0);
      const result = (JSON.parse(out[0]!) as { result: Record<string, unknown> }).result;
      assert.equal(result["graphPath"], join(output, "graph.json"));
      assert.ok(existsSync(join(output, "graph.json")), "graph.json is part of the layout");
      assert.equal(result["parseSkipped"], false);
      assert.equal(result["indexFormatVersion"], 1);
      assert.equal(result["viewPath"], join(output, "view", "index.html"));
      assert.ok(existsSync(join(output, "view", "index.html")));
      assert.ok(!("skippedFiles" in result));
      runs.push(digests(output));
    }
    const { [VIEW_PAGE]: page, ...artifacts } = runs[0]!;
    assert.deepEqual(artifacts, expected);
    assert.ok(page !== undefined, "view/ holds the page and nothing else");
    assert.deepEqual(runs[1], runs[0]);
  } finally {
    sample.cleanup();
  }
});

test("the page holds the sample's map and no path of this machine", async () => {
  const sample = sampleCopy();
  try {
    const { io, out } = captureIo();
    assert.equal(await main(["index", sample.project], io), 0, out.join("\n"));
    const html = readFileSync(join(sample.project, ".repohive", VIEW_PAGE), "utf8");

    const element = /<script id="repohive-data" type="application\/json">(.*?)<\/script>/s.exec(html);
    const data = JSON.parse(element![1]!) as ViewerData;
    assert.deepEqual(data.repository, { name: "project" });
    assert.deepEqual(data.meta, { cliVersion: readVersion(), indexFormatVersion: 1 });
    const index = parseIndex(join(sample.project, ".repohive", "index"));
    assert.ok(index.ok);
    assert.deepEqual(
      data.zoomMap,
      adaptIndexToZoomMap(index.value.hierarchy, index.value.metadata, "project"),
      "the in-memory page says what the written index says",
    );
    for (const path of [sample.dir, realpathSync(sample.dir), sampleDirectory]) {
      assert.ok(!html.includes(path), `the page names ${path}`);
    }
  } finally {
    sample.cleanup();
  }
});

test("a page that cannot be written leaves the index in place", async () => {
  const sample = sampleCopy();
  try {
    const output = join(sample.dir, "out");
    mkdirSync(output);
    // A file where the view directory belongs.
    writeFileSync(join(output, "view"), "in the way");
    const { io, out, errs } = captureIo();
    assert.equal(await main(["index", sample.project, "--out", output, "--json"], io), 1);
    assert.equal(errs.length, 0);
    const failure = JSON.parse(out[0]!) as { stage: string; error: { code: string } };
    assert.equal(failure.stage, "view");
    assert.equal(failure.error.code, "VIEW_UNWRITABLE");

    const { view: inTheWay, ...artifacts } = digests(output);
    assert.ok(inTheWay !== undefined);
    assert.deepEqual(artifacts, expected);
  } finally {
    sample.cleanup();
  }
});

test("group over an existing graph writes no view/", async () => {
  const sample = sampleCopy();
  try {
    const { io, errs } = captureIo();
    const output = join(sample.dir, "out");
    assert.equal(await main(["parse", sample.project, "--out", output], io), 0, errs.join("\n"));
    assert.equal(await main(["group", join(output, "graph.json")], io), 0, errs.join("\n"));
    assert.deepEqual(digests(output), expected);
    assert.ok(!existsSync(join(output, "view")));
  } finally {
    sample.cleanup();
  }
});

test("parse then group on a directory composes to the same bytes", async () => {
  const sample = sampleCopy();
  try {
    const { io, errs } = captureIo();
    assert.equal(await main(["parse", sample.project], io), 0, errs.join("\n"));
    assert.equal(await main(["group", sample.project], io), 0, errs.join("\n"));
    assert.deepEqual(digests(join(sample.project, ".repohive")), expected);
  } finally {
    sample.cleanup();
  }
});
