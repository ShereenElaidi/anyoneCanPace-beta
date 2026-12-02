/**
 * Loads the walking graph (public/maps/walk-graph.bin.gz) for the drawing
 * screen, once per visit. Only fetched from our own site, only when someone
 * opens the drawing screen.
 */
import { createRouter, type Router } from './router';
import { decodeWalkGraph } from './walkGraph';

/** Bump when the graph is rebuilt (npm run walk-graph), so browsers fetch the new file. */
export const WALK_GRAPH_VERSION = '20261202';
export const WALK_GRAPH_FILE = 'maps/walk-graph.bin.gz';

let loading: Promise<Router> | null = null;

/** Unzips the file, unless a server already did (some send .gz files with Content-Encoding: gzip). */
export async function gunzip(bytes: ArrayBuffer): Promise<ArrayBuffer> {
  const head = new Uint8Array(bytes, 0, 2);
  if (head[0] !== 0x1f || head[1] !== 0x8b) return bytes;
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).arrayBuffer();
}

export function loadRouter(): Promise<Router> {
  if (!loading) {
    loading = (async () => {
      if (typeof DecompressionStream === 'undefined') throw new Error('This browser is too old to draw routes. Try an up-to-date one.');
      const res = await fetch(`${import.meta.env.BASE_URL}${WALK_GRAPH_FILE}?v=${WALK_GRAPH_VERSION}`);
      if (!res.ok) throw new Error('The street network didn’t download. Check the connection and try again.');
      return createRouter(decodeWalkGraph(await gunzip(await res.arrayBuffer())));
    })();
    loading.catch(() => {
      loading = null;
    });
  }
  return loading;
}
