/**
 * The view command over a real index of the sample, with the opener injected:
 * nothing here starts a browser.
 */

import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { main as index } from "./index-command.js";
import { findIndexDirectory, main, parseViewArgs, type ViewDeps } from "./view-command.js";

const sampleSources = fileURLToPath(new URL("../../../fixtures/sample-java-project/src", import.meta.url));

function captureIo(): { io: { log(m: string): void; error(m: string): void }; out: string[]; errs: string[] } {
  const out: string[] = [];
  const errs: string[] = [];
  return { io: { log: (m) => out.push(m), error: (m) => errs.push(m) }, out, errs };
}

function soleJsonDocument(out: readonly string[]): Record<string, unknown> {
  assert.equal(out.length, 1, `expected one stdout document, got ${out.length}`);
  return JSON.parse(out[0]!) as Record<string, unknown>;
}

/** An opener that records what it was asked to open, and can be made to fail. */
function recordingOpener(failure?: string): { deps: ViewDeps; opened: string[] } {
  const opened: string[] = [];
  return {
    deps: {
      open: async (path) => {
        opened.push(path);
        if (failure !== undefined) {
          throw new Error(failure);
        }
      },
    },
    opened,
  };
}

/** One indexed copy of the sample, shared read-only by the tests below. */
let root: string;
let indexed: string;
let indexPage: Buffer;

before(async () => {
  root = mkdtempSync(join(tmpdir(), "repohive-view-"));
  indexed = join(root, "shop");
  cpSync(sampleSources, join(indexed, "src"), { recursive: true });
  const { io, errs } = captureIo();
  assert.equal(await index([indexed], io), 0, errs.join("\n"));
  indexPage = readFileSync(join(indexed, ".repohive", "view", "index.html"));
});

after(() => rmSync(root, { recursive: true, force: true }));

/** A private copy of the indexed project's output, for tests that change it. */
function copyOfOutput(name: string): string {
  const project = join(mkdtempSync(join(root, "copy-")), name);
  cpSync(join(indexed, ".repohive"), join(project, ".repohive"), { recursive: true });
  rmSync(join(project, ".repohive", "view"), { recursive: true });
  return project;
}

test("view writes the bytes index wrote, then opens that file", async () => {
  const project = copyOfOutput("shop");
  const viewPath = join(project, ".repohive", "view", "index.html");
  const indexDirectory = join(project, ".repohive", "index");

  for (const run of ["first", "again"]) {
    const { deps, opened } = recordingOpener();
    const { io, out, errs } = captureIo();
    assert.equal(await main([project, "--json"], io, deps), 0, run);
    assert.equal(errs.length, 0);
    assert.deepEqual(soleJsonDocument(out), {
      schemaVersion: 1,
      command: "view",
      ok: true,
      result: { viewPath, indexDirectory, opened: true },
    });
    assert.deepEqual(opened, [viewPath]);
    assert.deepEqual(readFileSync(viewPath), indexPage, run);
    assert.deepEqual(readdirSync(join(project, ".repohive", "view")), ["index.html"]);
  }
});

test("--no-open writes the page and starts nothing", async () => {
  const project = copyOfOutput("shop");
  const { deps, opened } = recordingOpener();
  const { io, out, errs } = captureIo();

  assert.equal(await main([project, "--no-open"], io, deps), 0, errs.join("\n"));
  assert.deepEqual(opened, []);
  assert.equal(errs.length, 0);
  const text = out.join("\n");
  assert.ok(text.includes(join(project, ".repohive", "view", "index.html")), text);
  assert.match(text, /opened +: no/);
});

test("an opener that fails is not a failed command", async () => {
  const project = copyOfOutput("shop");
  const viewPath = join(project, ".repohive", "view", "index.html");
  const { deps } = recordingOpener("xdg-open was\nnot found");

  const json = captureIo();
  assert.equal(await main([project, "--json"], json.io, deps), 0);
  assert.equal(json.errs.length, 0);
  const result = soleJsonDocument(json.out)["result"] as Record<string, unknown>;
  assert.equal(result["opened"], false);
  assert.equal(result["openError"], "xdg-open was not found");
  assert.ok(existsSync(viewPath));

  const prose = captureIo();
  assert.equal(await main([project], prose.io, deps), 0);
  assert.equal(prose.errs.length, 1);
  assert.ok(prose.errs[0]!.includes("xdg-open was not found"), prose.errs[0]);
  assert.ok(prose.errs[0]!.includes(viewPath), prose.errs[0]);
  assert.ok(!prose.errs[0]!.includes("\n"), "one line");
});

test("the index is found under .repohive, under index/, or in the directory itself", async () => {
  const project = copyOfOutput("shop");
  const outputRoot = join(project, ".repohive");
  const indexDirectory = join(outputRoot, "index");

  assert.equal(findIndexDirectory(project), indexDirectory);
  assert.equal(findIndexDirectory(outputRoot), indexDirectory);
  assert.equal(findIndexDirectory(indexDirectory), indexDirectory);

  // All three name the same page, with the same bytes, however they are spelled.
  assert.equal(findIndexDirectory(`${indexDirectory}/.`), indexDirectory);
  for (const argument of [project, outputRoot, indexDirectory, `${indexDirectory}/.`, `${indexDirectory}/`]) {
    const { io, out } = captureIo();
    assert.equal(await main([argument, "--no-open", "--json"], io, recordingOpener().deps), 0, argument);
    const result = soleJsonDocument(out)["result"] as Record<string, unknown>;
    assert.equal(result["viewPath"], join(outputRoot, "view", "index.html"), argument);
    assert.deepEqual(readFileSync(String(result["viewPath"])), indexPage, argument);
  }
});

test("--out receives index.html, and an --out layout is named after its directory", async () => {
  const project = copyOfOutput("shop");
  const redirected = join(project, "page");
  const first = captureIo();
  assert.equal(
    await main([project, "--out", redirected, "--no-open"], first.io, recordingOpener().deps),
    0,
    first.errs.join("\n"),
  );
  assert.deepEqual(readdirSync(redirected), ["index.html"]);
  assert.ok(!existsSync(join(project, ".repohive", "view")), "nothing at the default place");

  // `index --out <dir>` leaves index/ and view/ side by side, with no .repohive.
  const flat = join(mkdtempSync(join(root, "flat-")), "run-1");
  cpSync(join(indexed, ".repohive", "index"), join(flat, "index"), { recursive: true });
  const second = captureIo();
  assert.equal(await main([flat, "--no-open"], second.io, recordingOpener().deps), 0);
  assert.ok(readFileSync(join(flat, "view", "index.html")).includes('"repository":{"name":"run-1"}'));
});

test("the directory defaults to the current one", () => {
  const parsed = parseViewArgs([]);
  assert.ok(parsed.ok && "value" in parsed);
  assert.deepEqual(parsed.value, { directory: ".", open: true, json: false });
});

test("a directory with no index is stage view, exit 1, and says what to run", async () => {
  const empty = mkdtempSync(join(root, "empty-"));
  const file = join(empty, "a-file");
  writeFileSync(file, "");
  mkdirSync(join(empty, "index"));

  for (const argument of [empty, file]) {
    const { deps, opened } = recordingOpener();
    const json = captureIo();
    assert.equal(await main([argument, "--json"], json.io, deps), 1);
    assert.equal(json.errs.length, 0);
    const document = soleJsonDocument(json.out);
    assert.equal(document["command"], "view");
    assert.equal(document["ok"], false);
    assert.equal(document["stage"], "view");
    assert.deepEqual(document["error"], { code: "NO_INDEX", path: argument });
    assert.match(String(document["message"]), /repohive index <dir>/);
    assert.deepEqual(opened, []);

    const prose = captureIo();
    assert.equal(await main([argument], prose.io, deps), 1);
    assert.equal(prose.out.length, 0);
    assert.match(prose.errs.join("\n"), /repohive index <dir>/);
  }
  assert.deepEqual(readdirSync(empty).sort(), ["a-file", "index"], "nothing was created");
});

test("an index that cannot be read carries the core's own error", async () => {
  const project = copyOfOutput("shop");
  rmSync(join(project, ".repohive", "index", "edges.json"));
  const { deps, opened } = recordingOpener();
  const { io, out } = captureIo();

  assert.equal(await main([project, "--json"], io, deps), 1);
  const document = soleJsonDocument(out);
  assert.equal(document["stage"], "view");
  assert.deepEqual(document["error"], { code: "MISSING_FILES", files: ["edges.json"] });
  assert.deepEqual(opened, []);
  assert.ok(!existsSync(join(project, ".repohive", "view")));
});

test("a missing template is a failure document, not a crash", async () => {
  const project = copyOfOutput("shop");
  const { deps, opened } = recordingOpener();
  const { io, out } = captureIo();
  const templateUrl = pathToFileURL(join(root, "no-template.html"));

  assert.equal(await main([project, "--json"], io, { ...deps, templateUrl }), 1);
  const document = soleJsonDocument(out);
  assert.equal(document["stage"], "view");
  assert.equal((document["error"] as Record<string, unknown>)["code"], "VIEWER_TEMPLATE_UNUSABLE");
  assert.match(String(document["message"]), /incomplete/);
  assert.deepEqual(opened, []);
});

test("a path that does not exist and a bad command line exit 2 and start nothing", async () => {
  const missing = join(root, "no-such-directory");
  for (const argv of [
    [missing],
    [missing, "--out", join(root, "never")],
    [indexed, "--bogus"],
    [indexed, "--port", "3000"],
    [indexed, "--out"],
    [indexed, "--out", ""],
    [indexed, "second"],
    [""],
  ]) {
    const { deps, opened } = recordingOpener();
    const { io, out } = captureIo();
    assert.equal(await main([...argv, "--json"], io, deps), 2, argv.join(" "));
    assert.equal(soleJsonDocument(out)["stage"], "usage");
    assert.deepEqual(opened, []);
  }
  assert.ok(!existsSync(missing));
  assert.ok(!existsSync(join(root, "never")));
});
