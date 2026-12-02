/**
 * The one `pmtiles://` reader every map in the app shares. MapLibre keeps one
 * handler per protocol name, so two maps each registering their own would
 * leave the first one reading from a reader that's no longer used (a blank
 * map). Import MapLibre-using code only: this module loads MapLibre.
 */
import { addProtocol } from 'maplibre-gl';
import { PMTiles, Protocol, type RangeResponse, type Source } from 'pmtiles';
import { mapUrl, readSavedMap, saveMap } from './offlineMap';

let protocol: Protocol | null = null;

export function pmtilesProtocol(): Protocol {
  if (!protocol) {
    protocol = new Protocol();
    addProtocol('pmtiles', protocol.tile);
  }
  return protocol;
}

/** Reads byte ranges from a copy of the map file held as a Blob (saved in Cache Storage, or downloaded). */
export class BlobSource implements Source {
  private readonly blob: Blob;
  private readonly key: string;
  constructor(blob: Blob, key: string) {
    this.blob = blob;
    this.key = key;
  }
  getKey() {
    return this.key;
  }
  async getBytes(offset: number, length: number): Promise<RangeResponse> {
    return { data: await this.blob.slice(offset, offset + length).arrayBuffer() };
  }
}

/**
 * The whole Montréal map file, for a map someone is about to use (drawing a
 * route, checking its turns). Reading it straight from the server needs range
 * requests, which Cloudflare Pages doesn't answer (it sends the whole file),
 * so: the saved copy; else save it now (the same copy the Route Library keeps
 * for offline use); else, where it can't be kept (a private window, no
 * space), download it for this visit only.
 */
export async function montrealMapFile(): Promise<Blob> {
  const saved = (await readSavedMap()) ?? (await saveMap().then(readSavedMap));
  if (saved) return saved;
  const res = await fetch(mapUrl());
  if (!res.ok) throw new Error('The street map didn’t download. Check the connection and try again.');
  return res.blob();
}

/** Registers the map file with the shared reader; returns the style's basemap URL. */
export function registerMapFile(file: Blob): string {
  const key = mapUrl();
  pmtilesProtocol().add(new PMTiles(new BlobSource(file, key)));
  return `pmtiles://${key}`;
}

