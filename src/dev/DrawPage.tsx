/**
 * Dev only: `?draw` opens the drawing screen on its own (no account needed),
 * to try the street routing. NEXT shows the GPX that would be built.
 */
import { useState } from 'react';
import DrawRoute from '../draw/DrawRoute';

export default function DrawPage() {
  const [result, setResult] = useState<{ name: string; gpx: string } | null>(null);
  if (result) {
    const points = result.gpx.match(/<trkpt /g)?.length ?? 0;
    return (
      <div className="app">
        <h1>{result.name}</h1>
        <p>
          {points} points. In the app this goes on to the build and the turn check (Route Library › Add a route).
        </p>
        <button type="button" className="btn" onClick={() => setResult(null)}>
          DRAW ANOTHER
        </button>
        <pre style={{ fontSize: 11, whiteSpace: 'pre-wrap', maxHeight: '50vh', overflow: 'auto' }}>{result.gpx.slice(0, 3000)}</pre>
      </div>
    );
  }
  return <DrawRoute onDrawn={(gpx, name) => setResult({ gpx, name })} onCancel={() => location.assign(import.meta.env.BASE_URL)} />;
}
