/**
 * The CLI's two output streams, as an injectable pair.
 *
 * Every command takes a {@link CliIo} so `main(argv, io)` is testable without
 * spawning a process. The stream contract, documented in the package README and
 * binding on every command:
 *
 * - `log` is **stdout**: the primary result. Human prose when `--json` is
 *   absent, exactly one JSON document when it is present.
 * - `error` is **stderr**: diagnostics and human error prose. Never any part of
 *   the primary result, so `repohive ... --json | jq` is always well formed.
 *
 * With `--json` a command writes its document to stdout and nothing to stderr,
 * on success and on failure alike: the failure document IS the result.
 *
 * `status` is the one transient line a long run may keep on stderr. It exists
 * only when stderr is a terminal, so a pipe or a log file never receives it.
 */

export interface CliIo {
  /** Write one line to stdout. */
  log(message: string): void;
  /** Write one line to stderr. */
  error(message: string): void;
  /**
   * Rewrite the transient status line on stderr; an empty string erases it.
   * Absent when stderr is not a terminal.
   */
  status?(line: string): void;
}

/** What the status line needs of a stream. `process.stderr` has this shape. */
export interface TerminalStream {
  isTTY?: boolean;
  columns?: number;
  write(text: string): unknown;
}

/**
 * The status writer for a stream, or nothing when it is not a terminal. It
 * overwrites with a carriage return and spaces, which every terminal honours,
 * and never lets the line wrap.
 */
export function terminalStatus(stream: TerminalStream): ((line: string) => void) | undefined {
  if (stream.isTTY !== true) {
    return undefined;
  }
  let width = 0;
  return (line) => {
    const text = line.slice(0, Math.max(0, (stream.columns || 80) - 1));
    // Padded to cover what was there. Erasing also returns to the first column.
    stream.write(`\r${text.padEnd(width)}${text === "" ? "\r" : ""}`);
    width = text.length;
  };
}

const status = terminalStatus(process.stderr);

/** The real streams. Default for every `main`, replaced in tests. */
export const consoleIo: CliIo = {
  // eslint-disable-next-line no-console
  log: (message) => console.log(message),
  // eslint-disable-next-line no-console
  error: (message) => console.error(message),
  ...(status !== undefined ? { status } : {}),
};
