/**
 * Drawing a route on the map (Route Library > Add a route > Draw on the map).
 * Click (or tap) to add points; the line follows the streets between them,
 * found on this device over the walking graph (router.ts), or goes straight
 * where asked. The finished line becomes a GPX of positions only and goes
 * through the same build and turn check as an uploaded file.
 *
 * Laptop first: the map fills the screen with the tools beside it, keyboard
 * shortcuts for undo and delete. On a phone the tools sit under the map, and
 * a crosshair with ADD POINT HERE helps place points exactly.
 */
import { useCallback, useEffect, useMemo, useRef, useState, lazy, Suspense } from 'react';
import { createPortal } from 'react-dom';
import event from '../data/event.json';
import type { LatLon } from '../nav/geo';
import { distanceM } from '../nav/geo';
import { loadRoutePace } from '../lib/prefs';
import { estimateTime, formatPace, nearestPace, PACE_DEFAULT } from '../sixk/describe';
import { NAME_MAX } from '../dev/routeEditor/edits';
import {
  addPoint,
  closeLoop,
  commit,
  historyOf,
  insertPoint,
  isLoop,
  legsOf,
  memoLegs,
  MIN_ROUTE_M,
  movePoint,
  outAndBack,
  place,
  redo,
  removePoint,
  reverse,
  toGpx,
  totalM,
  trackOf,
  undo,
  type History,
  type LegFinder,
  type Waypoint,
} from './drawing';
import { loadRouter } from './loadGraph';
import { MAP_SIZE_HINT_MB, useOfflineMap } from '../sixk/map/offlineMap';
import { loadDrawing, saveDrawing, clearDrawing } from './savedDrawing';
import type { Router } from './router';
import './draw.css';

const DrawMap = lazy(() => import('./DrawMap'));

interface Props {
  /** The drawn route as a GPX (positions only), and its name. */
  onDrawn: (gpx: string, name: string) => void;
  onCancel: () => void;
  /** The route is being built: what's happening, in words. */
  busy?: string | null;
  /** Why the last build failed. */
  error?: string | null;
}

/** Distances to aim for, km (0 = none). */
const TARGETS = [0, 3, 5, 6, 8, 10, 12, 15, 21.1];

const km = (m: number) => `${(m / 1000).toFixed(2)} km`;
const coarsePointer = () => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;

export default function DrawRoute({ onDrawn, onCancel, busy = null, error = null }: Props) {
  const [router, setRouter] = useState<Router | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setLoadError(null);
    loadRouter().then(
      (r) => !cancelled && setRouter(r),
      (err: unknown) => !cancelled && setLoadError(err instanceof Error ? err.message : 'The street network didn’t load.'),
    );
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  // The street map: the copy saved on this device (the Route Library's offline map), downloaded once if
  // there's none. Loaded with MapLibre, so only once this screen is open.
  const [basemap, setBasemap] = useState<string | null>(null);
  const mapStatus = useOfflineMap();
  useEffect(() => {
    let cancelled = false;
    import('../sixk/map/pmtilesProtocol')
      .then(async (m) => m.registerMapFile(await m.montrealMapFile()))
      .then(
        (url) => !cancelled && setBasemap(url),
        (err: unknown) => !cancelled && setLoadError(err instanceof Error ? err.message : 'The street map didn’t load.'),
      );
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  // Carry on with the drawing kept on this device, if there is one.
  const [saved] = useState(loadDrawing);
  const [history, setHistory] = useState<History<Waypoint[]>>(() => historyOf(saved?.points ?? []));
  const points = history.present;
  const change = useCallback((next: Waypoint[]) => setHistory((h) => commit(h, next)), []);
  const [follow, setFollow] = useState(saved?.follow ?? true);
  const [selected, setSelected] = useState<number | null>(null);
  const [note, setNote] = useState<string | null>(saved?.points.length ? 'Picked up your drawing where you left it.' : null);
  const [name, setName] = useState(saved?.name ?? '');
  const [target, setTarget] = useState(saved?.target ?? 0);
  const [confirm, setConfirm] = useState<'clear' | null>(null);

  // Keep the drawing on the device after every change, so leaving never loses it.
  useEffect(() => saveDrawing({ points, name, target, follow }), [points, name, target, follow]);
  const [phone] = useState(coarsePointer);
  const pace = useMemo(() => loadRoutePace(nearestPace) ?? PACE_DEFAULT, []);
  const centerRef = useRef<(() => LatLon) | null>(null);

  // The way along streets between two points; ends that aren't on a street join it straight.
  const finder = useMemo<LegFinder | null>(() => {
    if (!router) return null;
    return memoLegs((a, b) => {
      const sa = router.snap(a);
      const sb = router.snap(b);
      if (!sa || !sb) return null;
      const leg = router.route(sa, sb);
      if (!leg) return null;
      const pts = [...leg.points];
      let extra = 0;
      if (distanceM(a, pts[0]) > 1) {
        extra += distanceM(a, pts[0]);
        pts.unshift(a);
      }
      if (distanceM(b, pts[pts.length - 1]) > 1) {
        extra += distanceM(b, pts[pts.length - 1]);
        pts.push(b);
      }
      return { points: pts, distanceM: leg.distanceM + extra };
    });
  }, [router]);

  const legs = useMemo(() => (finder ? legsOf(points, finder) : []), [points, finder]);
  const total = totalM(legs);
  const loop = isLoop(points);
  const failedLegs = legs.filter((l) => l.failed).length;

  const snapper = useCallback((p: LatLon) => router?.snap(p)?.point ?? null, [router]);

  /** Places a point where asked, or says why it can't go there. */
  const placeAt = useCallback(
    (p: LatLon): Waypoint | null => {
      if (!router) return null;
      if (!router.covers(p)) {
        setNote('Drawing works only inside the map area (the lighter part of the map).');
        return null;
      }
      const wp = place(p, follow, snapper);
      if (!wp) setNote('That’s too far from any street or path. Choose “Straight line” to put a point there anyway.');
      else setNote(null);
      return wp;
    },
    [router, follow, snapper],
  );

  const add = (p: LatLon) => {
    if (loop) {
      setNote('The route is a loop. Undo to keep drawing, or drag a point to change it.');
      return;
    }
    const wp = placeAt(p);
    if (wp) {
      change(addPoint(points, wp));
      setSelected(null);
      setConfirm(null);
    }
  };

  const removeSelected = useCallback(() => {
    if (selected === null) return;
    change(removePoint(points, selected));
    setSelected(null);
  }, [selected, points, change]);

  // Keyboard: undo / redo, delete the selected point, Escape to deselect.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        setHistory((h) => (e.shiftKey ? redo(h) : undo(h)));
        setSelected(null);
      } else if (mod && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        setHistory(redo);
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && selected !== null) {
        e.preventDefault();
        removeSelected();
      } else if (e.key === 'Escape') setSelected(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selected, removeSelected]);

  const tooShort = points.length < 2 || total < MIN_ROUTE_M;
  const finish = () => {
    if (tooShort) return setNote(`Draw at least ${MIN_ROUTE_M} m.`);
    if (!name.trim()) return setNote('Give the route a name.');
    onDrawn(toGpx(trackOf(legs)), name.trim());
  };

  const download = () => {
    const blob = new Blob([toGpx(trackOf(legs), name.trim() || 'Drawn route')], { type: 'application/gpx+xml' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(name.trim() || 'drawn-route').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').toLowerCase() || 'drawn-route'}.gpx`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const targetM = target * 1000;
  const time = estimateTime(total, pace);

  // On the page itself, so no screen around it can clip or shift a full-screen layer.
  return createPortal(
    <div className="draw" role="dialog" aria-modal="true" aria-labelledby="draw-title">
      <header className="draw__bar">
        <h2 id="draw-title" className="draw__title">
          Draw a route
        </h2>
        {/* The drawing is kept on the device: closing loses nothing (CLEAR discards it). */}
        <button type="button" className="btn btn--secondary btn--small" onClick={onCancel}>
          CLOSE
        </button>
      </header>

      <div className="draw__body">
        <div className="draw__mapwrap">
          {loadError ? (
            <div className="draw__status" role="alert">
              <p>{loadError}</p>
              <button type="button" className="btn btn--small" onClick={() => setAttempt((n) => n + 1)}>
                TRY AGAIN
              </button>
            </div>
          ) : !router || !basemap ? (
            <p className="draw__status" role="status">
              {!basemap && mapStatus.state === 'saving'
                ? `Downloading the street map (${MAP_SIZE_HINT_MB} MB, once: it’s kept for offline use)${
                    mapStatus.fraction !== null ? ` ${Math.round(mapStatus.fraction * 100)} %` : ''
                  }…`
                : !basemap
                  ? 'Loading the street map…'
                  : 'Loading the street network (about 1.6 MB)…'}
            </p>
          ) : (
            <Suspense fallback={<p className="draw__status">Loading the map…</p>}>
              <DrawMap
                basemap={basemap}
                area={router.graph.bbox}
                start={points[0] ?? event.place}
                points={points}
                legs={legs}
                selected={selected}
                loop={loop}
                centerRef={centerRef}
                onMapClick={(p) => (selected !== null ? setSelected(null) : add(p))}
                onLegClick={(leg, p) => {
                  const wp = placeAt(p);
                  if (wp) change(insertPoint(points, leg, wp));
                }}
                onPointClick={(i) => setSelected((s) => (s === i ? null : i))}
                onPointMove={(i, p) => {
                  const wp = placeAt(p);
                  // A loop's start and finish move together.
                  let next = wp ? movePoint(points, i, points[i].follow ? wp : p) : [...points];
                  if (wp && loop && i === 0) next = movePoint(next, next.length - 1, wp);
                  // A point that can't go there springs back (a new array redraws the markers).
                  if (wp) change(next);
                  else setHistory((h) => ({ ...h, present: next }));
                }}
              />
              {phone && (
                <>
                  <div className="draw__crosshair" aria-hidden="true" />
                  <button type="button" className="btn btn--primary draw__addhere" onClick={() => centerRef.current && add(centerRef.current())}>
                    ADD POINT HERE
                  </button>
                </>
              )}
            </Suspense>
          )}
        </div>

        <aside className="draw__panel" aria-label="Route tools">
          <div className="draw__stats" aria-live="polite">
            <p className="draw__distance">{km(total)}</p>
            <p className="draw__sub">
              {total > 0 ? `${time.text} at ${formatPace(pace)}/km` : phone ? 'Tap the map or use the crosshair to add the start.' : 'Click the map to add the start.'}
              {loop && ' · loop'}
            </p>
          </div>

          <label className="draw__field">
            <span>Aim for</span>
            <select value={target} onChange={(e) => setTarget(Number(e.target.value))}>
              {TARGETS.map((t) => (
                <option key={t} value={t}>
                  {t ? `${t} km` : 'Any distance'}
                </option>
              ))}
            </select>
          </label>
          {targetM > 0 && (
            <div className="draw__target">
              <div className="draw__targetbar" aria-hidden="true">
                <span style={{ width: `${Math.min(100, (100 * total) / targetM)}%` }} className={total > targetM * 1.03 ? 'is-over' : undefined} />
              </div>
              <p className="draw__sub">
                {Math.abs(total - targetM) < 100
                  ? 'Right on target.'
                  : total < targetM
                    ? `${km(targetM - total)} to go${loop ? '' : ', including any way back'}`
                    : `${km(total - targetM)} over`}
              </p>
            </div>
          )}

          <fieldset className="draw__mode">
            <legend>New points</legend>
            <button type="button" aria-pressed={follow} className={`btn btn--small${follow ? ' is-on' : ''}`} onClick={() => setFollow(true)}>
              FOLLOW STREETS
            </button>
            <button type="button" aria-pressed={!follow} className={`btn btn--small${!follow ? ' is-on' : ''}`} onClick={() => setFollow(false)}>
              STRAIGHT LINE
            </button>
          </fieldset>

          <div className="draw__tools">
            <button type="button" className="btn btn--small" disabled={!history.past.length} onClick={() => (setHistory(undo), setSelected(null))}>
              UNDO
            </button>
            <button type="button" className="btn btn--small" disabled={!history.future.length} onClick={() => (setHistory(redo), setSelected(null))}>
              REDO
            </button>
            <button type="button" className="btn btn--small" disabled={points.length < 2 || loop} onClick={() => change(closeLoop(points, follow))}>
              CLOSE LOOP
            </button>
            <button type="button" className="btn btn--small" disabled={points.length < 2 || loop} onClick={() => change(outAndBack(points))}>
              OUT &amp; BACK
            </button>
            <button type="button" className="btn btn--small" disabled={points.length < 2} onClick={() => change(reverse(points))}>
              REVERSE
            </button>
            <button
              type="button"
              className={`btn btn--small btn--danger${confirm === 'clear' ? ' is-confirming' : ''}`}
              disabled={!points.length}
              onClick={() => {
                if (confirm !== 'clear') return setConfirm('clear');
                change([]);
                clearDrawing();
                setSelected(null);
                setConfirm(null);
              }}
            >
              {confirm === 'clear' ? 'CLEAR ALL?' : 'CLEAR'}
            </button>
          </div>

          {selected !== null && points[selected] && (
            <div className="draw__selected">
              <p>{selected === 0 ? 'Start point' : selected === points.length - 1 ? 'Finish point' : `Point ${selected + 1}`} selected.</p>
              <button type="button" className="btn btn--small btn--danger" onClick={removeSelected}>
                DELETE POINT
              </button>
            </div>
          )}

          {error && (
            <p className="draw__note" role="alert">
              {error}
            </p>
          )}
          {note && (
            <p className="draw__note" role="alert">
              {note}
            </p>
          )}
          {failedLegs > 0 && (
            <p className="draw__note">
              {failedLegs === 1 ? 'One part' : `${failedLegs} parts`} couldn’t follow the streets and {failedLegs === 1 ? 'is' : 'are'} drawn as a red dashed
              line. Move the points, or keep it if you know the way.
            </p>
          )}

          <p className="draw__help">
            {phone
              ? 'Tap the map or line up the crosshair and tap ADD POINT HERE. Drag a point to move it; tap the line to add a point in the middle; tap a point to delete it.'
              : 'Click to add a point. Drag a point to move it, click the line to add one in the middle, click a point then Delete to remove it. Ctrl/⌘ + Z undoes.'}
          </p>

          <label className="draw__field">
            <span>Route name</span>
            <input value={name} maxLength={NAME_MAX} onChange={(e) => setName(e.target.value)} />
          </label>
          {busy ? (
            <p className="draw__busy" role="status" aria-live="polite">
              {busy}
            </p>
          ) : (
            <button type="button" className="btn btn--primary btn--block" disabled={tooShort} onClick={finish}>
              NEXT: CHECK THE TURNS
            </button>
          )}
          <button type="button" className="btn btn--small" disabled={tooShort} onClick={download}>
            DOWNLOAD GPX
          </button>
          <p className="draw__credit">
            Your drawing is kept on this device until you build it, clear it or sign out. Streets and paths © OpenStreetMap contributors.
            Routes are found on this device.
          </p>
        </aside>
      </div>
    </div>,
    document.body,
  );
}
