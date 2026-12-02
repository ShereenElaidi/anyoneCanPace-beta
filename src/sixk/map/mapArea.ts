/**
 * The areas the app's maps cover, [west, south, east, north]. Pure: the server
 * uses it too, to keep public routes where the map has streets (spec §4).
 */
export type Box = [number, number, number, number];

/** The one map file every phone downloads (public/maps/montreal.pmtiles, from its header). */
export const MONTREAL_FILE_AREA: Box = [-73.6402, 45.4166, -73.5386, 45.5373];

/** The Montréal–Québec City map in R2, for per-route maps (scripts/cut-map.ts --bbox). */
export const ROUTE_MAPS_AREA: Box = [-74.6, 45.0, -70.9, 47.0];

/** Is the box entirely inside the area? */
export const inside = (b: Box, area: Box) => b[0] >= area[0] && b[1] >= area[1] && b[2] <= area[2] && b[3] <= area[3];

/**
 * Where public routes may be: the Québec map once per-route maps are on,
 * otherwise the Montréal file's area (spec §4a, paused 2026-11-13).
 */
export const publicRouteArea = (routeMaps: boolean): Box => (routeMaps ? ROUTE_MAPS_AREA : MONTREAL_FILE_AREA);
