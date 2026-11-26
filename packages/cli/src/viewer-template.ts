/**
 * The viewer page the package was built with: where it is, and how the data goes into it.
 */

import { readFileSync } from "node:fs";
import { serializeViewerData, VIEWER_DATA_ELEMENT_ID, type ViewerData } from "./viewer-data.js";

/** Beside this module's compiled form, so it resolves the same from the workspace, a global install and `npx`. */
export const VIEWER_TEMPLATE_URL = new URL("./viewer/template.html", import.meta.url);

const OPEN_TAG = `<script id="${VIEWER_DATA_ELEMENT_ID}" type="application/json">`;
const CLOSE_TAG = "</script>";

/** The empty data element the template carries, exactly once. */
export const VIEWER_DATA_PLACEHOLDER = `${OPEN_TAG}${CLOSE_TAG}`;

export type ViewerPageResult =
  | { readonly ok: true; readonly html: string }
  | { readonly ok: false; readonly message: string };

const INCOMPLETE = "this installation of repohive is incomplete";

/**
 * The finished page for `data`. A missing or unusable template is reported, never thrown: the package was built or
 * installed without it, and the caller says so.
 */
export function renderViewerPage(data: ViewerData, templateUrl: URL = VIEWER_TEMPLATE_URL): ViewerPageResult {
  let template: string;
  try {
    template = readFileSync(templateUrl, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unreadable";
    return { ok: false, message: `${INCOMPLETE}: the viewer template could not be read (${code})` };
  }

  const parts = template.split(VIEWER_DATA_PLACEHOLDER);
  if (parts.length !== 2) {
    return { ok: false, message: `${INCOMPLETE}: the viewer template has no single data element` };
  }
  // Joined rather than `replace`d: a `$&` in a repository string must stay text.
  return { ok: true, html: `${parts[0]}${OPEN_TAG}${serializeViewerData(data)}${CLOSE_TAG}${parts[1]}` };
}
