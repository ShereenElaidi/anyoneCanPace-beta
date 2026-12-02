/**
 * The drawing in progress, kept on this device (localStorage) so closing the
 * drawing screen, leaving the app or reloading never loses it. Only the
 * points someone placed are kept (a few KB), not the lines between them:
 * those are found again when the drawing opens. Cleared when the drawing is
 * built into a draft, when it's cleared, and on sign-out (with the drafts).
 */
import type { Waypoint } from './drawing.ts';

export interface SavedDrawing {
  points: Waypoint[];
  name: string;
  /** Distance aimed for, km (0 = none). */
  target: number;
  /** Whether new points follow the streets. */
  follow: boolean;
  savedAt: number;
}

const FORMAT = 1;
/** More points than anyone draws by hand; a bigger saved value is treated as damaged. */
const MAX_POINTS = 2000;

const key = () => `anyonecanpace:drawing:${import.meta.env.BASE_URL}`;

const isPoint = (p: unknown): p is Waypoint => {
  const w = p as Waypoint;
  return (
    typeof w === 'object' &&
    w !== null &&
    Number.isFinite(w.lat) &&
    Number.isFinite(w.lon) &&
    Math.abs(w.lat) <= 90 &&
    Math.abs(w.lon) <= 180 &&
    typeof w.follow === 'boolean'
  );
};

/** The saved drawing, or null if there's none (or it can't be read). */
export function loadDrawing(): SavedDrawing | null {
  try {
    const raw = localStorage.getItem(key());
    if (!raw) return null;
    const d = JSON.parse(raw) as Partial<SavedDrawing> & { v?: number };
    if (d.v !== FORMAT || !Array.isArray(d.points) || d.points.length > MAX_POINTS || !d.points.every(isPoint)) return null;
    return {
      points: d.points.map(({ lat, lon, follow }) => ({ lat, lon, follow })),
      name: typeof d.name === 'string' ? d.name : '',
      target: typeof d.target === 'number' && Number.isFinite(d.target) && d.target >= 0 ? d.target : 0,
      follow: d.follow !== false,
      savedAt: typeof d.savedAt === 'number' ? d.savedAt : 0,
    };
  } catch {
    return null;
  }
}

/** Keeps the drawing; an empty one (no points, no name) is removed instead. */
export function saveDrawing(d: Omit<SavedDrawing, 'savedAt'>, now = Date.now()): void {
  try {
    if (!d.points.length && !d.name.trim()) return clearDrawing();
    localStorage.setItem(key(), JSON.stringify({ v: FORMAT, ...d, savedAt: now }));
  } catch {
    // Storage full or blocked: the drawing lasts until the screen closes.
  }
}

export function clearDrawing(): void {
  try {
    localStorage.removeItem(key());
  } catch {
    /* nothing saved */
  }
}
