import 'reflect-metadata';
import { createHash } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import argon2 from 'argon2';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { parseEnv } from '../src/config/env.js';
import { createPrismaClient } from '../src/prisma/client.js';
import { createTempDatabase, type TempDatabase } from './helpers/multi-process.js';

const BASE_URL = 'http://localhost:8787';
const REDIRECT_URI = 'https://antigravity.google/oauth-callback';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const PASSWORD = 'correct-horse-battery-staple';
const JWT_SECRET = '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0';

let temp: TempDatabase;
let activeApp: NestExpressApplication | null = null;

beforeEach(() => {
  temp = createTempDatabase();
  activeApp = null;
});

afterEach(async () => {
  if (activeApp) {
    await activeApp.close();
    activeApp = null;
  }
  temp.cleanup();
});

async function startServer(): Promise<string> {
  const app = await createApp(parseEnv({
    PUBLIC_BASE_URL: BASE_URL,
    DATABASE_URL: temp.url,
    JWT_SECRET,
    OAUTH_ALLOWED_REDIRECTS: REDIRECT_URI,
  }));
  await app.listen(0, '127.0.0.1');
  activeApp = app;
  return app.getUrl();
}

async function seedUser(username: string, password = PASSWORD): Promise<void> {
  const db = createPrismaClient(temp.url);
  try {
    const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
    await db.user.create({ data: { username, passwordHash } });
  } finally {
    await db.$disconnect();
  }
}

async function jsonObject(response: Response): Promise<Record<string, unknown>> {
  const value: unknown = await response.json();
  if (typeof value !== 'object' || value === null) throw new Error('Expected a JSON object');
  return value as Record<string, unknown>;
}

function stringField(body: Record<string, unknown>, name: string): string {
  const value = body[name];
  if (typeof value !== 'string') throw new Error(`Expected string field ${name}`);
  return value;
}

function header(response: Response, name: string): string {
  const value = response.headers.get(name);
  if (!value) throw new Error(`Missing ${name} header`);
  return value;
}

async function registerClient(
  baseUrl: string,
  redirectUri = REDIRECT_URI,
  name = 'Antigravity',
): Promise<{ clientId: string; body: Record<string, unknown> }> {
  const response = await fetch(`${baseUrl}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: name, redirect_uris: [redirectUri] }),
  });
  expect(response.status).toBe(201);
  const body = await jsonObject(response);
  return { clientId: stringField(body, 'client_id'), body };
}

async function authorize(
  baseUrl: string,
  clientId: string,
  extra: Record<string, string> = {},
  redirectUri = REDIRECT_URI,
): Promise<Response> {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
    state: 'state-123',
    ...extra,
  });
  return fetch(`${baseUrl}/oauth/authorize?${params.toString()}`, { redirect: 'manual' });
}

async function createRequest(
  baseUrl: string,
  extra: Record<string, string> = {},
): Promise<{ reqId: string; clientId: string }> {
  const { clientId } = await registerClient(baseUrl);
  const response = await authorize(baseUrl, clientId, extra);
  expect(response.status).toBe(302);
  const location = new URL(header(response, 'location'), baseUrl);
  const reqId = location.searchParams.get('req_id');
  if (!reqId) throw new Error('Missing req_id in authorize redirect');
  return { reqId, clientId };
}

interface LoginAttempt {
  response: Response;
  body: Record<string, unknown>;
  cookie: string | undefined;
  setCookie: string | null;
}

async function login(
  baseUrl: string,
  reqId: string,
  username: string,
  password: string,
  forwardedFor?: string,
): Promise<LoginAttempt> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (forwardedFor) headers['x-forwarded-for'] = forwardedFor;
  const response = await fetch(`${baseUrl}/oauth/login`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ reqId, username, password }),
  });
  const body = await jsonObject(response);
  const setCookie = response.headers.get('set-cookie');
  return {
    response,
    body,
    setCookie,
    cookie: setCookie ? setCookie.split(';')[0] : undefined,
  };
}

async function consent(
  baseUrl: string,
  reqId: string,
  allow: boolean,
  cookie?: string,
): Promise<{ response: Response; body: Record<string, unknown> }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = cookie;
  const response = await fetch(`${baseUrl}/oauth/consent`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ reqId, allow }),
  });
  return { response, body: await jsonObject(response) };
}

describe('authorization server discovery', () => {
  it('publishes the endpoints, issuer, S256 and the iss response parameter', async () => {
    const baseUrl = await startServer();
    const response = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`);
    expect(response.status).toBe(200);
    expect(await jsonObject(response)).toMatchObject({
      issuer: BASE_URL,
      authorization_endpoint: `${BASE_URL}/oauth/authorize`,
      token_endpoint: `${BASE_URL}/oauth/token`,
      registration_endpoint: `${BASE_URL}/oauth/register`,
      revocation_endpoint: `${BASE_URL}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none'],
      code_challenge_methods_supported: ['S256'],
      authorization_response_iss_parameter_supported: true,
    });
  });
});

describe('dynamic client registration', () => {
  it('rejects redirect URIs outside the allowlist', async () => {
    const baseUrl = await startServer();
    for (const redirectUri of [
      'https://evil.example/callback',
      'http://localhost.evil.com/callback',
      'https://attacker.example/oauth-callback',
      'http://example.com/callback',
    ]) {
      const response = await fetch(`${baseUrl}/oauth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_name: 'Bad', redirect_uris: [redirectUri] }),
      });
      expect(response.status).toBe(400);
      expect((await jsonObject(response)).error).toBe('invalid_redirect_uri');
    }
    const db = createPrismaClient(temp.url);
    try {
      expect(await db.oAuthClient.count()).toBe(0);
    } finally {
      await db.$disconnect();
    }
  });

  it('accepts the configured redirect URI and loopback on any port', async () => {
    const baseUrl = await startServer();
    for (const redirectUri of [
      REDIRECT_URI,
      'http://localhost',
      'http://localhost:4321/callback',
      'http://127.0.0.1:5678/oauth/callback',
    ]) {
      const { body } = await registerClient(baseUrl, redirectUri, 'Antigravity');
      expect(body.redirect_uris).toEqual([redirectUri]);
      expect(body.client_name).toBe('Antigravity');
    }
    const db = createPrismaClient(temp.url);
    try {
      expect(await db.oAuthClient.count()).toBe(4);
    } finally {
      await db.$disconnect();
    }
  });

  it('rejects a registration that mixes an allowed and a disallowed redirect URI', async () => {
    const baseUrl = await startServer();
    const response = await fetch(`${baseUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [REDIRECT_URI, 'https://evil.example/cb'] }),
    });
    expect(response.status).toBe(400);
    expect((await jsonObject(response)).error).toBe('invalid_redirect_uri');
  });
});

describe('authorize and role inference', () => {
  it('infers the role from resource and starts a 10-minute sign-in', async () => {
    const baseUrl = await startServer();
    const { clientId } = await registerClient(baseUrl);
    for (const [role, path] of [['WORKER', 'worker'], ['REVIEWER', 'reviewer']] as const) {
      const response = await authorize(baseUrl, clientId, {
        resource: `${BASE_URL}/${path}/mcp`,
      });
      expect(response.status).toBe(302);
      const location = new URL(header(response, 'location'), baseUrl);
      expect(location.pathname).toBe('/connect/login');
      const reqId = location.searchParams.get('req_id');
      expect(reqId).toBeTruthy();

      const db = createPrismaClient(temp.url);
      try {
        const request = await db.oAuthRequest.findUniqueOrThrow({ where: { id: reqId! } });
        expect(request).toMatchObject({
          clientId,
          redirectUri: REDIRECT_URI,
          codeChallenge: CHALLENGE,
          state: 'state-123',
          role,
          resource: `${BASE_URL}/${path}/mcp`,
        });
        const ttlMs = request.expiresAt.getTime() - Date.now();
        expect(ttlMs).toBeGreaterThan(9 * 60 * 1000);
        expect(ttlMs).toBeLessThanOrEqual(10 * 60 * 1000 + 1000);
      } finally {
        await db.$disconnect();
      }
    }
  });

  it('falls back to scope when resource is absent', async () => {
    const baseUrl = await startServer();
    const { clientId } = await registerClient(baseUrl);
    for (const [role, scope] of [
      ['WORKER', 'dolphin:worker'],
      ['REVIEWER', 'openid dolphin:reviewer'],
    ] as const) {
      const response = await authorize(baseUrl, clientId, { scope });
      expect(response.status).toBe(302);
      const location = new URL(header(response, 'location'), baseUrl);
      expect(location.pathname).toBe('/connect/login');
      const reqId = location.searchParams.get('req_id');
      const db = createPrismaClient(temp.url);
      try {
        const request = await db.oAuthRequest.findUniqueOrThrow({ where: { id: reqId! } });
        expect(request.role).toBe(role);
      } finally {
        await db.$disconnect();
      }
    }
  });

  it.each([
    ['unknown resource', { resource: 'https://other.example/worker/mcp' }],
    ['no resource and no scope', {}],
    ['two dolphin scopes', { scope: 'dolphin:worker dolphin:reviewer' }],
    ['unknown dolphin scope', { scope: 'dolphin:admin' }],
  ])('rejects %s with invalid_target', async (_label, extra) => {
    const baseUrl = await startServer();
    const { clientId } = await registerClient(baseUrl);
    const response = await authorize(baseUrl, clientId, extra);
    expect(response.status).toBe(302);
    const location = new URL(header(response, 'location'));
    expect(location.origin + location.pathname).toBe(REDIRECT_URI);
    expect(location.searchParams.get('error')).toBe('invalid_target');
    expect(location.searchParams.get('state')).toBe('state-123');
    expect(location.searchParams.get('iss')).toBe(BASE_URL);

    const db = createPrismaClient(temp.url);
    try {
      expect(await db.oAuthRequest.count()).toBe(0);
    } finally {
      await db.$disconnect();
    }
  });

  it('rejects a redirect_uri that does not match the registered value and requires PKCE S256', async () => {
    const baseUrl = await startServer();
    const { clientId } = await registerClient(baseUrl);
    const wrongRedirect = await authorize(baseUrl, clientId, {}, 'https://antigravity.google/other');
    expect(wrongRedirect.status).toBe(400);
    expect((await jsonObject(wrongRedirect)).error).toBe('invalid_request');

    const noS256 = await authorize(baseUrl, clientId, {
      resource: `${BASE_URL}/worker/mcp`,
      code_challenge_method: 'plain',
    });
    expect(noS256.status).toBe(302);
    const location = new URL(header(noS256, 'location'));
    expect(location.searchParams.get('error')).toBe('invalid_request');
  });
});

describe('sign in, request information and consent', () => {
  it('lets the user sign in and allow the connection, returning code, state and iss', async () => {
    const baseUrl = await startServer();
    await seedUser('admin');
    const { reqId, clientId } = await createRequest(baseUrl, {
      resource: `${BASE_URL}/worker/mcp`,
    });

    const infoResponse = await fetch(`${baseUrl}/oauth/request/${encodeURIComponent(reqId)}`);
    expect(infoResponse.status).toBe(200);
    expect(await jsonObject(infoResponse)).toMatchObject({
      clientName: 'Antigravity',
      redirectHost: 'antigravity.google',
      role: 'WORKER',
    });

    const attempt = await login(baseUrl, reqId, 'admin', PASSWORD);
    expect(attempt.response.status).toBe(200);
    expect(attempt.body.redirectUrl).toBe(`/connect/consent?req_id=${reqId}`);
    expect(attempt.setCookie).toContain('HttpOnly');
    expect(attempt.setCookie).toContain('SameSite=Lax');
    expect(attempt.setCookie).toContain('Path=/oauth');
    expect(attempt.setCookie).not.toContain(PASSWORD);
    expect(attempt.cookie).toBeTruthy();

    const result = await consent(baseUrl, reqId, true, attempt.cookie);
    expect(result.response.status).toBe(200);
    const redirectUrl = new URL(stringField(result.body, 'redirectUrl'));
    expect(redirectUrl.origin + redirectUrl.pathname).toBe(REDIRECT_URI);
    const code = redirectUrl.searchParams.get('code');
    expect(code).toBeTruthy();
    expect(redirectUrl.searchParams.get('state')).toBe('state-123');
    expect(redirectUrl.searchParams.get('iss')).toBe(BASE_URL);

    const db = createPrismaClient(temp.url);
    try {
      const request = await db.oAuthRequest.findUniqueOrThrow({ where: { id: reqId } });
      expect(request.clientId).toBe(clientId);
      expect(request.userId).toBeTruthy();
      expect(request.codeHash).toBe(createHash('sha256').update(code!).digest('hex'));
      expect(request.codeHash).not.toBe(code);
      const ttlMs = request.expiresAt.getTime() - Date.now();
      expect(ttlMs).toBeGreaterThan(4 * 60 * 1000);
      expect(ttlMs).toBeLessThanOrEqual(5 * 60 * 1000 + 1000);
    } finally {
      await db.$disconnect();
    }

    const second = await consent(baseUrl, reqId, true, attempt.cookie);
    expect(second.response.status).toBe(410);
    expect(second.body.error).toBe('request_expired');
  });

  it('returns access_denied with the original state when the user refuses', async () => {
    const baseUrl = await startServer();
    await seedUser('admin');
    const { reqId } = await createRequest(baseUrl, { resource: `${BASE_URL}/reviewer/mcp` });
    const attempt = await login(baseUrl, reqId, 'admin', PASSWORD);
    expect(attempt.response.status).toBe(200);

    const result = await consent(baseUrl, reqId, false, attempt.cookie);
    expect(result.response.status).toBe(200);
    const redirectUrl = new URL(stringField(result.body, 'redirectUrl'));
    expect(redirectUrl.origin + redirectUrl.pathname).toBe(REDIRECT_URI);
    expect(redirectUrl.searchParams.get('error')).toBe('access_denied');
    expect(redirectUrl.searchParams.get('state')).toBe('state-123');
    expect(redirectUrl.searchParams.get('code')).toBeNull();
  });

  it('rejects consent without the sign-in cookie or with a wrong cookie', async () => {
    const baseUrl = await startServer();
    await seedUser('admin');
    const { reqId } = await createRequest(baseUrl, { resource: `${BASE_URL}/worker/mcp` });
    const attempt = await login(baseUrl, reqId, 'admin', PASSWORD);
    expect(attempt.response.status).toBe(200);

    const noCookie = await consent(baseUrl, reqId, true);
    expect(noCookie.response.status).toBe(401);
    expect(noCookie.body.error).toBe('invalid_session');

    const wrongCookie = await consent(
      baseUrl,
      reqId,
      true,
      `dolphin_login_${reqId}=not-the-real-token`,
    );
    expect(wrongCookie.response.status).toBe(401);
    expect(wrongCookie.body.error).toBe('invalid_session');

    const secondRequest = await createRequest(baseUrl, { resource: `${BASE_URL}/worker/mcp` });
    const secondLogin = await login(baseUrl, secondRequest.reqId, 'admin', PASSWORD);
    expect(secondLogin.response.status).toBe(200);
    expect(secondLogin.cookie).toBeTruthy();
    const secondToken = secondLogin.cookie!.slice(secondLogin.cookie!.indexOf('=') + 1);
    const crossRequestCookie = await consent(
      baseUrl,
      reqId,
      true,
      `dolphin_login_${reqId}=${secondToken}`,
    );
    expect(crossRequestCookie.response.status).toBe(401);
    expect(crossRequestCookie.body.error).toBe('invalid_session');
  });

  it('rejects a consent body without an explicit allow decision and creates no code', async () => {
    const baseUrl = await startServer();
    await seedUser('admin');
    const { reqId } = await createRequest(baseUrl, { resource: `${BASE_URL}/worker/mcp` });
    const attempt = await login(baseUrl, reqId, 'admin', PASSWORD);
    expect(attempt.response.status).toBe(200);

    const response = await fetch(`${baseUrl}/oauth/consent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: attempt.cookie! },
      body: JSON.stringify({ reqId }),
    });
    expect(response.status).toBe(400);
    expect((await jsonObject(response)).error).toBe('invalid_request');

    const db = createPrismaClient(temp.url);
    try {
      const request = await db.oAuthRequest.findUniqueOrThrow({ where: { id: reqId } });
      expect(request.codeHash).toBeNull();
    } finally {
      await db.$disconnect();
    }
  });

  it('rejects a deny after an allow and keeps the issued code', async () => {
    const baseUrl = await startServer();
    await seedUser('admin');
    const { reqId } = await createRequest(baseUrl, { resource: `${BASE_URL}/worker/mcp` });
    const attempt = await login(baseUrl, reqId, 'admin', PASSWORD);
    expect(attempt.response.status).toBe(200);

    const allowed = await consent(baseUrl, reqId, true, attempt.cookie);
    expect(allowed.response.status).toBe(200);
    const redirectUrl = new URL(stringField(allowed.body, 'redirectUrl'));
    const code = redirectUrl.searchParams.get('code');
    expect(code).toBeTruthy();

    const denied = await consent(baseUrl, reqId, false, attempt.cookie);
    expect(denied.response.status).toBe(410);
    expect(denied.body.error).toBe('request_expired');

    const db = createPrismaClient(temp.url);
    try {
      const request = await db.oAuthRequest.findUniqueOrThrow({ where: { id: reqId } });
      expect(request.codeHash).toBe(createHash('sha256').update(code!).digest('hex'));
    } finally {
      await db.$disconnect();
    }
  });

  it('shows the sign-in errors for wrong password and an expired request', async () => {
    const baseUrl = await startServer();
    await seedUser('admin');
    const { reqId } = await createRequest(baseUrl, { resource: `${BASE_URL}/worker/mcp` });

    const wrong = await login(baseUrl, reqId, 'admin', 'wrong-password');
    expect(wrong.response.status).toBe(401);
    expect(wrong.body.error).toBe('invalid_credentials');

    const db = createPrismaClient(temp.url);
    try {
      await db.oAuthRequest.update({
        where: { id: reqId },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
    } finally {
      await db.$disconnect();
    }
    const expired = await login(baseUrl, reqId, 'admin', PASSWORD, '10.0.0.50');
    expect(expired.response.status).toBe(410);
    expect(expired.body.error).toBe('request_expired');

    const info = await fetch(`${baseUrl}/oauth/request/${encodeURIComponent(reqId)}`);
    expect(info.status).toBe(410);
    expect((await jsonObject(info)).error).toBe('request_expired');
  });

  it('still works after a server restart between sign-in and consent', async () => {
    let baseUrl = await startServer();
    await seedUser('admin');
    const { reqId } = await createRequest(baseUrl, { resource: `${BASE_URL}/worker/mcp` });
    const attempt = await login(baseUrl, reqId, 'admin', PASSWORD);
    expect(attempt.response.status).toBe(200);

    await activeApp!.close();
    activeApp = null;

    baseUrl = await startServer();
    const info = await fetch(`${baseUrl}/oauth/request/${encodeURIComponent(reqId)}`);
    expect(info.status).toBe(200);

    const result = await consent(baseUrl, reqId, true, attempt.cookie);
    expect(result.response.status).toBe(200);
    const redirectUrl = new URL(stringField(result.body, 'redirectUrl'));
    expect(redirectUrl.searchParams.get('code')).toBeTruthy();
    expect(redirectUrl.searchParams.get('state')).toBe('state-123');
    expect(redirectUrl.searchParams.get('iss')).toBe(BASE_URL);
  });
});

describe('password guessing protection', () => {
  it('returns 429 on the sixth attempt after five wrong passwords', async () => {
    const baseUrl = await startServer();
    await seedUser('admin');
    const { reqId } = await createRequest(baseUrl, { resource: `${BASE_URL}/worker/mcp` });

    for (let i = 0; i < 5; i++) {
      const attempt = await login(baseUrl, reqId, 'admin', 'wrong-password', `10.0.0.${i + 1}`);
      expect(attempt.response.status).toBe(401);
    }
    const locked = await login(baseUrl, reqId, 'admin', PASSWORD, '10.0.0.99');
    expect(locked.response.status).toBe(429);
    expect(locked.body.error).toBe('rate_limited');
    expect(typeof locked.body.retryAfterMinutes).toBe('number');
    expect(locked.body.retryAfterMinutes as number).toBeGreaterThanOrEqual(1);
    expect(locked.body.retryAfterMinutes as number).toBeLessThanOrEqual(15);
  });

  it('limits concurrent wrong-password logins to five', async () => {
    const baseUrl = await startServer();
    await seedUser('admin');
    const { reqId } = await createRequest(baseUrl, { resource: `${BASE_URL}/worker/mcp` });

    const attempts = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        login(baseUrl, reqId, 'admin', 'wrong-password', `10.3.0.${i + 1}`),
      ),
    );
    const statuses = attempts.map((attempt) => attempt.response.status);
    const unauthorized = statuses.filter((status) => status === 401).length;
    const limited = statuses.filter((status) => status === 429).length;
    expect(unauthorized).toBeLessThanOrEqual(5);
    expect(limited).toBe(8 - unauthorized);
  });

  it('also limits failures per IP across different usernames', async () => {
    const baseUrl = await startServer();
    await seedUser('admin');
    const { reqId } = await createRequest(baseUrl, { resource: `${BASE_URL}/worker/mcp` });
    for (let i = 0; i < 5; i++) {
      const attempt = await login(baseUrl, reqId, `user-${i}`, 'wrong-password', '10.1.1.1');
      expect(attempt.response.status).toBe(401);
    }
    const locked = await login(baseUrl, reqId, 'admin', PASSWORD, '10.1.1.1');
    expect(locked.response.status).toBe(429);
    expect(locked.body.error).toBe('rate_limited');
  });

  it('takes about the same time for an unknown username as for a wrong password', async () => {
    const baseUrl = await startServer();
    await seedUser('admin');
    const { reqId } = await createRequest(baseUrl, { resource: `${BASE_URL}/worker/mcp` });

    // Warm up argon2 and the dummy hash without touching the measured username counters.
    await login(baseUrl, reqId, 'admin', 'wrong-password', '10.2.0.1');
    await login(baseUrl, reqId, 'nobody-warmup', 'wrong-password', '10.2.0.2');

    async function medianAttempt(username: string, ipStart: number): Promise<number> {
      const samples: number[] = [];
      for (let i = 0; i < 3; i++) {
        const started = performance.now();
        const attempt = await login(baseUrl, reqId, username, 'wrong-password', `10.2.1.${ipStart + i}`);
        await attempt.body;
        expect(attempt.response.status).toBe(401);
        samples.push(performance.now() - started);
      }
      samples.sort((a, b) => a - b);
      return samples[1]!;
    }

    const existing = await medianAttempt('admin', 1);
    const unknown = await medianAttempt('no-such-user', 10);
    expect(existing).toBeGreaterThan(5);
    expect(unknown).toBeGreaterThan(5);
    const ratio = existing / unknown;
    expect(ratio).toBeGreaterThan(0.25);
    expect(ratio).toBeLessThan(4);
  });
});
