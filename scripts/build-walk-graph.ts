/**
 * Builds the walking graph used to draw routes on the map
 * (public/maps/walk-graph.bin.gz, see src/draw/walkGraph.ts) from
 * OpenStreetMap, through the Overpass API, for the area the app's offline
 * map covers.
 *
 *   npm run walk-graph              fetch (or reuse .cache/walk-graph/osm.json) and build
 *   npm run walk-graph -- --refresh fetch again even if a saved answer exists
 *
 * Re-run it when the map is re-cut (npm run map), then bump WALK_GRAPH_VERSION
 * in src/draw/loadGraph.ts so phones fetch the new file.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { MONTREAL_FILE_AREA } from '../src/sixk/map/mapArea.ts';
import { buildWalkGraph, decodeWalkGraph, encodeWalkGraph, type OsmElement } from '../src/draw/walkGraph.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = join(ROOT, '.cache', 'walk-graph', 'osm.json');
const OUT = join(ROOT, 'public', 'maps', 'walk-graph.bin.gz');
const OVERPASS_API = 'https://overpass-api.de/api/interpreter';

const bbox = MONTREAL_FILE_AREA;

async function fetchOsm(): Promise<{ elements: OsmElement[]; bbox: number[] }> {
  const [w, s, e, n] = bbox;
  const query = `[out:json][timeout:180];way["highway"](${s},${w},${n},${e});out body;>;out skel qt;`;
  console.log('Asking Overpass for every street and path in', bbox.join(','), '…');
  const res = await fetch(OVERPASS_API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'AnyoneCanPace walk graph builder' },
    body: `data=${encodeURIComponent(query)}`,
  });
  if (!res.ok) throw new Error(`Overpass answered ${res.status}. It's often busy: try again in a minute.`);
  const body = (await res.json()) as { elements?: OsmElement[]; remark?: string };
  if (!body.elements?.length) throw new Error(`Overpass sent no data${body.remark ? `: ${body.remark}` : ''}.`);
  return { elements: body.elements, bbox: [...bbox] };
}

let osm: { elements: OsmElement[]; bbox: number[] } | null = null;
if (existsSync(CACHE) && !process.argv.includes('--refresh')) {
  const saved = JSON.parse(readFileSync(CACHE, 'utf8')) as { elements: OsmElement[]; bbox: number[] };
  if (JSON.stringify(saved.bbox) === JSON.stringify(bbox)) {
    osm = saved;
    console.log('Using the saved Overpass answer (--refresh to fetch again).');
  }
}
if (!osm) {
  osm = await fetchOsm();
  mkdirSync(dirname(CACHE), { recursive: true });
  writeFileSync(CACHE, JSON.stringify(osm));
}

const graph = buildWalkGraph(osm.elements, bbox);
const raw = encodeWalkGraph(graph);
// Check the file reads back before writing it.
const back = decodeWalkGraph(raw);
if (back.lat.length !== graph.lat.length || back.targets.length !== graph.targets.length) throw new Error('The graph did not read back.');
const gz = gzipSync(raw, { level: 9 });
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, gz);
console.log(
  `Wrote ${OUT.replace(`${ROOT}/`, '')}: ${graph.lat.length.toLocaleString()} points, ${(graph.targets.length / 2).toLocaleString()} street pieces, ` +
    `${graph.names.length - 1} street names, ${(gz.length / 1024 / 1024).toFixed(2)} MB (${(raw.length / 1024 / 1024).toFixed(2)} MB unzipped).`,
);
