/**
 * The data the CLI puts into the viewer page, and how it is written there.
 *
 * Imported by the CLI and by the viewer's own sources, so it stays free of Node built-ins.
 */

import type { ZoomMap } from "@repohive/views";

/** The `id` of the page's one data element. */
export const VIEWER_DATA_ELEMENT_ID = "repohive-data";

export interface ViewerData {
  readonly repository: { readonly name: string };
  readonly zoomMap: ZoomMap;
  readonly meta: { readonly cliVersion: string; readonly indexFormatVersion: number };
}

/**
 * The characters that could end or reopen the surrounding `<script>` element, or that some parsers treat as line
 * breaks. Each is written as a JSON string escape, so the parsed value is unchanged.
 */
const ESCAPES: Readonly<Record<string, string>> = {
  "<": "\\u003c",
  ">": "\\u003e",
  "&": "\\u0026",
  "\u2028": "\\u2028",
  "\u2029": "\\u2029",
};

/**
 * JSON that is safe inside a `<script type="application/json">` element. `JSON.stringify` only ever emits the escaped
 * characters inside strings, which is why replacing them in the finished text is exact.
 */
export function serializeViewerData(data: ViewerData): string {
  return JSON.stringify(data).replace(/[<>&\u2028\u2029]/g, (character) => ESCAPES[character] ?? character);
}
