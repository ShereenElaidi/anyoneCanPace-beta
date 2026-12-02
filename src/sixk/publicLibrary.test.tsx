import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import piDayData from '../data/routes/pi-day.json';
import piDayTrack from '../data/routes/pi-day.geojson?raw';
import manifest from '../data/routes/manifest.json';
import SixKMode from './SixKMode';
import { loadPublicList, loadPublicRoute, publicRouteNotices } from './publicLibrary';

// MapLibre needs WebGL, which jsdom doesn't have.
vi.mock('./map/RouteMap', () => ({ default: (p: { label: string }) => <div data-testid="route-map" aria-label={p.label} /> }));

/** A route only the server has (published after this version of the app was built). */
const serverRoute = { ...piDayData, id: 'server-loop', name: 'Server Loop', track: 'server-loop.geojson' };
const serverTrack = { ...JSON.parse(piDayTrack), properties: { ...JSON.parse(piDayTrack).properties, id: 'server-loop' } };
const serverSummary = {
  id: 'server-loop',
  name: 'Server Loop',
  kind: 'loop',
  stats: piDayData.stats,
  outline: 'M10 10L90 90',
  verification: 'unverified',
  advisories: [{ text: 'Bridge closed.' }],
  status: 'live',
};
const withdrawn = { ...serverSummary, id: 'old-loop', name: 'Old Loop', status: 'withdrawn' };

/** A tiny Cache Storage, as the browser has. */
function fakeCaches() {
  const stores = new Map<string, Map<string, string>>();
  return {
    open: async (name: string) => {
      if (!stores.has(name)) stores.set(name, new Map());
      const s = stores.get(name)!;
      return {
        put: async (key: string, res: Response) => void s.set(key, await res.text()),
        match: async (key: string) => (s.has(key) ? new Response(s.get(key)) : undefined),
        delete: async (key: string) => s.delete(key),
      };
    },
    delete: async (name: string) => stores.delete(name),
    stores,
  };
}

let online = true;
let serverRoutes: unknown[] = [serverSummary, withdrawn];
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  online = true;
  serverRoutes = [serverSummary, withdrawn];
  vi.stubGlobal('caches', fakeCaches());
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string) => {
      if (!online) throw new TypeError('Failed to fetch');
      if (path === '/api/public/routes') return json({ routes: serverRoutes });
      if (path === '/api/public/routes/server-loop') return json({ data: serverRoute, track: serverTrack, owner: { displayName: 'Sam', username: 'sam_runs' } });
      if (path === '/api/me') return json({ state: 'signed-out' });
      return json({ error: 'not-found' }, 404);
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  history.replaceState(null, '', '/');
});

describe('public library list', () => {
  it('online: the server’s live routes, saved on this device with the time', async () => {
    const list = await loadPublicList(1000);
    expect(list).toMatchObject({ source: 'server', savedAt: 1000 });
    // A withdrawn route only comes to its owner and the admin: listed for them, never saved on the device.
    expect(list.routes.map((r) => r.id)).toEqual(['server-loop', 'old-loop']);
    online = false;
    expect((await loadPublicList()).routes.map((r) => r.id)).toEqual(['server-loop']);
  });

  it('offline: the saved list, saying when it was fetched; with none saved, the built-in routes', async () => {
    online = false;
    expect(await loadPublicList()).toMatchObject({ source: 'built-in', routes: manifest.routes });
    online = true;
    await loadPublicList(1000);
    online = false;
    const copy = await loadPublicList(5000);
    expect(copy).toMatchObject({ source: 'copy', savedAt: 1000 });
    expect(copy.routes.map((r) => r.id)).toEqual(['server-loop']);
  });

  it('a server that isn’t set up, or an empty library, keeps the built-in routes', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(json({ error: 'not-configured' }, 503));
    expect((await loadPublicList()).source).toBe('built-in');
    serverRoutes = [];
    expect((await loadPublicList()).source).toBe('built-in');
  });

  it('turns each route’s advisories into dashboard notices', () => {
    expect(publicRouteNotices([serverSummary as never])).toEqual([
      { id: 'server-loop-0', route: 'server-loop', kind: 'manual', text: 'Bridge closed.' },
    ]);
  });
});

describe('public routes', () => {
  it('opens from the server and keeps a copy for offline', async () => {
    const online1 = await loadPublicRoute('server-loop', 'server');
    expect(online1.data.name).toBe('Server Loop');
    online = false;
    const offline = await loadPublicRoute('server-loop', 'copy');
    expect(offline.data.name).toBe('Server Loop');
    expect(offline.prepared).toBeTruthy();
  });

  it('offline and never opened: the built-in file if the app has one, otherwise says so', async () => {
    online = false;
    expect((await loadPublicRoute('pi-day', 'copy')).data.id).toBe('pi-day');
    await expect(loadPublicRoute('server-loop', 'copy')).rejects.toThrow(/offline and this route hasn’t been opened/);
  });

  it('a route the server no longer has says so', async () => {
    await expect(loadPublicRoute('gone', 'server')).rejects.toThrow(/isn’t in the library any more/);
  });

  it('the built-in list opens the built-in files without asking the server', async () => {
    const route = await loadPublicRoute('pi-day', 'built-in');
    expect(route.data.id).toBe('pi-day');
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('Route Library with the public library', () => {
  it('lists the server’s routes and opens one', async () => {
    render(<SixKMode onSwitchMode={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /Server Loop/ }));
    expect(await screen.findByRole('heading', { name: 'Server Loop' })).toBeTruthy();
    expect(await screen.findByText('Added to the library by Sam (@sam_runs).')).toBeTruthy();
    expect(location.search).toBe('?route=server-loop');
    expect(screen.queryByRole('button', { name: /^Pi Day/ })).toBeNull();
  });

  it('its pacer sees their withdrawn route marked, and a panel to manage their route; a change reloads route and list', async () => {
    let name = 'Server Loop';
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const path = String(input);
      if (path === '/api/public/routes') return json({ routes: [{ ...serverSummary, name }, withdrawn] });
      if (path === '/api/public/routes/server-loop' && init?.method === 'PATCH') {
        name = 'Sam Loop';
        return json({ data: { ...serverRoute, name }, changed: true, verificationReset: false });
      }
      if (path === '/api/public/routes/server-loop') {
        return json({ data: { ...serverRoute, name }, track: serverTrack, status: 'live', manage: { canEdit: true, canSeeHistory: true, isAdmin: false } });
      }
      if (path === '/api/me') return json({ state: 'signed-out' });
      return json({ error: 'not-found' }, 404);
    });
    render(<SixKMode onSwitchMode={() => {}} />);
    expect((await screen.findByRole('button', { name: /Old Loop/ })).textContent).toMatch(/Withdrawn: only you and the admin see it/);
    fireEvent.click(screen.getByRole('button', { name: /Server Loop/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'EDIT DETAILS' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Sam Loop' } });
    fireEvent.click(screen.getByRole('button', { name: 'SAVE DETAILS' }));
    expect(await screen.findByRole('heading', { name: 'Sam Loop' })).toBeTruthy();
    expect(vi.mocked(fetch).mock.calls.filter(([p]) => p === '/api/public/routes').length).toBeGreaterThan(1);
  });

  it('signed out, a route page has no manage panel', async () => {
    render(<SixKMode onSwitchMode={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /Server Loop/ }));
    expect(await screen.findByRole('heading', { name: 'Server Loop' })).toBeTruthy();
    expect(screen.queryByText('Manage this route')).toBeNull();
  });

  it('a shared link to a route only the server has opens it', async () => {
    history.replaceState(null, '', '/?route=server-loop');
    render(<SixKMode onSwitchMode={() => {}} openRoute="server-loop" />);
    expect(await screen.findByRole('heading', { name: 'Server Loop' })).toBeTruthy();
    expect(screen.queryByText(/isn’t in this version/)).toBeNull();
  });

  it('offline: shows the saved list and when it was saved', async () => {
    await loadPublicList(Date.UTC(2026, 11, 2, 15));
    online = false;
    render(<SixKMode onSwitchMode={() => {}} />);
    expect(await screen.findByText(/Offline: the route list saved/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Server Loop/ })).toBeTruthy();
  });
});
