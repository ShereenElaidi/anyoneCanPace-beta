/**
 * A route being drawn on the map: the points someone placed, and the legs
 * between them (along streets, or straight where they asked). Pure: the way
 * along streets comes from a `LegFinder` (router.ts on the device; a stub in
 * tests).
 */
import { distanceM, type LatLon } from '../nav/geo.ts';

export interface Waypoint extends LatLon {
  /** How the leg arriving at this point is drawn: along streets, or a straight line (parks, paths the map lacks). */
  follow: boolean;
}

export interface Leg {
  points: LatLon[];
  distanceM: number;
  /** Drawn straight: asked for, or no way along streets was found (`failed`). */
  straight: boolean;
  failed: boolean;
}

/** The way along streets between two points, or null if there's none. */
export type LegFinder = (from: LatLon, to: LatLon) => { points: LatLon[]; distanceM: number } | null;

/** Where a point lands when placed: on the nearest street when following streets, else where it was put. */
export type Snapper = (p: LatLon) => LatLon | null;

const straightLeg = (a: LatLon, b: LatLon, failed: boolean): Leg => ({
  points: [a, b],
  distanceM: distanceM(a, b),
  straight: true,
  failed,
});

/** The legs between consecutive points. `find` is called once per leg (wrap it in `memoLegs` to reuse legs). */
export function legsOf(points: Waypoint[], find: LegFinder): Leg[] {
  const legs: Leg[] = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    if (!b.follow) {
      legs.push(straightLeg(a, b, false));
      continue;
    }
    const found = find(a, b);
    legs.push(found ? { points: found.points, distanceM: found.distanceM, straight: false, failed: false } : straightLeg(a, b, true));
  }
  return legs;
}

/** Remembers legs by their two ends, so moving one point only finds its two legs again. */
export function memoLegs(find: LegFinder, size = 500): LegFinder {
  const cache = new Map<string, ReturnType<LegFinder>>();
  return (a, b) => {
    const key = `${a.lat},${a.lon};${b.lat},${b.lon}`;
    if (cache.has(key)) return cache.get(key)!;
    const leg = find(a, b);
    cache.set(key, leg);
    if (cache.size > size) cache.delete(cache.keys().next().value!);
    return leg;
  };
}

/** The whole line, without the repeated point where legs meet. */
export function trackOf(legs: Leg[]): LatLon[] {
  const out: LatLon[] = [];
  for (const leg of legs) {
    for (const p of leg.points) {
      const last = out[out.length - 1];
      if (!last || last.lat !== p.lat || last.lon !== p.lon) out.push({ lat: p.lat, lon: p.lon });
    }
  }
  return out;
}

export const totalM = (legs: Leg[]) => legs.reduce((sum, l) => sum + l.distanceM, 0);

// ---------- editing ----------

/** Places a point (snapped onto the street when following streets). Null if it can't go there. */
export function place(p: LatLon, follow: boolean, snapTo: Snapper): Waypoint | null {
  if (!follow) return { lat: p.lat, lon: p.lon, follow };
  const s = snapTo(p);
  return s ? { lat: s.lat, lon: s.lon, follow } : null;
}

export const addPoint = (points: Waypoint[], wp: Waypoint): Waypoint[] => [...points, wp];

/** Inserts a point into leg `leg` (between points leg and leg + 1); the new point keeps that leg's mode. */
export function insertPoint(points: Waypoint[], leg: number, wp: LatLon): Waypoint[] {
  const follow = points[leg + 1]?.follow ?? true;
  return [...points.slice(0, leg + 1), { lat: wp.lat, lon: wp.lon, follow }, ...points.slice(leg + 1)];
}

export function movePoint(points: Waypoint[], index: number, to: LatLon): Waypoint[] {
  return points.map((p, i) => (i === index ? { ...p, lat: to.lat, lon: to.lon } : p));
}

export function removePoint(points: Waypoint[], index: number): Waypoint[] {
  return points.filter((_, i) => i !== index);
}

/** Does the route already end where it starts (a loop)? */
export const isLoop = (points: Waypoint[]) =>
  points.length > 2 && distanceM(points[0], points[points.length - 1]) < 1;

/** Back to the start along streets (or straight, as the last leg was). */
export function closeLoop(points: Waypoint[], follow: boolean): Waypoint[] {
  if (points.length < 2 || isLoop(points)) return points;
  return [...points, { lat: points[0].lat, lon: points[0].lon, follow }];
}

/** Back the same way: each leg again, in reverse, drawn as it was. */
export function outAndBack(points: Waypoint[]): Waypoint[] {
  if (points.length < 2) return points;
  const back: Waypoint[] = [];
  for (let i = points.length - 2; i >= 0; i--) back.push({ lat: points[i].lat, lon: points[i].lon, follow: points[i + 1].follow });
  return [...points, ...back];
}

/** The same route run the other way. */
export function reverse(points: Waypoint[]): Waypoint[] {
  const out: Waypoint[] = [];
  for (let i = points.length - 1; i >= 0; i--) out.push({ lat: points[i].lat, lon: points[i].lon, follow: i + 1 < points.length ? points[i + 1].follow : true });
  return out;
}

// ---------- undo ----------

export interface History<T> {
  past: T[];
  present: T;
  future: T[];
}

/** Keeps this many steps of undo. */
export const UNDO_STEPS = 100;

export const historyOf = <T>(present: T): History<T> => ({ past: [], present, future: [] });

export function commit<T>(h: History<T>, next: T): History<T> {
  if (next === h.present) return h;
  return { past: [...h.past, h.present].slice(-UNDO_STEPS), present: next, future: [] };
}

export function undo<T>(h: History<T>): History<T> {
  if (!h.past.length) return h;
  return { past: h.past.slice(0, -1), present: h.past[h.past.length - 1], future: [h.present, ...h.future] };
}

export function redo<T>(h: History<T>): History<T> {
  if (!h.future.length) return h;
  return { past: [...h.past, h.present], present: h.future[0], future: h.future.slice(1) };
}

// ---------- the file ----------

/** Shortest route the app takes (the route build refuses less). */
export const MIN_ROUTE_M = 200;

/**
 * A GPX of the drawn line: positions only, like a cleaned upload. The name is
 * only for a downloaded copy (the upload cleaner drops names anyway).
 */
export function toGpx(track: LatLon[], name?: string): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const pts = track.map((p) => `<trkpt lat="${p.lat.toFixed(7)}" lon="${p.lon.toFixed(7)}"/>`).join('\n      ');
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="AnyoneCanPace" xmlns="http://www.topografix.com/GPX/1/1">
  <trk>${name ? `\n    <name>${esc(name)}</name>` : ''}
    <trkseg>
      ${pts}
    </trkseg>
  </trk>
</gpx>
`;
}
