/**
 * The walking graph that ships (public/maps/walk-graph.bin.gz): it reads,
 * covers the offline map, and routes across it quickly.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { distanceM } from '../src/nav/geo.ts';
import { MONTREAL_FILE_AREA } from '../src/sixk/map/mapArea.ts';
import { createRouter } from '../src/draw/router.ts';
import { decodeWalkGraph } from '../src/draw/walkGraph.ts';
import { closeLoop, legsOf, place, toGpx, totalM, trackOf, type Waypoint } from '../src/draw/drawing.ts';
import { buildRoute } from './lib/build-route.ts';
import { sanitizeGpx } from './lib/sanitize-gpx.ts';

const event = JSON.parse(readFileSync(resolve(process.cwd(), 'src/data/event.json'), 'utf8')) as { place: { lat: number; lon: number } };

describe('the real Montréal graph', () => {
  const real = createRouter(decodeWalkGraph(gunzipSync(readFileSync(resolve(process.cwd(), 'public/maps/walk-graph.bin.gz')))));

  it('covers the offline map', () => {
    expect(real.graph.bbox).toEqual(MONTREAL_FILE_AREA);
  });

  it('snaps the meeting point and routes to the Old Port by street, quickly', () => {
    const cafe = real.snap(event.place)!;
    expect(cafe).not.toBeNull();
    expect(cafe.offM).toBeLessThan(40);
    const oldPort = real.snap({ lat: 45.5049, lon: -73.5525 })!;
    const t0 = performance.now();
    const leg = real.route(cafe, oldPort)!;
    const ms = performance.now() - t0;
    const crow = distanceM(cafe.point, oldPort.point);
    expect(leg.distanceM).toBeGreaterThan(crow);
    expect(leg.distanceM).toBeLessThan(crow * 1.6);
    expect(ms).toBeLessThan(500);
  });

  it('a loop drawn from the meeting point builds like an uploaded route, with its turns', async () => {
    const find = (a: { lat: number; lon: number }, b: { lat: number; lon: number }) => {
      const sa = real.snap(a);
      const sb = real.snap(b);
      return sa && sb ? real.route(sa, sb) : null;
    };
    const snapTo = (p: { lat: number; lon: number }) => real.snap(p)?.point ?? null;
    // Café Tranquille → up Saint-Laurent → east → back down: a city-block loop of a couple of km.
    const clicks = [event.place, { lat: 45.5155, lon: -73.5695 }, { lat: 45.5175, lon: -73.5625 }, { lat: 45.5115, lon: -73.5585 }];
    const points = closeLoop(clicks.map((c) => place(c, true, snapTo)!) as Waypoint[], true);
    const legs = legsOf(points, find);
    expect(legs.every((l) => !l.failed)).toBe(true);
    const drawn = totalM(legs);
    expect(drawn).toBeGreaterThan(2000);

    const cleaned = sanitizeGpx(toGpx(trackOf(legs)), 'Drawn loop');
    expect(cleaned.removed).toEqual([]);
    const built = await buildRoute(
      { id: 'drawn-loop', name: 'Drawn loop', gpx: cleaned.gpx },
      { elevations: async (coords) => coords.map(() => 30), streets: async () => [] },
    );
    expect(built.data.stats.distanceM).toBeGreaterThan(drawn * 0.97);
    expect(built.data.stats.distanceM).toBeLessThan(drawn * 1.03);
    expect(built.data.kind).toBe('loop');
    expect(built.data.turns.length).toBeGreaterThanOrEqual(3);
  });
});
