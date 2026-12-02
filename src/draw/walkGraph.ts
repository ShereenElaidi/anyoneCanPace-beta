/**
 * The walking graph for drawing routes: every street and path people can run
 * on inside the offline map's area, from OpenStreetMap. Built once by
 * `npm run walk-graph` (scripts/build-walk-graph.ts) into
 * `public/maps/walk-graph.bin.gz`, read by the app only on the drawing screen,
 * where the route between two points is found on the device (router.ts). No
 * routing service is ever asked.
 *
 * Pure: no file system, network or DOM. The script and the app share it.
 */

/** Bump when the file's layout changes (the app refuses other versions). */
export const WALK_GRAPH_FORMAT = 1;
const MAGIC = 0x47504341; // "ACPG"

/** What kind of way an edge is on: decides its cost when finding a route. */
export const EDGE_KIND = {
  street: 0,
  path: 1,
  sidewalk: 2,
  steps: 3,
  service: 4,
} as const;
export type EdgeKind = (typeof EDGE_KIND)[keyof typeof EDGE_KIND];

/**
 * How much longer than its length an edge "feels". Sidewalks drawn beside a
 * street cost a little more, so routes keep to the street itself (which has a
 * name for the turn cues, and no zigzag at each crossing); steps and alleys
 * (service roads, parking aisles) are used only when they save a lot.
 */
export const KIND_COST: Record<EdgeKind, number> = { 0: 1, 1: 1, 2: 1.2, 3: 2, 4: 1.4 };

/** The graph as stored: nodes, and for each node the edges leaving it (both ways: walking ignores one-way streets). */
export interface WalkGraph {
  /** [west, south, east, north] the graph was built for. */
  bbox: [number, number, number, number];
  /** Node positions, degrees. */
  lat: Float64Array;
  lon: Float64Array;
  /** Edges leaving node i are entries offsets[i] .. offsets[i + 1] - 1. */
  offsets: Uint32Array;
  targets: Uint32Array;
  /** Index into `names` per edge entry (0 = no name). */
  name: Uint16Array;
  kind: Uint8Array;
  /** names[0] is ''. */
  names: string[];
}

// ---------- which OpenStreetMap ways count ----------

type Tags = Record<string, string | undefined>;

const ROADS = new Set([
  'primary',
  'primary_link',
  'secondary',
  'secondary_link',
  'tertiary',
  'tertiary_link',
  'unclassified',
  'residential',
  'living_street',
  'road',
]);
const PATHS = new Set(['footway', 'path', 'pedestrian', 'cycleway', 'track', 'bridleway']);
const NO = new Set(['no', 'private', 'use_sidepath']);
const FOOT_OK = new Set(['yes', 'designated', 'permissive']);

/** The kind of a way people may run on, or null if they may not (motorways, private ways, foot=no…). */
export function walkableKind(tags: Tags): EdgeKind | null {
  const hw = tags.highway;
  if (!hw) return null;
  if (tags.area === 'yes' && hw !== 'pedestrian') return null;
  const foot = tags.foot ?? '';
  if (NO.has(foot)) return null;
  if (NO.has(tags.access ?? '') && !FOOT_OK.has(foot)) return null;
  if (tags.indoor === 'yes' || hw === 'corridor') return null;
  if (hw === 'steps') return EDGE_KIND.steps;
  if (hw === 'footway' && (tags.footway === 'sidewalk' || tags.footway === 'crossing' || tags.footway === 'traffic_island')) {
    return EDGE_KIND.sidewalk;
  }
  if (PATHS.has(hw)) return EDGE_KIND.path;
  if (ROADS.has(hw)) return EDGE_KIND.street;
  if (hw === 'service') return EDGE_KIND.service;
  // Motorways and trunk roads only when a sign says people may walk there.
  if ((hw === 'trunk' || hw === 'trunk_link') && FOOT_OK.has(foot)) return EDGE_KIND.street;
  return null;
}

// ---------- building from an Overpass answer ----------

interface OsmNode {
  type: 'node';
  id: number;
  lat: number;
  lon: number;
}
interface OsmWay {
  type: 'way';
  id: number;
  nodes: number[];
  tags?: Tags;
}
export type OsmElement = OsmNode | OsmWay | { type: string; id: number };

/**
 * The graph from an Overpass answer (`way[highway](bbox);out body;>;out skel qt;`).
 * Nodes are sorted along a Z-order curve, so nearby nodes sit together in the
 * file (smaller once gzipped, and quicker to search).
 *
 * Only the biggest connected network is kept (`mainOnly`): small islands (a
 * plaza's paths, a courtyard, a piece cut off at the map's edge) can't be
 * reached from anywhere, and a click snapped onto one could never be routed.
 */
export function buildWalkGraph(elements: OsmElement[], bbox: WalkGraph['bbox'], { mainOnly = true } = {}): WalkGraph {
  const coords = new Map<number, [number, number]>();
  for (const e of elements) if (e.type === 'node') coords.set(e.id, [(e as OsmNode).lat, (e as OsmNode).lon]);

  const names = [''];
  const nameIndex = new Map<string, number>([['', 0]]);
  const nameOf = (n: string | undefined) => {
    const key = (n ?? '').trim();
    let i = nameIndex.get(key);
    if (i === undefined) {
      i = names.length;
      names.push(key);
      nameIndex.set(key, i);
    }
    return i;
  };

  // Undirected edges between OSM node ids, keeping the cheapest kind when two ways share a pair.
  const edges = new Map<string, { a: number; b: number; kind: EdgeKind; name: number }>();
  for (const e of elements) {
    if (e.type !== 'way') continue;
    const way = e as OsmWay;
    const kind = walkableKind(way.tags ?? {});
    if (kind === null) continue;
    const name = nameOf(way.tags?.name);
    for (let i = 1; i < way.nodes.length; i++) {
      let a = way.nodes[i - 1];
      let b = way.nodes[i];
      if (a === b || !coords.has(a) || !coords.has(b)) continue;
      if (a > b) [a, b] = [b, a];
      const key = `${a}:${b}`;
      const had = edges.get(key);
      if (!had || KIND_COST[kind] < KIND_COST[had.kind] || (KIND_COST[kind] === KIND_COST[had.kind] && !names[had.name] && names[name])) {
        edges.set(key, { a, b, kind, name });
      }
    }
  }

  if (mainOnly) {
    // Connected networks, by union-find over the edges; keep the biggest.
    const parent = new Map<number, number>();
    const root = (x: number): number => {
      let r = x;
      while (parent.has(r) && parent.get(r) !== r) r = parent.get(r)!;
      let c = x;
      while (c !== r) {
        const next = parent.get(c)!;
        parent.set(c, r);
        c = next;
      }
      return r;
    };
    for (const { a, b } of edges.values()) {
      if (!parent.has(a)) parent.set(a, a);
      if (!parent.has(b)) parent.set(b, b);
      const ra = root(a);
      const rb = root(b);
      if (ra !== rb) parent.set(ra, rb);
    }
    const size = new Map<number, number>();
    for (const id of parent.keys()) size.set(root(id), (size.get(root(id)) ?? 0) + 1);
    let main = -1;
    for (const [r, n] of size) if (main < 0 || n > size.get(main)!) main = r;
    for (const [key, ed] of edges) if (root(ed.a) !== main) edges.delete(key);
    // Only the names still in use.
    const kept = [''];
    const remap = new Map<number, number>([[0, 0]]);
    for (const ed of edges.values()) {
      if (!remap.has(ed.name)) {
        remap.set(ed.name, kept.length);
        kept.push(names[ed.name]);
      }
      ed.name = remap.get(ed.name)!;
    }
    names.splice(0, names.length, ...kept);
  }

  // Only nodes on a kept edge, in Z-order.
  const used = new Set<number>();
  for (const { a, b } of edges.values()) used.add(a).add(b);
  const [w, s, e, n] = bbox;
  const zKey = (id: number) => {
    const [la, lo] = coords.get(id)!;
    const x = Math.max(0, Math.min(65535, Math.round(((lo - w) / (e - w)) * 65535)));
    const y = Math.max(0, Math.min(65535, Math.round(((la - s) / (n - s)) * 65535)));
    let z = 0;
    for (let bit = 15; bit >= 0; bit--) z = z * 4 + ((((y >> bit) & 1) << 1) | ((x >> bit) & 1));
    return z;
  };
  const order = [...used].map((id) => ({ id, z: zKey(id) })).sort((p, q) => p.z - q.z || p.id - q.id);
  const index = new Map<number, number>();
  order.forEach((o, i) => index.set(o.id, i));

  const count = order.length;
  const degree = new Uint32Array(count);
  for (const { a, b } of edges.values()) {
    degree[index.get(a)!]++;
    degree[index.get(b)!]++;
  }
  const offsets = new Uint32Array(count + 1);
  for (let i = 0; i < count; i++) offsets[i + 1] = offsets[i] + degree[i];
  const fill = offsets.slice(0, count);
  const total = offsets[count];
  const targets = new Uint32Array(total);
  const name = new Uint16Array(total);
  const kind = new Uint8Array(total);
  const put = (from: number, to: number, k: EdgeKind, nm: number) => {
    const at = fill[from]++;
    targets[at] = to;
    kind[at] = k;
    name[at] = nm;
  };
  for (const ed of edges.values()) {
    const ia = index.get(ed.a)!;
    const ib = index.get(ed.b)!;
    put(ia, ib, ed.kind, ed.name);
    put(ib, ia, ed.kind, ed.name);
  }
  if (names.length > 65535) throw new Error('Too many street names for the graph format.');

  const lat = new Float64Array(count);
  const lon = new Float64Array(count);
  order.forEach((o, i) => {
    // Stored to a millionth of a degree (about 10 cm), so round here too: the decoded graph is identical.
    const [la, lo] = coords.get(o.id)!;
    lat[i] = Math.round(la * 1e6) / 1e6;
    lon[i] = Math.round(lo * 1e6) / 1e6;
  });
  return { bbox, lat, lon, offsets, targets, name, kind, names };
}

// ---------- the file ----------

/**
 * Binary layout, little-endian:
 *   u32 magic, u32 format, u32 nodes, u32 entries, f64 × 4 bbox,
 *   i32 × nodes lat deltas (millionths of a degree), i32 × nodes lon deltas,
 *   u32 × nodes degree, u32 × entries targets (as differences from the node, i32),
 *   u16 × entries name, u8 × entries kind, then the names as UTF-8 JSON.
 * Deltas keep the numbers small, so the gzipped file is much smaller.
 */
export function encodeWalkGraph(g: WalkGraph): Uint8Array {
  const n = g.lat.length;
  const m = g.targets.length;
  const namesBytes = new TextEncoder().encode(JSON.stringify(g.names));
  const size = 16 + 32 + n * 4 * 3 + m * 4 + m * 2 + m + 4 + namesBytes.length;
  const buf = new ArrayBuffer(size);
  const dv = new DataView(buf);
  let at = 0;
  const u32 = (v: number) => {
    dv.setUint32(at, v, true);
    at += 4;
  };
  const i32 = (v: number) => {
    dv.setInt32(at, v, true);
    at += 4;
  };
  u32(MAGIC);
  u32(WALK_GRAPH_FORMAT);
  u32(n);
  u32(m);
  for (const v of g.bbox) {
    dv.setFloat64(at, v, true);
    at += 8;
  }
  let prev = 0;
  for (let i = 0; i < n; i++) {
    const v = Math.round(g.lat[i] * 1e6);
    i32(v - prev);
    prev = v;
  }
  prev = 0;
  for (let i = 0; i < n; i++) {
    const v = Math.round(g.lon[i] * 1e6);
    i32(v - prev);
    prev = v;
  }
  for (let i = 0; i < n; i++) u32(g.offsets[i + 1] - g.offsets[i]);
  for (let i = 0; i < n; i++) for (let k = g.offsets[i]; k < g.offsets[i + 1]; k++) i32(g.targets[k] - i);
  for (let k = 0; k < m; k++) {
    dv.setUint16(at, g.name[k], true);
    at += 2;
  }
  for (let k = 0; k < m; k++) dv.setUint8(at++, g.kind[k]);
  u32(namesBytes.length);
  new Uint8Array(buf, at).set(namesBytes);
  return new Uint8Array(buf);
}

/** Reads a file written by encodeWalkGraph. Throws on anything else. */
export function decodeWalkGraph(bytes: ArrayBuffer | Uint8Array): WalkGraph {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let at = 0;
  const u32 = () => {
    const v = dv.getUint32(at, true);
    at += 4;
    return v;
  };
  const i32 = () => {
    const v = dv.getInt32(at, true);
    at += 4;
    return v;
  };
  if (u8.byteLength < 48 || u32() !== MAGIC) throw new Error('Not a walking graph file.');
  const format = u32();
  if (format !== WALK_GRAPH_FORMAT) throw new Error(`Walking graph format ${format}, expected ${WALK_GRAPH_FORMAT}.`);
  const n = u32();
  const m = u32();
  const bbox = [0, 0, 0, 0].map(() => {
    const v = dv.getFloat64(at, true);
    at += 8;
    return v;
  }) as WalkGraph['bbox'];
  const lat = new Float64Array(n);
  const lon = new Float64Array(n);
  let acc = 0;
  for (let i = 0; i < n; i++) lat[i] = (acc += i32()) / 1e6;
  acc = 0;
  for (let i = 0; i < n; i++) lon[i] = (acc += i32()) / 1e6;
  const offsets = new Uint32Array(n + 1);
  for (let i = 0; i < n; i++) offsets[i + 1] = offsets[i] + u32();
  if (offsets[n] !== m) throw new Error('Walking graph file is damaged.');
  const targets = new Uint32Array(m);
  for (let i = 0; i < n; i++) for (let k = offsets[i]; k < offsets[i + 1]; k++) targets[k] = i + i32();
  const name = new Uint16Array(m);
  for (let k = 0; k < m; k++) {
    name[k] = dv.getUint16(at, true);
    at += 2;
  }
  const kind = u8.slice(at, at + m);
  at += m;
  const len = u32();
  const names = JSON.parse(new TextDecoder().decode(u8.subarray(at, at + len))) as string[];
  return { bbox, lat, lon, offsets, targets, name, kind, names };
}
