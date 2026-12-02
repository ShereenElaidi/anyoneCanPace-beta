// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { applyMigrations, sqliteD1 } from './dev/sqliteD1.ts';
import { RECOVERY_TRIES_PER_DAY, SESSION_DAYS, deviceLabel, handle } from './handler.ts';
import { base64url } from './crypto.ts';
import type { Env } from './types.ts';

const ORIGIN = 'https://pace.example';
const DOMAIN = 'tenant.us.auth0.com';
const DAY = 24 * 60 * 60 * 1000;

/** A pretend Auth0: hands out codes for a user and answers the token, ticket and delete calls. */
function fakeAuth0() {
  const codes = new Map<string, { sub: string; nonce: string }>();
  const deleted: string[] = [];
  const tickets: string[] = [];
  const lookups: string[] = [];
  let managementTokensIssued = 0;
  let failManagement = false;
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const body = typeof init?.body === 'string' && init.body.startsWith('{') ? JSON.parse(init.body) : {};
    if (url.host === 'geogratis.gc.ca') {
      lookups.push(url.toString());
      return Response.json([{ altitude: 30, vertex: true }, { altitude: 31, vertex: true }]);
    }
    if (url.host === 'overpass-api.de') {
      lookups.push(decodeURIComponent(String(init?.body ?? '')));
      return Response.json({ elements: [{ tags: { name: 'Rue Clark' }, geometry: [] }] });
    }
    if (url.host !== DOMAIN) throw new Error(`Unexpected request to ${url.host}`);
    if (url.pathname === '/oauth/token' && body.grant_type === 'authorization_code') {
      const c = codes.get(body.code);
      if (!c || body.client_secret !== 'web-secret' || !body.code_verifier) return new Response('{}', { status: 403 });
      const claims = { iss: `https://${DOMAIN}/`, aud: 'web-client', exp: Math.floor(Date.now() / 1000) + 600, nonce: c.nonce, sub: c.sub };
      const idToken = ['e30', base64url(new TextEncoder().encode(JSON.stringify(claims))), 'sig'].join('.');
      return Response.json({ id_token: idToken, access_token: 'at' });
    }
    if (url.pathname === '/oauth/token' && body.grant_type === 'client_credentials') {
      managementTokensIssued++;
      return Response.json({ access_token: `m2m-${managementTokensIssued}`, expires_in: 86400 });
    }
    if (failManagement) return new Response('{}', { status: 503 });
    if (url.pathname === '/api/v2/tickets/password-change') {
      // Auth0 rejects result_url together with client_id; the app is named by client_id.
      if (body.result_url || body.client_id !== 'web-client') return new Response('{}', { status: 400 });
      tickets.push(body.user_id);
      return Response.json({ ticket: `https://${DOMAIN}/lo/reset?ticket=t1` });
    }
    if (url.pathname.startsWith('/api/v2/users/') && init?.method === 'DELETE') {
      deleted.push(decodeURIComponent(url.pathname.slice('/api/v2/users/'.length)));
      return new Response(null, { status: 204 });
    }
    return new Response('{}', { status: 404 });
  });
  return {
    fetchMock,
    codes,
    deleted,
    tickets,
    lookups,
    get managementTokensIssued() {
      return managementTokensIssued;
    },
    set failManagement(v: boolean) {
      failManagement = v;
    },
  };
}

let env: Env;
let auth0: ReturnType<typeof fakeAuth0>;

beforeEach(async () => {
  const db = sqliteD1();
  await applyMigrations(db, join(import.meta.dirname, '..', 'migrations'));
  env = {
    DB: db,
    AUTH0_DOMAIN: DOMAIN,
    AUTH0_CLIENT_ID: 'web-client',
    AUTH0_CLIENT_SECRET: 'web-secret',
    AUTH0_M2M_CLIENT_ID: 'm2m-client',
    AUTH0_M2M_CLIENT_SECRET: 'm2m-secret',
    RECOVERY_PEPPER: 'pepper',
    APP_BASE: '/',
    ADMIN_AUTH0_ID: 'auth0|admin',
  };
  auth0 = fakeAuth0();
  vi.stubGlobal('fetch', auth0.fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

/** A browser: keeps its cookies and sends the app's Origin on writes. */
function browser(userAgent = 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) Version/19.0 Mobile/15E148 Safari/604.1') {
  const jar = new Map<string, string>();
  const send = async (method: string, path: string, body?: unknown, opts: { origin?: string | null; now?: number } = {}) => {
    const headers = new Headers({ 'user-agent': userAgent });
    if (jar.size) headers.set('cookie', [...jar].map(([k, v]) => `${k}=${v}`).join('; '));
    if (method !== 'GET' && opts.origin !== null) headers.set('origin', opts.origin ?? ORIGIN);
    if (body !== undefined) headers.set('content-type', 'application/json');
    const res = await handle(
      new Request(`${ORIGIN}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
      env,
      opts.now,
    );
    for (const c of res.headers.getSetCookie()) {
      const [pair, ...attrs] = c.split(';');
      const [name, value] = [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)];
      if (attrs.some((a) => a.trim() === 'Max-Age=0')) jar.delete(name);
      else jar.set(name, value);
    }
    return res;
  };
  return {
    jar,
    get: (path: string, opts?: { now?: number }) => send('GET', path, undefined, opts),
    post: (path: string, body?: unknown, opts?: { origin?: string | null; now?: number }) => send('POST', path, body ?? {}, opts),
    patch: (path: string, body: unknown) => send('PATCH', path, body),
    del: (path: string, body?: unknown) => send('DELETE', path, body ?? {}),
    /** Goes through Auth0 as `sub` and comes back with a session. */
    async signIn(sub: string, opts: { now?: number } = {}) {
      const login = await send('GET', '/api/auth/login', undefined, opts);
      const authorize = new URL(login.headers.get('location')!);
      const code = `code-${Math.random()}`;
      auth0.codes.set(code, { sub, nonce: authorize.searchParams.get('nonce')! });
      return send('GET', `/api/auth/callback?code=${code}&state=${authorize.searchParams.get('state')}`, undefined, opts);
    },
    async me() {
      return (await send('GET', '/api/me')).json() as Promise<Record<string, any>>;
    },
  };
}

async function signedUp(sub: string, username: string, displayName = 'Sam') {
  const b = browser();
  await b.signIn(sub);
  const res = await b.post('/api/me/onboarding', { username, displayName, age14: true });
  const { recoveryCode } = (await res.json()) as { recoveryCode: string };
  return { b, recoveryCode };
}

describe('sign-in', () => {
  it('sends the person to Auth0 with PKCE, a nonce and only the openid scope', async () => {
    const res = await browser().get('/api/auth/login?signup=1');
    expect(res.status).toBe(302);
    const to = new URL(res.headers.get('location')!);
    expect(to.host).toBe(DOMAIN);
    expect(to.searchParams.get('redirect_uri')).toBe(`${ORIGIN}/api/auth/callback`);
    expect(to.searchParams.get('code_challenge_method')).toBe('S256');
    expect(to.searchParams.get('scope')).toBe('openid');
    expect(to.searchParams.get('screen_hint')).toBe('signup');
    const setCookie = res.headers.get('set-cookie')!;
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/Secure/);
    expect(setCookie).toMatch(/SameSite=Lax/);
  });

  it('comes back to the account screen with a session cookie; a new account must finish onboarding', async () => {
    const b = browser();
    const res = await b.signIn('auth0|sam');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/?account');
    expect(b.jar.has('acp_session')).toBe(true);
    expect(b.jar.has('acp_signin')).toBe(false);
    expect(await b.me()).toEqual({ state: 'onboarding' });
  });

  it('refuses a callback whose state does not match the sign-in cookie', async () => {
    const b = browser();
    await b.get('/api/auth/login');
    auth0.codes.set('c1', { sub: 'auth0|x', nonce: 'n' });
    const res = await b.get('/api/auth/callback?code=c1&state=forged');
    expect(res.headers.get('location')).toBe('/?account=signin-failed');
    expect(b.jar.has('acp_session')).toBe(false);
  });

  it('refuses a callback without the sign-in cookie (finished in another browser)', async () => {
    auth0.codes.set('c1', { sub: 'auth0|x', nonce: 'n' });
    const res = await browser().get('/api/auth/callback?code=c1&state=s');
    expect(res.headers.get('location')).toBe('/?account=signin-failed');
  });

  it('labels the device without keeping the browser string', () => {
    expect(deviceLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) Version/19.0 Mobile/15E148 Safari/604.1')).toBe('iPhone · Safari');
    expect(deviceLabel('Mozilla/5.0 (Windows NT 10.0) Chrome/140.0 Safari/537.36 Edg/140.0')).toBe('Windows · Edge');
    expect(deviceLabel(null)).toBe('Device · browser');
  });
});

describe('onboarding', () => {
  it('needs 14+, a valid free username and a display name, and shows the recovery code once', async () => {
    const b = browser();
    await b.signIn('auth0|sam');
    expect((await b.post('/api/me/onboarding', { username: 'sam_runs', displayName: 'Sam' })).status).toBe(400);
    expect((await b.post('/api/me/onboarding', { username: 'admin', displayName: 'Sam', age14: true })).status).toBe(400);
    expect((await b.post('/api/me/onboarding', { username: 'sam_runs', displayName: '  ', age14: true })).status).toBe(400);
    const res = await b.post('/api/me/onboarding', { username: 'Sam_Runs', displayName: '  Sam   R ', age14: true });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { recoveryCode: string; user: Record<string, unknown> };
    expect(body.recoveryCode).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
    expect(body.user).toEqual({ username: 'sam_runs', displayName: 'Sam R', role: 'runner', isAdmin: false });
    expect(await b.me()).toEqual({ state: 'ready', user: body.user, needsRecoveryCode: false });
    expect((await b.post('/api/me/onboarding', { username: 'other', displayName: 'S', age14: true })).status).toBe(409);
  });

  it('display names can repeat, usernames cannot (ignoring case)', async () => {
    await signedUp('auth0|a', 'sam_runs', 'Sam');
    const b = browser();
    await b.signIn('auth0|b');
    expect((await b.post('/api/me/onboarding', { username: 'SAM_RUNS', displayName: 'Sam', age14: true })).status).toBe(409);
    expect((await b.post('/api/me/onboarding', { username: 'sam_two', displayName: 'Sam', age14: true })).status).toBe(200);
  });

  it('says whether a username is available', async () => {
    await signedUp('auth0|a', 'sam_runs');
    const check = async (name: string) => (await browser().get(`/api/usernames/${name}`)).json();
    expect(await check('sam_runs')).toEqual({ available: false, reason: 'That username is taken.' });
    expect(await check('support')).toEqual({ available: false, reason: 'That username is reserved.' });
    expect(await check('newbie')).toEqual({ available: true, reason: null });
  });

  it('marks the admin from the server setting only', async () => {
    const { b } = await signedUp('auth0|admin', 'shereen');
    expect((await b.me()).user.isAdmin).toBe(true);
  });

  it('a second device of the same Auth0 account joins the account', async () => {
    const { b } = await signedUp('auth0|sam', 'sam_runs');
    const laptop = browser('Mozilla/5.0 (Macintosh) Safari/605.1.15');
    await laptop.signIn('auth0|sam');
    expect((await laptop.me()).user.username).toBe('sam_runs');
    const list = (await (await b.get('/api/me/sessions')).json()) as { sessions: { device: string; current: boolean }[] };
    expect(list.sessions.map((s) => s.device).sort()).toEqual(['Mac · Safari', 'iPhone · Safari']);
  });
});

describe('profile', () => {
  it('changes the display name and username; the old username is held for 30 days', async () => {
    const { b } = await signedUp('auth0|sam', 'sam_runs');
    expect((await b.patch('/api/me', { displayName: 'Samuel', username: 'samuel' })).status).toBe(200);
    expect((await b.me()).user).toMatchObject({ displayName: 'Samuel', username: 'samuel' });

    const other = browser();
    await other.signIn('auth0|other');
    expect((await other.post('/api/me/onboarding', { username: 'sam_runs', displayName: 'X', age14: true })).status).toBe(409);
    // The person who gave it up can take it back.
    expect((await b.patch('/api/me', { username: 'sam_runs' })).status).toBe(200);
  });

  it('a held username is free again after 30 days', async () => {
    const { b } = await signedUp('auth0|sam', 'sam_runs');
    await b.patch('/api/me', { username: 'samuel' });
    const later = Date.now() + 31 * DAY;
    const res = await handle(new Request(`${ORIGIN}/api/usernames/sam_runs`), env, later);
    expect(await res.json()).toEqual({ available: true, reason: null });
  });
});

describe('sessions', () => {
  it('lists only your own devices and can sign one out; another person’s session is not found', async () => {
    const { b: phone } = await signedUp('auth0|sam', 'sam_runs');
    const laptop = browser('Mozilla/5.0 (Macintosh) Safari/605.1.15');
    await laptop.signIn('auth0|sam');
    const { b: someoneElse } = await signedUp('auth0|other', 'other');

    const mine = (await (await phone.get('/api/me/sessions')).json()) as { sessions: { id: string; device: string; current: boolean }[] };
    expect(mine.sessions).toHaveLength(2);
    const laptopId = mine.sessions.find((s) => !s.current)!.id;

    expect((await someoneElse.del(`/api/me/sessions/${laptopId}`)).status).toBe(404);
    expect((await laptop.me()).state).toBe('ready');
    expect((await phone.del(`/api/me/sessions/${laptopId}`)).status).toBe(200);
    expect((await laptop.me()).state).toBe('signed-out');
  });

  it('expires after 60 days without use, and renews when used', async () => {
    const b = browser();
    const start = Date.now();
    await b.signIn('auth0|sam', { now: start });
    expect(((await (await b.get('/api/me', { now: start + 50 * DAY })).json()) as { state: string }).state).toBe('onboarding');
    // Used on day 50, so still valid on day 100.
    expect(((await (await b.get('/api/me', { now: start + 100 * DAY })).json()) as { state: string }).state).toBe('onboarding');
    expect(((await (await b.get('/api/me', { now: start + 100 * DAY + SESSION_DAYS * DAY + 1 })).json()) as { state: string }).state).toBe('signed-out');
  });

  it('signing out ends the session and returns Auth0’s logout address', async () => {
    const { b } = await signedUp('auth0|sam', 'sam_runs');
    const res = await b.post('/api/auth/logout');
    const { logoutUrl } = (await res.json()) as { logoutUrl: string };
    expect(new URL(logoutUrl).host).toBe(DOMAIN);
    expect(new URL(logoutUrl).searchParams.get('returnTo')).toBe(`${ORIGIN}/`);
    expect((await b.me()).state).toBe('signed-out');
  });

  it('refuses writes from other sites', async () => {
    const { b } = await signedUp('auth0|sam', 'sam_runs');
    expect((await b.post('/api/auth/logout', {}, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await b.post('/api/auth/logout', {}, { origin: null })).status).toBe(403);
    expect((await b.me()).state).toBe('ready');
  });

  it('needs a session for account endpoints', async () => {
    expect((await browser().get('/api/me/sessions')).status).toBe(401);
    expect((await browser().patch('/api/me', { displayName: 'X' })).status).toBe(401);
  });
});

describe('recovery code', () => {
  it('a correct code gives a password-reset link, signs every device out and is used up', async () => {
    const { b, recoveryCode } = await signedUp('auth0|sam', 'sam_runs');
    const res = await browser().post('/api/auth/recover', { username: 'Sam_Runs', code: recoveryCode.toLowerCase().replaceAll('-', ' ') });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { ticketUrl: string }).ticketUrl).toContain(DOMAIN);
    expect(auth0.tickets).toEqual(['auth0|sam']);
    expect((await b.me()).state).toBe('signed-out');

    // Used up: the same code fails, and the next sign-in asks for a new one.
    expect((await browser().post('/api/auth/recover', { username: 'sam_runs', code: recoveryCode })).status).toBe(400);
    const again = browser();
    await again.signIn('auth0|sam');
    expect((await again.me()).needsRecoveryCode).toBe(true);
    const fresh = (await (await again.post('/api/me/recovery-code')).json()) as { recoveryCode: string };
    expect(fresh.recoveryCode).not.toBe(recoveryCode);
    expect((await again.me()).needsRecoveryCode).toBe(false);
  });

  it(`allows ${RECOVERY_TRIES_PER_DAY} tries per username per day, then refuses even the right code`, async () => {
    const { recoveryCode } = await signedUp('auth0|sam', 'sam_runs');
    const tries = [];
    for (let i = 0; i < RECOVERY_TRIES_PER_DAY; i++) {
      tries.push((await (await browser().post('/api/auth/recover', { username: 'sam_runs', code: 'AAAA-AAAA-AAAA-AAAA' })).json()) as { triesLeft: number });
    }
    expect(tries.map((t) => t.triesLeft)).toEqual([2, 1, 0]);
    const blocked = await browser().post('/api/auth/recover', { username: 'sam_runs', code: recoveryCode });
    expect(blocked.status).toBe(429);
    expect(auth0.tickets).toEqual([]);
  });

  it('gives the same answer for a username that does not exist', async () => {
    const res = await browser().post('/api/auth/recover', { username: 'nobody', code: 'AAAA-AAAA-AAAA-AAAA' });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'wrong-code', triesLeft: 2 });
  });

  it('reuses the Auth0 management token instead of asking for a new one each time', async () => {
    const a = await signedUp('auth0|a', 'aaa');
    const c = await signedUp('auth0|c', 'ccc');
    await browser().post('/api/auth/recover', { username: 'aaa', code: a.recoveryCode });
    await browser().post('/api/auth/recover', { username: 'ccc', code: c.recoveryCode });
    expect(auth0.managementTokensIssued).toBe(1);
  });
});

describe('deleting the account', () => {
  it('needs the username typed, deletes at Auth0 and here, and holds the username', async () => {
    const { b } = await signedUp('auth0|sam', 'sam_runs');
    expect((await b.del('/api/me', { confirmUsername: 'wrong' })).status).toBe(400);
    const res = await b.del('/api/me', { confirmUsername: 'SAM_RUNS' });
    expect(res.status).toBe(200);
    expect(auth0.deleted).toEqual(['auth0|sam']);
    expect((await b.me()).state).toBe('signed-out');
    expect(await (await browser().get('/api/usernames/sam_runs')).json()).toEqual({ available: false, reason: 'That username is taken.' });
  });

  it('deletes nothing when Auth0 fails', async () => {
    const { b } = await signedUp('auth0|sam', 'sam_runs');
    auth0.failManagement = true;
    expect((await b.del('/api/me', { confirmUsername: 'sam_runs' })).status).toBe(502);
    expect((await b.me()).state).toBe('ready');
  });
});

// ---------- personal routes (step 2a) ----------

import { readFileSync } from 'node:fs';
import { sanitizeGpx } from '../scripts/lib/sanitize-gpx.ts';
import { LOOKUPS_PER_DAY, PERSONAL_ROUTE_LIMIT } from './handler.ts';

const ROOT = join(import.meta.dirname, '..');
const fixture = () => ({
  data: JSON.parse(readFileSync(join(ROOT, 'src/data/routes/pi-day.json'), 'utf8')),
  track: JSON.parse(readFileSync(join(ROOT, 'src/data/routes/pi-day.geojson'), 'utf8')),
  gpx: sanitizeGpx(readFileSync(join(ROOT, 'routes/onthegomap-4.7-km-route.gpx'), 'utf8'), 'Pi Day').gpx,
});

async function upload(b: ReturnType<typeof browser>, body: unknown = fixture()) {
  const res = await b.post('/api/me/routes', body);
  return { res, body: (await res.json()) as Record<string, any> };
}

describe('personal routes', () => {
  it('saves a route built on the device; only its owner can list, open, change or delete it', async () => {
    const { b: owner } = await signedUp('auth0|sam', 'sam_runs');
    const { b: other } = await signedUp('auth0|other', 'other');
    const { res, body } = await upload(owner);
    expect(res.status).toBe(201);
    const id = body.route.id as string;
    expect(id).not.toBe('pi-day'); // the server picks the id
    expect(body.route).toMatchObject({ name: 'Pi Day', kind: 'loop', verification: 'unverified' });
    expect(body.route.outline).toMatch(/^M[\d.]+ [\d.]+L/);

    const list = (await (await owner.get('/api/me/routes')).json()) as { routes: { id: string }[] };
    expect(list.routes.map((r) => r.id)).toEqual([id]);
    const opened = (await (await owner.get(`/api/me/routes/${id}`)).json()) as { data: Record<string, any>; track: Record<string, any> };
    expect(opened.data).toMatchObject({ id, track: `${id}.geojson`, verification: { status: 'unverified' } });
    expect(opened.track.properties.id).toBe(id);

    // Someone else: an empty list, and "not found" for every way in.
    expect(((await (await other.get('/api/me/routes')).json()) as { routes: unknown[] }).routes).toEqual([]);
    expect((await other.get(`/api/me/routes/${id}`)).status).toBe(404);
    expect((await other.patch(`/api/me/routes/${id}`, { name: 'Mine now' })).status).toBe(404);
    expect((await other.del(`/api/me/routes/${id}`)).status).toBe(404);
    expect((await owner.get(`/api/me/routes/${id}`)).status).toBe(200);

    // Signed out: nothing.
    expect((await browser().get(`/api/me/routes/${id}`)).status).toBe(401);

    expect((await owner.del(`/api/me/routes/${id}`)).status).toBe(200);
    expect((await owner.get(`/api/me/routes/${id}`)).status).toBe(404);
  });

  it('ignores the id and review the app sends: always a new id and unverified', async () => {
    const { b } = await signedUp('auth0|sam', 'sam_runs');
    const f = fixture();
    f.data.verification = { status: 'field-verified', reviewer: 'Someone', date: '2026-01-01' };
    const { body } = await upload(b, f);
    expect(body.route.verification).toBe('unverified');
  });

  it('refuses a GPX that still holds more than positions', async () => {
    const { b } = await signedUp('auth0|sam', 'sam_runs');
    const f = fixture();
    f.gpx = f.gpx.replace('<trkseg>', '<trkseg><time>2026-11-12T10:00:00Z</time>');
    const { res, body } = await upload(b, f);
    expect(res.status).toBe(400);
    expect(body.problems.join(' ')).toMatch(/time/);
  });

  it('refuses unknown fields, a track that does not match, and routes over 50 km', async () => {
    const { b } = await signedUp('auth0|sam', 'sam_runs');
    const f = fixture();
    f.data.secret = 'x';
    f.data.stats.distanceM = 60_000;
    f.data.bbox = [0, 0, 1, 1];
    const { res, body } = await upload(b, f);
    expect(res.status).toBe(400);
    const problems = body.problems.join(' | ');
    expect(problems).toMatch(/unknown field "secret"/);
    expect(problems).toMatch(/50 km/);
    expect(problems).toMatch(/doesn’t match its track/);
    expect(problems).toMatch(/bbox/);
  });

  it('applies the route editor’s rules to edits; the reviewer is always the signed-in person', async () => {
    const { b } = await signedUp('auth0|sam', 'sam_runs', 'Sam');
    const { body } = await upload(b);
    const id = body.route.id as string;

    const renamed = await b.patch(`/api/me/routes/${id}`, { name: 'Pi Day long', place: 'Plateau' });
    expect(((await renamed.json()) as { summary: { name: string } }).summary.name).toBe('Pi Day long');

    expect((await b.patch(`/api/me/routes/${id}`, { verification: { status: 'desk-reviewed', reviewer: 'X', date: '2026-01-01' } })).status).toBe(400);
    // The app can't name the reviewer.
    expect((await b.patch(`/api/me/routes/${id}`, { review: 'desk-reviewed', reviewer: 'Someone else' })).status).toBe(400);
    const reviewed = (await (await b.patch(`/api/me/routes/${id}`, { review: 'desk-reviewed' })).json()) as {
      data: { verification: Record<string, string> };
    };
    expect(reviewed.data.verification).toMatchObject({ status: 'desk-reviewed', reviewer: 'Sam (@sam_runs)' });
    expect(reviewed.data.verification.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    const opened = (await (await b.get(`/api/me/routes/${id}`)).json()) as { data: { turns: { atM: number }[] } };
    const turns = opened.data.turns.slice(1);
    // A review and a turn change in the same save: refused (the review has to be of the saved turns).
    expect((await b.patch(`/api/me/routes/${id}`, { turns, review: 'field-verified' })).status).toBe(400);
    // Changing the turns resets the review.
    const changed = (await (await b.patch(`/api/me/routes/${id}`, { turns })).json()) as { verificationReset: boolean; summary: { verification: string } };
    expect(changed.verificationReset).toBe(true);
    expect(changed.summary.verification).toBe('unverified');
    // Generated fields can't be edited.
    expect((await b.patch(`/api/me/routes/${id}`, { stats: { distanceM: 1 } })).status).toBe(400);
  });

  it(`keeps a runner to ${PERSONAL_ROUTE_LIMIT.runner} routes`, async () => {
    const { b } = await signedUp('auth0|sam', 'sam_runs');
    for (let i = 0; i < PERSONAL_ROUTE_LIMIT.runner; i++) expect((await upload(b)).res.status).toBe(201);
    const { res, body } = await upload(b);
    expect(res.status).toBe(409);
    expect(body.message).toMatch(/25/);
  });

  it('deleting the account deletes its personal routes', async () => {
    const { b } = await signedUp('auth0|sam', 'sam_runs');
    await upload(b);
    await b.del('/api/me', { confirmUsername: 'sam_runs' });
    const left = await env.DB.prepare('SELECT COUNT(*) AS n FROM personal_routes').first<{ n: number }>();
    expect(left?.n).toBe(0);
  });
});

describe('lookups for building a route', () => {
  it('passes an elevation batch to GeoGratis, built from checked numbers', async () => {
    const { b } = await signedUp('auth0|sam', 'sam_runs');
    const res = await b.post('/api/lookup/elevation', { points: [[45.51, -73.57], [45.52, -73.56]] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([{ altitude: 30, vertex: true }, { altitude: 31, vertex: true }]);
    expect(decodeURIComponent(auth0.lookups[0])).toContain('LINESTRING(-73.57 45.51,-73.56 45.52)');
    expect((await b.post('/api/lookup/elevation', { points: Array.from({ length: 101 }, () => [45, -73]) })).status).toBe(400);
    expect((await b.post('/api/lookup/elevation', { points: [['45; drop', -73]] })).status).toBe(400);
  });

  it('asks Overpass for named streets in the route’s area, the same query as npm run routes', async () => {
    const { b } = await signedUp('auth0|sam', 'sam_runs');
    const res = await b.post('/api/lookup/streets', { box: [-73.57, 45.51, -73.56, 45.52] });
    expect(res.status).toBe(200);
    expect(auth0.lookups[0]).toContain('way["highway"]["name"](45.51,-73.57,45.52,-73.56);out geom;');
    expect((await b.post('/api/lookup/streets', { box: [-74, 45, -73, 46] })).status).toBe(400); // too big an area
    expect((await b.post('/api/lookup/streets', { box: [-73.56, 45.51, -73.57, 45.52] })).status).toBe(400); // west of east
  });

  it('needs a finished account, and stops after the daily limit', async () => {
    const box = [-73.57, 45.51, -73.56, 45.52];
    expect((await browser().post('/api/lookup/streets', { box })).status).toBe(401);
    const half = browser();
    await half.signIn('auth0|new');
    expect((await half.post('/api/lookup/streets', { box })).status).toBe(403);

    const { b } = await signedUp('auth0|sam', 'sam_runs');
    for (let i = 0; i < LOOKUPS_PER_DAY.streets; i++) await b.post('/api/lookup/streets', { box });
    expect((await b.post('/api/lookup/streets', { box })).status).toBe(429);
  });
});

// ---------- public library (step 3a) ----------

import { readdirSync } from 'node:fs';
import { ADMIN_SIGN_IN_MS } from './handler.ts';

/** Every built-in route as the admin's app sends it: its data and track files. */
const builtIns = () =>
  readdirSync(join(ROOT, 'src/data/routes'))
    .filter((f) => f.endsWith('.json') && f !== 'manifest.json')
    .map((f) => {
      const data = JSON.parse(readFileSync(join(ROOT, 'src/data/routes', f), 'utf8'));
      return { data, track: JSON.parse(readFileSync(join(ROOT, 'src/data/routes', data.track), 'utf8')) };
    });

async function importAll(b: ReturnType<typeof browser>, routes: unknown[] = builtIns(), opts?: { now?: number }) {
  const res = await b.post('/api/admin/import-built-in-routes', { routes }, opts);
  return { res, body: (await res.json()) as Record<string, any> };
}

const listPublic = async (b: ReturnType<typeof browser>) =>
  ((await (await b.get('/api/public/routes')).json()) as { routes: Record<string, any>[] }).routes;

describe('public library', () => {
  it('the admin imports every built-in route, keeping its id and review; anyone can read them', async () => {
    const { b: admin } = await signedUp('auth0|admin', 'shereen', 'Shereen');
    const routes = builtIns();
    const { res, body } = await importAll(admin, routes);
    expect(res.status).toBe(200);
    expect(body.failed).toEqual([]);
    expect([...body.added].sort()).toEqual(routes.map((r) => r.data.id).sort());

    const list = await listPublic(browser()); // signed out
    expect(list.map((r) => r.id).sort()).toEqual(routes.map((r) => r.data.id).sort());
    const piDay = list.find((r) => r.id === 'pi-day')!;
    expect(piDay).toMatchObject({ name: 'Pi Day', status: 'live', ownerIsAdmin: true, owner: { username: 'shereen', displayName: 'Shereen' } });
    expect(piDay.advisories).toEqual(routes.find((r) => r.data.id === 'pi-day')!.data.advisories); // for the dashboard

    const sample = routes.find((r) => r.data.id === 'sample-loop')!;
    const opened = (await (await browser().get('/api/public/routes/sample-loop')).json()) as Record<string, any>;
    expect(opened.data.verification).toEqual(sample.data.verification); // reviewer and date kept
    expect(opened.data.turns).toEqual(sample.data.turns);
    expect(opened.track.geometry.coordinates).toEqual(sample.track.geometry.coordinates);

    expect((await browser().get('/api/public/routes/no-such-route')).status).toBe(404);
  });

  it('importing again changes nothing', async () => {
    const { b: admin } = await signedUp('auth0|admin', 'shereen');
    await importAll(admin);
    const first = (await (await browser().get('/api/public/routes/pi-day')).json()) as Record<string, any>;
    const changed = builtIns().map((r) => (r.data.id === 'pi-day' ? { ...r, data: { ...r.data, name: 'Renamed' } } : r));
    const { body } = await importAll(admin, changed);
    expect(body.added).toEqual([]);
    expect(body.skipped.length).toBe(changed.length);
    const again = (await (await browser().get('/api/public/routes/pi-day')).json()) as Record<string, any>;
    expect(again).toEqual(first);
  });

  it('only the admin can import: anyone else gets "not found", signed out gets "sign in"', async () => {
    const { b: runner } = await signedUp('auth0|sam', 'sam_runs');
    expect((await importAll(runner)).res.status).toBe(404);
    expect((await importAll(browser())).res.status).toBe(401);
    expect(await listPublic(browser())).toEqual([]);
  });

  it('the admin must have signed in within the last 10 minutes', async () => {
    // Signed in (and set up) 11 minutes ago: still signed in, but too long ago for admin changes.
    const earlier = Date.now() - ADMIN_SIGN_IN_MS - 60_000;
    const admin = browser();
    await admin.signIn('auth0|admin', { now: earlier });
    await admin.post('/api/me/onboarding', { username: 'shereen', displayName: 'Shereen', age14: true }, { now: earlier });
    expect((await admin.me()).user.isAdmin).toBe(true);
    const stale = await importAll(admin);
    expect(stale.res.status).toBe(403);
    expect(stale.body.error).toBe('sign-in-again');
    // Reading isn't a change: still fine.
    expect((await admin.get('/api/public/routes')).status).toBe(200);
    await admin.signIn('auth0|admin');
    expect((await importAll(admin)).res.status).toBe(200);
  });

  it('checks each route like an upload; bad ones are reported, good ones still added', async () => {
    const { b: admin } = await signedUp('auth0|admin', 'shereen');
    const [good, ...rest] = builtIns();
    const badId = { ...rest[0], data: { ...rest[0].data, id: '../Pi Day' } };
    const fakeReview = { ...rest[1], data: { ...rest[1].data, verification: { status: 'field-verified' } } };
    const extraField = { ...rest[2], data: { ...rest[2].data, secret: 'x' } };
    const { body } = await importAll(admin, [good, badId, fakeReview, extraField]);
    expect(body.added).toEqual([good.data.id]);
    expect(body.failed).toHaveLength(3);
    expect(body.failed[1].problems.join(' ')).toMatch(/reviewer/);
    expect(body.failed[2].problems.join(' ')).toMatch(/unknown field "secret"/);
    expect((await importAll(admin, [])).res.status).toBe(400);
  });

  it('a withdrawn route is hidden from everyone but its owner and the admin', async () => {
    const { b: admin } = await signedUp('auth0|admin', 'shereen');
    const { b: runner } = await signedUp('auth0|sam', 'sam_runs');
    await importAll(admin);
    // No withdraw endpoint until step 3d: set it in the database.
    await env.DB.prepare("UPDATE public_routes SET status = 'withdrawn' WHERE id = 'pi-day'").run();

    for (const b of [browser(), runner]) {
      expect((await listPublic(b)).map((r) => r.id)).not.toContain('pi-day');
      expect((await b.get('/api/public/routes/pi-day')).status).toBe(404);
    }
    expect((await listPublic(admin)).find((r) => r.id === 'pi-day')?.status).toBe('withdrawn');
    expect((await admin.get('/api/public/routes/pi-day')).status).toBe(200);
  });

  it('personal routes never show in the public library', async () => {
    const { b: admin } = await signedUp('auth0|admin', 'shereen');
    await importAll(admin);
    const { b: runner } = await signedUp('auth0|sam', 'sam_runs');
    const { body } = await upload(runner);
    const id = body.route.id as string;
    for (const b of [browser(), runner, admin]) {
      expect((await listPublic(b)).map((r) => r.id)).not.toContain(id);
      expect((await b.get(`/api/public/routes/${id}`)).status).toBe(404);
    }
  });

  it('a deleted account’s public routes stay, with no name ("former pacer")', async () => {
    const { b: admin } = await signedUp('auth0|admin', 'shereen');
    await importAll(admin);
    expect((await admin.del('/api/me', { confirmUsername: 'shereen' })).status).toBe(200);
    const list = await listPublic(browser());
    expect(list.length).toBe(builtIns().length);
    expect(list.every((r) => r.owner === null)).toBe(true);
  });
});

// ---------- publishing and pacers (step 3c) ----------

import { PUBLIC_UPLOADS_PER_DAY } from './handler.ts';

/** Makes `username` a pacer through the admin endpoints, as the admin screen does. */
async function makePacer(admin: ReturnType<typeof browser>, username: string, role: 'pacer' | 'runner' = 'pacer') {
  const found = (await (await admin.get(`/api/admin/users?username=${username}`)).json()) as { user: { id: string } };
  return admin.patch(`/api/admin/users/${found.user.id}`, { role });
}

const publish = async (b: ReturnType<typeof browser>, body: Record<string, unknown> = { ...fixture(), confirmRights: true }) => {
  const res = await b.post('/api/public/routes', body);
  return { res, body: (await res.json()) as Record<string, any> };
};

/** The fixture moved `dLon` degrees east (track and bbox together, so it stays consistent). */
function movedFixture(dLon: number) {
  const f = fixture();
  f.track.geometry.coordinates = f.track.geometry.coordinates.map(([lon, lat]: [number, number]) => [lon + dLon, lat]);
  f.data.bbox = [f.data.bbox[0] + dLon, f.data.bbox[1], f.data.bbox[2] + dLon, f.data.bbox[3]];
  return f;
}

describe('pacers and publishing', () => {
  it('the admin finds someone by username and makes them a pacer; nobody else can', async () => {
    const { b: admin } = await signedUp('auth0|admin', 'shereen');
    const { b: sam } = await signedUp('auth0|sam', 'sam_runs', 'Sam');
    const found = (await (await admin.get('/api/admin/users?username=SAM_RUNS')).json()) as Record<string, any>;
    expect(found.user).toMatchObject({ username: 'sam_runs', displayName: 'Sam', role: 'runner', isAdmin: false });
    expect(Object.keys(found.user).sort()).toEqual(['disabled', 'displayName', 'id', 'isAdmin', 'role', 'username']); // no email, no routes
    expect((await admin.get('/api/admin/users?username=nobody')).status).toBe(404);

    expect((await makePacer(admin, 'sam_runs')).status).toBe(200);
    expect((await sam.me()).user.role).toBe('pacer');

    // A pacer is not an admin.
    expect((await sam.get('/api/admin/users?username=shereen')).status).toBe(404);
    const adminId = ((await (await admin.get('/api/admin/users?username=shereen')).json()) as any).user.id;
    expect((await admin.patch(`/api/admin/users/${adminId}`, { role: 'runner' })).status).toBe(400);
    expect((await admin.patch(`/api/admin/users/${adminId}x`, { role: 'pacer' })).status).toBe(404);
  });

  it('only pacers and the admin publish; runners keep their routes personal', async () => {
    const { b: admin } = await signedUp('auth0|admin', 'shereen');
    const { b: sam } = await signedUp('auth0|sam', 'sam_runs', 'Sam');
    expect((await publish(sam)).res.status).toBe(403);
    expect((await publish(browser())).res.status).toBe(401);

    await makePacer(admin, 'sam_runs');
    const { res, body } = await publish(sam);
    expect(res.status).toBe(201);
    expect(body.route).toMatchObject({ name: 'Pi Day', verification: 'unverified', status: 'live', owner: { username: 'sam_runs', displayName: 'Sam' }, ownerIsAdmin: false });
    expect(body.route.id).not.toBe('pi-day');

    const list = await listPublic(browser());
    expect(list.map((r) => r.id)).toContain(body.route.id);
    const opened = (await (await browser().get(`/api/public/routes/${body.route.id}`)).json()) as Record<string, any>;
    expect(opened.data.verification).toEqual({ status: 'unverified' });
    expect(opened.owner).toEqual({ username: 'sam_runs', displayName: 'Sam' });
    // Publishing doesn't add it to the pacer's personal routes.
    expect(((await (await sam.get('/api/me/routes')).json()) as any).routes).toEqual([]);

    const byAdmin = await publish(admin);
    expect(byAdmin.body.route.ownerIsAdmin).toBe(true);
  });

  it('needs the sharing confirmation, a valid route, and a route inside the map area', async () => {
    const { b: admin } = await signedUp('auth0|admin', 'shereen');
    expect((await publish(admin, fixture())).body.error).toBe('confirm');
    const bad = fixture();
    bad.data.name = '';
    expect((await publish(admin, { ...bad, confirmRights: true })).body.error).toBe('invalid-route');
    // 0.2° east of Pi Day is past the Montréal map file (no R2 map here).
    expect((await publish(admin, { ...movedFixture(0.2), confirmRights: true })).body.error).toBe('outside-map');
  });

  it(`keeps a pacer to ${PUBLIC_UPLOADS_PER_DAY} public routes a day; refused uploads don't count`, async () => {
    const { b: admin } = await signedUp('auth0|admin', 'shereen');
    const { b: sam } = await signedUp('auth0|sam', 'sam_runs');
    await makePacer(admin, 'sam_runs');
    await publish(sam, fixture()); // no confirmation: refused, not counted
    for (let i = 0; i < PUBLIC_UPLOADS_PER_DAY; i++) expect((await publish(sam)).res.status).toBe(201);
    expect((await publish(sam)).res.status).toBe(429);
    expect((await publish(admin)).res.status).toBe(201); // no limit for the admin
  });

  it('demoting a pacer keeps their routes, credited to them, but takes away editing; promoting gives it back', async () => {
    const { b: admin } = await signedUp('auth0|admin', 'shereen');
    const { b: sam } = await signedUp('auth0|sam', 'sam_runs');
    await makePacer(admin, 'sam_runs');
    const { body } = await publish(sam);
    const canEdit = async () =>
      (await env.DB.prepare('SELECT owner_can_edit AS v FROM public_routes WHERE id = ?').bind(body.route.id).first<{ v: number }>())?.v;
    expect(await canEdit()).toBe(1);

    await makePacer(admin, 'sam_runs', 'runner');
    expect((await sam.me()).user.role).toBe('runner');
    expect(await canEdit()).toBe(0);
    expect((await listPublic(browser())).find((r) => r.id === body.route.id)?.owner).toEqual({ username: 'sam_runs', displayName: 'Sam' });
    expect((await publish(sam)).res.status).toBe(403);

    await makePacer(admin, 'sam_runs');
    expect(await canEdit()).toBe(1);
  });

  it('changing a role needs a recent admin sign-in; looking someone up doesn’t', async () => {
    const earlier = Date.now() - ADMIN_SIGN_IN_MS - 60_000;
    const admin = browser();
    await admin.signIn('auth0|admin', { now: earlier });
    await admin.post('/api/me/onboarding', { username: 'shereen', displayName: 'Shereen', age14: true }, { now: earlier });
    await signedUp('auth0|sam', 'sam_runs');
    const found = await admin.get('/api/admin/users?username=sam_runs');
    expect(found.status).toBe(200);
    const id = ((await found.json()) as any).user.id;
    expect((await admin.patch(`/api/admin/users/${id}`, { role: 'pacer' })).status).toBe(403);
  });
});

// ---------- editing, reviewing, withdrawing and the change log (step 3d) ----------

import { montrealDate } from './routes.ts';

/** The admin, a pacer (Sam) with one published route, and a runner (Ana). */
async function libraryWithPacerRoute() {
  const { b: admin } = await signedUp('auth0|admin', 'shereen', 'Shereen');
  const { b: sam } = await signedUp('auth0|sam', 'sam_runs', 'Sam');
  const { b: ana } = await signedUp('auth0|ana', 'ana_runs', 'Ana');
  await makePacer(admin, 'sam_runs');
  const id = (await publish(sam)).body.route.id as string;
  return { admin, sam, ana, id, url: `/api/public/routes/${id}` };
}

const read = async (b: ReturnType<typeof browser>, path: string) => {
  const res = await b.get(path);
  return { status: res.status, body: (await res.json()) as Record<string, any> };
};
const send = async (res: Promise<Response>) => {
  const r = await res;
  return { status: r.status, body: (await r.json()) as Record<string, any> };
};

describe('managing public routes', () => {
  it('the pacer edits their route; everyone sees the change; it goes in the change log with before and after', async () => {
    const { sam, url, id } = await libraryWithPacerRoute();
    const edited = await send(sam.patch(url, { name: 'Pi Day Loop', description: 'Flat and shady.' }));
    expect(edited.status).toBe(200);
    expect(edited.body).toMatchObject({ changed: true, verificationReset: false, data: { name: 'Pi Day Loop' } });
    expect((await listPublic(browser())).find((r) => r.id === id)?.name).toBe('Pi Day Loop');

    const log = await read(sam, `${url}/changes`);
    expect(log.status).toBe(200);
    expect(log.body.changes.map((c: any) => c.summary)).toEqual(['Edited name and description', 'Published']);
    expect(log.body.changes[0]).toMatchObject({ by: { username: 'sam_runs', displayName: 'Sam' }, byAdmin: false });
    expect(log.body.changes[0].fields).toEqual([
      { field: 'name', before: 'Pi Day', after: 'Pi Day Loop' },
      expect.objectContaining({ field: 'description', after: 'Flat and shady.' }),
    ]);

    // Nothing changed: nothing logged.
    expect((await send(sam.patch(url, { name: 'Pi Day Loop' }))).body.changed).toBe(false);
    expect((await read(sam, `${url}/changes`)).body.changes).toHaveLength(2);
    // Bad edits are refused with the route editor's reasons.
    const bad = await send(sam.patch(url, { name: '', stats: {} }));
    expect(bad.status).toBe(400);
    expect(bad.body.problems.join(' ')).toMatch(/can't be edited/);
  });

  it('nobody else edits, withdraws or sees the log of a pacer’s route', async () => {
    const { admin, ana, url } = await libraryWithPacerRoute();
    const { b: other } = await signedUp('auth0|lee', 'lee_paces', 'Lee');
    await makePacer(admin, 'lee_paces');
    for (const b of [ana, other]) {
      expect((await b.patch(url, { name: 'Mine now' })).status).toBe(403);
      expect((await b.post(`${url}/withdraw`)).status).toBe(403);
      expect((await b.post(`${url}/review`, { status: 'desk-reviewed' })).status).toBe(403);
      expect((await b.get(`${url}/changes`)).status).toBe(403);
      expect((await read(b, url)).body.manage).toEqual({ canEdit: false, canSeeHistory: false, isAdmin: false });
    }
    expect((await browser().patch(url, { name: 'x' })).status).toBe(401);
    expect((await browser().get(`${url}/changes`)).status).toBe(401);
    expect((await read(browser(), url)).body.manage).toBeUndefined();
    expect((await ana.patch('/api/public/routes/no-such-route', { name: 'x' })).status).toBe(404);
  });

  it('reviews: desk-reviewed today or field-verified on the day run, always by the signed-in person; changing turns resets it', async () => {
    const { sam, url } = await libraryWithPacerRoute();
    const today = montrealDate(Date.now());
    expect((await sam.patch(url, { review: 'desk-reviewed' })).status).toBe(400); // reviews have their own endpoint
    expect((await send(sam.post(`${url}/review`, { status: 'field-verified' }))).status).toBe(400); // needs the day it was run
    expect((await send(sam.post(`${url}/review`, { status: 'field-verified', ranOn: '2999-01-01' }))).status).toBe(400);

    const ran = await send(sam.post(`${url}/review`, { status: 'field-verified', ranOn: '2026-11-15', reviewer: 'Someone else' }));
    expect(ran.status).toBe(200);
    expect(ran.body.data.verification).toEqual({ status: 'field-verified', reviewer: 'Sam (@sam_runs)', date: '2026-11-15' });
    expect(ran.body.summary.verification).toBe('field-verified');

    const desk = await send(sam.post(`${url}/review`, { status: 'desk-reviewed' }));
    expect(desk.body.data.verification).toEqual({ status: 'desk-reviewed', reviewer: 'Sam (@sam_runs)', date: today });

    const route = (await read(sam, url)).body.data;
    const turns = route.turns.slice(1);
    const edited = await send(sam.patch(url, { turns }));
    expect(edited.body).toMatchObject({ verificationReset: true, data: { verification: { status: 'unverified' } } });
    const log = (await read(sam, `${url}/changes`)).body.changes;
    expect(log.map((c: any) => c.summary)).toEqual([
      'Edited turns. The review went back to unverified',
      'Desk-reviewed',
      'Field-verified (ran it 2026-11-15)',
      'Published',
    ]);
  });

  it('withdraw hides it from the library; only the admin restores it, or deletes it once withdrawn; the log stays', async () => {
    const { admin, sam, ana, url, id } = await libraryWithPacerRoute();
    expect((await admin.del(url)).status).toBe(409); // withdraw first
    expect((await sam.post(`${url}/withdraw`)).status).toBe(200);
    expect((await listPublic(browser())).map((r) => r.id)).not.toContain(id);
    expect((await ana.get(url)).status).toBe(404);
    expect((await ana.post(`${url}/withdraw`)).status).toBe(404); // a withdrawn route is "not found" to others
    expect((await read(sam, url)).body.status).toBe('withdrawn');
    expect((await sam.post(`${url}/restore`)).status).toBe(403);
    expect((await sam.del(url)).status).toBe(403);

    expect((await admin.post(`${url}/restore`)).status).toBe(200);
    expect((await listPublic(browser())).map((r) => r.id)).toContain(id);

    await admin.post(`${url}/withdraw`);
    expect((await admin.del(url)).status).toBe(200);
    expect((await admin.get(url)).status).toBe(404);
    const kept = await env.DB.prepare('SELECT summary FROM route_changes WHERE route_id = ? ORDER BY at, rowid').bind(id).all<{ summary: string }>();
    expect(kept.results.map((r) => r.summary)).toEqual([
      'Published',
      'Withdrawn from the library',
      'Restored to the library',
      'Withdrawn from the library',
      'Deleted for good',
    ]);
  });

  it('admin routes: only the admin changes them, with a recent sign-in; admin edits to a pacer’s route show in its log', async () => {
    const { admin, sam, url } = await libraryWithPacerRoute();
    await importAll(admin);
    expect((await sam.patch('/api/public/routes/pi-day', { name: 'Mine' })).status).toBe(403);
    expect((await sam.post('/api/public/routes/pi-day/withdraw')).status).toBe(403);
    expect((await sam.get('/api/public/routes/pi-day/changes')).status).toBe(403);
    expect((await read(admin, '/api/public/routes/pi-day')).body.manage).toEqual({ canEdit: true, canSeeHistory: true, isAdmin: true });
    expect((await admin.patch('/api/public/routes/pi-day', { place: 'Plateau' })).status).toBe(200);

    expect((await admin.patch(url, { name: 'Fixed by the admin' })).status).toBe(200);
    const change = (await read(sam, `${url}/changes`)).body.changes[0];
    expect(change).toMatchObject({ summary: 'Edited name', byAdmin: true, by: { username: 'shereen' } });
  });

  it('a stale admin sign-in can’t change routes', async () => {
    const earlier = Date.now() - ADMIN_SIGN_IN_MS - 60_000;
    const admin = browser();
    await admin.signIn('auth0|admin', { now: earlier });
    await admin.post('/api/me/onboarding', { username: 'shereen', displayName: 'Shereen', age14: true }, { now: earlier });
    const fresh = browser();
    await fresh.signIn('auth0|admin');
    await importAll(fresh);
    const res = await send(admin.patch('/api/public/routes/pi-day', { place: 'Plateau' }));
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('sign-in-again');
    expect((await admin.get('/api/public/routes/pi-day/changes')).status).toBe(200); // reading is fine
  });

  it('a demoted pacer keeps seeing their route’s log but can’t change it any more', async () => {
    const { admin, sam, url } = await libraryWithPacerRoute();
    await makePacer(admin, 'sam_runs', 'runner');
    const r = await send(sam.patch(url, { name: 'Still mine?' }));
    expect(r.status).toBe(403);
    expect(r.body.message).toMatch(/pacer and the admin/);
    expect((await sam.post(`${url}/withdraw`)).status).toBe(403);
    expect((await sam.get(`${url}/changes`)).status).toBe(200);
    expect((await read(sam, url)).body.manage).toEqual({ canEdit: false, canSeeHistory: true, isAdmin: false });
  });
});
