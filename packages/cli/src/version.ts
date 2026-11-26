/**
 * This package's version, read from its own manifest.
 *
 * Read rather than compiled in so the number cannot drift from the manifest
 * npm publishes. The compiled module sits one level under the package root, and
 * a published tarball always carries `package.json` beside `dist/`, so the same
 * relative path works installed and in the repository.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function readVersion(): string {
  try {
    const manifestPath = resolve(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (typeof parsed === "object" && parsed !== null && "version" in parsed) {
      const version = (parsed as { version: unknown }).version;
      if (typeof version === "string") {
        return version;
      }
    }
  } catch {
    // Fall through: an unreadable manifest must not stop the binary running.
  }
  return "0.0.0";
}
