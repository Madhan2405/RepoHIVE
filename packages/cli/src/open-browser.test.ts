/**
 * The platform openers. Only the command lines are checked for them; the
 * running of one is tested with Node as the stand-in program.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { openerCommand, runOpener } from "./open-browser.js";

const node = (script: string) => ({ command: process.execPath, args: ["-e", script] });

test("each platform gets its own opener", () => {
  assert.deepEqual(openerCommand("linux", "/p/view/index.html"), {
    command: "xdg-open",
    args: ["/p/view/index.html"],
  });
  assert.deepEqual(openerCommand("darwin", "/p/view/index.html"), {
    command: "open",
    args: ["/p/view/index.html"],
  });
});

test("the Windows command line quotes the path and takes cmd from ComSpec", () => {
  const path = "C:\\a & b\\view\\index.html";
  assert.deepEqual(openerCommand("win32", path, "C:\\Windows\\system32\\cmd.exe"), {
    command: "C:\\Windows\\system32\\cmd.exe",
    args: ["/d", "/s", "/c", `"start "" "${path}""`],
    verbatim: true,
  });
});

test("an opener that exits cleanly has opened the file", async () => {
  await runOpener(node("process.exit(0)"));
});

test("an opener that exits otherwise, or is not there, rejects with one line", async () => {
  await assert.rejects(runOpener(node("process.exit(3)")), /exited with 3$/);
  await assert.rejects(
    runOpener({ command: "repohive-no-such-opener", args: [] }),
    /^Error: repohive-no-such-opener was not found$/,
  );
});

test("an opener still running after the grace period is taken as opened", async () => {
  // Ends by itself soon after, so the test leaves no process behind.
  await runOpener(node("setTimeout(() => process.exit(1), 1500)"), 100);
});
