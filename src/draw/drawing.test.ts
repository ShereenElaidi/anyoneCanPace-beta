import { describe, expect, it, vi } from 'vitest';
import { parseGpx } from '../../scripts/lib/process-route.ts';
import { sanitizeGpx } from '../../scripts/lib/sanitize-gpx.ts';
import {
  addPoint,
  closeLoop,
  commit,
  historyOf,
  insertPoint,
  isLoop,
  legsOf,
  memoLegs,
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
  type LegFinder,
  type Waypoint,
} from './drawing';

const wp = (lat: number, lon: number, follow = true): Waypoint => ({ lat, lon, follow });
const A = wp(45.5, -73.6);
const B = wp(45.501, -73.6);
const C = wp(45.501, -73.599);

/** "Streets" that go north first, then east (a corner at B's latitude). */
const viaCorner: LegFinder = (a, b) => ({
  points: [a, { lat: b.lat, lon: a.lon }, b],
  distanceM: 999,
});

describe('legs', () => {
  it('follows streets, or goes straight where asked', () => {
    const legs = legsOf([A, B, wp(C.lat, C.lon, false)], viaCorner);
    expect(legs.map((l) => l.straight)).toEqual([false, true]);
    expect(legs[0].distanceM).toBe(999);
    expect(legs[1].distanceM).toBeCloseTo(78, 0);
  });

  it('goes straight, marked as failed, when no way along streets is found', () => {
    const [leg] = legsOf([A, B], () => null);
    expect(leg).toMatchObject({ straight: true, failed: true });
  });

  it('joins legs without repeating the shared point', () => {
    const track = trackOf(legsOf([A, B, C], viaCorner));
    // A → corner (which is B here) → B → corner (B again) → C.
    expect(track).toEqual([A, B, C].map(({ lat, lon }) => ({ lat, lon })));
    expect(totalM(legsOf([A, B, C], viaCorner))).toBe(1998);
  });

  it('finds each leg once while points are moved elsewhere', () => {
    const find = vi.fn(viaCorner);
    const memo = memoLegs(find);
    legsOf([A, B, C], memo);
    legsOf(movePoint([A, B, C], 2, wp(45.502, -73.598)), memo);
    expect(find).toHaveBeenCalledTimes(3);
  });
});

describe('editing', () => {
  it('places points on the street when following streets', () => {
    const snap = () => ({ lat: 1, lon: 2 });
    expect(place(A, true, snap)).toEqual({ lat: 1, lon: 2, follow: true });
    expect(place(A, false, snap)).toEqual({ ...A, follow: false });
    expect(place(A, true, () => null)).toBeNull();
  });

  it('adds, inserts, moves and removes', () => {
    let pts = addPoint(addPoint([], A), C);
    pts = insertPoint(pts, 0, B);
    expect(pts).toEqual([A, B, C]);
    expect(movePoint(pts, 1, { lat: 0, lon: 0 })[1]).toEqual({ lat: 0, lon: 0, follow: true });
    expect(removePoint(pts, 1)).toEqual([A, C]);
  });

  it('a point inserted into a straight leg keeps it straight', () => {
    expect(insertPoint([A, wp(B.lat, B.lon, false)], 0, C)[1].follow).toBe(false);
  });

  it('closes a loop once', () => {
    const loop = closeLoop([A, B, C], true);
    expect(loop).toHaveLength(4);
    expect(loop[3]).toMatchObject({ lat: A.lat, lon: A.lon });
    expect(isLoop(loop)).toBe(true);
    expect(closeLoop(loop, true)).toBe(loop);
    expect(closeLoop([A], true)).toEqual([A]);
  });

  it('out and back returns the same way, each leg drawn as it was', () => {
    const pts = [A, wp(B.lat, B.lon, false), C];
    const both = outAndBack(pts);
    expect(both.map((p) => [p.lat, p.lon])).toEqual([A, B, C, B, A].map((p) => [p.lat, p.lon]));
    // C→B is the B–C leg again (following streets); B→A is the A–B leg (straight).
    expect(both.slice(3).map((p) => p.follow)).toEqual([true, false]);
  });

  it('reverses, keeping how each leg is drawn', () => {
    const r = reverse([A, wp(B.lat, B.lon, false), C]);
    expect(r.map((p) => p.lat)).toEqual([C.lat, B.lat, A.lat]);
    // C→B was B→C (follow); B→A was A→B (straight).
    expect(r.slice(1).map((p) => p.follow)).toEqual([true, false]);
  });
});

describe('undo', () => {
  it('undoes and redoes, and a new change drops the redo', () => {
    let h = historyOf<Waypoint[]>([]);
    h = commit(h, [A]);
    h = commit(h, [A, B]);
    h = undo(h);
    expect(h.present).toEqual([A]);
    h = redo(h);
    expect(h.present).toEqual([A, B]);
    h = undo(h);
    h = commit(h, [A, C]);
    expect(h.future).toEqual([]);
    expect(undo(undo(undo(h))).present).toEqual([]);
  });
});

describe('toGpx', () => {
  it('writes positions only, which the upload cleaner and parser read back', () => {
    const track = trackOf(legsOf([A, B, C], viaCorner));
    expect(toGpx(track, 'Tour <du> parc & "co"')).toContain('<name>Tour &lt;du&gt; parc &amp; &quot;co&quot;</name>');
    const gpx = toGpx(track);
    const cleaned = sanitizeGpx(gpx, 'Tour du parc');
    expect(cleaned.removed).toEqual([]);
    const parsed = parseGpx(cleaned.gpx).points;
    expect(parsed).toHaveLength(track.length);
    expect(parsed[1].lat).toBeCloseTo(track[1].lat, 6);
  });
});
