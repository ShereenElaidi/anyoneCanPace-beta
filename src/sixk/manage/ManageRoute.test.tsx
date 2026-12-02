import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import piDayData from '../../data/routes/pi-day.json';
import piDayTrack from '../../data/routes/pi-day.geojson?raw';
import type { RouteData, TrackFeature } from '../../nav/types';
import { prepareRoute } from '../../nav/route';
import type { LoadedRoute } from '../data';
import ManageRoute from './ManageRoute';

// The turn editor's map needs WebGL, which jsdom doesn't have.
vi.mock('../../dev/routeEditor/EditorMap', () => ({ default: () => <div data-testid="editor-map" /> }));

const data = { ...(piDayData as unknown as RouteData), id: 'sam-loop', name: 'Sam Loop', verification: { status: 'unverified' as const } };
const track = JSON.parse(piDayTrack) as TrackFeature;

function loaded(library: LoadedRoute['library'], d: RouteData = data): LoadedRoute {
  return { data: d, track, prepared: prepareRoute(track.geometry.coordinates, d.turns), addedBy: { displayName: 'Sam', username: 'sam_runs' }, library };
}
const pacer = { status: 'live' as const, manage: { canEdit: true, canSeeHistory: true, isAdmin: false } };
const admin = { status: 'withdrawn' as const, manage: { canEdit: true, canSeeHistory: true, isAdmin: true } };

type Call = { method: string; path: string; body: any };
function mockApi(answer: (c: Call) => { status?: number; body: unknown } = () => ({ body: {} })) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init?: RequestInit) => {
      const c = { method: init?.method ?? 'GET', path, body: init?.body ? JSON.parse(String(init.body)) : undefined };
      calls.push(c);
      const r = answer(c);
      return new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: { 'content-type': 'application/json' } });
    }),
  );
  return calls;
}
afterEach(() => vi.unstubAllGlobals());

describe('managing a library route', () => {
  it('the pacer edits the details: trimmed, blank notes dropped, then the page reloads the route', async () => {
    const calls = mockApi(() => ({ body: { data, changed: true, verificationReset: false } }));
    const changed = vi.fn();
    render(<ManageRoute route={loaded(pacer)} onChanged={changed} />);
    fireEvent.click(screen.getByRole('button', { name: 'EDIT DETAILS' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: '  Sam Loop 2 ' } });
    fireEvent.change(screen.getByLabelText(/^Notes/), { target: { value: 'Water at km 3\n\n' } });
    fireEvent.click(screen.getByRole('button', { name: 'SAVE DETAILS' }));
    expect(await screen.findByText('Details saved.')).toBeTruthy();
    expect(calls[0]).toMatchObject({ method: 'PATCH', path: '/api/public/routes/sam-loop' });
    expect(calls[0].body).toMatchObject({ name: 'Sam Loop 2', notes: ['Water at km 3'] });
    expect(changed).toHaveBeenCalledWith('updated');
  });

  it('turns: a reviewed route warns that saving sends it back to unverified, and says so after', async () => {
    const reviewed = { ...data, verification: { status: 'desk-reviewed' as const, reviewer: 'Sam (@sam_runs)', date: '2026-11-30' } };
    const calls = mockApi(() => ({ body: { data, changed: true, verificationReset: true } }));
    render(<ManageRoute route={loaded(pacer, reviewed)} onChanged={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'EDIT TURNS' }));
    expect(screen.getByText(/sends it back to unverified/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/Street at the start/), { target: { value: 'Rue Clark' } });
    fireEvent.click(screen.getByRole('button', { name: 'SAVE TURNS' }));
    expect(await screen.findByText(/review went back to unverified/)).toBeTruthy();
    expect(calls[0].body).toMatchObject({ startStreet: 'Rue Clark', turns: data.turns });
  });

  it('review: field-verified sends the day it was run', async () => {
    const calls = mockApi(() => ({ body: { data } }));
    render(<ManageRoute route={loaded(pacer)} onChanged={() => {}} />);
    fireEvent.click(screen.getByLabelText(/Field-verified/));
    fireEvent.change(screen.getByLabelText('The day I ran it'), { target: { value: '2026-11-15' } });
    fireEvent.click(screen.getByRole('button', { name: 'SAVE REVIEW' }));
    expect(await screen.findByText('Review saved.')).toBeTruthy();
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/api/public/routes/sam-loop/review', body: { status: 'field-verified', ranOn: '2026-11-15' } });
  });

  it('withdrawing takes two taps; the pacer can’t restore or delete', async () => {
    const calls = mockApi(() => ({ body: { status: 'withdrawn' } }));
    const { rerender } = render(<ManageRoute route={loaded(pacer)} onChanged={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'WITHDRAW FROM THE LIBRARY' }));
    expect(calls).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'TAP AGAIN TO WITHDRAW' }));
    expect(await screen.findByText('Withdrawn from the library.')).toBeTruthy();
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/api/public/routes/sam-loop/withdraw' });

    rerender(<ManageRoute route={loaded({ ...pacer, status: 'withdrawn' })} onChanged={() => {}} />);
    expect(screen.getByText(/Withdrawn: hidden from the library/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /RESTORE/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /DELETE/ })).toBeNull();
  });

  it('the admin restores a withdrawn route, or deletes it after two taps', async () => {
    const calls = mockApi(() => ({ body: { ok: true, status: 'live' } }));
    const changed = vi.fn();
    render(<ManageRoute route={loaded(admin)} onChanged={changed} />);
    fireEvent.click(screen.getByRole('button', { name: 'DELETE FOR GOOD' }));
    expect(calls).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'TAP AGAIN: DELETE FOR GOOD' }));
    await waitFor(() => expect(changed).toHaveBeenCalledWith('deleted'));
    expect(calls[0]).toMatchObject({ method: 'DELETE', path: '/api/public/routes/sam-loop' });

    fireEvent.click(screen.getByRole('button', { name: 'RESTORE TO THE LIBRARY' }));
    await waitFor(() => expect(calls[1]).toMatchObject({ method: 'POST', path: '/api/public/routes/sam-loop/restore' }));
  });

  it('shows the server’s reason when a change is refused (an old admin sign-in)', async () => {
    mockApi(() => ({ status: 403, body: { error: 'sign-in-again', message: 'For admin changes, sign out and sign in again.' } }));
    render(<ManageRoute route={loaded(admin)} onChanged={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'RESTORE TO THE LIBRARY' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/sign in again/);
  });

  it('a demoted pacer only sees the change log, with who changed what', async () => {
    const calls = mockApi(() => ({
      body: {
        changes: [
          {
            id: 'c2',
            at: Date.UTC(2026, 11, 1, 15),
            summary: 'Edited name',
            by: { displayName: 'Shereen', username: 'shereen' },
            byAdmin: true,
            fields: [{ field: 'name', before: 'Sam Loop', after: 'Sam’s Loop' }],
          },
          { id: 'c1', at: Date.UTC(2026, 10, 30, 15), summary: 'Published', by: null, byAdmin: false, fields: [] },
        ],
      },
    }));
    render(<ManageRoute route={loaded({ status: 'live', manage: { canEdit: false, canSeeHistory: true, isAdmin: false } })} onChanged={() => {}} />);
    expect(screen.queryByRole('button', { name: 'EDIT DETAILS' })).toBeNull();
    expect(screen.getByText('Only the admin can change this route now.')).toBeTruthy();
    const log = screen.getByText('Change log').closest('details')!;
    log.open = true;
    fireEvent(log, new Event('toggle'));
    expect(await screen.findByText('Edited name')).toBeTruthy();
    expect(screen.getByText('Name: Sam Loop → Sam’s Loop')).toBeTruthy();
    expect(screen.getByText(/by Shereen \(@shereen\) \(admin\)/)).toBeTruthy();
    expect(screen.getByText(/by a deleted account/)).toBeTruthy();
    expect(calls[0].path).toBe('/api/public/routes/sam-loop/changes');
  });

  it('shows nothing to someone who can’t edit or see the log', () => {
    mockApi();
    const { container } = render(<ManageRoute route={loaded({ status: 'live', manage: { canEdit: false, canSeeHistory: false, isAdmin: false } })} onChanged={() => {}} />);
    expect(container.textContent).toBe('');
  });
});
