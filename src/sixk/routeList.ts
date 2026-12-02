/**
 * The list the Route Library shows, wherever it comes from. Tiny and free of
 * server code: every build uses it; only accounts builds fetch the public
 * library (publicLibrary.ts).
 */
import manifestJson from '../data/routes/manifest.json';
import type { Advisory, RouteManifest, RouteSummary } from '../nav/types';

export type PublicRouteSummary = RouteSummary & {
  /** The route's own advisories (for the dashboard); absent on the built-in list. */
  advisories?: Advisory[];
  status?: 'live' | 'withdrawn';
};

export interface PublicList {
  routes: PublicRouteSummary[];
  /** server: fetched now · copy: saved on this device (offline) · built-in: shipped with the app. */
  source: 'server' | 'copy' | 'built-in';
  /** When the list was fetched from the server (server and copy). */
  savedAt: number | null;
}

/** The routes built into the app: the list until the server's has been fetched once. */
export const builtInList = (): PublicList => ({
  routes: (manifestJson as unknown as RouteManifest).routes,
  source: 'built-in',
  savedAt: null,
});

/** "2 Dec, 14:05": when a saved list was fetched. */
export const savedAtText = (ms: number) =>
  new Date(ms).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
