/**
 * The map on the drawing screen: the street map (the app's Montréal map
 * file, the same area as the walking graph), the drawn line, and a draggable
 * marker per point. Clicking the map adds a point; clicking the line adds one
 * in the middle of that leg.
 */
import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import { Map as MapLibreMap, Marker, setWorkerUrl, type GeoJSONSource } from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import 'maplibre-gl/dist/maplibre-gl.css';
import type { LatLon } from '../nav/geo';
import { BRAND, buildStyle } from '../sixk/map/mapStyle';
import type { Leg, Waypoint } from './drawing';

setWorkerUrl(workerUrl);

type Box = [number, number, number, number];

interface Props {
  /** The street map for the style (pmtilesProtocol.ts registerMapFile). */
  basemap: string;
  area: Box;
  start: LatLon;
  points: Waypoint[];
  legs: Leg[];
  selected: number | null;
  loop: boolean;
  onMapClick: (p: LatLon) => void;
  onLegClick: (leg: number, p: LatLon) => void;
  onPointClick: (index: number) => void;
  onPointMove: (index: number, p: LatLon) => void;
  /** Filled in once the map is up: where the middle of the map is (the phone's crosshair). */
  centerRef: MutableRefObject<(() => LatLon) | null>;
}

const EMPTY = { type: 'FeatureCollection' as const, features: [] };

/** Everything outside the area, greyed: drawing works only inside it. */
function outside([w, s, e, n]: Box) {
  return {
    type: 'Feature' as const,
    properties: {},
    geometry: {
      type: 'Polygon' as const,
      coordinates: [
        [
          [-180, -85],
          [180, -85],
          [180, 85],
          [-180, 85],
          [-180, -85],
        ],
        [
          [w, s],
          [w, n],
          [e, n],
          [e, s],
          [w, s],
        ],
      ],
    },
  };
}

function legsGeoJson(legs: Leg[]) {
  return {
    type: 'FeatureCollection' as const,
    features: legs.map((leg, i) => ({
      type: 'Feature' as const,
      properties: { leg: i, straight: leg.straight ? 1 : 0, failed: leg.failed ? 1 : 0 },
      geometry: { type: 'LineString' as const, coordinates: leg.points.map((p) => [p.lon, p.lat]) },
    })),
  };
}

export default function DrawMap(props: Props) {
  const { basemap, area, start, points, legs, selected, loop, centerRef } = props;
  const box = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const markers = useRef<Marker[]>([]);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState('');
  // The latest callbacks, for handlers set up once.
  const cb = useRef(props);
  cb.current = props;

  useEffect(() => {
    if (!box.current) return;
    const glyphs = `${location.origin}${import.meta.env.BASE_URL}maps/fonts/{fontstack}/{range}.pbf`;
    let map: MapLibreMap;
    try {
      map = new MapLibreMap({
        container: box.current,
        style: buildStyle(basemap, glyphs),
        // A drawing carried on from before opens showing all of it; a new one at the start.
        ...(points.length > 1
          ? {
              bounds: [
                [Math.min(...points.map((p) => p.lon)), Math.min(...points.map((p) => p.lat))],
                [Math.max(...points.map((p) => p.lon)), Math.max(...points.map((p) => p.lat))],
              ] as [[number, number], [number, number]],
              fitBoundsOptions: { padding: 60, maxZoom: 16 },
            }
          : { center: [start.lon, start.lat] as [number, number], zoom: 15 }),
        minZoom: 11,
        maxZoom: 19,
        maxBounds: [
          [area[0] - 0.05, area[1] - 0.03],
          [area[2] + 0.05, area[3] + 0.03],
        ],
        dragRotate: false,
        pitchWithRotate: false,
        attributionControl: { compact: true },
      });
    } catch (err) {
      setFailed(err instanceof Error ? err.message : String(err));
      return;
    }
    map.touchZoomRotate.disableRotation();
    mapRef.current = map;
    if (import.meta.env.DEV) (window as unknown as { drawMap?: MapLibreMap }).drawMap = map;
    centerRef.current = () => {
      const c = map.getCenter();
      return { lat: c.lat, lon: c.lng };
    };
    map.on('load', () => {
      map.addSource('draw-outside', { type: 'geojson', data: outside(area) });
      map.addLayer({ id: 'draw-outside', type: 'fill', source: 'draw-outside', paint: { 'fill-color': BRAND.asphalt, 'fill-opacity': 0.25 } });
      map.addSource('draw-legs', { type: 'geojson', data: EMPTY });
      map.addLayer({
        id: 'draw-casing',
        type: 'line',
        source: 'draw-legs',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': BRAND.paper, 'line-width': 9 },
      });
      map.addLayer({
        id: 'draw-line',
        type: 'line',
        source: 'draw-legs',
        filter: ['==', ['get', 'straight'], 0],
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': BRAND.navy, 'line-width': 5 },
      });
      map.addLayer({
        id: 'draw-straight',
        type: 'line',
        source: 'draw-legs',
        filter: ['==', ['get', 'straight'], 1],
        layout: { 'line-cap': 'butt' },
        paint: {
          'line-color': ['case', ['==', ['get', 'failed'], 1], '#a3261b', BRAND.navy],
          'line-width': 4,
          'line-dasharray': [2, 1.5],
        },
      });
      // Invisible and wide: easier to click the line.
      map.addLayer({ id: 'draw-hit', type: 'line', source: 'draw-legs', paint: { 'line-color': '#000', 'line-opacity': 0, 'line-width': 18 } });
      setReady(true);
    });
    map.on('click', (e) => {
      const p = { lat: e.lngLat.lat, lon: e.lngLat.lng };
      const hit = map.queryRenderedFeatures(e.point, { layers: ['draw-hit'] })[0];
      if (hit && typeof hit.properties?.leg === 'number') cb.current.onLegClick(hit.properties.leg, p);
      else cb.current.onMapClick(p);
    });
    map.on('mouseenter', 'draw-hit', () => (map.getCanvas().style.cursor = 'copy'));
    map.on('mouseleave', 'draw-hit', () => (map.getCanvas().style.cursor = ''));
    map.on('error', (e) => console.warn('Draw map', e.error?.message));
    return () => {
      markers.current.forEach((m) => m.remove());
      markers.current = [];
      centerRef.current = null;
      map.remove();
      mapRef.current = null;
      setReady(false);
    };
    // The map is made once; the start and the points only set where it first opens.
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    (map.getSource('draw-legs') as GeoJSONSource).setData(legsGeoJson(legs));
  }, [ready, legs]);

  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    markers.current.forEach((m) => m.remove());
    markers.current = [];
    const last = points.length - 1;
    points.forEach((p, i) => {
      // A loop's last point sits on the start: only the start is shown there.
      if (loop && i === last) return;
      const div = document.createElement('button');
      div.type = 'button';
      const isStart = i === 0;
      const isEnd = i === last && last > 0;
      div.className = `draw-pin${isStart ? ' draw-pin--start' : isEnd ? ' draw-pin--end' : ''}${i === selected ? ' is-selected' : ''}`;
      div.textContent = isStart ? (loop ? 'START · FINISH' : 'START') : isEnd ? 'FINISH' : '';
      div.setAttribute('aria-label', isStart ? 'Start point' : isEnd ? 'Finish point' : `Point ${i + 1}`);
      div.addEventListener('click', (e) => {
        e.stopPropagation();
        cb.current.onPointClick(i);
      });
      const marker = new Marker({ element: div, draggable: true }).setLngLat([p.lon, p.lat]).addTo(map);
      marker.on('dragend', () => {
        const ll = marker.getLngLat();
        cb.current.onPointMove(i, { lat: ll.lat, lon: ll.lng });
      });
      markers.current.push(marker);
    });
  }, [ready, points, selected, loop]);

  if (failed) return <p className="re-problem">The map didn’t load ({failed}).</p>;
  return (
    <div
      ref={box}
      className="draw__map"
      role="application"
      aria-label="Map for drawing a route: click to add a point, drag a point to move it, click the line to add a point in the middle"
    />
  );
}
