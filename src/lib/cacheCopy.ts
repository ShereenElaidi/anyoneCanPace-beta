/**
 * Copies of server answers kept on this device (Cache Storage), so lists and
 * routes still open offline. Keys are paths under the app's own origin that
 * are never fetched, only used as cache keys. Every call fails quietly: a
 * full or blocked storage only means no offline copy.
 */
const hasCaches = () => typeof caches !== 'undefined';

export function cacheCopies(cacheName: string) {
  return {
    async put(key: string, value: unknown): Promise<void> {
      if (!hasCaches()) return;
      try {
        const cache = await caches.open(cacheName);
        await cache.put(key, new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } }));
      } catch {
        // Storage full or blocked: it still works while online.
      }
    },

    async read<T>(key: string): Promise<T | null> {
      if (!hasCaches()) return null;
      try {
        const res = await (await caches.open(cacheName)).match(key);
        return res ? ((await res.json()) as T) : null;
      } catch {
        return null;
      }
    },

    async remove(key: string): Promise<void> {
      if (!hasCaches()) return;
      try {
        await (await caches.open(cacheName)).delete(key);
      } catch {
        /* nothing to delete */
      }
    },

    /** Deletes every copy in this cache. */
    async clear(): Promise<void> {
      if (!hasCaches()) return;
      try {
        await caches.delete(cacheName);
      } catch {
        /* nothing to delete */
      }
    },
  };
}
