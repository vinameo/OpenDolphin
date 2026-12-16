import 'reflect-metadata';
import { createHash } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Logger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import Database from 'better-sqlite3';
import argon2 from 'argon2';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminService } from '../src/admin/admin.service.js';
import { createApp } from '../src/app.js';
import { releaseGrantLeases } from '../src/auth/grant-revocation.js';
import { LoginThrottleService } from '../src/auth/login-throttle.service.js';
import { createRefreshToken } from '../src/auth/refresh-token.js';
import { runCli } from '../src/cli.js';
import { parseEnv } from '../src/config/env.js';
import { ChangeEventBus, InMemoryChangeEventBus } from '../src/coordinator/change-event-bus.js';
import { hashWaitTicket } from '../src/coordinator/wait-ticket.js';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import { NotificationService } from '../src/notifications/notification.service.js';
import { createPrismaClient } from '../src/prisma/client.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import {
  createTempDatabase,
  runProcesses,
  type TempDatabase,
} from './helpers/multi-process.js';

const PUBLIC_BASE_URL = 'http://localhost:8787';
const REDIRECT_URI = 'https://antigravity.google/oauth-callback';
const PASSWORD = 'correct-horse-battery-staple';
const JWT_SECRET = '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0';
const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const HANDOFF_FIXTURE = path.join(FIXTURES, 'handoff.ts');
const HEARTBEAT_FIXTURE = path.join(FIXTURES, 'heartbeat.ts');
const HANDOFF_ACQUIRE_FIXTURE = path.join(FIXTURES, 'handoff-then-acquire.ts');

let temp: TempDatabase;
let activeApp: NestExpressApplication | null = null;

beforeEach(() => {
  temp = createTempDatabase();
  activeApp = null;
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (activeApp) {
    await activeApp.close();
    activeApp = null;
  }
  temp.cleanup();
});

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function reservePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('Could not reserve a port'));
        return;
      }
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
}

async function startServer(extraEnv: Record<string, string> = {}): Promise<{
  app: NestExpressApplication;
  fetchBase: string;
}> {
  const port = await reservePort();
  const app = await createApp(parseEnv({
    PUBLIC_BASE_URL: extraEnv.PUBLIC_BASE_URL ?? PUBLIC_BASE_URL,
    DATABASE_URL: temp.url,
    JWT_SECRET,
    OAUTH_ALLOWED_REDIRECTS: REDIRECT_URI,
    PROJECT_POLICY: 'AUTO_REGISTER',
    ...extraEnv,
  }));
  await app.listen(port, '127.0.0.1');
  activeApp = app;
  return { app, fetchBase: `http://127.0.0.1:${port}` };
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

async function seedAdminCookie(db: PrismaClient): Promise<{
  cookie: string;
  userId: string;
}> {
  const user = await db.user.create({
    data: {
      username: 'admin',
      passwordHash: await argon2.hash(PASSWORD, { type: argon2.argon2id }),
    },
  });
  const token = 'seeded-admin-session-token';
  await db.adminSession.create({
    data: {
      userId: user.id,
      tokenHash: sha256(token),
      expiresAt: new Date(Date.now() + 12 * 60 * 60 * 1000),
    },
  });
  return { cookie: `dolphin_admin=${token}`, userId: user.id };
}

async function seedProject(db: PrismaClient, slug: string) {
  return db.project.create({
    data: {
      slug,
      name: slug,
      normalizedRepo: `github.com/org/${slug}`,
      baseBranch: 'main',
      mergeBranch: 'develop',
    },
  });
}

async function seedClient(db: PrismaClient) {
  return db.oAuthClient.create({
    data: { name: 'Antigravity', redirectUris: [REDIRECT_URI] },
  });
}

let grantCounter = 0;
async function seedGrant(
  db: PrismaClient,
  input: { userId: string; clientId: string; role?: 'WORKER' | 'REVIEWER'; revokedAt?: Date | null },
) {
  grantCounter++;
  const role = input.role ?? 'WORKER';
  return db.oAuthGrant.create({
    data: {
      userId: input.userId,
      clientId: input.clientId,
      role,
      resource: `https://dolphin.example/${role === 'WORKER' ? 'worker' : 'reviewer'}/mcp`,
      revokedAt: input.revokedAt ?? null,
    },
  });
}

let agentCounter = 0;
async function seedAgent(
  db: PrismaClient,
  input: {
    grantId: string;
    projectId?: string | null;
    waitTicketHash?: string | null;
    waitTicketExpiresAt?: Date | null;
    waitChangeName?: string | null;
  },
) {
  agentCounter++;
  return db.agentInstance.create({
    data: {
      grantId: input.grantId,
      projectId: input.projectId ?? null,
      hostname: `host-${agentCounter}`,
      workspace: `/ws/${agentCounter}`,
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
    state: string;
    round?: number;
    holderId?: string | null;
    leaseExpiresAt?: Date | null;
    readyAt?: Date;
    progressNote?: string | null;
    progressUpdatedAt?: Date | null;
    resumestate?: string | null;
    blockReason?: string | null;
    consecutiveRejects?: number;
  },
) {
  sessionCounter++;
  return db.changeSession.create({
    data: {
      projectId: input.projectId,
      changeName: input.changeName,
      branch: `change/${String(sessionCounter).padStart(4, '0')}-${input.changeName}`,
      state: input.state as never,
      round: input.round ?? 1,
      expectedSha: 'a'.repeat(40),
      readyAt: input.readyAt ?? new Date(),
      holderId: input.holderId ?? null,
      leaseExpiresAt: input.leaseExpiresAt ?? null,
      progressNote: input.progressNote ?? null,
      progressUpdatedAt: input.progressUpdatedAt ?? null,
      resumeState: (input.resumestate ?? null) as never,
      blockReason: input.blockReason ?? null,
      consecutiveRejects: input.consecutiveRejects ?? 0,
    },
  });
}

function adminPost(
  fetchBase: string,
  cookie: string,
  pathname: string,
  body: unknown,
  origin = PUBLIC_BASE_URL,
) {
  return fetch(`${fetchBase}/api/admin/${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin, cookie },
    body: JSON.stringify(body),
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await delay(20);
  }
  throw new Error('Timed out waiting for condition');
}

async function latestEvent(db: PrismaClient, sessionId: string) {
  return db.sessionEvent.findFirstOrThrow({
    where: { sessionId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
}

async function seedBasics(db: PrismaClient, slug: string) {
  const user = await db.user.create({
    data: {
      username: `${slug}-user-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      passwordHash: 'not-used',
    },
  });
  const client = await seedClient(db);
  const project = await seedProject(db, slug);
  return { user, client, project };
}

describe('admin session actions', () => {
  it('releases a lease, clears progress, restores the prior state and records an admin event', async () => {
    const { fetchBase } = await startServer();
    const db = createPrismaClient(temp.url);
    try {
      const { cookie } = await seedAdminCookie(db);
      const { user, client, project } = await seedBasics(db, 'release-action');
      const grant = await seedGrant(db, { userId: user.id, clientId: client.id });
      const holder = await seedAgent(db, { grantId: grant.id, projectId: project.id });
      const session = await seedSession(db, {
        projectId: project.id,
        changeName: 'release-me',
        state: 'BUILDING',
        round: 2,
        holderId: holder.id,
        leaseExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
        progressNote: 'halfway',
        progressUpdatedAt: new Date(),
      });
      await db.sessionEvent.create({
        data: {
          sessionId: session.id,
          event: 'ACQUIRED',
          fromState: 'READY_TO_BUILD',
          toState: 'BUILDING',
          round: 2,
          commitSha: session.expectedSha,
          agentId: holder.id,
        },
      });

      const response = await adminPost(fetchBase, cookie, `sessions/${session.id}/release`, {
        expected: { state: 'BUILDING', round: 2, holderId: holder.id },
        reason: 'owner unblock',
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const body = await jsonObject(response);
      const updated = body.session as Record<string, unknown>;
      expect(updated).toMatchObject({
        id: session.id,
        state: 'READY_TO_BUILD',
        holder: null,
        leaseExpiresAt: null,
        progressNote: null,
        progressUpdatedAt: null,
      });
      const row = await db.changeSession.findUniqueOrThrow({ where: { id: session.id } });
      expect(row.state).toBe('READY_TO_BUILD');
      expect(row.holderId).toBeNull();
      expect(row.leaseExpiresAt).toBeNull();
      expect(row.progressNote).toBeNull();
      expect(row.progressUpdatedAt).toBeNull();
      const event = await latestEvent(db, session.id);
      expect(event).toMatchObject({
        event: 'LEASE_RELEASED',
        fromState: 'BUILDING',
        toState: 'READY_TO_BUILD',
        summary: 'owner unblock',
        agentId: null,
      });
    } finally {
      await db.$disconnect();
    }
  });

  it('resumes a blocked change, resets stop-rule fields, trims the reason and notifies an owner turn', async () => {
    const requests: { body: string }[] = [];
    const notifyServer = createHttpServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        requests.push({ body: Buffer.concat(chunks).toString('utf8') });
        response.writeHead(200);
        response.end('ok');
      });
    });
    await new Promise<void>((resolve) => notifyServer.listen(0, '127.0.0.1', resolve));
    const address = notifyServer.address();
    if (!address || typeof address === 'string') throw new Error('No notify port');
    const notifyUrl = `http://127.0.0.1:${address.port}/notify`;

    try {
      const { fetchBase } = await startServer({ NOTIFY_KIND: 'ntfy', NOTIFY_URL: notifyUrl });
      const db = createPrismaClient(temp.url);
      try {
        const { cookie } = await seedAdminCookie(db);
        const { project } = await seedBasics(db, 'resume-action');
        const session = await seedSession(db, {
          projectId: project.id,
          changeName: 'resume-me',
          state: 'BLOCKED',
          round: 3,
          resumestate: 'APPROVED',
          blockReason: 'stuck',
          consecutiveRejects: 2,
          readyAt: new Date(Date.now() - 60_000),
        });

        const response = await adminPost(fetchBase, cookie, `sessions/${session.id}/resume`, {
          expected: { state: 'BLOCKED', round: 3, holderId: null },
          reason: '  fixed on git  ',
        });
        expect(response.status).toBe(200);
        const body = await jsonObject(response);
        expect(body.session).toMatchObject({
          id: session.id,
          state: 'APPROVED',
          consecutiveRejects: 0,
          blockReason: null,
          resumeState: null,
          holder: null,
          leaseExpiresAt: null,
          progressNote: null,
          progressUpdatedAt: null,
        });
        const row = await db.changeSession.findUniqueOrThrow({ where: { id: session.id } });
        expect(row.state).toBe('APPROVED');
        expect(row.consecutiveRejects).toBe(0);
        expect(row.blockReason).toBeNull();
        expect(row.resumeState).toBeNull();
        const event = await latestEvent(db, session.id);
        expect(event).toMatchObject({
          event: 'RESUMED',
          fromState: 'BLOCKED',
          toState: 'APPROVED',
          summary: 'fixed on git',
          agentId: null,
        });
        await waitFor(() => requests.length > 0);
        expect(requests[0]!.body).toContain('Change: resume-me');
        expect(requests[0]!.body).toContain('State: APPROVED');
      } finally {
        await db.$disconnect();
      }
    } finally {
      await new Promise<void>((resolve) => notifyServer.close(() => resolve()));
    }
  });

  it('drops an unfinished change with a trimmed reason and a null agentId event', async () => {
    const { fetchBase } = await startServer();
    const db = createPrismaClient(temp.url);
    try {
      const { cookie } = await seedAdminCookie(db);
      const { user, client, project } = await seedBasics(db, 'drop-action');
      const grant = await seedGrant(db, { userId: user.id, clientId: client.id });
      const holder = await seedAgent(db, { grantId: grant.id, projectId: project.id });
      const session = await seedSession(db, {
        projectId: project.id,
        changeName: 'drop-me',
        state: 'BUILDING',
        holderId: holder.id,
        leaseExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
        progressNote: 'work',
        progressUpdatedAt: new Date(),
      });

      const response = await adminPost(fetchBase, cookie, `sessions/${session.id}/drop`, {
        expected: { state: 'BUILDING', round: 1, holderId: holder.id },
        reason: '  no longer needed  ',
      });
      expect(response.status).toBe(200);
      const body = await jsonObject(response);
      expect(body.session).toMatchObject({
        id: session.id,
        state: 'DROPPED',
        holder: null,
        leaseExpiresAt: null,
        progressNote: null,
        progressUpdatedAt: null,
      });
      const event = await latestEvent(db, session.id);
      expect(event).toMatchObject({
        event: 'DROPPED',
        fromState: 'BUILDING',
        toState: 'DROPPED',
        summary: 'no longer needed',
        agentId: null,
      });
    } finally {
      await db.$disconnect();
    }
  });

  it('rejects stale expected values with 409 session_changed and writes nothing; rejects invalid states and reasons', async () => {
    const { fetchBase } = await startServer();
    const db = createPrismaClient(temp.url);
    try {
      const { cookie } = await seedAdminCookie(db);
      const { user, client, project } = await seedBasics(db, 'guards');
      const grant = await seedGrant(db, { userId: user.id, clientId: client.id });
      const holder = await seedAgent(db, { grantId: grant.id, projectId: project.id });
      const building = await seedSession(db, {
        projectId: project.id,
        changeName: 'building',
        state: 'BUILDING',
        round: 2,
        holderId: holder.id,
        leaseExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
      });
      const ready = await seedSession(db, {
        projectId: project.id,
        changeName: 'ready-review',
        state: 'READY_FOR_REVIEW',
      });
      const blockedNoResume = await seedSession(db, {
        projectId: project.id,
        changeName: 'blocked-no-resume',
        state: 'BLOCKED',
      });
      const done = await seedSession(db, {
        projectId: project.id,
        changeName: 'done',
        state: 'DONE',
      });
      const before = await db.sessionEvent.count();

      const changedCases: { path: string; body: Record<string, unknown>; currentState: string }[] = [
        {
          path: 'release',
          body: {
            expected: { state: 'FIXING', round: 2, holderId: holder.id },
            reason: 'x',
          },
          currentState: 'BUILDING',
        },
        {
          path: 'release',
          body: {
            expected: { state: 'BUILDING', round: 1, holderId: holder.id },
          },
          currentState: 'BUILDING',
        },
        {
          path: 'drop',
          body: {
            expected: { state: 'BUILDING', round: 2, holderId: null },
            reason: 'x',
          },
          currentState: 'BUILDING',
        },
      ];
      for (const testCase of changedCases) {
        const response = await adminPost(
          fetchBase,
          cookie,
          `sessions/${building.id}/${testCase.path}`,
          testCase.body,
        );
        expect(response.status).toBe(409);
        const body = await jsonObject(response);
        expect(body).toMatchObject({ error: 'session_changed', currentState: testCase.currentState });
      }
      expect(await db.sessionEvent.count()).toBe(before);
      expect((await db.changeSession.findUniqueOrThrow({ where: { id: building.id } })).version).toBe(1);

      const invalidStateCases: {
        sessionId: string;
        path: string;
        body: Record<string, unknown>;
      }[] = [
        {
          sessionId: ready.id,
          path: 'release',
          body: { expected: { state: 'READY_FOR_REVIEW', round: 1, holderId: null } },
        },
        {
          sessionId: blockedNoResume.id,
          path: 'resume',
          body: {
            expected: { state: 'BLOCKED', round: 1, holderId: null },
            reason: 'retry',
          },
        },
        {
          sessionId: done.id,
          path: 'drop',
          body: { expected: { state: 'DONE', round: 1, holderId: null }, reason: 'close' },
        },
      ];
      for (const testCase of invalidStateCases) {
        const response = await adminPost(
          fetchBase,
          cookie,
          `sessions/${testCase.sessionId}/${testCase.path}`,
          testCase.body,
        );
        expect(response.status).toBe(409);
        expect((await jsonObject(response)).error).toBe('invalid_state');
      }

      const badBodies: { sessionId: string; path: string; body: unknown }[] = [
        { sessionId: building.id, path: 'release', body: { expected: { state: 'BUILDING' } } },
        {
          sessionId: building.id,
          path: 'release',
          body: {
            expected: { state: 'BUILDING', round: 2, holderId: holder.id },
            reason: 'x'.repeat(501),
          },
        },
        {
          sessionId: building.id,
          path: 'release',
          body: {
            expected: { state: 'BUILDING', round: 2, holderId: holder.id },
            reason: 'bad\nline',
          },
        },
        {
          sessionId: building.id,
          path: 'resume',
          body: { expected: { state: 'BUILDING', round: 2, holderId: holder.id } },
        },
        {
          sessionId: building.id,
          path: 'resume',
          body: {
            expected: { state: 'BUILDING', round: 2, holderId: holder.id },
            reason: '   ',
          },
        },
        {
          sessionId: building.id,
          path: 'drop',
          body: {
            expected: { state: 'BUILDING', round: 2, holderId: holder.id },
            reason: 'x'.repeat(501),
          },
        },
      ];
      for (const bad of badBodies) {
        const response = await adminPost(
          fetchBase,
          cookie,
          `sessions/${bad.sessionId}/${bad.path}`,
          bad.body,
        );
        expect(response.status).toBe(400);
        expect((await jsonObject(response)).error).toBe('invalid_request');
      }
      expect(await db.sessionEvent.count()).toBe(before);
    } finally {
      await db.$disconnect();
    }
  });

  it('retries and succeeds when a heartbeat changes version, lease and progress between read and write', async () => {
    const env = parseEnv({
      PUBLIC_BASE_URL,
      DATABASE_URL: temp.url,
      JWT_SECRET,
      OAUTH_ALLOWED_REDIRECTS: REDIRECT_URI,
    });
    const prisma = new PrismaService(env);
    await prisma.$connect();
    const db = createPrismaClient(temp.url);
    try {
      const { user, client, project } = await seedBasics(db, 'retry-action');
      const grant = await seedGrant(db, { userId: user.id, clientId: client.id });
      const holder = await seedAgent(db, { grantId: grant.id, projectId: project.id });
      const session = await seedSession(db, {
        projectId: project.id,
        changeName: 'retry-heartbeat',
        state: 'BUILDING',
        round: 1,
        holderId: holder.id,
        leaseExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
      });

      let injected = false;
      const wrapped = new Proxy(prisma, {
        get(target, prop, receiver) {
          if (prop === 'changeSession') {
            return new Proxy(target.changeSession, {
              get(inner, innerProp) {
                if (innerProp === 'findUnique') {
                  return async (args: unknown) => {
                    const result = await inner.findUnique(args as never);
                    if (!injected && result && (result as { id?: string }).id === session.id) {
                      injected = true;
                      await prisma.changeSession.update({
                        where: { id: session.id },
                        data: {
                          leaseExpiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000),
                          progressNote: 'heartbeat mid-flight',
                          progressUpdatedAt: new Date(),
                          version: { increment: 1 },
                        },
                      });
                    }
                    return result;
                  };
                }
                const value = Reflect.get(inner, innerProp, inner);
                return typeof value === 'function' ? value.bind(inner) : value;
              },
            });
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });

      const admin = new AdminService(
        wrapped as unknown as PrismaService,
        env,
        new LoginThrottleService(),
        new InMemoryChangeEventBus(),
        new NotificationService(prisma, env),
      );
      const result = await admin.releaseSession(session.id, {
        expected: { state: 'BUILDING', round: 1, holderId: holder.id },
      });
      expect(injected).toBe(true);
      expect(result.session.state).toBe('READY_TO_BUILD');
      expect(result.session.holder).toBeNull();
      const row = await db.changeSession.findUniqueOrThrow({ where: { id: session.id } });
      expect(row.state).toBe('READY_TO_BUILD');
      expect(row.holderId).toBeNull();
      expect(row.progressNote).toBeNull();
    } finally {
      await prisma.$disconnect();
      await db.$disconnect();
    }
  });

  it('wakes a waiting side within 2 seconds after release, resume and drop', async () => {
    const { app, fetchBase } = await startServer();
    const db = createPrismaClient(temp.url);
    try {
      const { cookie } = await seedAdminCookie(db);
      const { user, client, project } = await seedBasics(db, 'wake-actions');
      const workerGrant = await seedGrant(db, { userId: user.id, clientId: client.id, role: 'WORKER' });
      const holderGrant = await seedGrant(db, { userId: user.id, clientId: client.id, role: 'WORKER' });
      const holder = await seedAgent(db, { grantId: holderGrant.id, projectId: project.id });
      const bus = app.get(ChangeEventBus) as InMemoryChangeEventBus;

      const cases: {
        changeName: string;
        patch: Record<string, unknown>;
        action: 'release' | 'resume' | 'drop';
        expected: Record<string, unknown>;
        reason?: string;
        status: string;
      }[] = [
        {
          changeName: 'wake-release',
          patch: { state: 'BUILDING', holderId: holder.id, leaseExpiresAt: new Date(Date.now() + 3600_000) },
          action: 'release',
          expected: { state: 'BUILDING', round: 1, holderId: holder.id },
          status: 'ACTION_REQUIRED',
        },
        {
          changeName: 'wake-resume',
          patch: { state: 'BLOCKED', resumestate: 'READY_TO_BUILD' },
          action: 'resume',
          expected: { state: 'BLOCKED', round: 1, holderId: null },
          reason: 'go on',
          status: 'ACTION_REQUIRED',
        },
        {
          changeName: 'wake-drop',
          patch: { state: 'BUILDING', holderId: holder.id, leaseExpiresAt: new Date(Date.now() + 3600_000) },
          action: 'drop',
          expected: { state: 'BUILDING', round: 1, holderId: holder.id },
          reason: 'stop',
          status: 'TERMINAL',
        },
      ];

      for (const item of cases) {
        const session = await seedSession(db, {
          projectId: project.id,
          changeName: item.changeName,
          state: item.patch.state as string,
          holderId: (item.patch.holderId as string | undefined) ?? null,
          leaseExpiresAt: (item.patch.leaseExpiresAt as Date | undefined) ?? null,
          resumestate: (item.patch.resumestate as string | undefined) ?? null,
        });
        const ticket = `dt_${createHash('sha256').update(item.changeName).digest('hex')}`;
        const watcher = await seedAgent(db, {
          grantId: workerGrant.id,
          projectId: project.id,
          waitTicketHash: hashWaitTicket(ticket),
          waitTicketExpiresAt: new Date(Date.now() + 60_000),
          waitChangeName: item.changeName,
        });
        const request = fetch(`${fetchBase}/api/turn?hold=50`, {
          headers: { Authorization: `Bearer ${ticket}` },
        });
        await waitFor(() => bus.listenerCount(project.id) === 1);

        const started = Date.now();
        const action = await adminPost(fetchBase, cookie, `sessions/${session.id}/${item.action}`, {
          expected: item.expected,
          ...(item.reason ? { reason: item.reason } : {}),
        });
        expect(action.status).toBe(200);
        const response = await request;
        expect(Date.now() - started).toBeLessThan(2000);
        expect(response.status).toBe(200);
        const body = await jsonObject(response);
        expect(body).toMatchObject({
          status: item.status,
          changeName: item.changeName,
        });
        await waitFor(() => bus.listenerCount(project.id) === 0);
        expect(watcher.id).toBeTruthy();
      }
    } finally {
      await db.$disconnect();
    }
  });
});

describe('revoking grants', () => {
  it('revokes from admin, clears wait tickets, releases only that grant lease, and stays idempotent', async () => {
    const { fetchBase } = await startServer();
    const db = createPrismaClient(temp.url);
    try {
      const { cookie } = await seedAdminCookie(db);
      const { user, client, project } = await seedBasics(db, 'revoke-admin');
      const grantA = await seedGrant(db, { userId: user.id, clientId: client.id });
      const grantB = await seedGrant(db, { userId: user.id, clientId: client.id });
      const agentA = await seedAgent(db, { grantId: grantA.id, projectId: project.id });
      const waitingA = await seedAgent(db, {
        grantId: grantA.id,
        projectId: project.id,
        waitTicketHash: hashWaitTicket('dt_agent-a'),
        waitTicketExpiresAt: new Date(Date.now() + 60_000),
        waitChangeName: 'change-one',
      });
      const agentB = await seedAgent(db, { grantId: grantB.id, projectId: project.id });
      const changeA = await seedSession(db, {
        projectId: project.id,
        changeName: 'change-one',
        state: 'BUILDING',
        holderId: agentA.id,
        leaseExpiresAt: new Date(Date.now() + 60_000),
        progressNote: 'note',
        progressUpdatedAt: new Date(),
      });
      const changeB = await seedSession(db, {
        projectId: project.id,
        changeName: 'change-two',
        state: 'REVIEWING',
        round: 2,
        holderId: agentB.id,
        leaseExpiresAt: new Date(Date.now() + 60_000),
      });

      const response = await adminPost(fetchBase, cookie, `grants/${grantA.id}/revoke`, {});
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const body = await jsonObject(response);
      const revokedAt = stringField(body, 'revokedAt');
      expect(body.grantId).toBe(grantA.id);
      expect(body.releasedSessions).toEqual([{ id: changeA.id, changeName: 'change-one' }]);

      const grantRow = await db.oAuthGrant.findUniqueOrThrow({ where: { id: grantA.id } });
      expect(grantRow.revokedAt?.toISOString()).toBe(revokedAt);
      const waitingRow = await db.agentInstance.findUniqueOrThrow({ where: { id: waitingA.id } });
      expect(waitingRow.waitTicketHash).toBeNull();
      expect(waitingRow.waitTicketExpiresAt).toBeNull();
      const released = await db.changeSession.findUniqueOrThrow({ where: { id: changeA.id } });
      expect(released).toMatchObject({
        state: 'READY_TO_BUILD',
        holderId: null,
        leaseExpiresAt: null,
        progressNote: null,
        progressUpdatedAt: null,
      });
      const releaseEvent = await latestEvent(db, changeA.id);
      expect(releaseEvent).toMatchObject({
        event: 'LEASE_RELEASED',
        summary: 'Grant revoked',
        agentId: null,
      });
      const untouched = await db.changeSession.findUniqueOrThrow({ where: { id: changeB.id } });
      expect(untouched).toMatchObject({ state: 'REVIEWING', holderId: agentB.id, round: 2 });
      expect((await db.agentInstance.findUniqueOrThrow({ where: { id: agentB.id } })).waitTicketHash).toBeNull();

      // Second call keeps revokedAt, clears a newly set ticket and releases a leftover lease.
      const leftover = await seedSession(db, {
        projectId: project.id,
        changeName: 'change-three',
        state: 'FIXING',
        holderId: agentA.id,
        leaseExpiresAt: new Date(Date.now() + 60_000),
      });
      await db.agentInstance.update({
        where: { id: waitingA.id },
        data: {
          waitTicketHash: hashWaitTicket('dt_leftover'),
          waitTicketExpiresAt: new Date(Date.now() + 60_000),
        },
      });
      const again = await adminPost(fetchBase, cookie, `grants/${grantA.id}/revoke`, {});
      expect(again.status).toBe(200);
      const againBody = await jsonObject(again);
      expect(againBody.revokedAt).toBe(revokedAt);
      expect(againBody.releasedSessions).toEqual([{ id: leftover.id, changeName: 'change-three' }]);
      expect(
        (await db.agentInstance.findUniqueOrThrow({ where: { id: waitingA.id } })).waitTicketHash,
      ).toBeNull();
      expect(
        (await db.changeSession.findUniqueOrThrow({ where: { id: leftover.id } })).holderId,
      ).toBeNull();

      const missing = await adminPost(fetchBase, cookie, 'grants/no-such-grant/revoke', {});
      expect(missing.status).toBe(404);
      expect((await jsonObject(missing)).error).toBe('not_found');
    } finally {
      await db.$disconnect();
    }
  });

  it('logs a release failure, keeps the grant revoked, and releases the leftover on a later call', async () => {
    const { fetchBase } = await startServer();
    const db = createPrismaClient(temp.url);
    try {
      const { cookie } = await seedAdminCookie(db);
      const { user, client, project } = await seedBasics(db, 'revoke-failure');
      const grant = await seedGrant(db, { userId: user.id, clientId: client.id });
      const agent = await seedAgent(db, { grantId: grant.id, projectId: project.id });
      const session = await seedSession(db, {
        projectId: project.id,
        changeName: 'blocked-release',
        state: 'BUILDING',
        holderId: agent.id,
        leaseExpiresAt: new Date(Date.now() + 60_000),
      });
      const raw = new Database(temp.file, { timeout: 5000 });
      try {
        raw.exec(
          `CREATE TRIGGER fail_session_update BEFORE UPDATE ON ChangeSession ` +
            `WHEN OLD.id = '${session.id}' BEGIN SELECT RAISE(ABORT, 'forced release failure'); END;`,
        );
      } finally {
        raw.close();
      }
      const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

      const first = await adminPost(fetchBase, cookie, `grants/${grant.id}/revoke`, {});
      expect(first.status).toBe(200);
      const firstBody = await jsonObject(first);
      expect(firstBody.releasedSessions).toEqual([]);
      expect(errorSpy).toHaveBeenCalled();
      const grantRow = await db.oAuthGrant.findUniqueOrThrow({ where: { id: grant.id } });
      expect(grantRow.revokedAt).not.toBeNull();
      expect((await db.changeSession.findUniqueOrThrow({ where: { id: session.id } })).holderId).toBe(
        agent.id,
      );

      const raw2 = new Database(temp.file, { timeout: 5000 });
      try {
        raw2.exec('DROP TRIGGER fail_session_update');
      } finally {
        raw2.close();
      }
      const second = await adminPost(fetchBase, cookie, `grants/${grant.id}/revoke`, {});
      expect(second.status).toBe(200);
      const secondBody = await jsonObject(second);
      expect(secondBody.revokedAt).toBe(firstBody.revokedAt);
      expect(secondBody.releasedSessions).toEqual([
        { id: session.id, changeName: 'blocked-release' },
      ]);
      expect((await db.changeSession.findUniqueOrThrow({ where: { id: session.id } })).holderId).toBeNull();
    } finally {
      await db.$disconnect();
    }
  });

  it('clears tickets and releases leases from CLI grant:revoke and CLI user:set', async () => {
    const db = createPrismaClient(temp.url);
    try {
      const { user, client, project } = await seedBasics(db, 'revoke-cli');
      const grant = await seedGrant(db, { userId: user.id, clientId: client.id });
      const agent = await seedAgent(db, {
        grantId: grant.id,
        projectId: project.id,
        waitTicketHash: hashWaitTicket('dt_cli'),
        waitTicketExpiresAt: new Date(Date.now() + 60_000),
      });
      const session = await seedSession(db, {
        projectId: project.id,
        changeName: 'cli-lease',
        state: 'BUILDING',
        holderId: agent.id,
        leaseExpiresAt: new Date(Date.now() + 60_000),
      });

      const stdout: string[] = [];
      const stderr: string[] = [];
      const code = await runCli(['grant:revoke', grant.id], {
        env: { DATABASE_URL: temp.url },
        stdin: Readable.from([]),
        stdout: { write: (text: string) => stdout.push(text) },
        stderr: { write: (text: string) => stderr.push(text) },
      });
      expect(code).toBe(0);
      expect(stderr).toEqual([]);
      expect((await db.oAuthGrant.findUniqueOrThrow({ where: { id: grant.id } })).revokedAt).not.toBeNull();
      const agentAfter = await db.agentInstance.findUniqueOrThrow({ where: { id: agent.id } });
      expect(agentAfter.waitTicketHash).toBeNull();
      const released = await db.changeSession.findUniqueOrThrow({ where: { id: session.id } });
      expect(released.holderId).toBeNull();
      expect(released.state).toBe('READY_TO_BUILD');
      expect(await latestEvent(db, session.id)).toMatchObject({
        event: 'LEASE_RELEASED',
        summary: 'Grant revoked',
        agentId: null,
      });

      // user:set revokes every grant of the user and also clears tickets and leases.
      const user2 = await db.user.create({
        data: { username: 'cli-user', passwordHash: 'not-used' },
      });
      const grant2 = await seedGrant(db, {
        userId: user2.id,
        clientId: client.id,
        role: 'REVIEWER',
      });
      const agent2 = await seedAgent(db, {
        grantId: grant2.id,
        projectId: project.id,
        waitTicketHash: hashWaitTicket('dt_cli_user'),
        waitTicketExpiresAt: new Date(Date.now() + 60_000),
      });
      const session2 = await seedSession(db, {
        projectId: project.id,
        changeName: 'cli-user-lease',
        state: 'REVIEWING',
        holderId: agent2.id,
        leaseExpiresAt: new Date(Date.now() + 60_000),
      });
      const code2 = await runCli(['user:set', 'cli-user'], {
        env: { DATABASE_URL: temp.url },
        stdin: Readable.from(['new-password-12345\n']),
        stdout: { write: () => undefined },
        stderr: { write: () => undefined },
      });
      expect(code2).toBe(0);
      expect((await db.oAuthGrant.findUniqueOrThrow({ where: { id: grant2.id } })).revokedAt).not.toBeNull();
      expect(
        (await db.agentInstance.findUniqueOrThrow({ where: { id: agent2.id } })).waitTicketHash,
      ).toBeNull();
      expect(
        (await db.changeSession.findUniqueOrThrow({ where: { id: session2.id } })).holderId,
      ).toBeNull();
      expect(await latestEvent(db, session2.id)).toMatchObject({ event: 'LEASE_RELEASED' });
    } finally {
      await db.$disconnect();
    }
  });

  it('clears tickets and releases leases from /oauth/revoke and from reusing an old refresh token', async () => {
    const { fetchBase } = await startServer();
    const db = createPrismaClient(temp.url);
    try {
      const { user, client, project } = await seedBasics(db, 'revoke-oauth');
      const grant = await seedGrant(db, { userId: user.id, clientId: client.id });
      const agent = await seedAgent(db, {
        grantId: grant.id,
        projectId: project.id,
        waitTicketHash: hashWaitTicket('dt_oauth'),
        waitTicketExpiresAt: new Date(Date.now() + 60_000),
      });
      const session = await seedSession(db, {
        projectId: project.id,
        changeName: 'oauth-lease',
        state: 'BUILDING',
        holderId: agent.id,
        leaseExpiresAt: new Date(Date.now() + 60_000),
      });
      const token = await createRefreshToken(db, grant.id);
      const revoke = await fetch(`${fetchBase}/oauth/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: token.refreshToken, client_id: client.id }),
      });
      expect(revoke.status).toBe(200);
      expect((await db.oAuthGrant.findUniqueOrThrow({ where: { id: grant.id } })).revokedAt).not.toBeNull();
      expect(
        (await db.agentInstance.findUniqueOrThrow({ where: { id: agent.id } })).waitTicketHash,
      ).toBeNull();
      expect(
        (await db.changeSession.findUniqueOrThrow({ where: { id: session.id } })).holderId,
      ).toBeNull();
      expect(await latestEvent(db, session.id)).toMatchObject({
        event: 'LEASE_RELEASED',
        summary: 'Grant revoked',
        agentId: null,
      });

      // Reusing an old refresh token after 30s revokes the grant and releases its leases.
      const grantB = await seedGrant(db, { userId: user.id, clientId: client.id });
      const agentB = await seedAgent(db, {
        grantId: grantB.id,
        projectId: project.id,
        waitTicketHash: hashWaitTicket('dt_reuse'),
        waitTicketExpiresAt: new Date(Date.now() + 60_000),
      });
      const sessionB = await seedSession(db, {
        projectId: project.id,
        changeName: 'reuse-lease',
        state: 'REVIEWING',
        holderId: agentB.id,
        leaseExpiresAt: new Date(Date.now() + 60_000),
      });
      const initial = await createRefreshToken(db, grantB.id);
      const exchanged = await fetch(`${fetchBase}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: initial.refreshToken,
          client_id: client.id,
        }),
      });
      expect(exchanged.status).toBe(200);
      await db.refreshToken.update({
        where: { hash: sha256(initial.refreshToken) },
        data: { rotatedAt: new Date(Date.now() - 31_000) },
      });
      const reused = await fetch(`${fetchBase}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: initial.refreshToken,
          client_id: client.id,
        }),
      });
      expect(reused.status).toBe(400);
      expect((await jsonObject(reused)).error).toBe('invalid_grant');
      expect((await db.oAuthGrant.findUniqueOrThrow({ where: { id: grantB.id } })).revokedAt).not.toBeNull();
      expect(
        (await db.agentInstance.findUniqueOrThrow({ where: { id: agentB.id } })).waitTicketHash,
      ).toBeNull();
      expect(
        (await db.changeSession.findUniqueOrThrow({ where: { id: sessionB.id } })).holderId,
      ).toBeNull();
      expect((await latestEvent(db, sessionB.id))).toMatchObject({
        event: 'LEASE_RELEASED',
        summary: 'Grant revoked',
        agentId: null,
      });
    } finally {
      await db.$disconnect();
    }
  });
});

describe('multi-process admin races', () => {
  it('never loses writes when admin releases or drops while an agent hands off or heartbeats', async () => {
    const { fetchBase } = await startServer();
    const db = createPrismaClient(temp.url);
    try {
      const { cookie } = await seedAdminCookie(db);
      const { user, client, project } = await seedBasics(db, 'race-writes');
      const grant = await seedGrant(db, { userId: user.id, clientId: client.id });
      const worker = await seedAgent(db, { grantId: grant.id, projectId: project.id });

      const seed = async (changeName: string, state: 'BUILDING' | 'BLOCKED' | 'READY_FOR_REVIEW') => {
        const session = await seedSession(db, {
          projectId: project.id,
          changeName,
          state,
          holderId: state === 'BUILDING' ? worker.id : null,
          leaseExpiresAt: state === 'BUILDING' ? new Date(Date.now() + 3600_000) : null,
        });
        return session;
      };
      const handoffInput = (agentId: string, changeName: string, branch: string) => ({
        agentId,
        role: 'WORKER',
        handoff: {
          changeName,
          branch,
          commitSha: 'b'.repeat(40),
          event: 'READY_FOR_REVIEW',
          round: 1,
          reportFile: `openspec/changes/${changeName}/report.md`,
          summary: 'handoff summary text',
        },
      });

      for (const action of ['release', 'drop'] as const) {
        for (let i = 0; i < 3; i++) {
          const changeName = `${action}-handoff-${i}`;
          const session = await seed(changeName, 'BUILDING');
          const [handoffRuns, actionResponse] = await Promise.all([
            runProcesses({
              script: HANDOFF_FIXTURE,
              inputs: [handoffInput(worker.id, changeName, session.branch)],
              env: { DATABASE_URL: temp.url },
            }),
            adminPost(fetchBase, cookie, `sessions/${session.id}/${action}`, {
              expected: { state: 'BUILDING', round: 1, holderId: worker.id },
              reason: 'owner action',
            }),
          ]);
          const outcome = handoffRuns[0]!.output as Record<string, unknown>;
          expect([200, 409]).toContain(actionResponse.status);
          if (actionResponse.status === 409) {
            expect((await jsonObject(actionResponse)).error).toBe('session_changed');
          }
          const final = await db.changeSession.findUniqueOrThrow({ where: { id: session.id } });
          const last = await latestEvent(db, session.id);
          expect(last.toState).toBe(final.state);
          if (actionResponse.status === 200) {
            expect(final.state).toBe(action === 'release' ? 'READY_TO_BUILD' : 'DROPPED');
            expect(outcome.ok).toBe(false);
          }
          if (outcome.ok === true) {
            expect(final.state).toBe('READY_FOR_REVIEW');
            expect(
              await db.sessionEvent.findFirst({
                where: { sessionId: session.id, event: 'READY_FOR_REVIEW' },
              }),
            ).not.toBeNull();
          }
        }
      }

      for (const action of ['release', 'drop'] as const) {
        for (let i = 0; i < 3; i++) {
          const changeName = `${action}-heartbeat-${i}`;
          const session = await seed(changeName, 'BUILDING');
          const [heartbeatRuns, actionResponse] = await Promise.all([
            runProcesses({
              script: HEARTBEAT_FIXTURE,
              inputs: [{ agentId: worker.id, changeName, note: `mid-flight-${i}` }],
              env: { DATABASE_URL: temp.url },
            }),
            adminPost(fetchBase, cookie, `sessions/${session.id}/${action}`, {
              expected: { state: 'BUILDING', round: 1, holderId: worker.id },
              reason: 'owner action',
            }),
          ]);
          expect(actionResponse.status).toBe(200);
          const heartbeat = heartbeatRuns[0]!.output as Record<string, unknown>;
          const final = await db.changeSession.findUniqueOrThrow({ where: { id: session.id } });
          expect(final.state).toBe(action === 'release' ? 'READY_TO_BUILD' : 'DROPPED');
          const last = await latestEvent(db, session.id);
          expect(last.toState).toBe(final.state);
          if (heartbeat.ok === true) {
            expect(
              await db.sessionEvent.findFirst({
                where: { sessionId: session.id, event: 'PROGRESS_NOTE' },
              }),
            ).not.toBeNull();
          }
          expect(
            await db.sessionEvent.findFirst({
              where: {
                sessionId: session.id,
                event: action === 'release' ? 'LEASE_RELEASED' : 'DROPPED',
              },
            }),
          ).not.toBeNull();
        }
      }
    } finally {
      await db.$disconnect();
    }
  });

  it('never releases B after B acquires while A hands off and admin releases A', async () => {
    const { fetchBase } = await startServer();
    const db = createPrismaClient(temp.url);
    try {
      const { cookie } = await seedAdminCookie(db);
      const { user, client, project } = await seedBasics(db, 'race-handoff');
      const grant = await seedGrant(db, { userId: user.id, clientId: client.id });
      const worker = await seedAgent(db, { grantId: grant.id, projectId: project.id });
      const reviewerGrant = await seedGrant(db, {
        userId: user.id,
        clientId: client.id,
        role: 'REVIEWER',
      });

      for (let i = 0; i < 4; i++) {
        const changeName = `handoff-acquire-${i}`;
        const session = await seedSession(db, {
          projectId: project.id,
          changeName,
          state: 'BUILDING',
          holderId: worker.id,
          leaseExpiresAt: new Date(Date.now() + 3600_000),
        });
        const reviewer = await seedAgent(db, {
          grantId: reviewerGrant.id,
          projectId: project.id,
        });
        const [runs, actionResponse] = await Promise.all([
          runProcesses({
            script: HANDOFF_ACQUIRE_FIXTURE,
            inputs: [
              {
                workerAgentId: worker.id,
                reviewerAgentId: reviewer.id,
                handoff: {
                  changeName,
                  branch: session.branch,
                  commitSha: 'c'.repeat(40),
                  event: 'READY_FOR_REVIEW',
                  round: 1,
                  reportFile: `openspec/changes/${changeName}/report.md`,
                  summary: 'handoff summary text',
                },
              },
            ],
            env: { DATABASE_URL: temp.url },
          }),
          adminPost(fetchBase, cookie, `sessions/${session.id}/release`, {
            expected: { state: 'BUILDING', round: 1, holderId: worker.id },
            reason: 'owner release',
          }),
        ]);
        const output = runs[0]!.output as {
          acquire: { claimed: boolean };
        };
        expect([200, 409]).toContain(actionResponse.status);
        const final = await db.changeSession.findUniqueOrThrow({ where: { id: session.id } });
        expect((await latestEvent(db, session.id)).toState).toBe(final.state);
        if (output.acquire.claimed) {
          expect(final.holderId).toBe(reviewer.id);
          expect(final.state).toBe('REVIEWING');
        }
        if (actionResponse.status === 200) {
          expect(final.state).toBe('READY_TO_BUILD');
          expect(final.holderId).toBeNull();
        }
      }
    } finally {
      await db.$disconnect();
    }
  });

  it('keeps B lease when grant A is revoked while A hands off the same change to B', async () => {
    const { fetchBase } = await startServer();
    const db = createPrismaClient(temp.url);
    try {
      const { cookie } = await seedAdminCookie(db);
      const { user, client, project } = await seedBasics(db, 'race-revoke');
      const grantBBase = await seedGrant(db, {
        userId: user.id,
        clientId: client.id,
        role: 'REVIEWER',
      });

      for (let i = 0; i < 4; i++) {
        const grantA = await seedGrant(db, { userId: user.id, clientId: client.id });
        const agentA = await seedAgent(db, { grantId: grantA.id, projectId: project.id });
        const agentB = await seedAgent(db, {
          grantId: grantBBase.id,
          projectId: project.id,
        });
        const changeName = `revoke-acquire-${i}`;
        const session = await seedSession(db, {
          projectId: project.id,
          changeName,
          state: 'BUILDING',
          holderId: agentA.id,
          leaseExpiresAt: new Date(Date.now() + 3600_000),
        });
        const [runs, revokeResponse] = await Promise.all([
          runProcesses({
            script: HANDOFF_ACQUIRE_FIXTURE,
            inputs: [
              {
                workerAgentId: agentA.id,
                reviewerAgentId: agentB.id,
                handoff: {
                  changeName,
                  branch: session.branch,
                  commitSha: 'd'.repeat(40),
                  event: 'READY_FOR_REVIEW',
                  round: 1,
                  reportFile: `openspec/changes/${changeName}/report.md`,
                  summary: 'handoff summary text',
                },
              },
            ],
            env: { DATABASE_URL: temp.url },
          }),
          adminPost(fetchBase, cookie, `grants/${grantA.id}/revoke`, {}),
        ]);
        expect(revokeResponse.status).toBe(200);
        const revokeBody = await jsonObject(revokeResponse);
        const releasedSessions = revokeBody.releasedSessions as { id: string; changeName: string }[];
        const output = runs[0]!.output as {
          handoff: { ok: boolean };
          acquire: { claimed: boolean };
        };
        const final = await db.changeSession.findUniqueOrThrow({ where: { id: session.id } });
        const last = await latestEvent(db, session.id);
        expect(last.toState).toBe(final.state);
        if (output.acquire.claimed) {
          expect(final.state).toBe('REVIEWING');
          expect(final.holderId).toBe(agentB.id);
          expect(final.leaseExpiresAt).not.toBeNull();
          expect(releasedSessions.some((released) => released.id === session.id)).toBe(false);
          const events = await db.sessionEvent.findMany({
            where: { sessionId: session.id },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          });
          const acquiredIndex = events.findLastIndex(
            (event) => event.event === 'ACQUIRED' && event.agentId === agentB.id,
          );
          expect(acquiredIndex).toBeGreaterThanOrEqual(0);
          expect(
            events.slice(acquiredIndex + 1).some((event) => event.event === 'LEASE_RELEASED'),
          ).toBe(false);
        }
      }
    } finally {
      await db.$disconnect();
    }
  });

  it('leaves B lease untouched when B acquires the listed row before releaseGrantLeases releases it', async () => {
    const env = parseEnv({
      PUBLIC_BASE_URL,
      DATABASE_URL: temp.url,
      JWT_SECRET,
      OAUTH_ALLOWED_REDIRECTS: REDIRECT_URI,
    });
    const prisma = new PrismaService(env);
    await prisma.$connect();
    const db = createPrismaClient(temp.url);
    try {
      const { user, client, project } = await seedBasics(db, 'revoke-deterministic');
      const grantA = await seedGrant(db, { userId: user.id, clientId: client.id });
      const grantB = await seedGrant(db, {
        userId: user.id,
        clientId: client.id,
        role: 'REVIEWER',
      });
      const agentA = await seedAgent(db, { grantId: grantA.id, projectId: project.id });
      const agentB = await seedAgent(db, { grantId: grantB.id, projectId: project.id });
      const session = await seedSession(db, {
        projectId: project.id,
        changeName: 'revoke-listed-acquire',
        state: 'BUILDING',
        holderId: agentA.id,
        leaseExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
      });

      let injected = false;
      const wrapped = new Proxy(prisma, {
        get(target, prop, receiver) {
          if (prop === 'changeSession') {
            return new Proxy(target.changeSession, {
              get(inner, innerProp) {
                if (innerProp === 'findMany') {
                  return async (args: unknown) => {
                    const result = await inner.findMany(args as never);
                    if (
                      !injected &&
                      Array.isArray(result) &&
                      result.some((row) => (row as { id?: string }).id === session.id)
                    ) {
                      injected = true;
                      await prisma.changeSession.update({
                        where: { id: session.id },
                        data: {
                          holderId: agentB.id,
                          state: 'REVIEWING',
                          leaseExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
                          version: { increment: 1 },
                        },
                      });
                    }
                    return result;
                  };
                }
                const value = Reflect.get(inner, innerProp, inner);
                return typeof value === 'function' ? value.bind(inner) : value;
              },
            });
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });

      const result = await releaseGrantLeases(wrapped as unknown as PrismaClient, grantA.id);
      expect(injected).toBe(true);
      expect(result).toEqual([]);
      const final = await db.changeSession.findUniqueOrThrow({ where: { id: session.id } });
      expect(final).toMatchObject({ state: 'REVIEWING', holderId: agentB.id });
      expect(final.leaseExpiresAt).not.toBeNull();
      expect(
        await db.sessionEvent.count({
          where: { sessionId: session.id, event: 'LEASE_RELEASED' },
        }),
      ).toBe(0);
    } finally {
      await prisma.$disconnect();
      await db.$disconnect();
    }
  });
});
