/**
 * The budgets of the built page, checked on the file the package would ship. The test script builds it first.
 */

import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { VIEWER_DATA_PLACEHOLDER, VIEWER_TEMPLATE_URL } from "./viewer-template.js";

const MAX_BYTES = 700_000;

/** What would make a browser ask another origin for something. A URL in a string or a comment does not. */
const REMOTE_LOADS: readonly RegExp[] = [
  /\b(?:src|srcset|poster)\s*=\s*["']?(?:https?:)?\/\//i,
  /<link\b[^>]*\bhref\s*=\s*["']?(?:https?:)?\/\//i,
  /url\(\s*["']?(?:https?:)?\/\//i,
  /@import\s*["'](?:https?:)?\/\//i,
  /\b(?:fetch|import|importScripts|sendBeacon|WebSocket|EventSource)\s*\(\s*["'`](?:(?:https?|wss?):)?\/\//i,
];

function template(): string {
  return readFileSync(VIEWER_TEMPLATE_URL, "utf8");
}

test("the template is at most 700 KB", () => {
  const { size } = statSync(VIEWER_TEMPLATE_URL);

  assert.ok(size <= MAX_BYTES, `template.html is ${size} bytes`);
});

test("the template carries the Map without Three.js", () => {
  const html = template();

  assert.doesNotMatch(html, /WebGLRenderer/);
  assert.doesNotMatch(html, /three\.module/);
  assert.match(html, /Map of the repository/);
});

test("the template loads nothing: no external file and no remote origin", () => {
  const html = template();

  assert.doesNotMatch(html, /<script\b[^>]*\ssrc=/i);
  for (const link of html.match(/<link\b[^>]*>/gi) ?? []) assert.match(link, /href="data:/);
  for (const pattern of REMOTE_LOADS) assert.doesNotMatch(html, pattern);
});

test("the remote-load patterns catch loads and let links through", () => {
  const loads = [
    '<img src="https://example.test/a.png">',
    "<link rel=stylesheet href=//example.test/a.css>",
    "a{background:url(https://example.test/a.png)}",
    '@import "https://example.test/a.css";',
    'fetch("https://example.test/")',
    "new WebSocket(`wss://example.test/`)",
  ];
  const harmless = ['<a href="https://example.test/">', "/* see https://example.test/ */", '"http://www.w3.org/2000/svg"'];

  for (const text of loads) assert.ok(REMOTE_LOADS.some((pattern) => pattern.test(text)), text);
  for (const text of harmless) assert.ok(!REMOTE_LOADS.some((pattern) => pattern.test(text)), text);
});

test("the template has exactly one empty data element", () => {
  assert.equal(template().split(VIEWER_DATA_PLACEHOLDER).length - 1, 1);
});

test("the template names no directory of the machine that built it", () => {
  const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url)).replace(/[\\/]$/, "");

  assert.ok(!template().includes(repositoryRoot));
});

test("the template keeps the licence notice of the code bundled into it", () => {
  const require = createRequire(import.meta.url);
  const page = template().replace(/\s+/g, " ");

  for (const name of ["react", "react-dom", "scheduler"]) {
    const licence = readFileSync(join(dirname(require.resolve(`${name}/package.json`)), "LICENSE"), "utf8");
    assert.ok(page.includes(licence.replace(/\s+/g, " ").trim()), name);
  }
});
