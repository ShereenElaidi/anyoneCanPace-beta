import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { LatLon } from '../nav/geo';
import { buildWalkGraph, type OsmElement } from './walkGraph';
import { createRouter } from './router';
import { clearDrawing, loadDrawing, saveDrawing } from './savedDrawing';
import DrawRoute from './DrawRoute';

// A street grid 100 m apart instead of the city's network (the real one is tested in scripts/).
const LAT0 = 45.5;
const LON0 = -73.6;
const dLat = 100 / 111_320;
const dLon = 100 / (111_320 * Math.cos((LAT0 * Math.PI) / 180));
const at = (row: number, col: number): LatLon => ({ lat: LAT0 + row * dLat, lon: LON0 + col * dLon });
const elements: OsmElement[] = [
  ...[0, 1, 2].flatMap((r) => [0, 1, 2].map((c) => ({ type: 'node', id: 1 + r * 3 + c, ...at(r, c) }) as OsmElement)),
  ...[
    [1, 2, 3],
    [4, 5, 6],
    [7, 8, 9],
    [1, 4, 7],
    [2, 5, 8],
    [3, 6, 9],
  ].map((nodes, i) => ({ type: 'way', id: 100 + i, nodes, tags: { highway: 'residential' } }) as OsmElement),
];
const router = createRouter(buildWalkGraph(elements, [LON0 - 0.01, LAT0 - 0.01, LON0 + 0.01, LAT0 + 0.01]));
vi.mock('./loadGraph', () => ({ loadRouter: async () => router }));
// The street map file is downloaded and read by MapLibre code: stand in for it.
vi.mock('../sixk/map/pmtilesProtocol', () => ({ montrealMapFile: async () => new Blob(), registerMapFile: () => 'pmtiles://test' }));

// The map needs WebGL: a stand-in with buttons that click where a person would.
vi.mock('./DrawMap', () => ({
  default: ({ onMapClick, points }: { onMapClick: (p: LatLon) => void; points: unknown[] }) => (
    <div>
      <p>map with {points.length} points</p>
      <button type="button" onClick={() => onMapClick(at(0, 0))}>
        CLICK SOUTH-WEST CORNER
      </button>
      <button type="button" onClick={() => onMapClick(at(2, 2))}>
        CLICK NORTH-EAST CORNER
      </button>
    </div>
  ),
}));

afterEach(() => {
  cleanup();
  clearDrawing();
});

async function drawTwoPoints() {
  fireEvent.click(await screen.findByRole('button', { name: 'CLICK SOUTH-WEST CORNER' }));
  fireEvent.click(screen.getByRole('button', { name: 'CLICK NORTH-EAST CORNER' }));
  // 200 m east and 200 m north along the streets.
  expect(screen.getByText('0.40 km')).toBeTruthy();
}

describe('the drawing is kept on the device', () => {
  it('closing and coming back carries on where it was left', async () => {
    const close = vi.fn();
    render(<DrawRoute onDrawn={() => {}} onCancel={close} />);
    await drawTwoPoints();
    fireEvent.change(screen.getByLabelText('Route name'), { target: { value: 'Grid loop' } });
    fireEvent.change(screen.getByLabelText('Aim for'), { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: 'STRAIGHT LINE' }));
    fireEvent.click(screen.getByRole('button', { name: 'CLOSE' }));
    expect(close).toHaveBeenCalled();
    cleanup();

    render(<DrawRoute onDrawn={() => {}} onCancel={() => {}} />);
    expect(await screen.findByText('map with 2 points')).toBeTruthy();
    expect(screen.getByText('0.40 km')).toBeTruthy();
    expect(screen.getByText(/Picked up your drawing/)).toBeTruthy();
    expect((screen.getByLabelText('Route name') as HTMLInputElement).value).toBe('Grid loop');
    expect((screen.getByLabelText('Aim for') as HTMLSelectElement).value).toBe('5');
    expect(screen.getByRole('button', { name: 'STRAIGHT LINE' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('CLEAR (two taps) discards it', async () => {
    render(<DrawRoute onDrawn={() => {}} onCancel={() => {}} />);
    await drawTwoPoints();
    expect(loadDrawing()?.points).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'CLEAR' }));
    expect(loadDrawing()?.points).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'CLEAR ALL?' }));
    expect(loadDrawing()).toBeNull();
  });
});

describe('savedDrawing', () => {
  it('keeps points, name, target and mode, and drops an empty drawing', () => {
    saveDrawing({ points: [{ ...at(0, 0), follow: true }], name: 'A', target: 6, follow: false }, 123);
    expect(loadDrawing()).toEqual({ points: [{ ...at(0, 0), follow: true }], name: 'A', target: 6, follow: false, savedAt: 123 });
    saveDrawing({ points: [], name: '  ', target: 6, follow: true });
    expect(loadDrawing()).toBeNull();
  });

  it('ignores a damaged saved value', () => {
    localStorage.setItem(`anyonecanpace:drawing:${import.meta.env.BASE_URL}`, JSON.stringify({ v: 1, points: [{ lat: 'x', lon: 2, follow: true }] }));
    expect(loadDrawing()).toBeNull();
    localStorage.setItem(`anyonecanpace:drawing:${import.meta.env.BASE_URL}`, '{not json');
    expect(loadDrawing()).toBeNull();
  });
});
