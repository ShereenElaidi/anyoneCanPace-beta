/**
 * The accounts API (design/backend-v1-spec.md §5, §8, step 1 of §12).
 * One entry point, `handle(request, env)`, used by the Pages Function
 * (functions/api/[[path]].ts), the local dev API and the tests.
 */
import {
  Auth0Error,
  authorizeUrl,
  decodeTransaction,
  deleteAuth0User,
  encodeTransaction,
  exchangeCode,
  logoutUrl,
  newTransaction,
  passwordResetLink,
} from './auth0.ts';
import { hmac, newRecoveryCode, normalizeRecoveryCode, randomToken, sameString, sha256 } from './crypto.ts';
import { accountsDb, type AccountsDb, type PublicRouteListRow, type PublicRouteRow, type RouteChangeRow, type SessionRow, type UserRow } from './db.ts';
import type { Env } from './types.ts';
import { elevationRequest, lookupElevation, lookupStreets, streetsQuery } from './lookups.ts';
import { changedFields, editPersonalRoute, montrealDate, prepareBuiltIn, prepareUpload, reviewRoute, summaryOf } from './routes.ts';
import { DEFAULT_MAP_OBJECT, serveTile } from './mapTiles.ts';
import type { RouteData, TrackFeature } from '../src/nav/types.ts';
import { inside, publicRouteArea } from '../src/sixk/map/mapArea.ts';
import {
  cleanDisplayName,
  displayNameProblem,
  normalizeUsername,
  usernameProblem,
} from '../src/account/rules.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
export const SESSION_DAYS = 60;
/** Recovery-code tries per username per day (spec §5), and per network address. */
export const RECOVERY_TRIES_PER_DAY = 3;
export const RECOVERY_TRIES_PER_ADDRESS = 10;
/** Personal routes per account (spec §10). The admin has no limit. */
export const PERSONAL_ROUTE_LIMIT = { runner: 25, pacer: 50 } as const;
/** Lookups per account per day: enough for a few routes a day (a 50 km route needs ~50 elevation batches). */
export const LOOKUPS_PER_DAY = { elevation: 300, streets: 60 } as const;
const SESSION_COOKIE = 'acp_session';
const TX_COOKIE = 'acp_signin';

// ---------- small HTTP helpers ----------

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  });
}

const problem = (status: number, error: string, message: string, extra: Record<string, unknown> = {}) =>
  json({ error, message, ...extra }, status);

function redirect(location: string, cookies: string[] = []): Response {
  const headers = new Headers({ location, 'cache-control': 'no-store' });
  for (const c of cookies) headers.append('set-cookie', c);
  return new Response(null, { status: 302, headers });
}

function readCookies(request: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

/** `Secure` everywhere except plain-http localhost (local development). */
function cookie(request: Request, name: string, value: string, opts: { path: string; maxAgeS: number }): string {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${name}=${value}; HttpOnly; SameSite=Lax; Path=${opts.path}; Max-Age=${opts.maxAgeS}${secure}`;
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  try {
    const body = await request.json();
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');

function appBase(env: Env): string {
  const base = env.APP_BASE ?? '/';
  return base.startsWith('/') && base.endsWith('/') ? base : '/';
}

/** "iPhone · Safari": enough to recognise a device in the list; the full browser string isn't kept. */
export function deviceLabel(userAgent: string | null): string {
  const ua = userAgent ?? '';
  const device = /iPhone/.test(ua)
    ? 'iPhone'
    : /iPad/.test(ua)
      ? 'iPad'
      : /Android/.test(ua)
        ? 'Android'
        : /Macintosh/.test(ua)
          ? 'Mac'
          : /Windows/.test(ua)
            ? 'Windows'
            : /Linux/.test(ua)
              ? 'Linux'
              : 'Device';
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\/|FxiOS/.test(ua)
      ? 'Firefox'
      : /Chrome\/|CriOS/.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : 'browser';
  return `${device} · ${browser}`;
}

// ---------- sessions ----------

interface Current {
  session: SessionRow;
  user: UserRow | null;
}

async function currentSession(request: Request, db: AccountsDb, now: number): Promise<Current | null> {
  const token = readCookies(request)[SESSION_COOKIE];
  if (!token) return null;
  const session = await db.sessionByTokenHash(await sha256(token), now);
  if (!session) return null;
  // Sliding expiry: renewed when used, at most once an hour.
  if (now - session.last_used_at > 60 * 60 * 1000) await db.touchSession(session.id, now, now + SESSION_DAYS * DAY_MS);
  const user = session.user_id ? await db.userById(session.user_id) : null;
  return { session, user };
}

const clearSessionCookie = (request: Request) => cookie(request, SESSION_COOKIE, '', { path: '/', maxAgeS: 0 });

/** The one admin is the Auth0 account in the server setting, never a database role (spec §1). */
const isAdminUser = (user: UserRow, env: Env) => !!env.ADMIN_AUTH0_ID && user.auth0_id === env.ADMIN_AUTH0_ID;

function publicUser(user: UserRow, env: Env) {
  return {
    username: user.username,
    displayName: user.display_name,
    role: user.role,
    isAdmin: isAdminUser(user, env),
  };
}

/**
 * Admin changes need a sign-in in the last 10 minutes (spec §1, approved
 * 2026-12-02). Each sign-in makes a new session, so its age is the time since
 * the admin last went through Auth0.
 */
export const ADMIN_SIGN_IN_MS = 10 * 60 * 1000;
const signedInRecently = (session: SessionRow, now: number) => now - session.created_at <= ADMIN_SIGN_IN_MS;

/** Who added a public route, as the library shows it; null once their account is gone ("former pacer"). */
const ownerOf = (row: PublicRouteListRow) =>
  row.username && row.display_name ? { username: row.username, displayName: row.display_name } : null;

/** Built-in routes sent in one import: the app has a handful; this only bounds the request. */
export const MAX_IMPORT_ROUTES = 50;

/** Public uploads per pacer per day (spec §10). The admin has no limit. */
export const PUBLIC_UPLOADS_PER_DAY = 5;

/** What the admin sees about an account: names and role, never email or routes (spec §1). */
const adminView = (u: UserRow, env: Env) => ({
  id: u.id,
  username: u.username,
  displayName: u.display_name,
  role: u.role,
  isAdmin: isAdminUser(u, env),
  disabled: !!u.disabled_at,
});

/** Counts this use and says whether it's still within the day's limit (keys are hashed, rows kept a day). */
async function underDailyLimit(db: AccountsDb, env: Env, kind: string, userId: string, limit: number, now: number): Promise<boolean> {
  const key = await hmac(env.RECOVERY_PEPPER, `${kind}:${userId}`);
  if ((await db.countAttempts(kind, key, now)) >= limit) return false;
  await db.addAttempt(kind, key, now);
  return true;
}

/** Who is looking at the public library, if signed in with a finished, enabled account. */
async function publicViewer(request: Request, db: AccountsDb, env: Env, now: number) {
  const current = await currentSession(request, db, now);
  const user = current?.user;
  if (!user || user.disabled_at) return null;
  return { userId: user.id, isAdmin: isAdminUser(user, env), role: user.role };
}

type Viewer = NonNullable<Awaited<ReturnType<typeof publicViewer>>>;

/**
 * What someone may do with a public route (spec §2 "Who changes what"):
 * - see it: live, or withdrawn and theirs, or the admin;
 * - edit and withdraw it: the admin, or its pacer owner unless it's an admin
 *   route or they've been demoted (`owner_can_edit`);
 * - see its change log: the admin and its owner.
 */
function publicRights(row: PublicRouteRow, viewer: Viewer | null) {
  const isAdmin = !!viewer?.isAdmin;
  const isOwner = !!viewer && row.owner_id !== null && row.owner_id === viewer.userId;
  return {
    visible: row.status === 'live' || isAdmin || isOwner,
    canEdit: isAdmin || (isOwner && row.owner_is_admin === 0 && row.owner_can_edit === 1 && viewer.role === 'pacer'),
    canSeeHistory: isAdmin || isOwner,
    isAdmin,
  };
}

const FIELD_WORDS: Record<string, string> = {
  name: 'name', place: 'place', description: 'description', tags: 'tags', notes: 'notes',
  startStreet: 'start street', turns: 'turns', advisories: 'advisories', verification: 'review',
};

/** "Edited name and turns", for the change log. */
function editSummary(fields: string[], reset: boolean): string {
  const words = fields.filter((f) => f !== 'verification').map((f) => FIELD_WORDS[f] ?? f);
  const list = words.length <= 1 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
  return `Edited ${list}${reset ? '. The review went back to unverified' : ''}`;
}

/** A change-log entry as the owner and the admin see it. */
function changeView(c: RouteChangeRow, env: Env) {
  const before = c.before ? (JSON.parse(c.before) as RouteData) : null;
  const after = c.after ? (JSON.parse(c.after) as RouteData) : null;
  return {
    id: c.id,
    at: c.at,
    summary: c.summary,
    by: c.username && c.display_name ? { username: c.username, displayName: c.display_name } : null,
    byAdmin: !!env.ADMIN_AUTH0_ID && c.auth0_id === env.ADMIN_AUTH0_ID,
    fields: before && after ? changedFields(before, after) : [],
  };
}

// ---------- the API ----------

export async function handle(request: Request, env: Env, now = Date.now()): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '');
  const method = request.method;

  // Map tiles need no account or database (spec §4a).
  if (path.startsWith('/api/map/tiles/') && (method === 'GET' || method === 'HEAD')) {
    if (!env.MAPS) return problem(503, 'not-configured', 'The map isn’t available here yet.');
    try {
      const edge = (globalThis as { caches?: { default?: Parameters<typeof serveTile>[3] } }).caches?.default;
      return await serveTile(request, env.MAPS, env.MAP_OBJECT || DEFAULT_MAP_OBJECT, edge);
    } catch {
      // No coordinates in the log: they'd outline a personal route.
      console.error('[map] tile read failed');
      return problem(502, 'map', 'The map didn’t load. Try again in a moment.');
    }
  }
  if (!env.DB || !env.AUTH0_DOMAIN || !env.RECOVERY_PEPPER) {
    // A deployment without accounts set up (e.g. the live site before launch).
    return problem(503, 'not-configured', 'Accounts aren’t available here yet.');
  }
  const db = accountsDb(env.DB);

  // Writes only from the app's own pages (on top of SameSite=Lax).
  if (method !== 'GET' && method !== 'HEAD') {
    const origin = request.headers.get('origin');
    if (origin !== url.origin) return problem(403, 'bad-origin', 'This request has to come from the app itself.');
  }

  try {
    // ----- sign-in and sign-out -----
    if (path === '/api/auth/login' && method === 'GET') {
      const tx = newTransaction();
      const target = await authorizeUrl(env, url.origin, tx, url.searchParams.get('signup') === '1');
      return redirect(target, [cookie(request, TX_COOKIE, encodeTransaction(tx), { path: '/api/auth', maxAgeS: 600 })]);
    }

    if (path === '/api/auth/callback' && method === 'GET') {
      const back = `${appBase(env)}?account`;
      const clearTx = cookie(request, TX_COOKIE, '', { path: '/api/auth', maxAgeS: 0 });
      const tx = decodeTransaction(readCookies(request)[TX_COOKIE]);
      const code = url.searchParams.get('code');
      if (url.searchParams.get('error') || !tx || !code || url.searchParams.get('state') !== tx.state) {
        return redirect(`${back}=signin-failed`, [clearTx]);
      }
      const auth0Id = await exchangeCode(env, url.origin, code, tx, now);
      const user = await db.userByAuth0(auth0Id);
      if (user?.disabled_at) return redirect(`${back}=disabled`, [clearTx]);
      const token = randomToken();
      await db.createSession({
        id: randomToken(12),
        token_hash: await sha256(token),
        auth0_id: auth0Id,
        user_id: user?.id ?? null,
        device_label: deviceLabel(request.headers.get('user-agent')),
        created_at: now,
        last_used_at: now,
        expires_at: now + SESSION_DAYS * DAY_MS,
      });
      return redirect(back, [clearTx, cookie(request, SESSION_COOKIE, token, { path: '/', maxAgeS: SESSION_DAYS * 24 * 60 * 60 })]);
    }

    if (path === '/api/auth/logout' && method === 'POST') {
      const current = await currentSession(request, db, now);
      if (current) await db.deleteSession(current.session.id);
      return json({ logoutUrl: logoutUrl(env, url.origin, appBase(env)) }, 200, { 'set-cookie': clearSessionCookie(request) });
    }

    // ----- recovery code (signed out) -----
    if (path === '/api/auth/recover' && method === 'POST') {
      const body = await readJson(request);
      const username = normalizeUsername(str(body.username));
      const code = normalizeRecoveryCode(str(body.code));
      const userKey = await hmac(env.RECOVERY_PEPPER, `user:${username}`);
      const addressKey = await hmac(env.RECOVERY_PEPPER, `ip:${request.headers.get('cf-connecting-ip') ?? 'local'}`);
      const usedByUser = await db.countAttempts('recover-user', userKey, now);
      const usedByAddress = await db.countAttempts('recover-ip', addressKey, now);
      if (usedByUser >= RECOVERY_TRIES_PER_DAY || usedByAddress >= RECOVERY_TRIES_PER_ADDRESS) {
        return problem(429, 'too-many-tries', 'No tries left today. Try again tomorrow.', { triesLeft: 0 });
      }
      await db.addAttempt('recover-user', userKey, now);
      await db.addAttempt('recover-ip', addressKey, now);
      const user = username ? await db.userByUsername(username) : null;
      const expected = user?.recovery_hash ?? '';
      const given = await hmac(env.RECOVERY_PEPPER, `code:${code}`);
      // The same answer whether the username exists or not.
      if (!user || !expected || user.disabled_at || !sameString(expected, given)) {
        return problem(400, 'wrong-code', 'That username and recovery code don’t match.', {
          triesLeft: RECOVERY_TRIES_PER_DAY - usedByUser - 1,
        });
      }
      const ticketUrl = await passwordResetLink(env, db, now, user.auth0_id);
      // The code is used up (a new one is shown at the next sign-in) and every device is signed out.
      await db.setRecoveryHash(user.id, null, now);
      await db.deleteSessionsOfAuth0(user.auth0_id);
      return json({ ticketUrl });
    }

    // ----- username availability (for the sign-up form) -----
    const nameMatch = /^\/api\/usernames\/([^/]+)$/.exec(path);
    if (nameMatch && method === 'GET') {
      const name = normalizeUsername(decodeURIComponent(nameMatch[1]));
      const current = await currentSession(request, db, now);
      const reason = usernameProblem(name);
      if (reason) return json({ available: false, reason });
      const taken = await db.usernameTaken(name, current?.user?.id ?? null, now);
      return json({ available: !taken, reason: taken ? 'That username is taken.' : null });
    }

    // ----- public library: anyone can read live routes (spec §2, §8) -----
    if (path === '/api/public/routes' && method === 'GET') {
      const viewer = await publicViewer(request, db, env, now);
      const rows = await db.listPublicRoutes(viewer);
      return json({
        routes: rows.map((r) => ({
          ...JSON.parse(r.summary),
          // Each route's own advisories, for the dashboard (spec §2: it no longer reads manifest.json).
          advisories: r.advisories ? JSON.parse(r.advisories) : [],
          status: r.status,
          owner: ownerOf(r),
          ownerIsAdmin: r.owner_is_admin === 1,
          updatedAt: r.updated_at,
        })),
      });
    }

    const publicMatch = /^\/api\/public\/routes\/([^/]+)$/.exec(path);
    if (publicMatch && method === 'GET') {
      const row = await db.publicRoute(decodeURIComponent(publicMatch[1]));
      const viewer = row ? await publicViewer(request, db, env, now) : null;
      const rights = row && publicRights(row, viewer);
      // A withdrawn route is "not found" unless it's yours or you're the admin (spec §9).
      if (!row || !rights?.visible) return problem(404, 'not-found', 'Not found.');
      return json({
        data: JSON.parse(row.data),
        track: JSON.parse(row.track),
        status: row.status,
        owner: ownerOf(row),
        ownerIsAdmin: row.owner_is_admin === 1,
        updatedAt: row.updated_at,
        // What the signed-in viewer may do with it (step 3d); absent when signed out.
        ...(viewer ? { manage: { canEdit: rights.canEdit, canSeeHistory: rights.canSeeHistory, isAdmin: rights.isAdmin } } : {}),
      });
    }

    // ----- everything below needs a session -----
    if (!path.startsWith('/api/me') && !path.startsWith('/api/lookup/') && !path.startsWith('/api/admin/') && !path.startsWith('/api/public/routes')) {
      return problem(404, 'not-found', 'Not found.');
    }
    const current = await currentSession(request, db, now);

    if (path === '/api/me' && method === 'GET') {
      if (!current) return json({ state: 'signed-out' });
      if (!current.user) return json({ state: 'onboarding' });
      if (current.user.disabled_at) return json({ state: 'disabled' });
      return json({
        state: 'ready',
        user: publicUser(current.user, env),
        needsRecoveryCode: !current.user.recovery_hash,
      });
    }

    if (!current) return problem(401, 'signed-out', 'Sign in first.');

    if (path === '/api/me/onboarding' && method === 'POST') {
      if (current.user) return problem(409, 'already-done', 'This account is already set up.');
      const body = await readJson(request);
      if (body.age14 !== true) return problem(400, 'age', 'Accounts are for people 14 and older.');
      const username = normalizeUsername(str(body.username));
      const displayName = cleanDisplayName(str(body.displayName));
      const nameIssue = usernameProblem(username) ?? displayNameProblem(displayName);
      if (nameIssue) return problem(400, 'invalid', nameIssue);
      if (await db.usernameTaken(username, null, now)) return problem(409, 'taken', 'That username is taken.');
      const recoveryCode = newRecoveryCode();
      const id = randomToken(12);
      await db.createUser({
        id,
        auth0Id: current.session.auth0_id,
        username,
        displayName,
        recoveryHash: await hmac(env.RECOVERY_PEPPER, `code:${normalizeRecoveryCode(recoveryCode)}`),
        now,
      });
      const user = await db.userById(id);
      return json({ user: user && publicUser(user, env), recoveryCode });
    }

    const user = current.user;
    if (!user) return problem(403, 'onboarding', 'Finish setting up your account first.');
    if (user.disabled_at) return problem(403, 'disabled', 'This account is disabled.');

    if (path === '/api/me' && method === 'PATCH') {
      const body = await readJson(request);
      if (typeof body.displayName === 'string') {
        const name = cleanDisplayName(body.displayName);
        const issue = displayNameProblem(name);
        if (issue) return problem(400, 'invalid', issue);
        await db.setDisplayName(user.id, name);
      }
      if (typeof body.username === 'string') {
        const name = normalizeUsername(body.username);
        if (name !== user.username.toLowerCase()) {
          const issue = usernameProblem(name);
          if (issue) return problem(400, 'invalid', issue);
          if (await db.usernameTaken(name, user.id, now)) return problem(409, 'taken', 'That username is taken.');
          await db.changeUsername(user.id, user.username, name, now);
        }
      }
      const updated = await db.userById(user.id);
      return json({ user: updated && publicUser(updated, env) });
    }

    if (path === '/api/me' && method === 'DELETE') {
      const body = await readJson(request);
      if (normalizeUsername(str(body.confirmUsername)) !== user.username.toLowerCase()) {
        return problem(400, 'confirm', 'Type your username to confirm.');
      }
      // Auth0 first: if that fails, nothing is deleted and the person can try again.
      await deleteAuth0User(env, db, now, user.auth0_id);
      await db.deleteUser(user, now);
      return json({ logoutUrl: logoutUrl(env, url.origin, appBase(env)) }, 200, { 'set-cookie': clearSessionCookie(request) });
    }

    if (path === '/api/me/recovery-code' && method === 'POST') {
      const recoveryCode = newRecoveryCode();
      await db.setRecoveryHash(user.id, await hmac(env.RECOVERY_PEPPER, `code:${normalizeRecoveryCode(recoveryCode)}`), now);
      return json({ recoveryCode });
    }

    if (path === '/api/me/sessions' && method === 'GET') {
      const sessions = await db.sessionsOfUser(user.id, now);
      return json({
        sessions: sessions.map((s) => ({
          id: s.id,
          device: s.device_label,
          signedInAt: s.created_at,
          lastUsedAt: s.last_used_at,
          current: s.id === current.session.id,
        })),
      });
    }

    // ----- admin only -----
    const isAdmin = isAdminUser(user, env);
    if (path.startsWith('/api/admin/')) {
      // Anyone else: "not found", so the admin endpoints don't announce themselves.
      if (!isAdmin) return problem(404, 'not-found', 'Not found.');
      if (method !== 'GET' && !signedInRecently(current.session, now)) {
        return problem(403, 'sign-in-again', 'For admin changes, sign out and sign in again (it’s been more than 10 minutes).');
      }

      if (path === '/api/admin/import-built-in-routes' && method === 'POST') {
        const sent = (await readJson(request)).routes;
        if (!Array.isArray(sent) || sent.length === 0 || sent.length > MAX_IMPORT_ROUTES) {
          return problem(400, 'invalid', `Send 1 to ${MAX_IMPORT_ROUTES} routes.`);
        }
        const today = montrealDate(now);
        const existing = await db.publicRouteIds();
        const added: string[] = [];
        const skipped: string[] = [];
        const failed: { id: string | null; problems: string[] }[] = [];
        const rows: Parameters<AccountsDb['importPublicRoutes']>[1] = [];
        for (const item of sent) {
          const result = prepareBuiltIn(item, today);
          if (!result.ok) {
            const id = (item as { data?: { id?: unknown } })?.data?.id;
            failed.push({ id: typeof id === 'string' ? id.slice(0, 60) : null, problems: result.errors.slice(0, 10) });
            continue;
          }
          const { data, track, summary } = result.route;
          // Already in the library (an earlier import, or edited since): left exactly as it is.
          if (existing.has(data.id) || added.includes(data.id)) {
            skipped.push(data.id);
            continue;
          }
          added.push(data.id);
          rows.push({ id: data.id, summary: JSON.stringify(summary), data: JSON.stringify(data), track: JSON.stringify(track), changeId: randomToken(12) });
        }
        await db.importPublicRoutes(user.id, rows, now);
        return json({ added, skipped, failed });
      }

      // Pacers (spec §1, brought forward to step 3c): find someone by username, make them a pacer or a runner.
      if (path === '/api/admin/users' && method === 'GET') {
        const found = await db.userByUsername(normalizeUsername(url.searchParams.get('username') ?? ''));
        if (!found) return problem(404, 'not-found', 'No account with that username.');
        return json({ user: adminView(found, env) });
      }

      const adminUserMatch = /^\/api\/admin\/users\/([^/]+)$/.exec(path);
      if (adminUserMatch && method === 'PATCH') {
        const target = await db.userById(decodeURIComponent(adminUserMatch[1]));
        if (!target) return problem(404, 'not-found', 'No such account.');
        const role = (await readJson(request)).role;
        if (role !== 'pacer' && role !== 'runner') return problem(400, 'invalid', 'The role must be pacer or runner.');
        if (isAdminUser(target, env)) return problem(400, 'admin', 'The admin’s role doesn’t change.');
        await db.setRole(target.id, role);
        const updated = await db.userById(target.id);
        return json({ user: updated && adminView(updated, env) });
      }

      return problem(404, 'not-found', 'Not found.');
    }

    // ----- publishing to the public library: pacers and the admin (spec §2, step 3c) -----
    if (path === '/api/public/routes' && method === 'POST') {
      if (!isAdmin && user.role !== 'pacer') return problem(403, 'not-a-pacer', 'Only pacers can add routes to the public library.');
      const body = await readJson(request);
      if (body.confirmRights !== true) {
        return problem(400, 'confirm', 'Confirm that you may share this route and that it will be public.');
      }
      const id = randomToken(12);
      const result = prepareUpload(body, id, montrealDate(now));
      if (!result.ok) return problem(400, 'invalid-route', 'This route can’t be published.', { problems: result.errors.slice(0, 20) });
      const { route } = result;
      if (!inside(route.data.bbox, publicRouteArea(!!env.MAPS))) {
        return problem(400, 'outside-map', 'Public routes have to be inside the area the app’s map covers. Save this one to My routes instead.');
      }
      if (!isAdmin && !(await underDailyLimit(db, env, 'publish', user.id, PUBLIC_UPLOADS_PER_DAY, now))) {
        return problem(429, 'publish-limit', `You can publish up to ${PUBLIC_UPLOADS_PER_DAY} routes a day. Try again tomorrow.`);
      }
      await db.publishPublicRoute({
        id,
        ownerId: user.id,
        ownerIsAdmin: isAdmin,
        summary: JSON.stringify(route.summary),
        data: JSON.stringify(route.data),
        track: JSON.stringify(route.track),
        gpx: route.gpx,
        changeId: randomToken(12),
        now,
      });
      return json(
        {
          route: {
            ...route.summary,
            advisories: route.data.advisories,
            status: 'live',
            owner: { username: user.username, displayName: user.display_name },
            ownerIsAdmin: isAdmin,
            updatedAt: now,
          },
        },
        201,
      );
    }

    // ----- managing a public route: edit, review, withdraw, restore, delete, change log (spec §2, step 3d) -----
    const manageMatch = /^\/api\/public\/routes\/([^/]+)(?:\/(review|withdraw|restore|changes))?$/.exec(path);
    if (manageMatch) {
      const routeId = decodeURIComponent(manageMatch[1]);
      const action = manageMatch[2] ?? null;
      const row = await db.publicRoute(routeId);
      const rights = row && publicRights(row, { userId: user.id, isAdmin, role: user.role });
      if (!row || !rights?.visible) return problem(404, 'not-found', 'Not found.');

      if (action === 'changes' && method === 'GET') {
        if (!rights.canSeeHistory) return problem(403, 'not-yours', 'Only the route’s owner and the admin can see its changes.');
        const changes = await db.routeChanges(routeId);
        return json({ changes: changes.map((c) => changeView(c, env)) });
      }

      const adminOnly = (action === 'restore' && method === 'POST') || (action === null && method === 'DELETE');
      const ownerOrAdmin = (action === null && method === 'PATCH') || ((action === 'review' || action === 'withdraw') && method === 'POST');
      if (!adminOnly && !ownerOrAdmin) return problem(404, 'not-found', 'Not found.');
      if (adminOnly && !isAdmin) return problem(403, 'admin-only', 'Only the admin can do that.');
      if (!rights.canEdit) {
        return problem(403, 'cannot-edit', row.owner_is_admin === 1 ? 'Only the admin can change this route.' : 'Only the route’s pacer and the admin can change it.');
      }
      if (isAdmin && !signedInRecently(current.session, now)) {
        return problem(403, 'sign-in-again', 'For admin changes, sign out and sign in again (it’s been more than 10 minutes).');
      }

      const existing = JSON.parse(row.data) as RouteData;
      const track = JSON.parse(row.track) as TrackFeature;
      const today = montrealDate(now);
      const reviewer = `${user.display_name} (@${user.username})`;
      const entry = (summary: string, after: RouteData | null) => ({
        id: randomToken(12),
        actorId: user.id,
        summary,
        before: row.data,
        after: after ? JSON.stringify(after) : null,
      });
      const saved = (data: RouteData) => ({
        data,
        summary: { ...summaryOf(data, track.geometry.coordinates), advisories: data.advisories, status: row.status, updatedAt: now },
      });

      if (action === null && method === 'PATCH') {
        const body = await readJson(request);
        if ('review' in body || 'verification' in body) return problem(400, 'invalid-edit', 'Reviews are saved on their own.', { problems: ['use the review instead'] });
        const result = editPersonalRoute(existing, body, { today, reviewer });
        if (!result.ok) return problem(400, 'invalid-edit', 'These changes can’t be saved.', { problems: result.errors.slice(0, 20) });
        const fields = changedFields(existing, result.data).map((f) => f.field);
        if (fields.length === 0) return json({ ...saved(existing), verificationReset: false, changed: false });
        const { data, summary } = saved(result.data);
        await db.updatePublicRoute(routeId, JSON.stringify(summaryOf(data, track.geometry.coordinates)), JSON.stringify(data), entry(editSummary(fields, result.verificationReset), data), now);
        return json({ data, summary, verificationReset: result.verificationReset, changed: true });
      }

      if (action === 'review') {
        const result = reviewRoute(existing, await readJson(request), { today, reviewer });
        if (!result.ok) return problem(400, 'invalid-review', 'This review can’t be saved.', { problems: result.errors.slice(0, 5) });
        const { data, summary } = saved(result.data);
        const v = data.verification;
        const words = v.status === 'unverified' ? 'Marked unverified' : v.status === 'desk-reviewed' ? 'Desk-reviewed' : `Field-verified (ran it ${v.date})`;
        await db.updatePublicRoute(routeId, JSON.stringify(summaryOf(data, track.geometry.coordinates)), JSON.stringify(data), entry(words, data), now);
        return json({ data, summary });
      }

      if (action === 'withdraw') {
        if (row.status === 'withdrawn') return json({ status: 'withdrawn' });
        await db.setPublicRouteStatus(routeId, 'withdrawn', entry('Withdrawn from the library', existing), now);
        return json({ status: 'withdrawn' });
      }

      if (action === 'restore') {
        if (row.status === 'live') return json({ status: 'live' });
        await db.setPublicRouteStatus(routeId, 'live', entry('Restored to the library', existing), now);
        return json({ status: 'live' });
      }

      // DELETE, admin: only once withdrawn, so nothing live disappears in one step.
      if (row.status !== 'withdrawn') return problem(409, 'withdraw-first', 'Withdraw the route first, then delete it.');
      await db.deletePublicRoute(routeId, entry('Deleted for good', null), now);
      return json({ ok: true });
    }

    // ----- personal routes: only ever the signed-in person's own -----
    if (path === '/api/me/routes' && method === 'GET') {
      const rows = await db.listPersonalRoutes(user.id);
      return json({ routes: rows.map((r) => ({ ...JSON.parse(r.summary), updatedAt: r.updated_at })) });
    }

    if (path === '/api/me/routes' && method === 'POST') {
      const limit = isAdmin ? Infinity : PERSONAL_ROUTE_LIMIT[user.role];
      if ((await db.countPersonalRoutes(user.id)) >= limit) {
        return problem(409, 'route-limit', `You can keep up to ${limit} personal routes. Delete one to add another.`);
      }
      const id = randomToken(12);
      const result = prepareUpload(await readJson(request), id, montrealDate(now));
      if (!result.ok) return problem(400, 'invalid-route', 'This route can’t be saved.', { problems: result.errors.slice(0, 20) });
      const { route } = result;
      await db.createPersonalRoute({
        id,
        ownerId: user.id,
        summary: JSON.stringify(route.summary),
        data: JSON.stringify(route.data),
        track: JSON.stringify(route.track),
        gpx: route.gpx,
        now,
      });
      return json({ route: { ...route.summary, updatedAt: now } }, 201);
    }

    const routeMatch = /^\/api\/me\/routes\/([^/]+)$/.exec(path);
    if (routeMatch) {
      const routeId = decodeURIComponent(routeMatch[1]);
      // Someone else's route, or none: "not found" either way (spec §9).
      const row = await db.personalRoute(user.id, routeId);
      if (!row) return problem(404, 'not-found', 'Not found.');
      if (method === 'GET') return json({ data: JSON.parse(row.data), track: JSON.parse(row.track), updatedAt: row.updated_at });
      if (method === 'DELETE') {
        await db.deletePersonalRoute(user.id, routeId);
        return json({ ok: true });
      }
      if (method === 'PATCH') {
        const existing = JSON.parse(row.data) as RouteData;
        const result = editPersonalRoute(existing, await readJson(request), {
          today: montrealDate(now),
          reviewer: `${user.display_name} (@${user.username})`,
        });
        if (!result.ok) return problem(400, 'invalid-edit', 'These changes can’t be saved.', { problems: result.errors.slice(0, 20) });
        const track = JSON.parse(row.track) as TrackFeature;
        const summary = summaryOf(result.data, track.geometry.coordinates);
        await db.updatePersonalRoute(user.id, routeId, JSON.stringify(summary), JSON.stringify(result.data), now);
        return json({ data: result.data, summary: { ...summary, updatedAt: now }, verificationReset: result.verificationReset });
      }
    }

    // ----- lookups for a route being built on the device -----
    if (path === '/api/lookup/elevation' && method === 'POST') {
      const url = elevationRequest((await readJson(request)).points);
      if (!url) return problem(400, 'invalid', 'Send up to 100 [latitude, longitude] points.');
      if (!(await underDailyLimit(db, env, 'lookup-elevation', user.id, LOOKUPS_PER_DAY.elevation, now))) {
        return problem(429, 'too-many-lookups', 'That’s enough route building for today. Try again tomorrow.');
      }
      return lookupElevation(url);
    }

    if (path === '/api/lookup/streets' && method === 'POST') {
      const query = streetsQuery((await readJson(request)).box);
      if (!query) return problem(400, 'invalid', 'Send the area as [west, south, east, north], at most 0.6° each way.');
      if (!(await underDailyLimit(db, env, 'lookup-streets', user.id, LOOKUPS_PER_DAY.streets, now))) {
        return problem(429, 'too-many-lookups', 'That’s enough route building for today. Try again tomorrow.');
      }
      return lookupStreets(query);
    }

    const sessionMatch = /^\/api\/me\/sessions\/([^/]+)$/.exec(path);
    if (sessionMatch && method === 'DELETE') {
      const { meta } = await db.deleteSessionOfUser(user.id, decodeURIComponent(sessionMatch[1]));
      // Someone else's session is "not found", never "forbidden" (spec §9).
      if (meta.changes === 0) return problem(404, 'not-found', 'Not found.');
      const signedOutHere = sessionMatch[1] === current.session.id;
      return json({ ok: true }, 200, signedOutHere ? { 'set-cookie': clearSessionCookie(request) } : {});
    }

    return problem(404, 'not-found', 'Not found.');
  } catch (err) {
    if (err instanceof Auth0Error) {
      // Never logs tokens or personal details: only which step failed.
      console.error(`[accounts] Auth0: ${err.message}`);
      if (path === '/api/auth/callback') return redirect(`${appBase(env)}?account=signin-failed`);
      return problem(502, 'auth0', 'The sign-in service didn’t answer. Try again in a moment.');
    }
    console.error(`[accounts] ${method} ${path}: ${err instanceof Error ? err.message : 'error'}`);
    return problem(500, 'server', 'Something went wrong. Try again in a moment.');
  }
}
