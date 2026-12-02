/**
 * The public route library from the server (design/backend-v1-spec.md §2, §6,
 * step 3b of §12). Only builds with accounts use it; others keep the routes
 * built into the app.
 *
 * - Online: the server's list, saved on this device with the time it was fetched.
 * - Offline: the saved list ("from <time>"); before the first fetch, the
 *   built-in routes.
 * - A route is copied to the device when opened, so it can be followed without
 *   signal. Public routes hold nothing personal, so the copies stay after sign-out.
 */
import type { Notice } from '../advisories/notices';
import type { RouteData, TrackFeature } from '../nav/types';
import { cacheCopies } from '../lib/cacheCopy';
import type { LoadedRoute } from './data';
import { builtInList, type PublicList, type PublicRouteSummary } from './routeList';

export { builtInList, type PublicList, type PublicRouteSummary };

const copies = cacheCopies('anyonecanpace-public-routes');
const LIST_KEY = '/__public-routes/list';
const routeKey = (id: string) => `/__public-routes/route/${encodeURIComponent(id)}`;

/**
 * The public library list. Never fails: offline or with the server not set up,
 * it's the saved copy, or the built-in routes. An empty list from the server
 * means the library hasn't been filled yet (a new database), so the built-in
 * routes stay.
 */
export async function loadPublicList(now = Date.now()): Promise<PublicList> {
  try {
    const res = await fetch('/api/public/routes', { credentials: 'same-origin' });
    if (res.ok) {
      const { routes } = (await res.json()) as { routes: PublicRouteSummary[] };
      // Withdrawn routes come only to their owner and the admin; managing them is step 3d.
      const live = routes.filter((r) => r.status !== 'withdrawn');
      if (live.length > 0) {
        const list: PublicList = { routes: live, source: 'server', savedAt: now };
        await copies.put(LIST_KEY, list);
        return list;
      }
      return builtInList();
    }
  } catch {
    // Offline: use what's saved.
  }
  const copy = await copies.read<PublicList>(LIST_KEY);
  return copy ? { ...copy, source: 'copy' } : builtInList();
}

/**
 * One public route, ready to show and follow. From the same place as the list
 * it was picked from: the built-in files for the built-in list, otherwise the
 * server, falling back to the copy on this device, then the built-in file.
 */
export async function loadPublicRoute(id: string, source: PublicList['source']): Promise<LoadedRoute> {
  const builtIn = () => import('./data').then((m) => m.loadRoute(id));
  if (source === 'built-in') return builtIn();
  let body: { data: RouteData; track: TrackFeature; owner?: LoadedRoute['addedBy'] } | null = null;
  try {
    const res = await fetch(`/api/public/routes/${encodeURIComponent(id)}`, { credentials: 'same-origin' });
    if (res.status === 404) {
      await copies.remove(routeKey(id));
      throw new Error('This route isn’t in the library any more.');
    }
    if (!res.ok) throw new TypeError('server unavailable');
    body = (await res.json()) as { data: RouteData; track: TrackFeature; owner: LoadedRoute['addedBy'] };
    await copies.put(routeKey(id), { data: body.data, track: body.track, owner: body.owner });
  } catch (err) {
    if (!(err instanceof TypeError)) throw err; // a network failure is a TypeError: use a copy
    body = await copies.read(routeKey(id));
    if (!body) {
      try {
        return await builtIn();
      } catch {
        throw new Error('You’re offline and this route hasn’t been opened on this device yet.');
      }
    }
  }
  const { prepareRoute } = await import('../nav/route');
  return {
    data: body.data,
    track: body.track,
    prepared: prepareRoute(body.track.geometry.coordinates, body.data.turns),
    ...(body.owner !== undefined ? { addedBy: body.owner } : {}),
  };
}

/** Every route's own advisories, as notices for the dashboard (as advisories/routeAdvisories.ts does for the built-in files). */
export function publicRouteNotices(routes: PublicRouteSummary[]): Notice[] {
  return routes.flatMap((r) => (r.advisories ?? []).map((a, i) => ({ id: `${r.id}-${i}`, route: r.id, kind: 'manual' as const, ...a })));
}
