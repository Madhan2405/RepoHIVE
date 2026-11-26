/**
 * Open a local file with whatever the desktop opens it with: `xdg-open`,
 * `open` on macOS, `start` on Windows.
 */

import { spawn, type SpawnOptions } from "node:child_process";

/** Open the file at an absolute path. Rejects, with a one-line reason, when it could not. */
export type Opener = (path: string) => Promise<void>;

export interface OpenerCommand {
  command: string;
  args: readonly string[];
  /** Windows only: the arguments are already quoted and go through untouched. */
  verbatim?: boolean;
}

/**
 * How long an opener is watched. Some `xdg-open` set-ups run the browser in the
 * foreground and return only when it closes, so one still running after this
 * has opened the file.
 */
const GRACE_MS = 2000;

/**
 * The platform's opener for an absolute path.
 *
 * On Windows `start` is built into `cmd`, which reads `&`, `^` and the like in
 * an unquoted argument as syntax, so the command line is quoted here. `""` is
 * the window title `start` would otherwise take from the first quoted argument.
 * The interpreter comes from `ComSpec`: a bare name would be looked up in the
 * working directory first, and that may be a project someone else wrote.
 */
export function openerCommand(
  platform: NodeJS.Platform,
  path: string,
  comSpec: string | undefined = process.env["ComSpec"],
): OpenerCommand {
  if (platform === "darwin") {
    return { command: "open", args: [path] };
  }
  if (platform === "win32") {
    return {
      command: comSpec ?? "cmd.exe",
      args: ["/d", "/s", "/c", `"start "" "${path}""`],
      verbatim: true,
    };
  }
  return { command: "xdg-open", args: [path] };
}

/**
 * Run an opener without taking over its streams: nothing it or the browser
 * prints can reach this process's stdout.
 */
export function runOpener(opener: OpenerCommand, graceMs: number = GRACE_MS): Promise<void> {
  return new Promise((resolve, reject) => {
    const options: SpawnOptions = {
      stdio: "ignore",
      // Its own process group, so closing the terminal leaves the browser open.
      // On Windows this would instead open a console window.
      detached: process.platform !== "win32",
      windowsHide: true,
      windowsVerbatimArguments: opener.verbatim === true,
    };
    const child = spawn(opener.command, opener.args, options);
    const timer = setTimeout(() => {
      child.unref();
      resolve();
    }, graceMs);
    child.once("error", (cause: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(
        new Error(
          cause.code === "ENOENT"
            ? `${opener.command} was not found`
            : `${opener.command} could not be run (${cause.code ?? cause.message})`,
        ),
      );
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`${opener.command} exited with ${code ?? signal}`));
    });
  });
}

export const openInBrowser: Opener = (path) => runOpener(openerCommand(process.platform, path));
