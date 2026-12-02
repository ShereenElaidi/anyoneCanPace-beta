/**
 * Finds the way along streets and paths between two points of a drawn route,
 * on the device, over the walking graph (walkGraph.ts). Pure: no DOM or
 * network.
 *
 * A click is first "snapped" to the nearest street or path (`snap`); the route
 * between two snapped points is the cheapest one (A*), where an edge costs its
 * length times its kind's weight (KIND_COST: sidewalks and steps cost a little
 * more, so routes keep to the street).
 */
import type { LatLon } from '../nav/geo.ts';
import { KIND_COST, type EdgeKind, type WalkGraph } from './walkGraph.ts';

/** A click farther than this from every street or path isn't snapped (metres). */
export const SNAP_MAX_M = 80;
/** Grid cell for finding nearby streets, metres. */
const CELL_M = 100;
const M_PER_DEG = 111_320;

export interface Router {
  graph: WalkGraph;
  /** Is the point inside the area the graph covers? */
  covers(p: LatLon): boolean;
  /** The nearest point on a street or path, or null if none is within `maxM`. */
  snap(p: LatLon, maxM?: number): Snap | null;
  /** The way between two snapped points along streets, or null if they aren't connected. */
  route(from: Snap, to: Snap): RoutedLeg | null;
}

/** A point on an edge between nodes a and b, `t` of the way from a. */
export interface Snap {
  a: number;
  b: number;
  t: number;
  point: LatLon;
  /** How far the click was from the street, metres. */
  offM: number;
  /** The edge's kind (cost) and street name. */
  kind: EdgeKind;
  name: string;
}

export interface RoutedLeg {
  points: LatLon[];
  /** Length along the streets, metres (local flat-earth measure, within 0.1 %). */
  distanceM: number;
}

/** Binary min-heap of node ids keyed by a priority. */
class Heap {
  private ids: number[] = [];
  private keys: number[] = [];
  get size() {
    return this.ids.length;
  }
  push(id: number, key: number) {
    const { ids, keys } = this;
    let i = ids.length;
    ids.push(id);
    keys.push(key);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (keys[p] <= key) break;
      ids[i] = ids[p];
      keys[i] = keys[p];
      i = p;
    }
    ids[i] = id;
    keys[i] = key;
  }
  pop(): [number, number] {
    const { ids, keys } = this;
    const top: [number, number] = [ids[0], keys[0]];
    const id = ids.pop()!;
    const key = keys.pop()!;
    const n = ids.length;
    if (n) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= n) break;
        if (c + 1 < n && keys[c + 1] < keys[c]) c++;
        if (keys[c] >= key) break;
        ids[i] = ids[c];
        keys[i] = keys[c];
        i = c;
      }
      ids[i] = id;
      keys[i] = key;
    }
    return top;
  }
}

/** Prepares the graph for snapping and routing (a grid of the edges; takes a moment for a city). */
export function createRouter(graph: WalkGraph): Router {
  const { lat, lon, offsets, targets, kind, name, names } = graph;
  const n = lat.length;
  const [w, s, e, nn] = graph.bbox;
  const cosLat = Math.cos((((s + nn) / 2) * Math.PI) / 180);
  // Local flat coordinates in metres.
  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    xs[i] = (lon[i] - w) * M_PER_DEG * cosLat;
    ys[i] = (lat[i] - s) * M_PER_DEG;
  }
  const toXY = (p: LatLon) => ({ x: (p.lon - w) * M_PER_DEG * cosLat, y: (p.lat - s) * M_PER_DEG });
  const toLatLon = (x: number, y: number): LatLon => ({ lat: s + y / M_PER_DEG, lon: w + x / (M_PER_DEG * cosLat) });

  // Grid of edge entries (each undirected edge once: from the lower node).
  const cols = Math.ceil(((e - w) * M_PER_DEG * cosLat) / CELL_M) + 1;
  const rows = Math.ceil(((nn - s) * M_PER_DEG) / CELL_M) + 1;
  const grid = new Map<number, number[]>();
  const cellOf = (x: number, y: number) => Math.max(0, Math.min(rows - 1, Math.floor(y / CELL_M))) * cols + Math.max(0, Math.min(cols - 1, Math.floor(x / CELL_M)));
  for (let i = 0; i < n; i++) {
    for (let k = offsets[i]; k < offsets[i + 1]; k++) {
      const j = targets[k];
      if (j < i) continue;
      const c0 = Math.floor(Math.min(xs[i], xs[j]) / CELL_M);
      const c1 = Math.floor(Math.max(xs[i], xs[j]) / CELL_M);
      const r0 = Math.floor(Math.min(ys[i], ys[j]) / CELL_M);
      const r1 = Math.floor(Math.max(ys[i], ys[j]) / CELL_M);
      for (let r = r0; r <= r1; r++) {
        for (let c = c0; c <= c1; c++) {
          const key = cellOf(c * CELL_M, r * CELL_M);
          const list = grid.get(key);
          if (list) list.push(k);
          else grid.set(key, [k]);
        }
      }
    }
  }
  // The node each entry starts from (entries are grouped by node).
  const from = new Uint32Array(targets.length);
  for (let i = 0; i < n; i++) for (let k = offsets[i]; k < offsets[i + 1]; k++) from[k] = i;

  const len = (i: number, j: number) => Math.hypot(xs[i] - xs[j], ys[i] - ys[j]);

  const covers = (p: LatLon) => p.lon >= w && p.lon <= e && p.lat >= s && p.lat <= nn;

  function snap(p: LatLon, maxM = SNAP_MAX_M): Snap | null {
    if (!covers(p)) return null;
    const { x, y } = toXY(p);
    const reach = Math.ceil(maxM / CELL_M);
    const cx = Math.floor(x / CELL_M);
    const cy = Math.floor(y / CELL_M);
    let best: { k: number; t: number; d: number } | null = null;
    for (let r = cy - reach; r <= cy + reach; r++) {
      if (r < 0 || r >= rows) continue;
      for (let c = cx - reach; c <= cx + reach; c++) {
        if (c < 0 || c >= cols) continue;
        for (const k of grid.get(r * cols + c) ?? []) {
          const i = from[k];
          const j = targets[k];
          const dx = xs[j] - xs[i];
          const dy = ys[j] - ys[i];
          const l2 = dx * dx + dy * dy;
          const t = l2 ? Math.max(0, Math.min(1, ((x - xs[i]) * dx + (y - ys[i]) * dy) / l2)) : 0;
          // A small penalty for sidewalks and steps, so a click on a street lands on the street.
          const d = Math.hypot(xs[i] + t * dx - x, ys[i] + t * dy - y) + (kind[k] === 0 || kind[k] === 1 ? 0 : 4);
          if (!best || d < best.d) best = { k, t, d };
        }
      }
    }
    if (!best) return null;
    const i = from[best.k];
    const j = targets[best.k];
    const px = xs[i] + best.t * (xs[j] - xs[i]);
    const py = ys[i] + best.t * (ys[j] - ys[i]);
    const offM = Math.hypot(px - x, py - y);
    if (offM > maxM) return null;
    return { a: i, b: j, t: best.t, point: toLatLon(px, py), offM, kind: kind[best.k] as EdgeKind, name: names[name[best.k]] };
  }

  // Reused between searches; `touched` says which entries to reset.
  const g = new Float64Array(n).fill(Infinity);
  const prev = new Int32Array(n).fill(-1);
  const closed = new Uint8Array(n);
  const touched: number[] = [];

  function route(a: Snap, b: Snap): RoutedLeg | null {
    const ax = toXY(a.point);
    const bx = toXY(b.point);
    const aCost = KIND_COST[a.kind];
    const bCost = KIND_COST[b.kind];
    const aLen = len(a.a, a.b);
    const bLen = len(b.a, b.b);
    // Both on the same street piece: straight along it may be best.
    const sameEdge = (a.a === b.a && a.b === b.b) || (a.a === b.b && a.b === b.a);
    let best = Infinity;
    let bestEnd = -1;
    if (sameEdge) best = Math.hypot(ax.x - bx.x, ax.y - bx.y) * aCost;
    // The cost to finish from each end of b's edge.
    const finish = new Map<number, number>([
      [b.a, b.t * bLen * bCost],
      [b.b, (1 - b.t) * bLen * bCost],
    ]);
    if (b.a === b.b) finish.set(b.a, 0);
    const h = (i: number) => Math.hypot(xs[i] - bx.x, ys[i] - bx.y);
    const heap = new Heap();
    const touch = (i: number, cost: number, p: number) => {
      if (g[i] === Infinity) touched.push(i);
      g[i] = cost;
      prev[i] = p;
      heap.push(i, cost + h(i));
    };
    touch(a.a, a.t * aLen * aCost, -1);
    if (a.b !== a.a) {
      const cb = (1 - a.t) * aLen * aCost;
      if (cb < g[a.b]) touch(a.b, cb, -1);
    }
    while (heap.size) {
      const [i, f] = heap.pop();
      if (f >= best) break;
      if (closed[i]) continue;
      closed[i] = 1;
      const end = finish.get(i);
      if (end !== undefined && g[i] + end < best) {
        best = g[i] + end;
        bestEnd = i;
      }
      for (let k = offsets[i]; k < offsets[i + 1]; k++) {
        const j = targets[k];
        if (closed[j]) continue;
        const cost = g[i] + len(i, j) * KIND_COST[kind[k] as EdgeKind];
        if (cost < g[j]) touch(j, cost, i);
      }
    }
    let result: RoutedLeg | null = null;
    if (best < Infinity) {
      const pts: LatLon[] = [a.point];
      if (bestEnd >= 0) {
        const chain: number[] = [];
        for (let i = bestEnd; i >= 0; i = prev[i]) chain.push(i);
        for (let c = chain.length - 1; c >= 0; c--) pts.push({ lat: lat[chain[c]], lon: lon[chain[c]] });
      }
      pts.push(b.point);
      // Drop repeats (a snap exactly on a node).
      const points = pts.filter((p, i) => i === 0 || p.lat !== pts[i - 1].lat || p.lon !== pts[i - 1].lon);
      let distanceM = 0;
      for (let i = 1; i < points.length; i++) {
        const p = toXY(points[i - 1]);
        const q = toXY(points[i]);
        distanceM += Math.hypot(q.x - p.x, q.y - p.y);
      }
      result = { points, distanceM };
    }
    for (const i of touched) {
      g[i] = Infinity;
      prev[i] = -1;
      closed[i] = 0;
    }
    touched.length = 0;
    return result;
  }

  return { graph, covers, snap, route };
}
