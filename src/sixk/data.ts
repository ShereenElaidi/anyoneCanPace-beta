/**
 * Route data shipped with the app (built by scripts/build-routes.ts).
 * Each route's files become their own small chunks, precached by the
 * service worker, so they work offline.
 */
import manifestJson from '../data/routes/manifest.json';
import { prepareRoute, type PreparedRoute } from '../nav/route';
import type { RouteData, RouteManifest, TrackFeature } from '../nav/types';

export const manifest = manifestJson as unknown as RouteManifest;

const routeFiles = import.meta.glob<RouteData>(['../data/routes/*.json', '!../data/routes/manifest.json'], {
  import: 'default',
});
const trackFiles = import.meta.glob<string>('../data/routes/*.geojson', { query: '?raw', import: 'default' });

export interface LoadedRoute {
  data: RouteData;
  track: TrackFeature;
  prepared: PreparedRoute;
  /**
   * Who added a public-library route (spec §2): their names, null once their
   * account is gone ("former pacer"). Absent for built-in and personal routes.
   */
  addedBy?: { displayName: string; username: string } | null;
  /** A public-library route fetched from the server (accounts builds): its status, and what the signed-in viewer may do. */
  library?: {
    status: 'live' | 'withdrawn';
    manage: { canEdit: boolean; canSeeHistory: boolean; isAdmin: boolean } | null;
  };
}

const cache = new Map<string, Promise<LoadedRoute>>();

export function loadRoute(id: string): Promise<LoadedRoute> {
  let p = cache.get(id);
  if (!p) {
    p = (async () => {
      const loadData = routeFiles[`../data/routes/${id}.json`];
      if (!loadData) throw new Error(`Unknown route: ${id}`);
      const data = await loadData();
      const loadTrack = trackFiles[`../data/routes/${data.track}`];
      if (!loadTrack) throw new Error(`Missing track file: ${data.track}`);
      const track = JSON.parse(await loadTrack()) as TrackFeature;
      return { data, track, prepared: prepareRoute(track.geometry.coordinates, data.turns) };
    })();
    p.catch(() => cache.delete(id));
    cache.set(id, p);
  }
  return p;
}
