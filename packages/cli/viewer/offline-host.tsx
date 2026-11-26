/**
 * What the design package asks of a host, as a page opened from disk answers it: there is no server and nowhere to
 * navigate, so links are plain text, navigation does nothing and every client call rejects.
 */
import type { ContractClient, LinkProps } from "@repohive/design";

const OFFLINE = "not available in the offline viewer";

function unavailable(): Promise<never> {
  return Promise.reject(new Error(OFFLINE));
}

export const offlineClient: ContractClient = {
  session: unavailable,
  signIn: unavailable,
  signUp: unavailable,
  signOut: unavailable,
  quota: unavailable,
  requestIndex: unavailable,
  job: unavailable,
  watchJob: (_jobId, _onEvent, onError) => {
    onError(new Error(OFFLINE));
    return () => undefined;
  },
  jobs: unavailable,
  listRepositories: unavailable,
  repository: unavailable,
  snapshotPointer: unavailable,
  manifest: unavailable,
  view: unavailable,
  architectureLevel: unavailable,
  regionDetailIndex: unavailable,
  regionDetail: unavailable,
};

/** The app's routes do not exist here, so a link keeps its content and drops its address. */
export function InertLink({ children, className }: LinkProps) {
  return <span className={className}>{children}</span>;
}

export function stayOnPage(): void {}
