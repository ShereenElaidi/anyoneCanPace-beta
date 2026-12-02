import { UpdateBanner } from '../components/UpdateBanner';
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { loadRoutePace, loadRouteSort, saveRoutePace, saveRouteSort } from '../lib/prefs';
import { matchSharedRoute, withoutRouteParam, withRouteParam } from '../lib/routeLink';
import { loadRoute, type LoadedRoute } from './data';
import { builtInList, savedAtText, type PublicList } from './routeList';
import { availableFilters, isRouteSort, nearestPace, PACE_DEFAULT, SORT_DEFAULT, visibleRoutes, type RouteFilter, type RouteSort } from './describe';
import { FollowView } from './FollowView';
import { Library } from './Library';
import { GearIcon } from '../components/GearIcon';
import { LibrarySettings } from './LibrarySettings';
import { RoutePage } from './RoutePage';
import { getMe } from '../account/api';
import { MyRoutesList } from '../myRoutes/MyRoutesList';
import type { MyRoutesList as MyList } from '../myRoutes/load';

// Personal routes load their code only in builds with accounts (__ACCOUNTS__), so other builds don't ship it.
const myRoutes = () => import('../myRoutes/load');
// The public library from the server: accounts builds only (spec step 3b); others list the built-in routes.
const publicLibrary = () => import('./publicLibrary');
const AddRoute = __ACCOUNTS__ ? lazy(() => import('../myRoutes/AddRoute')) : null;
import './sixk.css';

/** `mine`: one of the signed-in person's own routes (never in the address or a share link). */
type View =
  | { name: 'library' }
  | { name: 'route'; id: string; mine?: boolean }
  | { name: 'follow'; id: string; mine?: boolean }
  /** Adding a personal route (signed in only); `draftId` carries on with a draft saved on this device. */
  | { name: 'add'; draftId?: string | null };

interface Props {
  onSwitchMode: () => void;
  /** From a shared route link (`?route=<id>`): open on this route's page. */
  openRoute?: string | null;
}


/**
 * The address for a screen: a route (its page or following it) shows `?route=<id>`,
 * so it can be copied from the address bar and a reload reopens it; the library doesn't.
 */
const addressFor = (view: View) =>
  view.name === 'library' || view.name === 'add' || view.mine ? withoutRouteParam(location.href) : withRouteParam(location.href, view.id);

/**
 * 6K Route Library mode: library → route page → follow view.
 * Loaded on demand (code-split), together with its styles.
 *
 * Screens are mirrored in the browser history, so the phone's back gesture
 * goes back a screen instead of leaving the app. Mid-route, back opens the
 * route menu instead (ending a route always needs the menu).
 */
export default function SixKMode({ onSwitchMode, openRoute }: Props) {
  // The routes the library lists. With accounts, the public library from the server replaces the
  // built-in list once fetched (or the copy saved on this device); until then, nothing is opened.
  const [list, setList] = useState<PublicList>(builtInList);
  const [listReady, setListReady] = useState(!__ACCOUNTS__);
  const listRef = useRef(list);
  listRef.current = list;
  const loadList = useCallback(() => {
    if (!__ACCOUNTS__) return () => {};
    let cancelled = false;
    void publicLibrary()
      .then((m) => m.loadPublicList())
      .then((l) => {
        if (cancelled) return;
        setList(l);
        setListReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);
  useEffect(loadList, [loadList]);

  // The route a shared link means (it may carry the share text glued on: see matchSharedRoute).
  // Built-in routes are known at once; with accounts, the link waits for the public list.
  const [linkedRoute, setLinkedRoute] = useState(() =>
    openRoute && !__ACCOUNTS__ ? matchSharedRoute(openRoute, list.routes.map((r) => r.id)) : null,
  );
  const [linkPending, setLinkPending] = useState(() => !!openRoute && __ACCOUNTS__);
  const [view, setView] = useState<View>(() => (linkedRoute ? { name: 'route', id: linkedRoute } : { name: 'library' }));
  // A link to a route this version doesn't have (renamed, removed, or the app is older than the link).
  const [missingRoute, setMissingRoute] = useState(() => !!openRoute && !__ACCOUNTS__ && !linkedRoute);
  const [route, setRoute] = useState<LoadedRoute | null>(null);
  // Bumped after the route was changed from its page (managing a library route), to load it again.
  const [reloadRoute, setReloadRoute] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [menuRequest, setMenuRequest] = useState(0);
  // Library settings. The pace and sort order are saved; the filter lasts for this visit only.
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [pace, setPace] = useState(() => loadRoutePace(nearestPace) ?? PACE_DEFAULT);
  const [sort, setSort] = useState<RouteSort>(() => loadRouteSort(isRouteSort) ?? SORT_DEFAULT);
  const changeSort = useCallback((s: RouteSort) => {
    setSort(s);
    saveRouteSort(s);
  }, []);
  const [filter, setFilter] = useState<RouteFilter>('all');
  // My routes (accounts only): the list, once known; which list the library shows.
  const [myList, setMyList] = useState<MyList | null>(null);
  const [tab, setTab] = useState<'all' | 'mine'>('all');
  // Adding a route needs a signed-in account and a connection (offline, the list is the saved copy).
  const [canAdd, setCanAdd] = useState(false);
  // Pacers and the admin can also publish what they add to the public library.
  const [canPublish, setCanPublish] = useState(false);
  const loadMine = useCallback(() => {
    if (!__ACCOUNTS__) return () => {};
    let cancelled = false;
    void getMe()
      .then((me) => {
        if (!cancelled) {
          setCanAdd(me.state === 'ready');
          setCanPublish(me.state === 'ready' && (me.user.role === 'pacer' || me.user.isAdmin));
        }
        return me.state === 'ready' || me.state === 'offline' ? myRoutes().then((m) => m.loadMyRoutesList()) : null;
      })
      .then((list) => !cancelled && setMyList(list))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  useEffect(loadMine, [loadMine]);
  // Routes tagged "Testing" stay hidden unless turned on, also for this visit only.
  const [showTesting, setShowTesting] = useState(false);
  const changeShowTesting = useCallback((show: boolean) => {
    setShowTesting(show);
    // Hiding them can leave a filter that only matched testing routes ("10 km+"): back to All.
    if (!show) setFilter((f) => (availableFilters(visibleRoutes(listRef.current.routes, false)).some((a) => a.id === f) ? f : 'all'));
  }, []);
  const changePace = useCallback((p: number) => {
    setPace(p);
    saveRoutePace(p);
  }, []);
  useEffect(() => {
    if (view.name !== 'library') setSettingsOpen(false);
  }, [view.name]);
  const viewRef = useRef(view);
  viewRef.current = view;
  useEffect(() => {
    if (view.name !== 'library') setMissingRoute(false);
  }, [view.name]);

  // Opened from a route link: put the library under the route page, so back goes to the library,
  // and tidy the address (one for a route this version doesn't have is dropped). Once, even in StrictMode.
  const linkHandled = useRef(false);
  useEffect(() => {
    if (!openRoute || !listReady || linkHandled.current) return;
    linkHandled.current = true;
    // With accounts, match the link now that the public list is known.
    const target = __ACCOUNTS__ ? matchSharedRoute(openRoute, listRef.current.routes.map((r) => r.id)) : linkedRoute;
    if (__ACCOUNTS__) {
      setLinkedRoute(target);
      setLinkPending(false);
      if (target) setView({ name: 'route', id: target });
      else setMissingRoute(true);
    }
    try {
      const library: View = { name: 'library' };
      history.replaceState({ sixk: library }, '', addressFor(library));
      if (target) {
        const page: View = { name: 'route', id: target };
        history.pushState({ sixk: page }, '', addressFor(page));
      }
    } catch {
      // History unavailable (some embedded browsers): in-app buttons still work.
    }
  }, [openRoute, linkedRoute, listReady]);

  const id = view.name === 'route' || view.name === 'follow' ? view.id : null;
  const mine = (view.name === 'route' || view.name === 'follow') && !!view.mine;
  useEffect(() => {
    // A public route comes from wherever the list did, so wait for the list (accounts builds).
    if (!id || (!mine && !listReady)) return;
    let cancelled = false;
    setError(null);
    const load = !__ACCOUNTS__
      ? loadRoute(id)
      : mine
        ? myRoutes().then((m) => m.loadMyRoute(id))
        : publicLibrary().then((m) => m.loadPublicRoute(id, listRef.current.source));
    load.then(
      (r) => !cancelled && setRoute(r),
      (e: unknown) => !cancelled && setError(e instanceof Error ? e.message : 'Could not load the route'),
    );
    return () => {
      cancelled = true;
    };
  }, [id, mine, listReady, reloadRoute]);

  const go = useCallback((next: View) => {
    try {
      history.pushState({ sixk: next }, '', addressFor(next));
    } catch {
      // History unavailable (some embedded browsers): in-app buttons still work.
    }
    setView(next);
  }, []);

  useEffect(() => {
    const onPop = (e: PopStateEvent) => {
      const current = viewRef.current;
      if (current.name === 'follow') {
        // Don't leave a route by accident: stay, and open the menu.
        history.pushState({ sixk: current }, '', addressFor(current));
        setMenuRequest((n) => n + 1);
        return;
      }
      const target = (e.state as { sixk?: View } | null)?.sixk;
      setView(target ?? { name: 'library' });
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const loaded = route && id && route.data.id === id ? route : null;
  const title =
    view.name === 'library'
      ? 'Route Library'
      : view.name === 'add'
        ? 'My routes'
      : mine
        ? (loaded?.data.name ?? myList?.routes.find((r) => r.id === id)?.name ?? 'Route')
        : (loaded?.data.name ?? list.routes.find((r) => r.id === id)?.name ?? 'Route');

  if (view.name === 'follow') {
    if (!loaded) return <p className="loading">{error ?? 'Loading route…'}</p>;
    return <FollowView key={loaded.data.id} route={loaded} menuRequest={menuRequest} onExit={() => go({ name: 'route', id: loaded.data.id, mine })} />;
  }

  return (
    <div className="app app--paper sixk">
      <header className="header">
        <div>
          <p className="brand brand--small">AnyoneCanPace</p>
          <h1 className="sixk__title">{title}</h1>
        </div>
        {view.name === 'library' ? (
          <div className="header__side">
            <button type="button" className="btn btn--secondary btn--icon lib-gear" aria-label="Library settings" onClick={() => setSettingsOpen(true)}>
              <GearIcon />
            </button>
            <button type="button" className="btn btn--secondary btn--small" onClick={onSwitchMode}>
              HOME
            </button>
          </div>
        ) : (
          <button type="button" className="btn btn--secondary btn--small" onClick={() => go({ name: 'library' })}>
            ‹ ROUTES
          </button>
        )}
      </header>

      <main className="main">
        <UpdateBanner />
        {view.name === 'library' && (
          <>
            {missingRoute && (
              <p className="lib-missing" role="status">
                The shared route isn’t in this version of the app. It may have been renamed or removed: pick one below.
              </p>
            )}
            {__ACCOUNTS__ && myList && (
              <div className="lib-tabs" role="group" aria-label="Which routes">
                <button type="button" className="lib-tabs__tab" aria-pressed={tab === 'all'} onClick={() => setTab('all')}>
                  All routes
                </button>
                <button type="button" className="lib-tabs__tab" aria-pressed={tab === 'mine'} onClick={() => setTab('mine')}>
                  My routes ({myList.routes.length})
                </button>
              </div>
            )}
            {linkPending ? (
              <p className="loading">Opening the shared route…</p>
            ) : __ACCOUNTS__ && myList && tab === 'mine' ? (
              <MyRoutesList
                list={myList}
                pace={pace}
                onOpen={(routeId) => go({ name: 'route', id: routeId, mine: true })}
                onAdd={canAdd ? (draftId) => go({ name: 'add', draftId }) : undefined}
              />
            ) : (
            <Library
              routes={list.routes}
              listNote={list.source === 'copy' && list.savedAt ? `Offline: the route list saved ${savedAtText(list.savedAt)}.` : null}
              onOpen={(routeId) => go({ name: 'route', id: routeId })}
              pace={pace}
              sort={sort}
              filter={filter}
              onFilter={setFilter}
              showTesting={showTesting}
              onShowTesting={changeShowTesting}
            />
            )}
            <LibrarySettings
              open={settingsOpen}
              onClose={() => setSettingsOpen(false)}
              routes={list.routes}
              pace={pace}
              onPace={changePace}
              sort={sort}
              onSort={changeSort}
              filter={filter}
              onFilter={setFilter}
              showTesting={showTesting}
              onShowTesting={changeShowTesting}
            />
          </>
        )}
        {__ACCOUNTS__ && AddRoute && view.name === 'add' && (
          <Suspense fallback={<p className="loading">Loading…</p>}>
            <AddRouteView
              key={view.draftId ?? 'new'}
              draftId={view.draftId ?? null}
              canPublish={canPublish}
              onDone={(where) => {
                loadMine();
                // A published route shows in All routes; a saved one (or none) in My routes.
                if (where === 'public') loadList();
                setTab(where === 'public' ? 'all' : 'mine');
                go({ name: 'library' });
              }}
            />
          </Suspense>
        )}
        {view.name === 'route' &&
          (loaded ? (
            <RoutePage
              route={loaded}
              personal={mine}
              onStart={() => go({ name: 'follow', id: loaded.data.id, mine })}
              onChanged={(what) => {
                loadList();
                if (what === 'deleted') {
                  void publicLibrary().then((m) => m.forgetPublicRoute(loaded.data.id));
                  go({ name: 'library' });
                } else setReloadRoute((n) => n + 1);
              }}
            />
          ) : (
            <p className="loading">{error ?? 'Loading route…'}</p>
          ))}
      </main>

      <footer className="footer">
        <p>ANYONE CAN RUN. ANYONE CAN PACE.</p>
      </footer>
    </div>
  );
}

/** Adding a route inside the library: loads the draft to carry on with (kept on this device), if any. */
function AddRouteView({
  draftId,
  canPublish,
  onDone,
}: {
  draftId: string | null;
  canPublish: boolean;
  onDone: (where?: import('../myRoutes/AddRoute').Where) => void;
}) {
  const [draft, setDraft] = useState<import('../myRoutes/build').Draft | null | undefined>(draftId ? undefined : null);
  useEffect(() => {
    if (!draftId) return;
    void import('../myRoutes/drafts').then((m) => m.draftStore().get(draftId)).then((d) => setDraft(d ?? null));
  }, [draftId]);
  if (!AddRoute || draft === undefined) return <p className="loading">Loading…</p>;
  return <AddRoute draft={draft} canPublish={canPublish} onDone={onDone} />;
}
