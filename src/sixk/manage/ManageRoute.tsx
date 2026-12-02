/**
 * Managing a public-library route from its page (design/backend-v1-spec.md §2,
 * step 3d): its pacer owner and the admin edit the details and turns, review
 * it, withdraw it; the admin also restores and deletes. The owner and the admin
 * see its change log. Accounts builds only, loaded when the route page needs it.
 */
import { useEffect, useState } from 'react';
import {
  ApiError,
  deletePublicRoute,
  editPublicRoute,
  listRouteChanges,
  restorePublicRoute,
  reviewPublicRoute,
  withdrawPublicRoute,
  type ReviewChoice,
  type RouteChange,
  type RouteEdits,
} from '../../account/api';
import { validateTurns } from '../../dev/routeEditor/edits';
import { normalizeTurns } from '../../dev/routeEditor/turnEdit';
import { TurnEditor } from '../../dev/routeEditor/TurnEditor';
import { DetailsFields, type Details } from '../../myRoutes/DetailsFields';
import { verificationText } from '../../nav/verification';
import type { Turn } from '../../nav/types';
import { localDate } from '../../weather/runTime';
import { validateDescription } from '../describe';
import type { LoadedRoute } from '../data';
import '../../dev/routeEditor/editor.css';
import '../../account/account.css';

export type Changed = 'updated' | 'deleted';

interface Props {
  route: LoadedRoute;
  onChanged: (what: Changed) => void;
}

type Mode = 'menu' | 'details' | 'turns';

const errorText = (err: unknown) => {
  if (err instanceof ApiError) {
    const problems = Array.isArray(err.body.problems) ? (err.body.problems as string[]).slice(0, 3) : [];
    return problems.length ? `${err.message} ${problems.join('; ')}.` : err.message;
  }
  return 'Something went wrong. Try again.';
};

export default function ManageRoute({ route, onChanged }: Props) {
  const { data } = route;
  const manage = route.library?.manage;
  const withdrawn = route.library?.status === 'withdrawn';
  const [mode, setMode] = useState<Mode>('menu');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  if (!manage || (!manage.canEdit && !manage.canSeeHistory)) return null;

  /** Runs one change; on success says so and has the page reload the route. */
  const run = async (action: () => Promise<string | null>, what: Changed = 'updated') => {
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const message = await action();
      setDone(message);
      setMode('menu');
      onChanged(what);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="manage-route acct-card" aria-labelledby="manage-title">
      <h3 id="manage-title" className="sixk__h3">
        {manage.canEdit ? 'Manage this route' : 'This route’s changes'}
      </h3>
      {withdrawn && (
        <p className="manage-route__status" role="note">
          Withdrawn: hidden from the library. Only {manage.isAdmin ? 'you and its pacer' : 'you and the admin'} can see it.
        </p>
      )}
      {!manage.canEdit && <p className="acct-small">Only the admin can change this route now.</p>}
      {error && (
        <p className="acct-error" role="alert">
          {error}
        </p>
      )}
      <p className="acct-small" role="status">
        {done ?? ''}
      </p>

      {manage.canEdit && mode === 'details' && (
        <EditDetails
          data={data}
          busy={busy}
          onCancel={() => setMode('menu')}
          onSave={(edits) => run(async () => ((await editPublicRoute(data.id, edits)).changed ? 'Details saved.' : 'Nothing changed.'))}
        />
      )}
      {manage.canEdit && mode === 'turns' && (
        <EditTurns
          route={route}
          busy={busy}
          onCancel={() => setMode('menu')}
          onSave={(edits) =>
            run(async () => {
              const r = await editPublicRoute(data.id, edits);
              if (!r.changed) return 'Nothing changed.';
              return r.verificationReset ? 'Turns saved. The review went back to unverified: check them again.' : 'Turns saved.';
            })
          }
        />
      )}
      {manage.canEdit && mode === 'menu' && (
        <>
          <div className="manage-route__buttons">
            <button type="button" className="btn btn--secondary btn--small" onClick={() => setMode('details')}>
              EDIT DETAILS
            </button>
            <button type="button" className="btn btn--secondary btn--small" onClick={() => setMode('turns')}>
              EDIT TURNS
            </button>
          </div>
          <Review route={route} busy={busy} onSave={(review) => run(async () => (await reviewPublicRoute(data.id, review), 'Review saved.'))} />
          <Availability
            withdrawn={withdrawn}
            isAdmin={manage.isAdmin}
            busy={busy}
            onWithdraw={() => run(async () => (await withdrawPublicRoute(data.id), 'Withdrawn from the library.'))}
            onRestore={() => run(async () => (await restorePublicRoute(data.id), 'Back in the library.'))}
            onDelete={() => run(async () => (await deletePublicRoute(data.id), 'Deleted.'), 'deleted')}
          />
        </>
      )}
      {manage.canSeeHistory && <History routeId={data.id} version={route.data} />}
    </section>
  );
}

// ---------- details ----------

function EditDetails({ data, busy, onCancel, onSave }: { data: Details; busy: boolean; onCancel: () => void; onSave: (edits: RouteEdits) => void }) {
  const [draft, setDraft] = useState<Details>({ name: data.name, place: data.place, description: data.description, tags: data.tags, notes: data.notes });
  const problem = !draft.name.trim() ? 'Give the route a name.' : (validateDescription(draft.description?.trim() || undefined)[0] ?? null);
  return (
    <form
      className="add-route__form"
      onSubmit={(e) => {
        e.preventDefault();
        if (problem) return;
        // Empty text clears a field on the server; notes lose blank lines.
        onSave({
          name: draft.name.trim(),
          place: draft.place?.trim() ?? '',
          description: draft.description?.trim() ?? '',
          tags: draft.tags ?? [],
          notes: draft.notes.map((n) => n.trim()).filter(Boolean),
        });
      }}
    >
      <DetailsFields data={draft} onChange={(patch) => setDraft((d) => ({ ...d, ...patch }))} />
      {problem && (
        <p className="acct-error" role="alert">
          {problem}
        </p>
      )}
      <button type="submit" className="btn btn--primary btn--block" disabled={!!problem || busy}>
        {busy ? 'SAVING…' : 'SAVE DETAILS'}
      </button>
      <button type="button" className="btn btn--secondary btn--small" onClick={onCancel}>
        CANCEL
      </button>
    </form>
  );
}

// ---------- turns ----------

function EditTurns({ route, busy, onCancel, onSave }: { route: LoadedRoute; busy: boolean; onCancel: () => void; onSave: (edits: RouteEdits) => void }) {
  const { data, track } = route;
  const [turns, setTurns] = useState<Turn[]>(data.turns);
  const [startStreet, setStartStreet] = useState(data.startStreet ?? '');
  const problems = validateTurns(normalizeTurns(turns), data.stats.distanceM);
  const reviewed = data.verification?.status !== 'unverified';
  return (
    <div className="add-route__turns">
      {reviewed && <p className="re-problem">This route has been reviewed. Changing its turns or start street sends it back to unverified.</p>}
      <label className="acct-field">
        <span>Street at the start (“Continue on …”)</span>
        <input value={startStreet} onChange={(e) => setStartStreet(e.target.value)} />
      </label>
      <TurnEditor data={data} track={track} candidates={[]} recorded={false} turns={turns} onChange={setTurns} />
      {problems.length > 0 && (
        <ul className="acct-error">
          {problems.slice(0, 3).map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      <button
        type="button"
        className="btn btn--primary btn--block"
        disabled={problems.length > 0 || busy}
        onClick={() => onSave({ turns: normalizeTurns(turns), startStreet: startStreet.trim() })}
      >
        {busy ? 'SAVING…' : 'SAVE TURNS'}
      </button>
      <button type="button" className="btn btn--secondary btn--small" onClick={onCancel}>
        CANCEL
      </button>
    </div>
  );
}

// ---------- review ----------

function Review({ route, busy, onSave }: { route: LoadedRoute; busy: boolean; onSave: (review: ReviewChoice) => void }) {
  const current = route.data.verification ?? { status: 'unverified' as const };
  const today = localDate(Date.now());
  const [status, setStatus] = useState<ReviewChoice['status']>(current.status);
  const [ranOn, setRanOn] = useState(current.status === 'field-verified' && current.date ? current.date : today);
  const { label, detail } = verificationText(current);
  const dateProblem = status === 'field-verified' && (!/^\d{4}-\d{2}-\d{2}$/.test(ranOn) || ranOn > today) ? 'Give the day you ran it (not in the future).' : null;
  return (
    <form
      className="manage-route__review"
      onSubmit={(e) => {
        e.preventDefault();
        if (dateProblem) return;
        onSave(status === 'field-verified' ? { status, ranOn } : { status });
      }}
    >
      <fieldset className="add-route__tags">
        <legend>Review</legend>
        <p className="acct-small">
          Now: {label}. {detail}
        </p>
        <label className="acct-check">
          <input type="radio" name="review" checked={status === 'desk-reviewed'} onChange={() => setStatus('desk-reviewed')} />
          <span>Desk-reviewed: I checked every turn against the map.</span>
        </label>
        <label className="acct-check">
          <input type="radio" name="review" checked={status === 'field-verified'} onChange={() => setStatus('field-verified')} />
          <span>Field-verified: I ran this route and the turns were right.</span>
        </label>
        {status === 'field-verified' && (
          <label className="acct-field">
            <span>The day I ran it</span>
            <input type="date" value={ranOn} max={today} onChange={(e) => setRanOn(e.target.value)} />
          </label>
        )}
        <label className="acct-check">
          <input type="radio" name="review" checked={status === 'unverified'} onChange={() => setStatus('unverified')} />
          <span>Unverified: nobody has checked it yet.</span>
        </label>
      </fieldset>
      {dateProblem && (
        <p className="acct-error" role="alert">
          {dateProblem}
        </p>
      )}
      <button type="submit" className="btn btn--secondary btn--small" disabled={busy || !!dateProblem}>
        SAVE REVIEW
      </button>
    </form>
  );
}

// ---------- withdraw, restore, delete ----------

function Availability({
  withdrawn,
  isAdmin,
  busy,
  onWithdraw,
  onRestore,
  onDelete,
}: {
  withdrawn: boolean;
  isAdmin: boolean;
  busy: boolean;
  onWithdraw: () => void;
  onRestore: () => void;
  onDelete: () => void;
}) {
  // Withdrawing and deleting each take two taps.
  const [armed, setArmed] = useState<'withdraw' | 'delete' | null>(null);
  if (!withdrawn) {
    return (
      <div className="manage-route__buttons">
        <button
          type="button"
          className="btn btn--secondary btn--small"
          disabled={busy}
          onClick={() => (armed === 'withdraw' ? (setArmed(null), onWithdraw()) : setArmed('withdraw'))}
        >
          {armed === 'withdraw' ? 'TAP AGAIN TO WITHDRAW' : 'WITHDRAW FROM THE LIBRARY'}
        </button>
        <p className="acct-small">Withdrawing hides it from the library. It isn’t deleted{isAdmin ? '' : ': only the admin can bring it back'}.</p>
      </div>
    );
  }
  if (!isAdmin) return null;
  return (
    <div className="manage-route__buttons">
      <button type="button" className="btn btn--secondary btn--small" disabled={busy} onClick={onRestore}>
        RESTORE TO THE LIBRARY
      </button>
      <button
        type="button"
        className={`btn btn--danger btn--small${armed === 'delete' ? ' is-confirming' : ''}`}
        disabled={busy}
        onClick={() => (armed === 'delete' ? (setArmed(null), onDelete()) : setArmed('delete'))}
      >
        {armed === 'delete' ? 'TAP AGAIN: DELETE FOR GOOD' : 'DELETE FOR GOOD'}
      </button>
      <p className="acct-small">Deleting can’t be undone. The change log is kept.</p>
    </div>
  );
}

// ---------- change log ----------

const FIELD_LABEL: Record<string, string> = {
  name: 'Name',
  place: 'Where',
  description: 'Description',
  tags: 'Tags',
  notes: 'Notes',
  startStreet: 'Start street',
  turns: 'Turns',
  advisories: 'Advisories',
};

/** One changed field in words: text before → after; lists by count. */
function fieldText(f: RouteChange['fields'][number]): string | null {
  const label = FIELD_LABEL[f.field];
  if (!label) return null; // the review: the entry's summary says it
  const show = (v: unknown) =>
    v === null || v === undefined || v === ''
      ? '(none)'
      : f.field === 'turns' || f.field === 'advisories'
        ? `${(v as unknown[]).length}`
        : Array.isArray(v)
          ? v.join(', ') || '(none)'
          : String(v);
  return f.field === 'turns' && show(f.before) === show(f.after) ? `${label}: changed` : `${label}: ${show(f.before)} → ${show(f.after)}`;
}

const whenText = (ms: number) => new Date(ms).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

/** The change log, fetched when opened (and again after each change: `version` is the route data). */
function History({ routeId, version }: { routeId: string; version: unknown }) {
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<{ changes: RouteChange[] } | { error: string } | null>(null);
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    listRouteChanges(routeId).then(
      (r) => !cancelled && setState({ changes: r.changes }),
      (err: unknown) => !cancelled && setState({ error: errorText(err) }),
    );
    return () => {
      cancelled = true;
    };
  }, [open, routeId, version]);
  return (
    <details className="manage-route__history" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>Change log</summary>
      {state && 'error' in state ? (
        <p className="acct-error">{state.error}</p>
      ) : !state || state.changes.length === 0 ? (
        <p className="acct-small">Loading…</p>
      ) : (
        <ol className="plain-list manage-route__changes">
          {state.changes.map((c) => (
            <li key={c.id}>
              <strong>{c.summary}</strong>
              <span className="acct-small">
                {' '}
                {whenText(c.at)}, by {c.by ? `${c.by.displayName} (@${c.by.username})` : 'a deleted account'}
                {c.byAdmin ? ' (admin)' : ''}
              </span>
              {c.fields.map(fieldText).filter(Boolean).length > 0 && (
                <ul className="plain-list">
                  {c.fields
                    .map(fieldText)
                    .filter(Boolean)
                    .map((t) => (
                      <li key={t} className="acct-small">
                        {t}
                      </li>
                    ))}
                </ul>
              )}
            </li>
          ))}
        </ol>
      )}
    </details>
  );
}
