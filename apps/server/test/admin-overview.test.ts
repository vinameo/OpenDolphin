import 'reflect-metadata';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import type { NestExpressApplication } from '@nestjs/platform-express';
import argon2 from 'argon2';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { OAuthService } from '../src/auth/oauth.service.js';
import { TokenService } from '../src/auth/token.service.js';
import { runCli } from '../src/cli.js';
import { parseEnv } from '../src/config/env.js';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import { createPrismaClient } from '../src/prisma/client.js';
import { createTempDatabase, type TempDatabase } from './helpers/multi-process.js';

const PUBLIC_BASE_URL = 'http://localhost:8787';
const REDIRECT_URI = 'https://antigravity.google/oauth-callback';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const PASSWORD = 'correct-horse-battery-staple';
const JWT_SECRET = '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0';

let temp: TempDatabase;
let activeApp: NestExpressApplication | null = null;
let adminPasswordHash: string;

beforeAll(async () => {
  adminPasswordHash = await argon2.hash(PASSWORD, { type: argon2.argon2id });
});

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

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

async function startServer(publicBaseUrl = PUBLIC_BASE_URL): Promise<{
  app: NestExpressApplication;
  fetchBase: string;
}> {
  const app = await createApp(
    parseEnv({
      PUBLIC_BASE_URL: publicBaseUrl,
      DATABASE_URL: temp.url,
      JWT_SECRET,
      OAUTH_ALLOWED_REDIRECTS: REDIRECT_URI,
      PROJECT_POLICY: 'AUTO_REGISTER',
      STOP_RULE_ROUNDS: '3',
    }),
  );
  await app.listen(0, '127.0.0.1');
  activeApp = app;
  return { app, fetchBase: await app.getUrl() };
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

function cookieFrom(response: Response): string {
  const setCookie = response.headers.get('set-cookie');
  if (!setCookie) throw new Error('Missing Set-Cookie header');
  return setCookie.split(';')[0]!;
}

async function seedUser(db: PrismaClient, username = 'admin'): Promise<{ id: string }> {
  return db.user.create({
    data: { username, passwordHash: adminPasswordHash },
    select: { id: true },
  });
}

async function seedAdminCookie(db: PrismaClient): Promise<string> {
  const user = await seedUser(db);
  const token = 'seeded-admin-session-token';
  await db.adminSession.create({
    data: {
      userId: user.id,
      tokenHash: sha256(token),
      expiresAt: new Date(Date.now() + 12 * 60 * 60 * 1000),
    },
  });
  return `dolphin_admin=${token}`;
}

async function seedProject(db: PrismaClient, slug: string, name = slug) {
  return db.project.create({
    data: {
      slug,
      name,
      normalizedRepo: `github.com/org/${slug}`,
      baseBranch: 'main',
      mergeBranch: 'develop',
    },
  });
}

async function seedClient(db: PrismaClient, name = 'Antigravity') {
  return db.oAuthClient.create({
    data: { name, redirectUris: [REDIRECT_URI] },
  });
}

async function seedGrant(
  db: PrismaClient,
  input: {
    userId: string;
    clientId: string;
    role?: 'WORKER' | 'REVIEWER';
    revokedAt?: Date | null;
    lastSeenAt?: Date;
    createdAt?: Date;
  },
) {
  const role = input.role ?? 'WORKER';
  return db.oAuthGrant.create({
    data: {
      userId: input.userId,
      clientId: input.clientId,
      role,
      resource: `https://dolphin.example/${role === 'WORKER' ? 'worker' : 'reviewer'}/mcp`,
      revokedAt: input.revokedAt ?? null,
      ...(input.lastSeenAt ? { lastSeenAt: input.lastSeenAt } : {}),
      ...(input.createdAt ? { createdAt: input.createdAt } : {}),
    },
  });
}

let agentCounter = 0;

async function seedAgent(
  db: PrismaClient,
  input: {
    grantId: string;
    projectId?: string | null;
    lastSeenAt?: Date;
    waitTicketHash?: string | null;
    waitTicketExpiresAt?: Date | null;
    waitChangeName?: string | null;
    hostname?: string;
    workspace?: string;
  },
) {
  agentCounter++;
  return db.agentInstance.create({
    data: {
      grantId: input.grantId,
      projectId: input.projectId ?? null,
      hostname: input.hostname ?? `host-${agentCounter}`,
      workspace: input.workspace ?? `/ws/${agentCounter}`,
      ...(input.lastSeenAt ? { lastSeenAt: input.lastSeenAt } : {}),
      waitTicketHash: input.waitTicketHash ?? null,
      waitTicketExpiresAt: input.waitTicketExpiresAt ?? null,
      waitChangeName: input.waitChangeName ?? null,
    },
  });
}

let sessionCounter = 0;

async function seedSession(
  db: PrismaClient,
  input: {
    projectId: string;
    changeName: string;
    state:
      | 'READY_TO_BUILD'
      | 'BUILDING'
      | 'READY_FOR_REVIEW'
      | 'REVIEWING'
      | 'CHANGES_REQUESTED'
      | 'OWNER_FEEDBACK'
      | 'FIXING'
      | 'APPROVED'
      | 'IN_UAT'
      | 'RELEASE_PR'
      | 'BLOCKED'
      | 'DONE'
      | 'DROPPED';
    readyAt?: Date;
    updatedAt?: Date;
    holderId?: string | null;
    leaseExpiresAt?: Date | null;
    consecutiveRejects?: number;
    resumeState?: 'READY_TO_BUILD' | 'BUILDING' | 'READY_FOR_REVIEW' | 'REVIEWING' | null;
    blockReason?: string | null;
    round?: number;
  },
) {
  sessionCounter++;
  return db.changeSession.create({
    data: {
      projectId: input.projectId,
      changeName: input.changeName,
      branch: `change/${String(sessionCounter).padStart(4, '0')}-${input.changeName}`,
      state: input.state,
      round: input.round ?? 1,
      expectedSha: 'a'.repeat(40),
      readyAt: input.readyAt ?? new Date(),
      ...(input.updatedAt ? { updatedAt: input.updatedAt } : {}),
      holderId: input.holderId ?? null,
      leaseExpiresAt: input.leaseExpiresAt ?? null,
      consecutiveRejects: input.consecutiveRejects ?? 0,
      resumeState: input.resumeState ?? null,
      blockReason: input.blockReason ?? null,
    },
  });
}

function containsForbiddenKey(value: unknown, forbidden: string[]): boolean {
  if (Array.isArray(value)) return value.some((item) => containsForbiddenKey(item, forbidden));
  if (typeof value !== 'object' || value === null) return false;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (forbidden.includes(key)) return true;
    if (containsForbiddenKey(child, forbidden)) return true;
  }
  return false;
}

const HASH_KEYS = ['passwordHash', 'totpSecret', 'tokenHash', 'waitTicketHash', 'cookieHash', 'codeHash', 'hash'];

describe('admin authentication', () => {
  it('creates a hashed 12-hour session cookie, reports the session, logs out, and cleans expired rows', async () => {
    const { app, fetchBase } = await startServer();
    const db = createPrismaClient(temp.url);
    try {
      const user = await seedUser(db);
      const loginRes = await fetch(`${fetchBase}/api/admin/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: PUBLIC_BASE_URL },
        body: JSON.stringify({ username: '  admin  ', password: PASSWORD }),
      });
      expect(loginRes.status).toBe(200);
      expect(loginRes.headers.get('cache-control')).toBe('no-store');
      const body = await jsonObject(loginRes);
      expect(body.user).toEqual({ id: user.id, username: 'admin' });
      const expiresAt = new Date(stringField(body, 'expiresAt')).getTime();
      expect(expiresAt - Date.now()).toBeGreaterThan(12 * 60 * 60 * 1000 - 5_000);
      expect(expiresAt - Date.now()).toBeLessThanOrEqual(12 * 60 * 60 * 1000 + 1_000);

      const setCookie = loginRes.headers.get('set-cookie')!;
      expect(setCookie).toContain('dolphin_admin=');
      expect(setCookie).toContain('Path=/api/admin');
      expect(setCookie).toContain('HttpOnly');
      expect(setCookie).toContain('SameSite=Strict');
      expect(setCookie).toContain('Max-Age=43200');
      expect(setCookie).not.toContain('Secure');
      const cookie = cookieFrom(loginRes);
      const token = cookie.slice(cookie.indexOf('=') + 1);
      expect(Buffer.from(token, 'base64url')).toHaveLength(32);

      const sessions = await db.adminSession.findMany();
      expect(sessions).toHaveLength(1);
      expect(sessions[0]!.tokenHash).toBe(sha256(token));
      expect(sessions[0]!.tokenHash).not.toContain(token);
      expect(sessions[0]!.expiresAt.getTime()).toBe(expiresAt);

      const sessionRes = await fetch(`${fetchBase}/api/admin/session`, { headers: { cookie } });
      expect(sessionRes.status).toBe(200);
      expect(sessionRes.headers.get('cache-control')).toBe('no-store');
      const sessionBody = await jsonObject(sessionRes);
      expect(sessionBody).toEqual({
        user: { id: user.id, username: 'admin' },
        expiresAt: new Date(expiresAt).toISOString(),
      });
      expect(containsForbiddenKey(body, HASH_KEYS)).toBe(false);
      expect(containsForbiddenKey(sessionBody, HASH_KEYS)).toBe(false);

      const noCookie = await fetch(`${fetchBase}/api/admin/session`);
      expect(noCookie.status).toBe(401);
      expect(noCookie.headers.get('cache-control')).toBe('no-store');

      const logoutRes = await fetch(`${fetchBase}/api/admin/logout`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: PUBLIC_BASE_URL,
          cookie,
        },
        body: '{}',
      });
      expect(logoutRes.status).toBe(200);
      expect(await jsonObject(logoutRes)).toEqual({ ok: true });
      expect(logoutRes.headers.get('set-cookie')).toContain('Max-Age=0');
      expect(logoutRes.headers.get('set-cookie')).toContain('Path=/api/admin');
      expect(await db.adminSession.count()).toBe(0);
      expect((await fetch(`${fetchBase}/api/admin/session`, { headers: { cookie } })).status).toBe(401);

      const expired = await db.adminSession.create({
        data: {
          userId: user.id,
          tokenHash: sha256('expired-token'),
          expiresAt: new Date(Date.now() - 1_000),
        },
      });
      const expiredCookie = 'dolphin_admin=expired-token';
      expect(
        (await fetch(`${fetchBase}/api/admin/session`, { headers: { cookie: expiredCookie } })).status,
      ).toBe(401);
      await app.get(OAuthService).deleteExpired();
      expect(await db.adminSession.findUnique({ where: { id: expired.id } })).toBeNull();
    } finally {
      await db.$disconnect();
    }
  });

  it('marks the cookie Secure when PUBLIC_BASE_URL is https and keeps at most 10 active sessions', async () => {
    const httpsBaseUrl = 'https://dolphin.example';
    const { fetchBase } = await startServer(httpsBaseUrl);
    const db = createPrismaClient(temp.url);
    try {
      const user = await seedUser(db);
      const login = async () =>
        fetch(`${fetchBase}/api/admin/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: httpsBaseUrl },
          body: JSON.stringify({ username: 'admin', password: PASSWORD }),
        });

      const first = await login();
      expect(first.status).toBe(200);
      expect(first.headers.get('set-cookie')).toContain('; Secure');
      const firstCookie = cookieFrom(first);

      let lastCookie = firstCookie;
      for (let i = 0; i < 10; i++) {
        const response = await login();
        expect(response.status).toBe(200);
        lastCookie = cookieFrom(response);
      }
      expect(await db.adminSession.count({ where: { userId: user.id } })).toBe(10);
      expect(
        (await fetch(`${fetchBase}/api/admin/session`, { headers: { cookie: firstCookie } })).status,
      ).toBe(401);
      expect(
        (await fetch(`${fetchBase}/api/admin/session`, { headers: { cookie: lastCookie } })).status,
      ).toBe(200);
    } finally {
      await db.$disconnect();
    }
  });

  it('clears admin sessions when the CLI changes the password', async () => {
    const { fetchBase } = await startServer();
    const db = createPrismaClient(temp.url);
    try {
      await seedUser(db);
      const login = await fetch(`${fetchBase}/api/admin/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: PUBLIC_BASE_URL },
        body: JSON.stringify({ username: 'admin', password: PASSWORD }),
      });
      expect(login.status).toBe(200);
      const cookie = cookieFrom(login);

      const code = await runCli(['user:set', 'admin'], {
        env: { DATABASE_URL: temp.url },
        stdin: Readable.from(['new-password-12345\n']),
        stdout: { write: () => undefined },
        stderr: { write: () => undefined },
      });
      expect(code).toBe(0);
      expect(await db.adminSession.count()).toBe(0);
      expect(
        (await fetch(`${fetchBase}/api/admin/session`, { headers: { cookie } })).status,
      ).toBe(401);
    } finally {
      await db.$disconnect();
    }
  });

  it('shares the password-guess throttle with /oauth/login and hashes unknown usernames', async () => {
    const { fetchBase } = await startServer();
    const db = createPrismaClient(temp.url);
    try {
      const user = await seedUser(db);
      const client = await seedClient(db);
      const request = await db.oAuthRequest.create({
        data: {
          clientId: client.id,
          redirectUri: REDIRECT_URI,
          codeChallenge: CHALLENGE,
          state: 'state',
          role: 'WORKER',
          resource: `${PUBLIC_BASE_URL}/worker/mcp`,
          expiresAt: new Date(Date.now() + 10 * 60 * 1000),
        },
      });

      const adminLogin = (username: string, password: string, forwardedFor?: string) =>
        fetch(`${fetchBase}/api/admin/login`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: PUBLIC_BASE_URL,
            ...(forwardedFor ? { 'x-forwarded-for': forwardedFor } : {}),
          },
          body: JSON.stringify({ username, password }),
        });
      const oauthLogin = (username: string, password: string) =>
        fetch(`${fetchBase}/oauth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ reqId: request.id, username, password }),
        });

      expect((await adminLogin('admin', 'wrong-password')).status).toBe(401);
      expect((await adminLogin('admin', 'wrong-password')).status).toBe(401);
      expect((await oauthLogin('admin', 'wrong-password')).status).toBe(401);
      expect((await oauthLogin('admin', 'wrong-password')).status).toBe(401);
      expect((await oauthLogin('admin', 'wrong-password')).status).toBe(401);

      const sixth = await adminLogin('admin', PASSWORD);
      expect(sixth.status).toBe(429);
      expect(sixth.headers.get('cache-control')).toBe('no-store');
      const sixthBody = await jsonObject(sixth);
      expect(sixthBody.error).toBe('rate_limited');
      expect(Number(sixthBody.retryAfterSeconds)).toBeGreaterThan(0);
      expect(Number(sixthBody.retryAfterMinutes)).toBeGreaterThanOrEqual(1);
      expect((await oauthLogin('admin', PASSWORD)).status).toBe(429);

      expect(user.id).toBeTruthy();
    } finally {
      await db.$disconnect();
    }
  });

  it('still runs an Argon2 verification for unknown usernames', async () => {
    const { fetchBase } = await startServer();
    const db = createPrismaClient(temp.url);
    try {
      await seedUser(db);
      const attempt = (username: string) =>
        fetch(`${fetchBase}/api/admin/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: PUBLIC_BASE_URL },
          body: JSON.stringify({ username, password: 'wrong-password' }),
        });

      const knownWrong = await attempt('admin');
      const unknownStart = Date.now();
      const unknownWrong = await attempt('missing-user');
      const unknownElapsed = Date.now() - unknownStart;
      expect(knownWrong.status).toBe(401);
      expect(unknownWrong.status).toBe(401);
      expect(await jsonObject(unknownWrong)).toEqual(await jsonObject(knownWrong));
      expect(unknownElapsed).toBeGreaterThanOrEqual(5);
      expect(await db.user.findUnique({ where: { username: 'missing-user' } })).toBeNull();
    } finally {
      await db.$disconnect();
    }
  });
});

describe('admin CSRF, isolation and response hygiene', () => {
  it('enforces Origin/Sec-Fetch-Site/Content-Type on every admin POST without changing /oauth/*', async () => {
    const { fetchBase } = await startServer();
    const db = createPrismaClient(temp.url);
    try {
      await seedUser(db);
      const loginHeaders = { 'content-type': 'application/json' };
      const loginBody = JSON.stringify({ username: 'admin', password: PASSWORD });

      const missingOrigin = await fetch(`${fetchBase}/api/admin/login`, {
        method: 'POST',
        headers: loginHeaders,
        body: loginBody,
      });
      expect(missingOrigin.status).toBe(403);
      expect(missingOrigin.headers.get('cache-control')).toBe('no-store');
      expect(await jsonObject(missingOrigin)).toMatchObject({
        error: 'origin_not_allowed',
        expectedOrigin: PUBLIC_BASE_URL,
      });

      const wrongOrigin = await fetch(`${fetchBase}/api/admin/login`, {
        method: 'POST',
        headers: { ...loginHeaders, origin: 'https://evil.example' },
        body: loginBody,
      });
      expect(wrongOrigin.status).toBe(403);
      expect(await jsonObject(wrongOrigin)).toMatchObject({
        error: 'origin_not_allowed',
        expectedOrigin: PUBLIC_BASE_URL,
      });

      const crossSite = await fetch(`${fetchBase}/api/admin/login`, {
        method: 'POST',
        headers: {
          ...loginHeaders,
          origin: PUBLIC_BASE_URL,
          'sec-fetch-site': 'cross-site',
        },
        body: loginBody,
      });
      expect(crossSite.status).toBe(403);
      expect((await jsonObject(crossSite)).error).toBe('origin_not_allowed');

      const wrongContentType = await fetch(`${fetchBase}/api/admin/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', origin: PUBLIC_BASE_URL },
        body: 'username=admin&password=x',
      });
      expect(wrongContentType.status).toBe(415);
      expect(wrongContentType.headers.get('cache-control')).toBe('no-store');

      const crossSiteLogout = await fetch(`${fetchBase}/api/admin/logout`, {
        method: 'POST',
        headers: {
          ...loginHeaders,
          origin: PUBLIC_BASE_URL,
          'sec-fetch-site': 'cross-site',
        },
        body: '{}',
      });
      expect(crossSiteLogout.status).toBe(403);
      expect((await jsonObject(crossSiteLogout)).error).toBe('origin_not_allowed');

      // /oauth/* keeps allowing native clients that send neither Origin nor Sec-Fetch-Site.
      const oauthRegister = await fetch(`${fetchBase}/oauth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_name: 'native', redirect_uris: [REDIRECT_URI] }),
      });
      expect(oauthRegister.status).toBe(201);
    } finally {
      await db.$disconnect();
    }
  });

  it('isolates admin cookies from MCP and /api/turn, and rejects agent credentials on admin routes', async () => {
    const { app, fetchBase } = await startServer();
    const db = createPrismaClient(temp.url);
    try {
      const cookie = await seedAdminCookie(db);
      const user = await db.user.findUniqueOrThrow({ where: { username: 'admin' } });
      const client = await seedClient(db);
      const grant = await seedGrant(db, { userId: user.id, clientId: client.id, role: 'WORKER' });
      const token = await app.get(TokenService).issueTokens(grant, 'admin');

      const adminWithBearer = await fetch(`${fetchBase}/api/admin/overview`, {
        headers: { authorization: `Bearer ${token.access_token}` },
      });
      expect(adminWithBearer.status).toBe(401);
      expect(adminWithBearer.headers.get('cache-control')).toBe('no-store');

      const dtTicket = 'dt_wait-ticket-value';
      await seedAgent(db, {
        grantId: grant.id,
        waitTicketHash: sha256(dtTicket),
        waitTicketExpiresAt: new Date(Date.now() + 60_000),
      });
      const adminWithTicket = await fetch(`${fetchBase}/api/admin/overview`, {
        headers: { authorization: `Bearer ${dtTicket}` },
      });
      expect(adminWithTicket.status).toBe(401);

      const turnWithCookie = await fetch(`${fetchBase}/api/turn`, {
        headers: { cookie },
      });
      expect(turnWithCookie.status).toBe(401);
      expect((await jsonObject(turnWithCookie)).error).toBe('invalid_ticket');

      const mcpWithCookie = await fetch(`${fetchBase}/worker/mcp`, {
        headers: {
          cookie,
          accept: 'application/json, text/event-stream',
        },
      });
      expect(mcpWithCookie.status).toBe(401);

      const overview = await fetch(`${fetchBase}/api/admin/overview`, { headers: { cookie } });
      expect(overview.status).toBe(200);
      expect(overview.headers.get('cache-control')).toBe('no-store');
      const body = await jsonObject(overview);
      expect(containsForbiddenKey(body, HASH_KEYS)).toBe(false);
      expect(JSON.stringify(body)).not.toContain(sha256('seeded-admin-session-token'));
    } finally {
      await db.$disconnect();
    }
  });
});

describe('admin overview activity and alerts', () => {
  it('classifies WORKING, STALE, WAITING and IDLE across both sides of the thresholds', async () => {
    const { fetchBase } = await startServer();
    const db = createPrismaClient(temp.url);
    try {
      const cookie = await seedAdminCookie(db);
      const user = await db.user.findUniqueOrThrow({ where: { username: 'admin' } });
      const client = await seedClient(db);
      const grant = await seedGrant(db, { userId: user.id, clientId: client.id });
      const project = await seedProject(db, 'activity');
      const now = Date.now();
      const at = (offsetMs: number) => new Date(now + offsetMs);

      const workingAgent = await seedAgent(db, {
        grantId: grant.id,
        projectId: project.id,
        lastSeenAt: at(-29 * 60 * 1000),
      });
      const silentAgent = await seedAgent(db, {
        grantId: grant.id,
        projectId: project.id,
        lastSeenAt: at(-31 * 60 * 1000),
      });
      const expiredLeaseAgent = await seedAgent(db, {
        grantId: grant.id,
        projectId: project.id,
        lastSeenAt: at(-30 * 1000),
      });
      const waitingAgent = await seedAgent(db, {
        grantId: grant.id,
        projectId: project.id,
        lastSeenAt: at(-50 * 1000),
        waitTicketHash: sha256('dt_waiting'),
        waitTicketExpiresAt: at(60 * 1000),
        waitChangeName: 'change-e',
      });
      const staleWaitAgent = await seedAgent(db, {
        grantId: grant.id,
        projectId: project.id,
        lastSeenAt: at(-130 * 1000),
        waitTicketHash: sha256('dt_stale-wait'),
        waitTicketExpiresAt: at(60 * 1000),
        waitChangeName: 'change-f',
      });
      const expiredTicketAgent = await seedAgent(db, {
        grantId: grant.id,
        projectId: project.id,
        lastSeenAt: at(-10 * 1000),
        waitTicketHash: sha256('dt_expired'),
        waitTicketExpiresAt: at(-60 * 1000),
      });
      const idleAgent = await seedAgent(db, {
        grantId: grant.id,
        projectId: project.id,
        lastSeenAt: at(-10 * 1000),
      });

      const workingSession = await seedSession(db, {
        projectId: project.id,
        changeName: 'working',
        state: 'BUILDING',
        holderId: workingAgent.id,
        leaseExpiresAt: at(60 * 60 * 1000),
        readyAt: at(-10 * 60 * 1000),
      });
      const silentSession = await seedSession(db, {
        projectId: project.id,
        changeName: 'silent',
        state: 'FIXING',
        holderId: silentAgent.id,
        leaseExpiresAt: at(60 * 60 * 1000),
        readyAt: at(-10 * 60 * 1000),
      });
      const expiredSession = await seedSession(db, {
        projectId: project.id,
        changeName: 'expired',
        state: 'REVIEWING',
        holderId: expiredLeaseAgent.id,
        leaseExpiresAt: at(-30 * 1000),
        readyAt: at(-10 * 60 * 1000),
      });

      const response = await fetch(`${fetchBase}/api/admin/overview`, { headers: { cookie } });
      expect(response.status).toBe(200);
      const body = await jsonObject(response);
      const agents = body.agents as Array<Record<string, unknown>>;
      const byId = new Map(agents.map((agent) => [String(agent.id), agent]));

      expect(byId.get(workingAgent.id)).toMatchObject({
        activity: 'WORKING',
        waitChangeName: null,
        session: { id: workingSession.id, changeName: 'working' },
      });
      expect(byId.get(silentAgent.id)).toMatchObject({
        activity: 'STALE',
        session: { id: silentSession.id },
      });
      expect(byId.get(expiredLeaseAgent.id)).toMatchObject({
        activity: 'STALE',
        session: { id: expiredSession.id },
      });
      expect(byId.get(waitingAgent.id)).toMatchObject({
        activity: 'WAITING',
        session: null,
        waitChangeName: 'change-e',
      });
      expect(byId.get(staleWaitAgent.id)).toMatchObject({
        activity: 'IDLE',
        session: null,
        waitChangeName: null,
      });
      expect(byId.get(expiredTicketAgent.id)).toMatchObject({ activity: 'IDLE' });
      expect(byId.get(idleAgent.id)).toMatchObject({ activity: 'IDLE' });

      expect(agents.map((agent) => agent.activity)).toEqual([
        'STALE',
        'STALE',
        'WORKING',
        'WAITING',
        'IDLE',
        'IDLE',
        'IDLE',
      ]);
      expect(body.counts).toMatchObject({
        activeSessions: 3,
        workingAgents: 1,
        waitingAgents: 1,
        ownerPending: 0,
      });
      expect((body.truncated as Record<string, unknown>).agents).toBe(false);
    } finally {
      await db.$disconnect();
    }
  });

  it('detects all six alert kinds with exact since/reason values and both sides of 5 min and stop-rule thresholds', async () => {
    const { fetchBase } = await startServer();
    const db = createPrismaClient(temp.url);
    try {
      const cookie = await seedAdminCookie(db);
      const user = await db.user.findUniqueOrThrow({ where: { username: 'admin' } });
      const client = await seedClient(db);
      const workerGrant = await seedGrant(db, { userId: user.id, clientId: client.id, role: 'WORKER' });
      const reviewerGrant = await seedGrant(db, { userId: user.id, clientId: client.id, role: 'REVIEWER' });
      const revokedGrant = await seedGrant(db, {
        userId: user.id,
        clientId: client.id,
        role: 'WORKER',
        revokedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
      });
      const project = await seedProject(db, 'alerts');
      const busyProject = await seedProject(db, 'busy-worker');
      const busyReviewerProject = await seedProject(db, 'busy-reviewer');
      const now = Date.now();
      const at = (offsetMs: number) => new Date(now + offsetMs);
      const sha = 'b'.repeat(40);

      const silentHolder = await seedAgent(db, {
        grantId: workerGrant.id,
        projectId: project.id,
        lastSeenAt: at(-31 * 60 * 1000),
      });
      const revokedHolder = await seedAgent(db, {
        grantId: revokedGrant.id,
        projectId: project.id,
        lastSeenAt: at(-60 * 1000),
      });
      const leaseHolder = await seedAgent(db, {
        grantId: workerGrant.id,
        projectId: project.id,
        lastSeenAt: at(-60 * 1000),
      });
      await seedAgent(db, {
        grantId: workerGrant.id,
        projectId: project.id,
        lastSeenAt: at(-20 * 1000),
        waitTicketHash: sha256('dt_attended'),
        waitTicketExpiresAt: at(60 * 1000),
        waitChangeName: 'queueAttended',
      });
      await seedAgent(db, {
        grantId: reviewerGrant.id,
        projectId: project.id,
        lastSeenAt: at(-20 * 1000),
        waitTicketHash: sha256('dt_pool'),
        waitTicketExpiresAt: at(60 * 1000),
        waitChangeName: null,
      });

      const blockedReadyAt = at(-3 * 60 * 60 * 1000);
      const blocked = await seedSession(db, {
        projectId: project.id,
        changeName: 'blocked',
        state: 'BLOCKED',
        readyAt: blockedReadyAt,
        resumeState: 'BUILDING',
        blockReason: 'stuck',
        consecutiveRejects: 2,
      });
      const silentReadyAt = at(-10 * 60 * 1000);
      const silent = await seedSession(db, {
        projectId: project.id,
        changeName: 'silent',
        state: 'BUILDING',
        holderId: silentHolder.id,
        leaseExpiresAt: at(60 * 60 * 1000),
        readyAt: silentReadyAt,
      });
      const revoked = await seedSession(db, {
        projectId: project.id,
        changeName: 'revoked',
        state: 'REVIEWING',
        holderId: revokedHolder.id,
        leaseExpiresAt: at(60 * 60 * 1000),
        readyAt: at(-10 * 60 * 1000),
      });
      const leaseNull = await seedSession(db, {
        projectId: project.id,
        changeName: 'leaseNull',
        state: 'FIXING',
        readyAt: at(-2 * 60 * 60 * 1000),
      });
      const leaseExpiresAt = at(-60 * 1000);
      const leaseTimed = await seedSession(db, {
        projectId: project.id,
        changeName: 'leaseTimed',
        state: 'BUILDING',
        holderId: leaseHolder.id,
        leaseExpiresAt,
        readyAt: at(-2 * 60 * 60 * 1000),
      });

      const ownerStates = [
        ['approved', 'APPROVED'],
        ['inUat', 'IN_UAT'],
        ['release', 'RELEASE_PR'],
      ] as const;
      for (const [changeName, state] of ownerStates) {
        await seedSession(db, {
          projectId: project.id,
          changeName,
          state,
          readyAt: at(-4 * 60 * 60 * 1000),
        });
      }

      const rejects2ReadyAt = at(-60 * 1000);
      await seedSession(db, {
        projectId: project.id,
        changeName: 'rejects2',
        state: 'READY_FOR_REVIEW',
        readyAt: rejects2ReadyAt,
        consecutiveRejects: 2,
      });
      await seedSession(db, {
        projectId: project.id,
        changeName: 'rejects1',
        state: 'READY_FOR_REVIEW',
        readyAt: at(-60 * 1000),
        consecutiveRejects: 1,
      });
      await seedSession(db, {
        projectId: project.id,
        changeName: 'queueFresh',
        state: 'READY_TO_BUILD',
        readyAt: at(-4 * 60 * 1000),
      });
      const queueOldReadyAt = at(-6 * 60 * 1000);
      await seedSession(db, {
        projectId: project.id,
        changeName: 'queueOld',
        state: 'CHANGES_REQUESTED',
        readyAt: queueOldReadyAt,
      });
      await seedSession(db, {
        projectId: project.id,
        changeName: 'queueAttended',
        state: 'READY_TO_BUILD',
        readyAt: at(-6 * 60 * 1000),
      });
      await seedSession(db, {
        projectId: project.id,
        changeName: 'reviewPool',
        state: 'READY_FOR_REVIEW',
        readyAt: at(-6 * 60 * 1000),
      });

      const busyWorker = await seedAgent(db, {
        grantId: workerGrant.id,
        projectId: busyProject.id,
        lastSeenAt: at(-30 * 1000),
      });
      await seedSession(db, {
        projectId: busyProject.id,
        changeName: 'busyOther',
        state: 'BUILDING',
        holderId: busyWorker.id,
        leaseExpiresAt: at(60 * 60 * 1000),
        readyAt: at(-10 * 60 * 1000),
      });
      const busyQueueReadyAt = at(-6 * 60 * 1000);
      await seedSession(db, {
        projectId: busyProject.id,
        changeName: 'busyQueue',
        state: 'READY_TO_BUILD',
        readyAt: busyQueueReadyAt,
      });

      const busyReviewer = await seedAgent(db, {
        grantId: reviewerGrant.id,
        projectId: busyReviewerProject.id,
        lastSeenAt: at(-30 * 1000),
      });
      await seedSession(db, {
        projectId: busyReviewerProject.id,
        changeName: 'reviewOther',
        state: 'REVIEWING',
        holderId: busyReviewer.id,
        leaseExpiresAt: at(60 * 60 * 1000),
        readyAt: at(-10 * 60 * 1000),
      });
      const reviewQueueReadyAt = at(-6 * 60 * 1000);
      await seedSession(db, {
        projectId: busyReviewerProject.id,
        changeName: 'reviewQueue',
        state: 'READY_FOR_REVIEW',
        readyAt: reviewQueueReadyAt,
      });

      const response = await fetch(`${fetchBase}/api/admin/overview`, { headers: { cookie } });
      expect(response.status).toBe(200);
      const body = await jsonObject(response);
      const alerts = body.alerts as Array<Record<string, unknown>>;
      const bySessionAndKind = (changeName: string, kind: string) =>
        alerts.find(
          (alert) =>
            alert.kind === kind &&
            (alert.session as Record<string, unknown>).changeName === changeName,
        );

      expect(bySessionAndKind('blocked', 'CHANGE_BLOCKED')).toMatchObject({
        severity: 'critical',
        since: blockedReadyAt.toISOString(),
        reason: null,
      });
      expect(bySessionAndKind('leaseTimed', 'LEASE_EXPIRED')).toMatchObject({
        severity: 'critical',
        since: leaseExpiresAt.toISOString(),
        reason: null,
      });
      expect(bySessionAndKind('leaseNull', 'LEASE_EXPIRED')).toMatchObject({
        severity: 'critical',
        since: leaseNull.readyAt.toISOString(),
      });
      expect(bySessionAndKind('silent', 'HOLDER_STALE')).toMatchObject({
        severity: 'warning',
        reason: 'SILENT',
        since: silentHolder.lastSeenAt.toISOString(),
      });
      expect(bySessionAndKind('revoked', 'HOLDER_STALE')).toMatchObject({
        severity: 'warning',
        reason: 'GRANT_REVOKED',
        since: revokedGrant.revokedAt!.toISOString(),
      });
      expect(bySessionAndKind('rejects2', 'HIGH_REJECT_STREAK')).toMatchObject({
        severity: 'warning',
        since: rejects2ReadyAt.toISOString(),
        reason: null,
      });
      expect(bySessionAndKind('rejects1', 'HIGH_REJECT_STREAK')).toBeUndefined();
      expect(bySessionAndKind('blocked', 'HIGH_REJECT_STREAK')).toBeUndefined();
      expect(bySessionAndKind('queueOld', 'QUEUE_UNATTENDED')).toMatchObject({
        severity: 'warning',
        reason: 'NO_AGENT',
        since: queueOldReadyAt.toISOString(),
      });
      expect(bySessionAndKind('queueFresh', 'QUEUE_UNATTENDED')).toBeUndefined();
      expect(bySessionAndKind('queueAttended', 'QUEUE_UNATTENDED')).toBeUndefined();
      expect(bySessionAndKind('reviewPool', 'QUEUE_UNATTENDED')).toBeUndefined();
      expect(bySessionAndKind('busyQueue', 'QUEUE_UNATTENDED')).toMatchObject({
        reason: 'AGENTS_BUSY',
        since: busyQueueReadyAt.toISOString(),
      });
      expect(bySessionAndKind('reviewQueue', 'QUEUE_UNATTENDED')).toMatchObject({
        reason: 'AGENTS_BUSY',
        since: reviewQueueReadyAt.toISOString(),
      });
      for (const [changeName] of ownerStates) {
        expect(bySessionAndKind(changeName, 'OWNER_ACTION_REQUIRED')).toMatchObject({
          severity: 'warning',
          reason: null,
        });
      }

      expect(bySessionAndKind('silent', 'CHANGE_BLOCKED')).toBeUndefined();
      expect(alerts.some((alert) => alert.session && (alert.session as Record<string, unknown>).changeName === 'blocked' && alert.kind === 'HIGH_REJECT_STREAK')).toBe(false);

      // Sorting: critical first, then oldest since, then sessionId.
      const severityOrder = alerts.map((alert) => alert.severity);
      const firstWarning = severityOrder.indexOf('warning');
      expect(severityOrder.slice(firstWarning).every((severity) => severity === 'warning')).toBe(true);
      expect(severityOrder.slice(0, firstWarning).every((severity) => severity === 'critical')).toBe(true);
      for (let i = 1; i < alerts.length; i++) {
        if (alerts[i - 1]!.severity !== alerts[i]!.severity) continue;
        expect(new Date(String(alerts[i - 1]!.since)).getTime()).toBeLessThanOrEqual(
          new Date(String(alerts[i]!.since)).getTime(),
        );
      }

      expect(body.counts).toMatchObject({
        criticalAlerts: 3,
        warningAlerts: 9,
        ownerPending: 4,
        workingAgents: 2,
        waitingAgents: 2,
      });
      expect(containsForbiddenKey(body, HASH_KEYS)).toBe(false);
      expect(sha).toBeTruthy();
    } finally {
      await db.$disconnect();
    }
  });
});

describe('admin overview filtering, ordering, limits and session detail', () => {
  it('filters by project, applies includeFinished, orders grants and validates query bounds', async () => {
    const { fetchBase } = await startServer();
    const db = createPrismaClient(temp.url);
    try {
      const cookie = await seedAdminCookie(db);
      const user = await db.user.findUniqueOrThrow({ where: { username: 'admin' } });
      const client = await seedClient(db);
      const alpha = await seedProject(db, 'alpha-project', 'Alpha');
      const beta = await seedProject(db, 'beta-project', 'Beta');
      const now = Date.now();
      const at = (offsetMs: number) => new Date(now + offsetMs);

      const activeGrants = {
        older: await seedGrant(db, {
          userId: user.id,
          clientId: client.id,
          lastSeenAt: at(-60 * 60 * 1000),
        }),
        newer: await seedGrant(db, {
          userId: user.id,
          clientId: client.id,
          role: 'REVIEWER',
          lastSeenAt: at(-60 * 1000),
        }),
      };
      const revokedGrants = {
        older: await seedGrant(db, {
          userId: user.id,
          clientId: client.id,
          revokedAt: at(-2 * 60 * 60 * 1000),
        }),
        newer: await seedGrant(db, {
          userId: user.id,
          clientId: client.id,
          revokedAt: at(-60 * 1000),
        }),
      };

      const alphaAgent = await seedAgent(db, {
        grantId: activeGrants.older.id,
        projectId: alpha.id,
        lastSeenAt: at(-30 * 60 * 1000),
      });
      await seedAgent(db, {
        grantId: activeGrants.newer.id,
        projectId: beta.id,
        lastSeenAt: at(-30 * 60 * 1000),
      });

      const alphaActive = await seedSession(db, {
        projectId: alpha.id,
        changeName: 'alpha-active',
        state: 'READY_TO_BUILD',
        readyAt: at(-60 * 1000),
      });
      await seedSession(db, {
        projectId: beta.id,
        changeName: 'beta-old',
        state: 'READY_TO_BUILD',
        readyAt: at(-10 * 60 * 1000),
      });
      const doneOld = await seedSession(db, {
        projectId: alpha.id,
        changeName: 'done-old',
        state: 'DONE',
        readyAt: at(-5 * 60 * 60 * 1000),
        updatedAt: at(-2 * 60 * 60 * 1000),
      });
      const doneNew = await seedSession(db, {
        projectId: alpha.id,
        changeName: 'done-new',
        state: 'DROPPED',
        readyAt: at(-4 * 60 * 60 * 1000),
        updatedAt: at(-60 * 1000),
      });

      const filtered = await fetch(`${fetchBase}/api/admin/overview?project=alpha-project`, {
        headers: { cookie },
      });
      expect(filtered.status).toBe(200);
      const filteredBody = await jsonObject(filtered);
      expect((filteredBody.projects as Array<Record<string, unknown>>).map((p) => p.slug)).toEqual([
        'alpha-project',
        'beta-project',
      ]);
      expect(filteredBody.counts).toMatchObject({ activeSessions: 1, warningAlerts: 0 });
      expect((filteredBody.sessions as Array<Record<string, unknown>>).map((s) => s.id)).toEqual([
        alphaActive.id,
      ]);
      expect((filteredBody.agents as Array<Record<string, unknown>>).map((a) => a.id)).toEqual([
        alphaAgent.id,
      ]);
      expect(filteredBody.alerts).toEqual([]);
      expect(
        (filteredBody.grants as Array<Record<string, unknown>>).map((grant) => grant.id),
      ).toEqual([
        activeGrants.newer.id,
        activeGrants.older.id,
        revokedGrants.newer.id,
        revokedGrants.older.id,
      ]);
      expect((filteredBody.grants as Array<Record<string, unknown>>)[0]).toMatchObject({
        id: activeGrants.newer.id,
        clientName: 'Antigravity',
        username: 'admin',
        revokedAt: null,
      });

      const all = await fetch(`${fetchBase}/api/admin/overview`, { headers: { cookie } });
      const allBody = await jsonObject(all);
      expect(allBody.counts).toMatchObject({ activeSessions: 2, warningAlerts: 1 });

      const withFinished = await fetch(
        `${fetchBase}/api/admin/overview?project=alpha-project&includeFinished=1`,
        { headers: { cookie } },
      );
      const withFinishedBody = await jsonObject(withFinished);
      expect(
        (withFinishedBody.sessions as Array<Record<string, unknown>>).map((session) => session.id),
      ).toEqual([alphaActive.id, doneNew.id, doneOld.id]);
      expect((withFinishedBody.truncated as Record<string, unknown>).sessions).toBe(false);

      expect(
        (await fetch(`${fetchBase}/api/admin/overview?includeFinished=0`, { headers: { cookie } }))
          .status,
      ).toBe(200);
      expect(
        (
          await fetch(`${fetchBase}/api/admin/overview?includeFinished=2`, {
            headers: { cookie },
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await fetch(`${fetchBase}/api/admin/overview?includeFinished=yes`, {
            headers: { cookie },
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await fetch(`${fetchBase}/api/admin/overview?project=${'a'.repeat(201)}`, {
            headers: { cookie },
          })
        ).status,
      ).toBe(400);
      const missingProject = await fetch(
        `${fetchBase}/api/admin/overview?project=no-such-project`,
        { headers: { cookie } },
      );
      expect(missingProject.status).toBe(404);
      expect(missingProject.headers.get('cache-control')).toBe('no-store');
    } finally {
      await db.$disconnect();
    }
  });

  it('keeps intentional 20-row caps for finished sessions and revoked grants without marking truncation', async () => {
    const { fetchBase } = await startServer();
    const db = createPrismaClient(temp.url);
    try {
      const cookie = await seedAdminCookie(db);
      const user = await db.user.findUniqueOrThrow({ where: { username: 'admin' } });
      const client = await seedClient(db);
      const project = await seedProject(db, 'caps');
      const now = Date.now();
      const at = (offsetMs: number) => new Date(now + offsetMs);

      await seedSession(db, {
        projectId: project.id,
        changeName: 'active',
        state: 'READY_TO_BUILD',
        readyAt: at(-60 * 1000),
      });
      for (let i = 0; i < 25; i++) {
        await seedSession(db, {
          projectId: project.id,
          changeName: `finished-${i}`,
          state: i % 2 === 0 ? 'DONE' : 'DROPPED',
          readyAt: at(-60 * 60 * 1000 - i * 1000),
          updatedAt: at(-i * 60 * 1000),
        });
      }

      const activeGrant = await seedGrant(db, {
        userId: user.id,
        clientId: client.id,
        lastSeenAt: at(-60 * 1000),
      });
      for (let i = 0; i < 25; i++) {
        await seedGrant(db, {
          userId: user.id,
          clientId: client.id,
          revokedAt: at(-i * 60 * 1000),
        });
      }

      const response = await fetch(`${fetchBase}/api/admin/overview?includeFinished=1`, {
        headers: { cookie },
      });
      const body = await jsonObject(response);
      const sessions = body.sessions as Array<Record<string, unknown>>;
      expect(sessions).toHaveLength(21);
      expect(sessions[0]!.changeName).toBe('active');
      expect(sessions[1]!.changeName).toBe('finished-0');
      expect(sessions[20]!.changeName).toBe('finished-19');
      const truncated = body.truncated as Record<string, unknown>;
      expect(truncated.sessions).toBe(false);

      const grants = body.grants as Array<Record<string, unknown>>;
      expect(grants).toHaveLength(21);
      expect(grants[0]!.id).toBe(activeGrant.id);
      expect(grants.filter((grant) => grant.revokedAt === null)).toHaveLength(1);
      expect(truncated.grants).toBe(false);
    } finally {
      await db.$disconnect();
    }
  });

  it('truncates every list above 100 rows while keeping exact counts, flags and priority rows', async () => {
    const { fetchBase } = await startServer();
    const db = createPrismaClient(temp.url);
    try {
      const cookie = await seedAdminCookie(db);
      const user = await db.user.findUniqueOrThrow({ where: { username: 'admin' } });
      const client = await seedClient(db);
      const now = Date.now();
      const at = (offsetMs: number) => new Date(now + offsetMs);

      await db.project.createMany({
        data: Array.from({ length: 105 }, (_, i) => ({
          slug: `proj-${String(i).padStart(3, '0')}`,
          name: `Project ${i}`,
          normalizedRepo: `github.com/org/proj-${i}`,
          baseBranch: 'main',
          mergeBranch: 'develop',
        })),
      });
      const project = await db.project.findUniqueOrThrow({ where: { slug: 'proj-000' } });

      const grants = await db.oAuthGrant.createManyAndReturn({
        data: Array.from({ length: 105 }, (_, i) => ({
          userId: user.id,
          clientId: client.id,
          role: 'WORKER' as const,
          resource: 'https://dolphin.example/worker/mcp',
          lastSeenAt: at(-i * 1000),
        })),
      });
      const firstGrant = grants[0]!;

      await db.agentInstance.createMany({
        data: Array.from({ length: 105 }, (_, i) => ({
          grantId: firstGrant.id,
          projectId: project.id,
          hostname: `host-${i}`,
          workspace: `/bulk/ws-${i}`,
          lastSeenAt: at(-60 * 60 * 1000 - i * 1000),
        })),
      });

      await db.changeSession.createMany({
        data: Array.from({ length: 105 }, (_, i) => ({
          projectId: project.id,
          changeName: `bulk-${String(i).padStart(3, '0')}`,
          branch: `change/${String(i).padStart(4, '0')}-bulk`,
          state: 'READY_TO_BUILD' as const,
          round: 1,
          expectedSha: 'c'.repeat(40),
          readyAt: at(-10 * 60 * 1000 + i * 1000),
        })),
      });

      const response = await fetch(`${fetchBase}/api/admin/overview`, { headers: { cookie } });
      expect(response.status).toBe(200);
      const body = await jsonObject(response);
      expect(body.counts).toMatchObject({
        activeSessions: 105,
        workingAgents: 0,
        waitingAgents: 0,
        ownerPending: 0,
        criticalAlerts: 0,
        warningAlerts: 105,
      });
      expect(body.truncated).toEqual({
        projects: true,
        agents: true,
        sessions: true,
        alerts: true,
        grants: true,
      });
      const projects = body.projects as Array<Record<string, unknown>>;
      expect(projects).toHaveLength(100);
      expect(projects[0]!.slug).toBe('proj-000');
      expect(projects[99]!.slug).toBe('proj-099');

      const agents = body.agents as Array<Record<string, unknown>>;
      expect(agents).toHaveLength(100);
      expect(agents[0]!.workspace).toBe('/bulk/ws-0');
      expect(agents[99]!.workspace).toBe('/bulk/ws-99');

      const grantsList = body.grants as Array<Record<string, unknown>>;
      expect(grantsList).toHaveLength(100);
      expect(grantsList[0]!.id).toBe(firstGrant.id);

      const sessions = body.sessions as Array<Record<string, unknown>>;
      expect(sessions).toHaveLength(100);
      expect(sessions[0]!.changeName).toBe('bulk-000');
      expect(sessions[99]!.changeName).toBe('bulk-099');

      const alerts = body.alerts as Array<Record<string, unknown>>;
      expect(alerts).toHaveLength(100);
      expect(alerts.every((alert) => alert.kind === 'QUEUE_UNATTENDED')).toBe(true);
      expect(containsForbiddenKey(body, HASH_KEYS)).toBe(false);
    } finally {
      await db.$disconnect();
    }
  });

  it('returns SessionDetail with at most 200 newest events, session alerts, and bound checks', async () => {
    const { fetchBase } = await startServer();
    const db = createPrismaClient(temp.url);
    try {
      const cookie = await seedAdminCookie(db);
      const user = await db.user.findUniqueOrThrow({ where: { username: 'admin' } });
      const client = await seedClient(db);
      const grant = await seedGrant(db, { userId: user.id, clientId: client.id });
      const project = await seedProject(db, 'detail');
      const now = Date.now();
      const at = (offsetMs: number) => new Date(now + offsetMs);
      const holder = await seedAgent(db, {
        grantId: grant.id,
        projectId: project.id,
        lastSeenAt: at(-31 * 60 * 1000),
      });
      const session = await seedSession(db, {
        projectId: project.id,
        changeName: 'detail-change',
        state: 'BUILDING',
        holderId: holder.id,
        leaseExpiresAt: at(60 * 60 * 1000),
        readyAt: at(-10 * 60 * 1000),
      });
      await db.sessionEvent.createMany({
        data: Array.from({ length: 205 }, (_, i) => ({
          sessionId: session.id,
          event: 'PROGRESS_NOTE' as const,
          fromState: 'BUILDING' as const,
          toState: 'BUILDING' as const,
          round: 1,
          summary: `note-${i}`,
          agentId: holder.id,
          createdAt: at(-(205 - i) * 1000),
        })),
      });

      const response = await fetch(`${fetchBase}/api/admin/sessions/${session.id}`, {
        headers: { cookie },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const body = await jsonObject(response);
      expect(body.stopRuleRounds).toBe(3);
      expect(new Date(String(body.serverTime)).toISOString()).toBe(body.serverTime);
      expect(body.session).toMatchObject({
        id: session.id,
        changeName: 'detail-change',
        project: { slug: 'detail' },
        holder: {
          agentId: holder.id,
          role: 'WORKER',
          grantRevoked: false,
        },
      });
      const events = body.events as Array<Record<string, unknown>>;
      expect(events).toHaveLength(200);
      expect(events[0]!.summary).toEqual({ untrusted: true, text: 'note-204' });
      expect(events[199]!.summary).toEqual({ untrusted: true, text: 'note-5' });
      expect(body.alerts).toMatchObject([
        {
          kind: 'HOLDER_STALE',
          severity: 'warning',
          reason: 'SILENT',
        },
      ]);
      expect(containsForbiddenKey(body, HASH_KEYS)).toBe(false);

      const missing = await fetch(`${fetchBase}/api/admin/sessions/no-such-session`, {
        headers: { cookie },
      });
      expect(missing.status).toBe(404);
      expect(missing.headers.get('cache-control')).toBe('no-store');
      const tooLong = await fetch(`${fetchBase}/api/admin/sessions/${'x'.repeat(65)}`, {
        headers: { cookie },
      });
      expect(tooLong.status).toBe(400);
      const unauthenticated = await fetch(`${fetchBase}/api/admin/sessions/${session.id}`);
      expect(unauthenticated.status).toBe(401);
    } finally {
      await db.$disconnect();
    }
  });
});
