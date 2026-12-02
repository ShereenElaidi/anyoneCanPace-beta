-- Public library (design/backend-v1-spec.md §2, §7, step 3a of §12).
-- Kept apart from personal_routes so a forgotten filter can't mix the two.
-- The built-in routes are imported here by the admin, keeping their IDs (pi-day, …).

CREATE TABLE public_routes (
  id              TEXT PRIMARY KEY,
  -- NULL once the uploader's account is deleted ("former pacer"); the route stays.
  owner_id        TEXT REFERENCES users (id) ON DELETE SET NULL,
  owner_is_admin  INTEGER NOT NULL DEFAULT 0,
  -- 0 once a pacer is demoted: only the admin edits their routes from then on.
  owner_can_edit  INTEGER NOT NULL DEFAULT 1,
  status          TEXT NOT NULL DEFAULT 'live' CHECK (status IN ('live', 'withdrawn')),
  withdrawn_at    INTEGER,
  -- RouteSummary JSON for the library list, RouteData JSON and the TrackFeature JSON (as personal_routes).
  summary         TEXT NOT NULL,
  data            TEXT NOT NULL,
  track           TEXT NOT NULL,
  -- The cleaned GPX; NULL for the imported built-in routes (their GPX stays in the repo).
  gpx             TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX public_routes_by_status ON public_routes (status);
CREATE INDEX public_routes_by_owner ON public_routes (owner_id);

-- Every change to a public route: who, when, and before/after (RouteData JSON, NULL when it didn't exist).
-- No foreign key: the log outlives a deleted route or account (kept 2 years, §11).
CREATE TABLE route_changes (
  id          TEXT PRIMARY KEY,
  route_id    TEXT NOT NULL,
  actor_id    TEXT,
  at          INTEGER NOT NULL,
  summary     TEXT NOT NULL,
  before      TEXT,
  after       TEXT
);
CREATE INDEX route_changes_by_route ON route_changes (route_id, at);
