import { describe, expect, it } from 'vitest';
import { distanceM } from '../nav/geo';
import { createRouter } from './router';
import { buildWalkGraph, decodeWalkGraph, encodeWalkGraph, walkableKind, EDGE_KIND, type OsmElement } from './walkGraph';

/**
 * A small made-up neighbourhood: a 3 × 3 grid of streets 100 m apart
 * (nodes 1..9, row by row from the south-west), plus a sidewalk beside the
 * bottom street and a motorway nobody may run on.
 */
const LAT0 = 45.5;
const LON0 = -73.6;
const dLat = 100 / 111_320;
const dLon = 100 / (111_320 * Math.cos((LAT0 * Math.PI) / 180));
const node = (id: number, row: number, col: number): OsmElement =>
  ({ type: 'node', id, lat: LAT0 + row * dLat, lon: LON0 + col * dLon }) as OsmElement;
const way = (id: number, nodes: number[], tags: Record<string, string>): OsmElement => ({ type: 'way', id, nodes, tags }) as OsmElement;

const BBOX: [number, number, number, number] = [LON0 - 0.01, LAT0 - 0.01, LON0 + 0.01, LAT0 + 0.01];
const elements: OsmElement[] = [
  ...[0, 1, 2].flatMap((r) => [0, 1, 2].map((c) => node(1 + r * 3 + c, r, c))),
  node(20, -0.1, 0),
  node(21, -0.1, 2),
  node(30, 3, 0),
  node(31, 3, 2),
  way(100, [1, 2, 3], { highway: 'residential', name: 'Rue Sud' }),
  way(101, [4, 5, 6], { highway: 'residential', name: 'Rue Milieu' }),
  way(102, [7, 8, 9], { highway: 'residential', name: 'Rue Nord' }),
  way(103, [1, 4, 7], { highway: 'residential', name: 'Avenue Ouest' }),
  way(104, [2, 5, 8], { highway: 'residential', name: 'Avenue Centre' }),
  way(105, [3, 6, 9], { highway: 'residential', name: 'Avenue Est' }),
  way(106, [1, 20, 21, 3], { highway: 'footway', footway: 'sidewalk' }),
  way(107, [30, 31], { highway: 'motorway', name: 'Autoroute' }),
];

const graph = buildWalkGraph(elements, BBOX);
const router = createRouter(graph);
const at = (row: number, col: number) => ({ lat: LAT0 + row * dLat, lon: LON0 + col * dLon });

describe('walkableKind', () => {
  it('keeps streets and paths, leaves out motorways and private ways', () => {
    expect(walkableKind({ highway: 'residential' })).toBe(EDGE_KIND.street);
    expect(walkableKind({ highway: 'cycleway' })).toBe(EDGE_KIND.path);
    expect(walkableKind({ highway: 'footway', footway: 'sidewalk' })).toBe(EDGE_KIND.sidewalk);
    expect(walkableKind({ highway: 'steps' })).toBe(EDGE_KIND.steps);
    expect(walkableKind({ highway: 'motorway' })).toBeNull();
    expect(walkableKind({ highway: 'trunk' })).toBeNull();
    expect(walkableKind({ highway: 'trunk', foot: 'yes' })).toBe(EDGE_KIND.street);
    expect(walkableKind({ highway: 'service', access: 'private' })).toBeNull();
    expect(walkableKind({ highway: 'path', foot: 'no' })).toBeNull();
    expect(walkableKind({ highway: 'construction' })).toBeNull();
  });
});

describe('the graph file', () => {
  it('reads back exactly what was written', () => {
    const back = decodeWalkGraph(encodeWalkGraph(graph));
    expect(back.bbox).toEqual(graph.bbox);
    expect([...back.lat]).toEqual([...graph.lat]);
    expect([...back.lon]).toEqual([...graph.lon]);
    expect([...back.offsets]).toEqual([...graph.offsets]);
    expect([...back.targets]).toEqual([...graph.targets]);
    expect([...back.name]).toEqual([...graph.name]);
    expect([...back.kind]).toEqual([...graph.kind]);
    expect(back.names).toEqual(graph.names);
  });

  it('leaves out ways nobody may run on, and their nodes', () => {
    // 9 grid nodes + 2 sidewalk nodes; the motorway's two are gone.
    expect(graph.lat.length).toBe(11);
    expect(graph.names).not.toContain('Autoroute');
  });

  it('keeps only the main network: an island of paths nobody can reach is left out', () => {
    const withIsland = buildWalkGraph(
      [...elements, node(40, 1.5, 4), node(41, 1.5, 4.5), way(108, [40, 41], { highway: 'footway', name: 'Allée isolée' })],
      BBOX,
    );
    expect(withIsland.lat.length).toBe(11);
    expect(withIsland.names).not.toContain('Allée isolée');
  });

  it('refuses other files', () => {
    expect(() => decodeWalkGraph(new Uint8Array(64))).toThrow(/Not a walking graph/);
  });
});

describe('snap', () => {
  it('puts a click on the nearest street', () => {
    const s = router.snap({ lat: LAT0 + 1 * dLat + 20 / 111_320, lon: LON0 + 0.5 * dLon })!;
    expect(s.name).toBe('Rue Milieu');
    expect(s.offM).toBeCloseTo(20, 0);
    expect(distanceM(s.point, at(1, 0.5))).toBeLessThan(1);
  });

  it('prefers the street to a sidewalk beside it', () => {
    // 5 m south of Rue Sud, 5 m north of the sidewalk.
    const s = router.snap({ lat: LAT0 - 5 / 111_320, lon: LON0 + 0.5 * dLon })!;
    expect(s.name).toBe('Rue Sud');
  });

  it("doesn't snap far from every street or outside the area", () => {
    expect(router.snap({ lat: LAT0 + 5 * dLat, lon: LON0 + 5 * dLon })).toBeNull();
    expect(router.snap({ lat: 46, lon: -73 })).toBeNull();
    expect(router.covers({ lat: 46, lon: -73 })).toBe(false);
  });
});

describe('route', () => {
  it('follows the streets round the corner', () => {
    const leg = router.route(router.snap(at(0, 0.5))!, router.snap(at(1.5, 1))!)!;
    // 50 m east, then 150 m north up Avenue Centre.
    expect(leg.distanceM).toBeCloseTo(200, 0);
    expect(distanceM(leg.points[0], at(0, 0.5))).toBeLessThan(1);
    expect(distanceM(leg.points[leg.points.length - 1], at(1.5, 1))).toBeLessThan(1);
    expect(leg.points.some((p) => distanceM(p, at(0, 1)) < 1)).toBe(true);
  });

  it('goes straight along one street piece', () => {
    const leg = router.route(router.snap(at(2, 0.2))!, router.snap(at(2, 0.7))!)!;
    expect(leg.points).toHaveLength(2);
    expect(leg.distanceM).toBeCloseTo(50, 0);
  });

  it('keeps to the street rather than the sidewalk beside it', () => {
    const leg = router.route(router.snap(at(0, 0))!, router.snap(at(0, 2))!)!;
    expect(leg.distanceM).toBeCloseTo(200, 0);
    expect(leg.points.every((p) => Math.abs(p.lat - LAT0) < 1e-6)).toBe(true);
  });

  it('works backwards too, and the same', () => {
    const a = router.snap(at(0, 0.5))!;
    const b = router.snap(at(2, 1.5))!;
    expect(router.route(b, a)!.distanceM).toBeCloseTo(router.route(a, b)!.distanceM, 6);
  });

  it('finds nothing between streets that never meet', () => {
    const island = buildWalkGraph(
      [node(1, 0, 0), node(2, 0, 1), node(3, 2, 0), node(4, 2, 1), way(1, [1, 2], { highway: 'residential' }), way(2, [3, 4], { highway: 'residential' })],
      BBOX,
      { mainOnly: false },
    );
    const r = createRouter(island);
    expect(r.route(r.snap(at(0, 0.5))!, r.snap(at(2, 0.5))!)).toBeNull();
    // And the next search still works (the search state was reset).
    expect(r.route(r.snap(at(0, 0.2))!, r.snap(at(0, 0.8))!)!.distanceM).toBeCloseTo(60, 0);
  });
});
