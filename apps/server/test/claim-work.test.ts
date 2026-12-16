import 'reflect-metadata';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { decodeJwt } from 'jose';
import argon2 from 'argon2';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { runCli } from '../src/cli.js';
import { parseEnv } from '../src/config/env.js';
import { createPrismaClient } from '../src/prisma/client.js';
import {
  createTempDatabase,
  runProcesses,
  type TempDatabase,
} from './helpers/multi-process.js';

const REDIRECT_URI = 'https://antigravity.google/oauth-callback';
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const PASSWORD = 'correct-horse-battery-staple';
const JWT_SECRET = '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0';
const ACQUIRE_FIXTURE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/acquire.ts',
);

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

function reservePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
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

async function startServer(): Promise<string> {
  const port = await reservePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const app = await createApp(parseEnv({
    PUBLIC_BASE_URL: baseUrl,
    DATABASE_URL: temp.url,
    JWT_SECRET,
    OAUTH_ALLOWED_REDIRECTS: REDIRECT_URI,
    PROJECT_POLICY: 'AUTO_REGISTER',
  }));
  await app.listen(port, '127.0.0.1');
  activeApp = app;
  return baseUrl;
}

async function seedUser(): Promise<void> {
  const db = createPrismaClient(temp.url);
  try {
    const passwordHash = await argon2.hash(PASSWORD, { type: argon2.argon2id });
    await db.user.create({ data: { username: 'admin', passwordHash } });
  } finally {
    await db.$disconnect();
  }
}

function stringField(body: Record<string, unknown>, name: string): string {
  const value = body[name];
  if (typeof value !== 'string') throw new Error(`Expected string field ${name}`);
  return value;
}

async function jsonObject(response: Response): Promise<Record<string, unknown>> {
  const value: unknown = await response.json();
  if (typeof value !== 'object' || value === null) throw new Error('Expected a JSON object');
  return value as Record<string, unknown>;
}

async function createAuthorizationCode(
  baseUrl: string,
  role: 'worker' | 'reviewer',
): Promise<{ code: string; clientId: string }> {
  const registerResponse = await fetch(`${baseUrl}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Test client', redirect_uris: [REDIRECT_URI] }),
  });
  expect(registerResponse.status).toBe(201);
  const clientId = stringField(await jsonObject(registerResponse), 'client_id');

  const challenge = createHash('sha256').update(VERIFIER).digest('base64url');
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'state-123',
    resource: `${baseUrl}/${role}/mcp`,
  });
  const authorizeResponse = await fetch(`${baseUrl}/oauth/authorize?${params.toString()}`, {
    redirect: 'manual',
  });
  expect(authorizeResponse.status).toBe(302);
  const location = new URL(authorizeResponse.headers.get('location')!, baseUrl);
  const reqId = location.searchParams.get('req_id');
  if (!reqId) throw new Error('Missing req_id');

  const loginResponse = await fetch(`${baseUrl}/oauth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ reqId, username: 'admin', password: PASSWORD }),
  });
  expect(loginResponse.status).toBe(200);
  const cookie = loginResponse.headers.get('set-cookie')!.split(';')[0]!;

  const consentResponse = await fetch(`${baseUrl}/oauth/consent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ reqId, allow: true }),
  });
  expect(consentResponse.status).toBe(200);
  const redirectUrl = new URL(stringField(await jsonObject(consentResponse), 'redirectUrl'));
  const code = redirectUrl.searchParams.get('code');
  if (!code) throw new Error('Missing authorization code');
  return { code, clientId };
}

async function obtainToken(
  baseUrl: string,
  role: 'worker' | 'reviewer',
): Promise<{ accessToken: string; grantId: string }> {
  const created = await createAuthorizationCode(baseUrl, role);
  const response = await fetch(`${baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: created.code,
      client_id: created.clientId,
      redirect_uri: REDIRECT_URI,
      code_verifier: VERIFIER,
    }),
  });
  expect(response.status).toBe(200);
  const body = await jsonObject(response);
  const accessToken = stringField(body, 'access_token');
  const payload = decodeJwt(accessToken);
  if (typeof payload.grant_id !== 'string') throw new Error('Missing grant_id claim');
  return { accessToken, grantId: payload.grant_id };
}

async function connectWithToken(endpoint: string, token: string) {
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: 'opendolphin-test', version: '1.0.0' });
  await client.connect(transport);
  return { client, transport };
}

function parseToolPayload(result: CallToolResult): Record<string, unknown> {
  const first = result.content[0];
  if (!first || first.type !== 'text') throw new Error('Expected a text tool result');
  const value: unknown = JSON.parse(first.text);
  if (typeof value !== 'object' || value === null) throw new Error('Expected a JSON object');
  return value as Record<string, unknown>;
}

const REGISTRATION = {
  repoUrl: 'https://github.com/Org/Demo.git',
  hostname: 'machine-1',
  workspace: '/checkouts/demo',
  baseBranch: 'production',
  mergeBranch: 'develop',
};

function sha(seed: number): string {
  return seed.toString(16).padStart(40, '0');
}

function gitState(changeName: string, event: string, round = 1, commitSeed = 1) {
  return {
    changeName,
    branch: `change/0001-${changeName}`,
    commitSha: sha(commitSeed),
    event,
    round,
    reportFile: `openspec/changes/${changeName}/report.md`,
  };
}

async function register(
  client: Client,
  argumentsOverride: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const result = await client.callTool({
    name: 'dolphin_register',
    arguments: { ...REGISTRATION, ...argumentsOverride },
  });
  expect(result.isError).not.toBe(true);
  return parseToolPayload(result);
}

async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<{ result: CallToolResult; payload: Record<string, unknown> }> {
  const result = await client.callTool({ name, arguments: args });
  return { result, payload: parseToolPayload(result) };
}

describe('dolphin_acquire', () => {
  it('lets 8 Reviewer processes acquire 3 changes in 3 distinct winners', async () => {
    const db = createPrismaClient(temp.url);
    let agents: { id: string }[];
    try {
      const user = await db.user.create({
        data: { username: 'race', passwordHash: 'not-used' },
      });
      const client = await db.oAuthClient.create({
        data: { name: 'race', redirectUris: [] },
      });
      const grant = await db.oAuthGrant.create({
        data: {
          userId: user.id,
          clientId: client.id,
          role: 'REVIEWER',
          resource: 'http://127.0.0.1:3000/reviewer/mcp',
        },
      });
      const project = await db.project.create({
        data: {
          slug: 'race',
          name: 'Race',
          normalizedRepo: 'github.com/org/race',
          baseBranch: 'main',
          mergeBranch: 'develop',
        },
      });
      await db.changeSession.createMany({
        data: ['alpha', 'bravo', 'charlie'].map((changeName, index) => ({
          projectId: project.id,
          changeName,
          branch: `change/0001-${changeName}`,
          state: 'READY_FOR_REVIEW',
          round: 1,
          expectedSha: sha(index + 1),
          reportFile: null,
          readyAt: new Date(Date.UTC(2026, 0, index + 1)),
        })),
      });
      agents = [];
      for (let i = 0; i < 8; i++) {
        agents.push(
          await db.agentInstance.create({
            data: {
              grantId: grant.id,
              projectId: project.id,
              hostname: 'machine-1',
              workspace: `/checkouts/race-${i}`,
            },
          }),
        );
      }
    } finally {
      await db.$disconnect();
    }

    const results = await runProcesses<
      { agentId: string; role: 'REVIEWER' },
      { pid: number; claimed: boolean; changeName: string | null; state: string | null }
    >({
      script: ACQUIRE_FIXTURE,
      inputs: agents.map((agent) => ({ agentId: agent.id, role: 'REVIEWER' })),
      env: { DATABASE_URL: temp.url },
    });

    expect(new Set(results.map((r) => r.output.pid)).size).toBe(8);
    const winners = results.filter((r) => r.output.claimed);
    expect(winners).toHaveLength(3);
    expect(new Set(winners.map((r) => r.output.changeName)).size).toBe(3);
    expect(new Set(winners.map((r) => r.output.pid)).size).toBe(3);

    const check = createPrismaClient(temp.url);
    try {
      const sessions = await check.changeSession.findMany();
      expect(sessions.every((s) => s.state === 'REVIEWING')).toBe(true);
      expect(new Set(sessions.map((s) => s.holderId)).size).toBe(3);
      for (const winner of winners) {
        const session = sessions.find((s) => s.changeName === winner.output.changeName);
        expect(session?.holderId).toBe(winner.input.agentId);
      }
      expect(await check.sessionEvent.count({ where: { event: 'ACQUIRED' } })).toBe(3);
    } finally {
      await check.$disconnect();
    }
  });

  it('takes the oldest readyAt in Pool, follows Pinned, and rejects Worker without changeName', async () => {
    const baseUrl = await startServer();
    await seedUser();
    const worker = await obtainToken(baseUrl, 'worker');
    const reviewer = await obtainToken(baseUrl, 'reviewer');
    const workerConn = await connectWithToken(`${baseUrl}/worker/mcp`, worker.accessToken);
    const reviewerConn = await connectWithToken(`${baseUrl}/reviewer/mcp`, reviewer.accessToken);
    try {
      const first = await register(workerConn.client, {
        workspace: '/checkouts/worker',
        gitState: gitState('old-change', 'READY_FOR_REVIEW', 1, 1),
      });
      const workerAgentId = stringField(first, 'agentId');
      await register(workerConn.client, {
        workspace: '/checkouts/worker',
        gitState: gitState('new-change', 'READY_FOR_REVIEW', 1, 2),
      });
      const reviewerAgent = await register(reviewerConn.client, {
        workspace: '/checkouts/reviewer',
      });
      const reviewerId = stringField(reviewerAgent, 'agentId');
      const reviewer2 = await register(reviewerConn.client, {
        workspace: '/checkouts/reviewer-2',
      });
      const reviewer2Id = stringField(reviewer2, 'agentId');

      const db = createPrismaClient(temp.url);
      try {
        await db.changeSession.update({
          where: {
            projectId_changeName: {
              projectId: stringField(first, 'projectId'),
              changeName: 'old-change',
            },
          },
          data: { readyAt: new Date('2026-01-01T00:00:00.000Z') },
        });
        await db.changeSession.update({
          where: {
            projectId_changeName: {
              projectId: stringField(first, 'projectId'),
              changeName: 'new-change',
            },
          },
          data: { readyAt: new Date('2026-01-02T00:00:00.000Z') },
        });
      } finally {
        await db.$disconnect();
      }

      const pool = await callTool(reviewerConn.client, 'dolphin_acquire', {
        agentId: reviewerId,
      });
      expect(pool.result.isError).not.toBe(true);
      expect(pool.payload).toMatchObject({ claimed: true, changeName: 'old-change' });

      const pinned = await callTool(reviewerConn.client, 'dolphin_acquire', {
        agentId: reviewer2Id,
        changeName: 'new-change',
      });
      expect(pinned.result.isError).not.toBe(true);
      expect(pinned.payload).toMatchObject({ claimed: true, changeName: 'new-change' });

      const missing = await callTool(workerConn.client, 'dolphin_acquire', {
        agentId: workerAgentId,
      });
      expect(missing.result.isError).toBe(true);
      expect(missing.payload.code).toBe('INVALID_ARGUMENT');
    } finally {
      await workerConn.client.close();
      await workerConn.transport.close();
      await reviewerConn.client.close();
      await reviewerConn.transport.close();
    }
  });

  it('pins the named change even while an older ready change exists, and rejects a change in another state', async () => {
    const baseUrl = await startServer();
    await seedUser();
    const worker = await obtainToken(baseUrl, 'worker');
    const reviewer = await obtainToken(baseUrl, 'reviewer');
    const workerConn = await connectWithToken(`${baseUrl}/worker/mcp`, worker.accessToken);
    const reviewerConn = await connectWithToken(`${baseUrl}/reviewer/mcp`, reviewer.accessToken);
    try {
      const oldReg = await register(reviewerConn.client, {
        workspace: '/checkouts/pinned',
        gitState: gitState('old-ready', 'READY_FOR_REVIEW', 1, 1),
      });
      const reviewerId = stringField(oldReg, 'agentId');
      const projectId = stringField(oldReg, 'projectId');
      await register(reviewerConn.client, {
        workspace: '/checkouts/pinned',
        gitState: gitState('new-ready', 'READY_FOR_REVIEW', 1, 2),
      });
      const workerReg = await register(workerConn.client, {
        workspace: '/checkouts/worker',
        gitState: gitState('building-change', 'SPEC_APPROVED', 1, 3),
      });
      expect(stringField(workerReg, 'projectId')).toBe(projectId);

      const db = createPrismaClient(temp.url);
      try {
        await db.changeSession.update({
          where: { projectId_changeName: { projectId, changeName: 'old-ready' } },
          data: { readyAt: new Date('2026-01-01T00:00:00.000Z') },
        });
        await db.changeSession.update({
          where: { projectId_changeName: { projectId, changeName: 'new-ready' } },
          data: { readyAt: new Date('2026-01-02T00:00:00.000Z') },
        });
      } finally {
        await db.$disconnect();
      }

      const pinned = await callTool(reviewerConn.client, 'dolphin_acquire', {
        agentId: reviewerId,
        changeName: 'new-ready',
      });
      expect(pinned.result.isError).not.toBe(true);
      expect(pinned.payload).toMatchObject({
        claimed: true,
        changeName: 'new-ready',
        state: 'REVIEWING',
      });

      const otherState = await callTool(reviewerConn.client, 'dolphin_acquire', {
        agentId: reviewerId,
        changeName: 'building-change',
      });
      expect(otherState.result.isError).not.toBe(true);
      expect(otherState.payload).toMatchObject({
        claimed: false,
        changeName: 'building-change',
        state: 'READY_TO_BUILD',
      });

      const dbCheck = createPrismaClient(temp.url);
      try {
        const oldSession = await dbCheck.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId, changeName: 'old-ready' } },
        });
        expect(oldSession.state).toBe('READY_FOR_REVIEW');
        expect(oldSession.holderId).toBeNull();
        const newSession = await dbCheck.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId, changeName: 'new-ready' } },
        });
        expect(newSession.state).toBe('REVIEWING');
        expect(newSession.holderId).toBe(reviewerId);
        const buildingSession = await dbCheck.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId, changeName: 'building-change' } },
        });
        expect(buildingSession.state).toBe('READY_TO_BUILD');
        expect(buildingSession.holderId).toBeNull();
      } finally {
        await dbCheck.$disconnect();
      }
    } finally {
      await workerConn.client.close();
      await workerConn.transport.close();
      await reviewerConn.client.close();
      await reviewerConn.transport.close();
    }
  });

  it('returns the same change to its holder and blocks another window on the same grant until expiry', async () => {
    const baseUrl = await startServer();
    await seedUser();
    const reviewer = await obtainToken(baseUrl, 'reviewer');
    const conn = await connectWithToken(`${baseUrl}/reviewer/mcp`, reviewer.accessToken);
    try {
      const regA = await register(conn.client, {
        workspace: '/checkouts/a',
        gitState: gitState('held-change', 'READY_FOR_REVIEW', 1, 1),
      });
      const agentA = stringField(regA, 'agentId');
      const projectId = stringField(regA, 'projectId');
      await register(conn.client, {
        workspace: '/checkouts/a',
        gitState: gitState('waiting-change', 'READY_FOR_REVIEW', 1, 2),
      });
      const regB = await register(conn.client, {
        workspace: '/checkouts/b',
      });
      const agentB = stringField(regB, 'agentId');

      const db = createPrismaClient(temp.url);
      try {
        await db.changeSession.update({
          where: { projectId_changeName: { projectId, changeName: 'held-change' } },
          data: { readyAt: new Date('2026-01-01T00:00:00.000Z') },
        });
        await db.changeSession.update({
          where: { projectId_changeName: { projectId, changeName: 'waiting-change' } },
          data: { readyAt: new Date('2026-01-02T00:00:00.000Z') },
        });
      } finally {
        await db.$disconnect();
      }

      const first = await callTool(conn.client, 'dolphin_acquire', { agentId: agentA });
      expect(first.payload).toMatchObject({ claimed: true, changeName: 'held-change' });

      const dbEarlier = createPrismaClient(temp.url);
      try {
        await dbEarlier.changeSession.update({
          where: { projectId_changeName: { projectId, changeName: 'waiting-change' } },
          data: { readyAt: new Date('2020-01-01T00:00:00.000Z') },
        });
      } finally {
        await dbEarlier.$disconnect();
      }

      const again = await callTool(conn.client, 'dolphin_acquire', { agentId: agentA });
      expect(again.payload).toMatchObject({ claimed: true, changeName: 'held-change' });

      const blocked = await callTool(conn.client, 'dolphin_acquire', {
        agentId: agentB,
        changeName: 'held-change',
      });
      expect(blocked.result.isError).not.toBe(true);
      expect(blocked.payload).toMatchObject({
        claimed: false,
        changeName: 'held-change',
        state: 'REVIEWING',
      });

      const dbExpire = createPrismaClient(temp.url);
      try {
        await dbExpire.changeSession.update({
          where: { projectId_changeName: { projectId, changeName: 'held-change' } },
          data: { leaseExpiresAt: new Date(Date.now() - 1000) },
        });
      } finally {
        await dbExpire.$disconnect();
      }

      const afterExpiry = await callTool(conn.client, 'dolphin_acquire', {
        agentId: agentB,
        changeName: 'held-change',
      });
      expect(afterExpiry.payload).toMatchObject({ claimed: true, changeName: 'held-change' });

      const dbCheck = createPrismaClient(temp.url);
      try {
        const session = await dbCheck.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId, changeName: 'held-change' } },
        });
        expect(session.holderId).toBe(agentB);
      } finally {
        await dbCheck.$disconnect();
      }
    } finally {
      await conn.client.close();
      await conn.transport.close();
    }
  });

  it('returns the same change to its Worker holder and blocks another window on the same grant until expiry', async () => {
    const baseUrl = await startServer();
    await seedUser();
    const worker = await obtainToken(baseUrl, 'worker');
    const conn = await connectWithToken(`${baseUrl}/worker/mcp`, worker.accessToken);
    try {
      const regA = await register(conn.client, {
        workspace: '/checkouts/a',
        gitState: gitState('worker-held', 'SPEC_APPROVED', 1, 1),
      });
      const agentA = stringField(regA, 'agentId');
      const projectId = stringField(regA, 'projectId');
      const regB = await register(conn.client, {
        workspace: '/checkouts/b',
      });
      const agentB = stringField(regB, 'agentId');
      expect(stringField(regB, 'projectId')).toBe(projectId);

      const first = await callTool(conn.client, 'dolphin_acquire', {
        agentId: agentA,
        changeName: 'worker-held',
      });
      expect(first.result.isError).not.toBe(true);
      expect(first.payload).toMatchObject({
        claimed: true,
        changeName: 'worker-held',
        state: 'BUILDING',
      });

      const blocked = await callTool(conn.client, 'dolphin_acquire', {
        agentId: agentB,
        changeName: 'worker-held',
      });
      expect(blocked.result.isError).not.toBe(true);
      expect(blocked.payload).toMatchObject({
        claimed: false,
        changeName: 'worker-held',
        state: 'BUILDING',
      });

      const dbHeld = createPrismaClient(temp.url);
      try {
        const session = await dbHeld.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId, changeName: 'worker-held' } },
        });
        expect(session.holderId).toBe(agentA);
      } finally {
        await dbHeld.$disconnect();
      }

      const again = await callTool(conn.client, 'dolphin_acquire', {
        agentId: agentA,
        changeName: 'worker-held',
      });
      expect(again.result.isError).not.toBe(true);
      expect(again.payload).toMatchObject({
        claimed: true,
        changeName: 'worker-held',
        state: 'BUILDING',
      });

      const dbAgain = createPrismaClient(temp.url);
      try {
        const session = await dbAgain.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId, changeName: 'worker-held' } },
        });
        expect(session.holderId).toBe(agentA);
      } finally {
        await dbAgain.$disconnect();
      }

      const dbExpire = createPrismaClient(temp.url);
      try {
        await dbExpire.changeSession.update({
          where: { projectId_changeName: { projectId, changeName: 'worker-held' } },
          data: { leaseExpiresAt: new Date(Date.now() - 1000) },
        });
      } finally {
        await dbExpire.$disconnect();
      }

      const afterExpiry = await callTool(conn.client, 'dolphin_acquire', {
        agentId: agentB,
        changeName: 'worker-held',
      });
      expect(afterExpiry.result.isError).not.toBe(true);
      expect(afterExpiry.payload).toMatchObject({
        claimed: true,
        changeName: 'worker-held',
        state: 'BUILDING',
      });

      const dbCheck = createPrismaClient(temp.url);
      try {
        const session = await dbCheck.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId, changeName: 'worker-held' } },
        });
        expect(session.holderId).toBe(agentB);
      } finally {
        await dbCheck.$disconnect();
      }
    } finally {
      await conn.client.close();
      await conn.transport.close();
    }
  });

  it('treats a holding state with no holder as an expired lease for Worker and Reviewer', async () => {
    const baseUrl = await startServer();
    await seedUser();
    const worker = await obtainToken(baseUrl, 'worker');
    const reviewer = await obtainToken(baseUrl, 'reviewer');
    const workerConn = await connectWithToken(`${baseUrl}/worker/mcp`, worker.accessToken);
    const reviewerConn = await connectWithToken(`${baseUrl}/reviewer/mcp`, reviewer.accessToken);
    try {
      const workerReg = await register(workerConn.client, {
        workspace: '/checkouts/worker',
        gitState: gitState('orphan-build', 'SPEC_APPROVED', 1, 1),
      });
      const workerId = stringField(workerReg, 'agentId');
      const projectId = stringField(workerReg, 'projectId');
      const reviewerReg = await register(reviewerConn.client, {
        workspace: '/checkouts/reviewer',
        gitState: gitState('orphan-review', 'READY_FOR_REVIEW', 1, 2),
      });
      const reviewerId = stringField(reviewerReg, 'agentId');

      const db = createPrismaClient(temp.url);
      try {
        await db.changeSession.update({
          where: { projectId_changeName: { projectId, changeName: 'orphan-build' } },
          data: {
            state: 'BUILDING',
            holderId: null,
            leaseExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
          },
        });
        await db.changeSession.update({
          where: { projectId_changeName: { projectId, changeName: 'orphan-review' } },
          data: {
            state: 'REVIEWING',
            holderId: null,
            leaseExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
          },
        });
      } finally {
        await db.$disconnect();
      }

      const workerClaim = await callTool(workerConn.client, 'dolphin_acquire', {
        agentId: workerId,
        changeName: 'orphan-build',
      });
      expect(workerClaim.payload).toMatchObject({ claimed: true, state: 'BUILDING' });

      const reviewerClaim = await callTool(reviewerConn.client, 'dolphin_acquire', {
        agentId: reviewerId,
        changeName: 'orphan-review',
      });
      expect(reviewerClaim.payload).toMatchObject({ claimed: true, state: 'REVIEWING' });
    } finally {
      await workerConn.client.close();
      await workerConn.transport.close();
      await reviewerConn.client.close();
      await reviewerConn.transport.close();
    }
  });
});

describe('lease renewal and dolphin_heartbeat', () => {
  it('renews the lease on every tool call by the holder and reports LEASE_LOST otherwise', async () => {
    const baseUrl = await startServer();
    await seedUser();
    const worker = await obtainToken(baseUrl, 'worker');
    const conn = await connectWithToken(`${baseUrl}/worker/mcp`, worker.accessToken);
    try {
      const reg = await register(conn.client, {
        workspace: '/checkouts/worker',
        gitState: gitState('renew-change', 'SPEC_APPROVED', 1, 1),
      });
      const agentId = stringField(reg, 'agentId');
      const projectId = stringField(reg, 'projectId');
      const other = await register(conn.client, { workspace: '/checkouts/other' });
      const otherId = stringField(other, 'agentId');

      const acquired = await callTool(conn.client, 'dolphin_acquire', {
        agentId,
        changeName: 'renew-change',
      });
      expect(acquired.payload).toMatchObject({ claimed: true, state: 'BUILDING' });
      expect(stringField(acquired.payload, 'leaseExpiresAt')).toBeTruthy();

      const nearExpiry = new Date(Date.now() + 60_000);
      const db = createPrismaClient(temp.url);
      try {
        await db.changeSession.update({
          where: { projectId_changeName: { projectId, changeName: 'renew-change' } },
          data: { leaseExpiresAt: nearExpiry },
        });
      } finally {
        await db.$disconnect();
      }

      const status = await callTool(conn.client, 'dolphin_status', {
        agentId,
        changeName: 'renew-change',
      });
      expect(status.result.isError).not.toBe(true);

      const dbRenewed = createPrismaClient(temp.url);
      let renewedByStatus: Date;
      try {
        const session = await dbRenewed.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId, changeName: 'renew-change' } },
        });
        expect(session.leaseExpiresAt!.getTime()).toBeGreaterThan(nearExpiry.getTime());
        renewedByStatus = session.leaseExpiresAt!;
      } finally {
        await dbRenewed.$disconnect();
      }

      const heartbeat = await callTool(conn.client, 'dolphin_heartbeat', {
        agentId,
        changeName: 'renew-change',
        note: 'T02 done',
      });
      expect(heartbeat.result.isError).not.toBe(true);
      const lease = new Date(stringField(heartbeat.payload, 'leaseExpiresAt'));
      expect(lease.getTime()).toBeGreaterThanOrEqual(renewedByStatus.getTime());

      const foreign = await callTool(conn.client, 'dolphin_heartbeat', {
        agentId: otherId,
        changeName: 'renew-change',
      });
      expect(foreign.result.isError).toBe(true);
      expect(foreign.payload.code).toBe('LEASE_LOST');

      const dbExpire = createPrismaClient(temp.url);
      try {
        await dbExpire.changeSession.update({
          where: { projectId_changeName: { projectId, changeName: 'renew-change' } },
          data: { leaseExpiresAt: new Date(Date.now() - 1000) },
        });
      } finally {
        await dbExpire.$disconnect();
      }
      const expired = await callTool(conn.client, 'dolphin_heartbeat', {
        agentId,
        changeName: 'renew-change',
      });
      expect(expired.result.isError).toBe(true);
      expect(expired.payload.code).toBe('LEASE_LOST');
    } finally {
      await conn.client.close();
      await conn.transport.close();
    }
  });
});

describe('releasing a change', () => {
  it('restores the previous state through dolphin_control RELEASE and session:release', async () => {
    const baseUrl = await startServer();
    await seedUser();
    const worker = await obtainToken(baseUrl, 'worker');
    const reviewer = await obtainToken(baseUrl, 'reviewer');
    const workerConn = await connectWithToken(`${baseUrl}/worker/mcp`, worker.accessToken);
    const reviewerConn = await connectWithToken(`${baseUrl}/reviewer/mcp`, reviewer.accessToken);
    try {
      const workerReg = await register(workerConn.client, {
        workspace: '/checkouts/worker',
        gitState: gitState('build-change', 'SPEC_APPROVED', 1, 1),
      });
      const workerId = stringField(workerReg, 'agentId');
      const projectId = stringField(workerReg, 'projectId');
      const projectSlug = stringField(workerReg, 'projectSlug');
      await register(workerConn.client, {
        workspace: '/checkouts/worker',
        gitState: gitState('fix-cr', 'CHANGES_REQUESTED', 1, 2),
      });
      await register(workerConn.client, {
        workspace: '/checkouts/worker',
        gitState: gitState('fix-of', 'OWNER_FEEDBACK', 1, 3),
      });

      const cases: { changeName: string; expecting: string; origin: string }[] = [
        { changeName: 'build-change', expecting: 'BUILDING', origin: 'READY_TO_BUILD' },
        { changeName: 'fix-cr', expecting: 'FIXING', origin: 'CHANGES_REQUESTED' },
        { changeName: 'fix-of', expecting: 'FIXING', origin: 'OWNER_FEEDBACK' },
      ];
      for (const item of cases) {
        const acquired = await callTool(workerConn.client, 'dolphin_acquire', {
          agentId: workerId,
          changeName: item.changeName,
        });
        expect(acquired.payload).toMatchObject({ claimed: true, state: item.expecting });

        if (item.changeName === 'fix-of') {
          const stdout: string[] = [];
          const code = await runCli(['session:release', projectSlug, item.changeName], {
            env: { DATABASE_URL: temp.url },
            stdin: Readable.from([]),
            stdout: { write: (text: string) => stdout.push(text) },
            stderr: { write: () => undefined },
          });
          expect(code).toBe(0);
        } else {
          const released = await callTool(workerConn.client, 'dolphin_control', {
            agentId: workerId,
            changeName: item.changeName,
            action: 'RELEASE',
            reason: 'handing back',
          });
          expect(released.result.isError).not.toBe(true);
          expect(released.payload.state).toBe(item.origin);
        }

        const db = createPrismaClient(temp.url);
        try {
          const session = await db.changeSession.findUniqueOrThrow({
            where: { projectId_changeName: { projectId, changeName: item.changeName } },
          });
          expect(session.state).toBe(item.origin);
          expect(session.holderId).toBeNull();
          expect(session.leaseExpiresAt).toBeNull();
          const acquiredEvent = await db.sessionEvent.findFirstOrThrow({
            where: { sessionId: session.id, event: 'ACQUIRED' },
          });
          expect(acquiredEvent.fromState).toBe(item.origin);
          expect(acquiredEvent.toState).toBe(item.expecting);
          const releasedEvent = await db.sessionEvent.findFirstOrThrow({
            where: { sessionId: session.id, event: 'LEASE_RELEASED' },
          });
          expect(releasedEvent.fromState).toBe(item.expecting);
          expect(releasedEvent.toState).toBe(item.origin);
        } finally {
          await db.$disconnect();
        }
      }

      const reviewerReg = await register(reviewerConn.client, {
        workspace: '/checkouts/reviewer',
        gitState: gitState('review-change', 'READY_FOR_REVIEW', 1, 4),
      });
      const reviewerId = stringField(reviewerReg, 'agentId');
      const reviewerProjectId = stringField(reviewerReg, 'projectId');
      const acquiredReview = await callTool(reviewerConn.client, 'dolphin_acquire', {
        agentId: reviewerId,
        changeName: 'review-change',
      });
      expect(acquiredReview.payload).toMatchObject({ claimed: true, state: 'REVIEWING' });

      const stdout: string[] = [];
      const code = await runCli(['session:release', projectSlug, 'review-change'], {
        env: { DATABASE_URL: temp.url },
        stdin: Readable.from([]),
        stdout: { write: (text: string) => stdout.push(text) },
        stderr: { write: () => undefined },
      });
      expect(code).toBe(0);
      const db = createPrismaClient(temp.url);
      try {
        const session = await db.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId: reviewerProjectId, changeName: 'review-change' } },
        });
        expect(session.state).toBe('READY_FOR_REVIEW');
        expect(session.holderId).toBeNull();
        expect(session.leaseExpiresAt).toBeNull();
      } finally {
        await db.$disconnect();
      }
    } finally {
      await workerConn.client.close();
      await workerConn.transport.close();
      await reviewerConn.client.close();
      await reviewerConn.transport.close();
    }
  });
});
