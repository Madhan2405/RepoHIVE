/**
 * The built binary as a process, for the paths that never start the transport:
 * --help, --version, usage errors, and an import of the package.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SERVER = fileURLToPath(new URL("./server.js", import.meta.url));
const VERSION = (
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }
).version;

/** A request a started transport would answer. */
const INITIALIZE = `${JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
})}\n`;

function run(args: string[]): { status: number | null; stdout: string; stderr: string } {
  return spawnSync(process.execPath, [SERVER, ...args], {
    input: INITIALIZE,
    encoding: "utf8",
    timeout: 20_000,
  });
}

test("--help and --version print to stdout and exit 0 without starting the transport", () => {
  const help = run(["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^repohive-mcp - [^]*usage: repohive-mcp[^]*--version/);
  assert.doesNotMatch(help.stdout, /jsonrpc/);
  assert.equal(help.stderr, "");

  const version = run(["--version"]);
  assert.equal(version.status, 0);
  assert.equal(version.stdout, `${VERSION}\n`);
  assert.equal(version.stderr, "");
});

test("an unknown flag exits 2 with the error on stderr and nothing on stdout", () => {
  const outcome = run(["--frobnicate"]);
  assert.equal(outcome.status, 2);
  assert.equal(outcome.stdout, "");
  assert.match(outcome.stderr, /unknown option: --frobnicate/);
  assert.doesNotMatch(outcome.stderr, /index directory \//);
});

test("the binary starts through a bin link", { skip: process.platform === "win32" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "repohive-mcp-bin-"));
  try {
    const link = join(dir, "repohive-mcp");
    symlinkSync(SERVER, link);
    const outcome = spawnSync(process.execPath, [link, "--version"], { encoding: "utf8", timeout: 20_000 });
    assert.equal(outcome.status, 0);
    assert.equal(outcome.stdout, `${VERSION}\n`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("importing the package from a script named server.js starts nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "repohive-mcp-import-"));
  try {
    const script = join(dir, "server.js");
    const entry = new URL("./index.js", import.meta.url).href;
    writeFileSync(script, `import(${JSON.stringify(entry)}).then(() => process.stderr.write("imported"));`);
    const outcome = spawnSync(process.execPath, [script], {
      input: INITIALIZE,
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.equal(outcome.status, 0);
    assert.equal(outcome.stdout, "");
    assert.equal(outcome.stderr, "imported");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
