/**
 * The viewer: the Map of one repository, from the data the CLI put into this page. It asks the network for nothing.
 */
import { createRoot } from "react-dom/client";
import { DesignProvider, MapScreen, themeInitScript } from "@repohive/design";
import "@repohive/design/styles.css";
import "./viewer.css";
import { VIEWER_DATA_ELEMENT_ID, type ViewerData } from "../src/viewer-data.js";
import { InertLink, offlineClient, stayOnPage } from "./offline-host.js";
import { SummaryContext, summarize, ViewerFrame } from "./viewer-frame.js";

/** Applies a stored light or dark choice before anything is drawn. */
function applyStoredTheme(): void {
  const script = document.createElement("script");
  script.textContent = themeInitScript;
  document.head.append(script);
  script.remove();
}

function readData(): ViewerData | undefined {
  const text = document.getElementById(VIEWER_DATA_ELEMENT_ID)?.textContent ?? "";
  try {
    return JSON.parse(text) as ViewerData;
  } catch {
    return undefined;
  }
}

function Viewer({ data }: { readonly data: ViewerData | undefined }) {
  if (data === undefined) return <p className="rhv-empty">This page holds no repository data.</p>;
  return (
    <SummaryContext.Provider value={summarize(data)}>
      <MapScreen data={data.zoomMap} Frame={ViewerFrame} />
    </SummaryContext.Provider>
  );
}

applyStoredTheme();
const data = readData();
if (data !== undefined) document.title = `${data.repository.name} - RepoHIVE`;

const root = document.getElementById("root");
if (root !== null) {
  createRoot(root).render(
    <DesignProvider Link={InertLink} navigate={stayOnPage} client={offlineClient}>
      <Viewer data={data} />
    </DesignProvider>,
  );
}
