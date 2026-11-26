import assert from "node:assert/strict";
import { test } from "node:test";
import { serializeViewerData, type ViewerData } from "./viewer-data.js";

const HOSTILE = "</script><script>alert(1)</script> & <!-- \u2028 and \u2029 $& $'";

function dataNamed(name: string): ViewerData {
  return {
    repository: { name },
    zoomMap: {
      root_id: "r_1",
      project_name: name,
      total_files: 0,
      max_depth: 0,
      truncated: false,
      nodes: [],
      relations: [],
    },
    meta: { cliVersion: "0.0.0", indexFormatVersion: 1 },
  };
}

test("no repository string can close the script element or break a line", () => {
  const text = serializeViewerData(dataNamed(HOSTILE));

  assert.doesNotMatch(text, /[<>&\u2028\u2029]/);
  assert.ok(text.includes("\\u003c/script\\u003e\\u003cscript\\u003ealert(1)"));
  assert.ok(text.includes("\\u2028") && text.includes("\\u2029"));
});

test("the escaped text parses back to the same values", () => {
  const data = dataNamed(HOSTILE);

  assert.deepEqual(JSON.parse(serializeViewerData(data)), data);
});
