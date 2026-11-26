import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type { ViewerData } from "./viewer-data.js";
import { renderViewerPage, VIEWER_DATA_PLACEHOLDER } from "./viewer-template.js";

const DATA: ViewerData = {
  repository: { name: "</script> $& $' $` $$" },
  zoomMap: {
    root_id: "r_1",
    project_name: "p",
    total_files: 0,
    max_depth: 0,
    truncated: false,
    nodes: [],
    relations: [],
  },
  meta: { cliVersion: "0.0.0", indexFormatVersion: 1 },
};

/** A template file in a temporary directory, removed when the test ends. */
function withTemplate(content: string, run: (url: URL) => void): void {
  const directory = mkdtempSync(join(tmpdir(), "repohive-template-"));
  try {
    const file = join(directory, "template.html");
    writeFileSync(file, content);
    run(pathToFileURL(file));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("the data goes into the placeholder and nothing else changes", () => {
  withTemplate(`<head></head>${VIEWER_DATA_PLACEHOLDER}<body></body>`, (url) => {
    const page = renderViewerPage(DATA, url);

    assert.ok(page.ok);
    const filled = /^<head><\/head><script id="repohive-data" type="application\/json">(.*)<\/script><body><\/body>$/s;
    const match = filled.exec(page.html);
    assert.ok(match, page.html);
    assert.deepEqual(JSON.parse(match[1] ?? ""), DATA);
  });
});

test("a missing template is reported as an incomplete package, not thrown", () => {
  const page = renderViewerPage(DATA, pathToFileURL(join(tmpdir(), "repohive-no-such-template.html")));

  assert.ok(!page.ok);
  assert.match(page.message, /incomplete/);
  assert.match(page.message, /ENOENT/);
});

test("a template without exactly one data element is reported, not half filled", () => {
  for (const content of ["<html></html>", VIEWER_DATA_PLACEHOLDER.repeat(2)]) {
    withTemplate(content, (url) => {
      const page = renderViewerPage(DATA, url);

      assert.ok(!page.ok);
      assert.match(page.message, /incomplete/);
    });
  }
});
