import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type { ViewIndex } from "@repohive/views";
import { repositoryNameForIndex, repositoryNameOf, writeViewPage } from "./view-page.js";

/** An index of nothing but its repository node. */
const INDEX: ViewIndex = {
  hierarchy: {
    repositoryId: "r",
    nodes: new Map([["r", { id: "r", kind: "repository", level: 0, parentId: null, childIds: [] }]]),
    leafAttributes: new Map(),
    leafEdges: [],
    crossGroupEdges: [],
    depth: 0,
  },
  metadata: { regionDecisions: [] } as unknown as ViewIndex["metadata"],
};

function withDirectory(run: (directory: string) => void): void {
  const directory = mkdtempSync(join(tmpdir(), "repohive-view-page-"));
  try {
    run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("the page is the only file written, and writing it again gives the same bytes", () => {
  withDirectory((directory) => {
    const viewDirectory = join(directory, "out", "view");
    const target = { repositoryName: "shop", viewDirectory };

    const first = writeViewPage(INDEX, target);
    assert.deepEqual(first, { ok: true, viewPath: join(viewDirectory, "index.html") });
    const bytes = readFileSync(join(viewDirectory, "index.html"));
    assert.deepEqual(readdirSync(viewDirectory), ["index.html"]);
    assert.ok(bytes.includes('"repository":{"name":"shop"}'));

    assert.ok(writeViewPage(INDEX, target).ok);
    assert.deepEqual(readFileSync(join(viewDirectory, "index.html")), bytes);
    assert.deepEqual(readdirSync(viewDirectory), ["index.html"]);
  });
});

test("a write that fails is reported and leaves no temporary file", () => {
  withDirectory((directory) => {
    // A directory where the page belongs: the final rename cannot replace it.
    mkdirSync(join(directory, "index.html", "kept"), { recursive: true });

    const result = writeViewPage(INDEX, { repositoryName: "shop", viewDirectory: directory });

    assert.ok(!result.ok);
    assert.equal(result.error.code, "VIEW_UNWRITABLE");
    assert.ok(result.message.includes(join(directory, "index.html")), result.message);
    assert.deepEqual(readdirSync(directory), ["index.html"]);
  });
});

test("a package without its template is reported before anything is created", () => {
  withDirectory((directory) => {
    const result = writeViewPage(INDEX, {
      repositoryName: "shop",
      viewDirectory: join(directory, "view"),
      templateUrl: pathToFileURL(join(directory, "no-template.html")),
    });

    assert.ok(!result.ok);
    assert.equal(result.error.code, "VIEWER_TEMPLATE_UNUSABLE");
    assert.match(result.message, /incomplete/);
    assert.deepEqual(readdirSync(directory), []);
  });
});

test("an index the adapter cannot walk is a failure value, not a throw", () => {
  withDirectory((directory) => {
    writeFileSync(join(directory, "marker"), "");
    const broken = { hierarchy: undefined, metadata: undefined } as unknown as ViewIndex;

    const result = writeViewPage(broken, { repositoryName: "shop", viewDirectory: join(directory, "view") });

    assert.ok(!result.ok);
    assert.equal(result.error.code, "INTERNAL_ERROR");
    assert.deepEqual(readdirSync(directory), ["marker"]);
  });
});

test("the repository is named by a base name, whichever layout holds the index", () => {
  assert.equal(repositoryNameOf("/work/shop"), "shop");
  assert.equal(repositoryNameOf("/work/shop/."), "shop");
  assert.equal(repositoryNameOf("/work/shop/"), "shop");
  assert.equal(repositoryNameOf("/"), "repository");

  assert.equal(repositoryNameForIndex("/work/shop/.repohive/index"), "shop");
  assert.equal(repositoryNameForIndex("/work/out/index"), "out");
  assert.equal(repositoryNameForIndex("/work/sweeps/run-1"), "run-1");
  assert.equal(repositoryNameForIndex("/work/shop/.repohive"), "shop");
});
