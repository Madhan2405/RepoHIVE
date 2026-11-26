/**
 * What the published package would carry, as npm itself lists it. The test script builds `dist/` first.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));

/** The paths `npm pack` would put in the tarball. A dry run writes no tarball. */
function packedFiles(): string[] {
  const cache = mkdtempSync(join(tmpdir(), "repohive-pack-"));
  try {
    // The npm that started the tests passes its own settings down, a workspace selection among them.
    const env: NodeJS.ProcessEnv = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.toLowerCase().startsWith("npm_config_")),
    );
    env["npm_config_cache"] = cache;
    env["npm_config_update_notifier"] = "false";

    const args = ["pack", "--dry-run", "--json", "--ignore-scripts"];
    const npmCli = process.env["npm_execpath"];
    const output = execFileSync(npmCli ? process.execPath : "npm", npmCli ? [npmCli, ...args] : args, {
      cwd: packageRoot,
      env,
      encoding: "utf8",
      // Outside npm, Windows finds `npm.cmd` only through a shell. Every argument here is a fixed word.
      shell: !npmCli && process.platform === "win32",
    });
    const listed = JSON.parse(output) as Record<string, { files: { path: string }[] }>;
    // npm 11 lists an array of packages; later versions may key them by name.
    const [only] = Object.values(listed);
    assert.ok(only, "npm pack listed no package");
    return only.files.map((file) => file.path);
  } finally {
    rmSync(cache, { recursive: true, force: true });
  }
}

test("the package carries its modules, the viewer template, the README and the manifest, and nothing else", () => {
  const modules = readdirSync(join(packageRoot, "src"))
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .map((name) => `dist/${name.slice(0, -".ts".length)}.js`);
  const expected = [...modules, "dist/viewer/template.html", "README.md", "package.json"];

  // npm adds a licence file on its own whenever the package directory has one.
  const actual = packedFiles().filter((path) => path !== "LICENSE");

  assert.ok(modules.includes("dist/cli.js"));
  assert.deepEqual(actual.sort(), expected.sort());
});
