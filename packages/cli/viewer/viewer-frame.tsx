/**
 * The page around the Map: one slim header (repository, where the zoom is, counts, controls, theme) over the screen.
 */
import { createContext, useContext, useSyncExternalStore, type ComponentProps } from "react";
import { Button, Icon, useTheme, type MapScreenProps } from "@repohive/design";
import type { ViewerData } from "../src/viewer-data.js";

type FrameProps = ComponentProps<NonNullable<MapScreenProps["Frame"]>>;

export interface ViewerSummary {
  readonly name: string;
  readonly nodes: number;
  readonly groups: number;
  readonly cliVersion: string;
}

const number = new Intl.NumberFormat("en-US");

/** Counted from the zoom map's own cards: every node, and the ones that are neither the repository nor a file. */
export function summarize({ repository, zoomMap, meta }: ViewerData): ViewerSummary {
  return {
    name: repository.name,
    nodes: zoomMap.nodes.length,
    groups: zoomMap.nodes.filter((node) => node.kind !== "system" && node.kind !== "file").length,
    cliVersion: meta.cliVersion,
  };
}

export const SummaryContext = createContext<ViewerSummary>({ name: "", nodes: 0, groups: 0, cliVersion: "" });

const DARK_QUERY = "(prefers-color-scheme: dark)";

function watchSystemTheme(onChange: () => void): () => void {
  const query = window.matchMedia(DARK_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

/** Light or dark. Until it is used the page follows the system. */
function ThemeToggle() {
  const { preference, setPreference } = useTheme();
  const systemDark = useSyncExternalStore(watchSystemTheme, () => window.matchMedia(DARK_QUERY).matches);
  const dark = preference === "system" ? systemDark : preference === "dark";
  const label = dark ? "Switch to light theme" : "Switch to dark theme";
  return (
    <Button type="button" size="sm" icon aria-label={label} title={label} onClick={() => setPreference(dark ? "light" : "dark")}>
      <Icon name={dark ? "sun" : "moon"} size={14} />
    </Button>
  );
}

/** The frame the Map hands its crumbs and controls to. Declared once, so the screen is never remounted. */
export function ViewerFrame({ crumbs = [], actions, children }: FrameProps) {
  const summary = useContext(SummaryContext);
  return (
    <div className="rhv-page">
      <header className="rhv-header">
        <h1 className="rhv-name" title={summary.name}>
          {summary.name}
        </h1>
        <nav className="rh-crumbs" aria-label="Location">
          {crumbs.map((crumb, position) => {
            const current = position === crumbs.length - 1;
            return (
              <span key={`${position}-${crumb.label}`} className="rh-crumb">
                <span className="rh-crumb-sep">/</span>
                {crumb.onSelect === undefined ? (
                  <span>{crumb.label}</span>
                ) : (
                  <button type="button" className={current ? "rh-cur" : undefined} aria-current={current ? "page" : undefined} onClick={crumb.onSelect}>
                    {crumb.label}
                  </button>
                )}
              </span>
            );
          })}
        </nav>
        <p className="rhv-meta rh-t-caption rh-fg3">
          {number.format(summary.nodes)} nodes · {number.format(summary.groups)} groups · repohive {summary.cliVersion}
        </p>
        <div className="rh-top-actions">
          {actions}
          <ThemeToggle />
        </div>
      </header>
      <main className="rh-content rh-fill">{children}</main>
    </div>
  );
}
