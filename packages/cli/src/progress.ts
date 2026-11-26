/**
 * The text of the progress line: a stage and file counts, nothing else.
 */

/**
 * A per-file progress callback that rewrites the status line. The parser reports
 * every file; the line is rewritten only when the whole percentage moves, which
 * bounds a large repository to about a hundred writes without reading a clock.
 */
export function fileCountStatus(
  status: (line: string) => void,
  label: string,
): (completed: number, total: number) => void {
  let shown = -1;
  return (completed, total) => {
    const percent = total > 0 ? Math.floor((completed * 100) / total) : 100;
    if (percent === shown) {
      return;
    }
    shown = percent;
    status(`${label} ${completed}/${total} files`);
  };
}
