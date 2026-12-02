/**
 * A route's name and details (name, where, description, tags, notes), shared
 * by adding a route and by editing a library route.
 */
import { NAME_MAX, PLACE_MAX } from '../dev/routeEditor/edits';
import type { RouteData } from '../nav/types';
import { DESCRIPTION_MAX, ROUTE_TAGS } from '../sixk/describe';

export type Details = Pick<RouteData, 'name' | 'place' | 'description' | 'tags' | 'notes'>;

const TAG_CHOICES = Object.entries(ROUTE_TAGS).filter(([id]) => id !== 'testing');

export function DetailsFields({ data, onChange }: { data: Details; onChange: (patch: Partial<Details>) => void }) {
  const set = (key: 'place' | 'description', value: string) => onChange({ [key]: value || undefined });
  const tags = data.tags ?? [];
  return (
    <>
      <label className="acct-field">
        <span>Name</span>
        <input value={data.name} onChange={(e) => onChange({ name: e.target.value })} maxLength={NAME_MAX} required />
      </label>
      <label className="acct-field">
        <span>Where (optional)</span>
        <input value={data.place ?? ''} onChange={(e) => set('place', e.target.value)} maxLength={PLACE_MAX} placeholder="Plateau · starts on Rue Rachel" />
      </label>
      <label className="acct-field">
        <span>What it’s like (optional)</span>
        <textarea value={data.description ?? ''} onChange={(e) => set('description', e.target.value)} maxLength={DESCRIPTION_MAX} rows={3} />
      </label>
      <fieldset className="add-route__tags">
        <legend>Tags (optional)</legend>
        {TAG_CHOICES.map(([id, tag]) => (
          <label key={id} className="acct-check">
            <input
              type="checkbox"
              checked={tags.includes(id)}
              onChange={(e) => {
                const next = e.target.checked ? [...tags, id] : tags.filter((t) => t !== id);
                onChange({ tags: next.length ? next : undefined });
              }}
            />
            <span>{tag.label}</span>
          </label>
        ))}
      </fieldset>
      <label className="acct-field">
        <span>Notes (optional, one per line)</span>
        <textarea
          value={data.notes.join('\n')}
          onChange={(e) => onChange({ notes: e.target.value.split('\n') })}
          rows={3}
          placeholder="Water fountain at km 3"
        />
      </label>
    </>
  );
}
