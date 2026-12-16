import 'reflect-metadata';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import path from 'node:path';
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
import { parseEnv } from '../src/config/env.js';
import { handoffChange, nextTurnFor } from '../src/coordinator/handoff.js';
import { isHoldingState } from '../src/coordinator/session-claims.js';
import type {
  AgentRole,
  ChangeState,
} from '../src/generated/prisma/client.js';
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
const HANDOFF_FIXTURE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/handoff.ts',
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

function handoffArgs(
  agentId: string,
  changeName: string,
  event: string,
  round: number,
  commitSeed: number,
  summary = 'handoff summary text',
): Record<string, unknown> {
  return {
    agentId,
    changeName,
    branch: `change/0001-${changeName}`,
    commitSha: sha(commitSeed),
    event,
    round,
    reportFile: `openspec/changes/${changeName}/report.md`,
    summary,
  };
}

const ALL_STATES: ChangeState[] = [
  'READY_TO_BUILD',
  'BUILDING',
  'READY_FOR_REVIEW',
  'REVIEWING',
  'CHANGES_REQUESTED',
  'OWNER_FEEDBACK',
  'FIXING',
  'APPROVED',
  'IN_UAT',
  'RELEASE_PR',
  'BLOCKED',
  'DONE',
  'DROPPED',
];

const ALL_EVENTS = [
  'SPEC_APPROVED',
  'READY_FOR_REVIEW',
  'CHANGES_REQUESTED',
  'APPROVED',
  'MERGED_FOR_UAT',
  'OWNER_FEEDBACK',
  'RELEASE_PR',
  'DONE',
] as const;

const ALL_ROLES: AgentRole[] = ['WORKER', 'REVIEWER'];

interface ExpectedTransition {
  state: ChangeState;
  nextTurn: 'WORKER' | 'REVIEWER' | 'OWNER' | 'NONE';
}

/** Independent copy of the transition table in spec 01 section 4 (plus resubmission rule). */
function expectedTransition(
  state: ChangeState,
  event: (typeof ALL_EVENTS)[number],
  role: AgentRole,
): ExpectedTransition | null {
  if (role === 'WORKER') {
    if (event !== 'READY_FOR_REVIEW') return null;
    if (state === 'BUILDING' || state === 'FIXING' || state === 'READY_FOR_REVIEW') {
      return { state: 'READY_FOR_REVIEW', nextTurn: 'REVIEWER' };
    }
    return null;
  }
  switch (event) {
    case 'CHANGES_REQUESTED':
      if (state === 'REVIEWING' || state === 'CHANGES_REQUESTED') {
        return { state: 'CHANGES_REQUESTED', nextTurn: 'WORKER' };
      }
      return null;
    case 'APPROVED':
      return state === 'REVIEWING' ? { state: 'APPROVED', nextTurn: 'OWNER' } : null;
    case 'MERGED_FOR_UAT':
      return state === 'APPROVED' ? { state: 'IN_UAT', nextTurn: 'OWNER' } : null;
    case 'OWNER_FEEDBACK':
      if (state === 'APPROVED' || state === 'IN_UAT' || state === 'RELEASE_PR') {
        return { state: 'OWNER_FEEDBACK', nextTurn: 'WORKER' };
      }
      if (state === 'OWNER_FEEDBACK') {
        return { state: 'OWNER_FEEDBACK', nextTurn: 'WORKER' };
      }
      return null;
    case 'RELEASE_PR':
      return state === 'IN_UAT' ? { state: 'RELEASE_PR', nextTurn: 'OWNER' } : null;
    case 'DONE':
      return state === 'RELEASE_PR' ? { state: 'DONE', nextTurn: 'NONE' } : null;
    default:
      return null;
  }
}

describe('handoff transition table', () => {
  it('covers every (state, event, role) pair and reports currentState outside the table', async () => {
    const db = createPrismaClient(temp.url);
    try {
      const user = await db.user.create({
        data: { username: 'table', passwordHash: 'not-used' },
      });
      const client = await db.oAuthClient.create({
        data: { name: 'table', redirectUris: [] },
      });
      const workerGrant = await db.oAuthGrant.create({
        data: {
          userId: user.id,
          clientId: client.id,
          role: 'WORKER',
          resource: 'http://127.0.0.1:3000/worker/mcp',
        },
      });
      const reviewerGrant = await db.oAuthGrant.create({
        data: {
          userId: user.id,
          clientId: client.id,
          role: 'REVIEWER',
          resource: 'http://127.0.0.1:3000/reviewer/mcp',
        },
      });
      const project = await db.project.create({
        data: {
          slug: 'table',
          name: 'Table',
          normalizedRepo: 'github.com/org/table',
          baseBranch: 'main',
          mergeBranch: 'develop',
        },
      });
      const worker = await db.agentInstance.create({
        data: {
          grantId: workerGrant.id,
          projectId: project.id,
          hostname: 'host',
          workspace: '/checkouts/worker',
        },
      });
      const reviewer = await db.agentInstance.create({
        data: {
          grantId: reviewerGrant.id,
          projectId: project.id,
          hostname: 'host',
          workspace: '/checkouts/reviewer',
        },
      });

      const cases: {
        state: ChangeState;
        event: (typeof ALL_EVENTS)[number];
        role: AgentRole;
        changeName: string;
        commitSha: string;
      }[] = [];
      let index = 0;
      for (const state of ALL_STATES) {
        for (const event of ALL_EVENTS) {
          for (const role of ALL_ROLES) {
            index++;
            cases.push({
              state,
              event,
              role,
              changeName: `case-${index}`,
              commitSha: sha(index + 1000),
            });
          }
        }
      }

      const future = new Date(Date.now() + 60 * 60 * 1000);
      const readyAt = new Date('2025-01-01T00:00:00.000Z');
      await db.changeSession.createMany({
        data: cases.map((item) => ({
          projectId: project.id,
          changeName: item.changeName,
          branch: `change/0001-${item.changeName}`,
          state: item.state,
          round: 1,
          expectedSha: sha(1),
          reportFile: 'old.md',
          summary: 'old summary',
          readyAt,
          holderId: isHoldingState(item.state)
            ? (item.role === 'WORKER' ? worker.id : reviewer.id)
            : null,
          leaseExpiresAt: isHoldingState(item.state) ? future : null,
        })),
      });

      for (const item of cases) {
        const agent = item.role === 'WORKER' ? worker : reviewer;
        const outcome = await handoffChange(db, agent, item.role, {
          changeName: item.changeName,
          branch: `change/0001-${item.changeName}`,
          commitSha: item.commitSha,
          event: item.event,
          round: 1,
          reportFile: `openspec/changes/${item.changeName}/report.md`,
          summary: 'new summary',
        });
        const expected = expectedTransition(item.state, item.event, item.role);
        if (expected === null) {
          expect(outcome, `${item.state}/${item.event}/${item.role}`).toMatchObject({
            ok: false,
            code: 'INVALID_TRANSITION',
            currentState: item.state,
          });
          const session = await db.changeSession.findUniqueOrThrow({
            where: { projectId_changeName: { projectId: project.id, changeName: item.changeName } },
          });
          expect(session.state).toBe(item.state);
          expect(session.expectedSha).toBe(sha(1));
          expect(await db.sessionEvent.count({ where: { sessionId: session.id } })).toBe(0);
        } else {
          expect(outcome, `${item.state}/${item.event}/${item.role}`).toEqual({
            ok: true,
            state: expected.state,
            round: 1,
            nextTurn: expected.nextTurn,
          });
          const session = await db.changeSession.findUniqueOrThrow({
            where: { projectId_changeName: { projectId: project.id, changeName: item.changeName } },
          });
          expect(session.state).toBe(expected.state);
          expect(session.expectedSha).toBe(item.commitSha);
          expect(await db.sessionEvent.count({ where: { sessionId: session.id } })).toBe(1);
        }
      }
    } finally {
      await db.$disconnect();
    }
  }, 30_000);

  it('maps nextTurn for every state', () => {
    expect(ALL_STATES.map((state) => [state, nextTurnFor(state)])).toEqual([
      ['READY_TO_BUILD', 'WORKER'],
      ['BUILDING', 'WORKER'],
      ['READY_FOR_REVIEW', 'REVIEWER'],
      ['REVIEWING', 'REVIEWER'],
      ['CHANGES_REQUESTED', 'WORKER'],
      ['OWNER_FEEDBACK', 'WORKER'],
      ['FIXING', 'WORKER'],
      ['APPROVED', 'OWNER'],
      ['IN_UAT', 'OWNER'],
      ['RELEASE_PR', 'OWNER'],
      ['BLOCKED', 'OWNER'],
      ['DONE', 'NONE'],
      ['DROPPED', 'NONE'],
    ]);
  });
});

describe('handoff races and deduplication', () => {
  it('lets 5 processes submit the same handoff: same result and one SessionEvent', async () => {
    const db = createPrismaClient(temp.url);
    let agentId: string;
    let sessionId: string;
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
          role: 'WORKER',
          resource: 'http://127.0.0.1:3000/worker/mcp',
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
      const agent = await db.agentInstance.create({
        data: {
          grantId: grant.id,
          projectId: project.id,
          hostname: 'host',
          workspace: '/checkouts/race',
        },
      });
      agentId = agent.id;
      const session = await db.changeSession.create({
        data: {
          projectId: project.id,
          changeName: 'race-handoff',
          branch: 'change/0001-race-handoff',
          state: 'BUILDING',
          round: 1,
          expectedSha: sha(1),
          reportFile: null,
          holderId: agent.id,
          leaseExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
        },
      });
      sessionId = session.id;
    } finally {
      await db.$disconnect();
    }

    const handoff = {
      changeName: 'race-handoff',
      branch: 'change/0001-race-handoff',
      commitSha: sha(99),
      event: 'READY_FOR_REVIEW',
      round: 1,
      reportFile: 'openspec/changes/race-handoff/verification.md',
      summary: 'same handoff from every process',
    };
    const results = await runProcesses<
      { agentId: string; role: 'WORKER'; handoff: typeof handoff },
      {
        pid: number;
        ok: boolean;
        state?: string;
        round?: number;
        nextTurn?: string;
        code?: string;
      }
    >({
      script: HANDOFF_FIXTURE,
      inputs: Array.from({ length: 5 }, () => ({
        agentId,
        role: 'WORKER' as const,
        handoff,
      })),
      env: { DATABASE_URL: temp.url },
    });

    expect(new Set(results.map((result) => result.output.pid)).size).toBe(5);
    for (const result of results) {
      expect(result.output).toMatchObject({
        ok: true,
        state: 'READY_FOR_REVIEW',
        round: 1,
        nextTurn: 'REVIEWER',
      });
    }

    const check = createPrismaClient(temp.url);
    try {
      const session = await check.changeSession.findUniqueOrThrow({ where: { id: sessionId } });
      expect(session.state).toBe('READY_FOR_REVIEW');
      expect(session.round).toBe(1);
      expect(session.expectedSha).toBe(sha(99));
      expect(session.holderId).toBeNull();
      expect(session.leaseExpiresAt).toBeNull();
      expect(session.version).toBe(2);
      const events = await check.sessionEvent.findMany({ where: { sessionId: session.id } });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        event: 'READY_FOR_REVIEW',
        fromState: 'BUILDING',
        toState: 'READY_FOR_REVIEW',
        round: 1,
        commitSha: sha(99),
        dedupeKey: `${session.id}:READY_FOR_REVIEW:1:${sha(99)}`,
      });
    } finally {
      await check.$disconnect();
    }
  });

  it('returns the same result without a second event when the same handoff is retried', async () => {
    const baseUrl = await startServer();
    await seedUser();
    const worker = await obtainToken(baseUrl, 'worker');
    const conn = await connectWithToken(`${baseUrl}/worker/mcp`, worker.accessToken);
    try {
      const reg = await register(conn.client, {
        workspace: '/checkouts/worker',
        gitState: gitState('retry-change', 'SPEC_APPROVED', 1, 1),
      });
      const agentId = stringField(reg, 'agentId');
      const projectId = stringField(reg, 'projectId');

      const acquired = await callTool(conn.client, 'dolphin_acquire', {
        agentId,
        changeName: 'retry-change',
      });
      expect(acquired.payload).toMatchObject({ claimed: true, state: 'BUILDING' });

      const args = handoffArgs(agentId, 'retry-change', 'READY_FOR_REVIEW', 1, 2);
      const first = await callTool(conn.client, 'dolphin_handoff', args);
      expect(first.result.isError).not.toBe(true);
      expect(first.payload).toEqual({
        state: 'READY_FOR_REVIEW',
        round: 1,
        nextTurn: 'REVIEWER',
      });
      const second = await callTool(conn.client, 'dolphin_handoff', args);
      expect(second.result.isError).not.toBe(true);
      expect(second.payload).toEqual(first.payload);

      const db = createPrismaClient(temp.url);
      try {
        const session = await db.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId, changeName: 'retry-change' } },
        });
        expect(
          await db.sessionEvent.count({
            where: {
              sessionId: session.id,
              dedupeKey: `${session.id}:READY_FOR_REVIEW:1:${sha(2)}`,
            },
          }),
        ).toBe(1);
      } finally {
        await db.$disconnect();
      }
    } finally {
      await conn.client.close();
      await conn.transport.close();
    }
  });
});

describe('full handover loop', () => {
  it('walks READY_TO_BUILD to DONE through acquire and handoff with the right nextTurn', async () => {
    const baseUrl = await startServer();
    await seedUser();
    const worker = await obtainToken(baseUrl, 'worker');
    const reviewer = await obtainToken(baseUrl, 'reviewer');
    const workerConn = await connectWithToken(`${baseUrl}/worker/mcp`, worker.accessToken);
    const reviewerConn = await connectWithToken(`${baseUrl}/reviewer/mcp`, reviewer.accessToken);
    try {
      const changeName = 'flow-change';
      const workerReg = await register(workerConn.client, {
        workspace: '/checkouts/worker',
        gitState: gitState(changeName, 'SPEC_APPROVED', 1, 1),
      });
      const workerId = stringField(workerReg, 'agentId');
      const projectId = stringField(workerReg, 'projectId');
      const reviewerReg = await register(reviewerConn.client, {
        workspace: '/checkouts/reviewer',
      });
      const reviewerId = stringField(reviewerReg, 'agentId');

      const acquire = async (
        client: Client,
        agentId: string,
        state: string,
      ): Promise<void> => {
        const result = await callTool(client, 'dolphin_acquire', { agentId, changeName });
        expect(result.result.isError).not.toBe(true);
        expect(result.payload).toMatchObject({ claimed: true, changeName, state });
      };
      const handoff = async (
        client: Client,
        agentId: string,
        event: string,
        round: number,
        seed: number,
        expected: { state: string; round: number; nextTurn: string },
      ): Promise<void> => {
        const result = await callTool(
          client,
          'dolphin_handoff',
          handoffArgs(agentId, changeName, event, round, seed, `handoff ${event} r${round}`),
        );
        expect(result.result.isError).not.toBe(true);
        expect(result.payload).toEqual(expected);
      };

      await acquire(workerConn.client, workerId, 'BUILDING');
      const firstHandoffArgs = handoffArgs(
        workerId,
        changeName,
        'READY_FOR_REVIEW',
        1,
        2,
        'handoff READY_FOR_REVIEW r1',
      );
      const firstHandoff = await callTool(workerConn.client, 'dolphin_handoff', firstHandoffArgs);
      expect(firstHandoff.result.isError).not.toBe(true);
      expect(firstHandoff.payload).toEqual({
        state: 'READY_FOR_REVIEW',
        round: 1,
        nextTurn: 'REVIEWER',
      });
      const retried = await callTool(workerConn.client, 'dolphin_handoff', firstHandoffArgs);
      expect(retried.payload).toEqual(firstHandoff.payload);

      await acquire(reviewerConn.client, reviewerId, 'REVIEWING');
      await handoff(reviewerConn.client, reviewerId, 'CHANGES_REQUESTED', 1, 3, {
        state: 'CHANGES_REQUESTED',
        round: 1,
        nextTurn: 'WORKER',
      });

      await acquire(workerConn.client, workerId, 'FIXING');
      await handoff(workerConn.client, workerId, 'READY_FOR_REVIEW', 2, 4, {
        state: 'READY_FOR_REVIEW',
        round: 2,
        nextTurn: 'REVIEWER',
      });

      await acquire(reviewerConn.client, reviewerId, 'REVIEWING');
      await handoff(reviewerConn.client, reviewerId, 'APPROVED', 2, 5, {
        state: 'APPROVED',
        round: 2,
        nextTurn: 'OWNER',
      });
      await handoff(reviewerConn.client, reviewerId, 'MERGED_FOR_UAT', 2, 6, {
        state: 'IN_UAT',
        round: 2,
        nextTurn: 'OWNER',
      });
      await handoff(reviewerConn.client, reviewerId, 'OWNER_FEEDBACK', 2, 7, {
        state: 'OWNER_FEEDBACK',
        round: 2,
        nextTurn: 'WORKER',
      });

      await acquire(workerConn.client, workerId, 'FIXING');
      await handoff(workerConn.client, workerId, 'READY_FOR_REVIEW', 3, 8, {
        state: 'READY_FOR_REVIEW',
        round: 3,
        nextTurn: 'REVIEWER',
      });

      await acquire(reviewerConn.client, reviewerId, 'REVIEWING');
      await handoff(reviewerConn.client, reviewerId, 'APPROVED', 3, 9, {
        state: 'APPROVED',
        round: 3,
        nextTurn: 'OWNER',
      });
      await handoff(reviewerConn.client, reviewerId, 'MERGED_FOR_UAT', 3, 10, {
        state: 'IN_UAT',
        round: 3,
        nextTurn: 'OWNER',
      });
      await handoff(reviewerConn.client, reviewerId, 'RELEASE_PR', 3, 11, {
        state: 'RELEASE_PR',
        round: 3,
        nextTurn: 'OWNER',
      });
      await handoff(reviewerConn.client, reviewerId, 'DONE', 3, 12, {
        state: 'DONE',
        round: 3,
        nextTurn: 'NONE',
      });

      const db = createPrismaClient(temp.url);
      try {
        const session = await db.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId, changeName } },
        });
        expect(session).toMatchObject({
          state: 'DONE',
          round: 3,
          expectedSha: sha(12),
          holderId: null,
          leaseExpiresAt: null,
        });
        const handoffs = await db.sessionEvent.findMany({
          where: { sessionId: session.id, dedupeKey: { not: null } },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        });
        expect(handoffs).toHaveLength(11);
        expect(handoffs.map((event) => event.event)).toEqual([
          'READY_FOR_REVIEW',
          'CHANGES_REQUESTED',
          'READY_FOR_REVIEW',
          'APPROVED',
          'MERGED_FOR_UAT',
          'OWNER_FEEDBACK',
          'READY_FOR_REVIEW',
          'APPROVED',
          'MERGED_FOR_UAT',
          'RELEASE_PR',
          'DONE',
        ]);
      } finally {
        await db.$disconnect();
      }
    } finally {
      await workerConn.client.close();
      await workerConn.transport.close();
      await reviewerConn.client.close();
      await reviewerConn.transport.close();
    }
  }, 20_000);
});

describe('handoff edge rules', () => {
  it('updates only expectedSha when the same event and round arrive with a new commit before acquire', async () => {
    const baseUrl = await startServer();
    await seedUser();
    const worker = await obtainToken(baseUrl, 'worker');
    const reviewer = await obtainToken(baseUrl, 'reviewer');
    const workerConn = await connectWithToken(`${baseUrl}/worker/mcp`, worker.accessToken);
    const reviewerConn = await connectWithToken(`${baseUrl}/reviewer/mcp`, reviewer.accessToken);
    try {
      // Worker resubmits READY_FOR_REVIEW in the same round before Reviewer acquires.
      const workerReg = await register(workerConn.client, {
        workspace: '/checkouts/worker',
        gitState: gitState('resubmit-worker', 'SPEC_APPROVED', 1, 1),
      });
      const workerId = stringField(workerReg, 'agentId');
      const workerProjectId = stringField(workerReg, 'projectId');
      await callTool(workerConn.client, 'dolphin_acquire', {
        agentId: workerId,
        changeName: 'resubmit-worker',
      });
      const firstWorker = await callTool(
        workerConn.client,
        'dolphin_handoff',
        handoffArgs(workerId, 'resubmit-worker', 'READY_FOR_REVIEW', 1, 2, 'first summary text'),
      );
      expect(firstWorker.result.isError).not.toBe(true);
      const workerDb = createPrismaClient(temp.url);
      let workerReadyAt: Date;
      try {
        const before = await workerDb.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId: workerProjectId, changeName: 'resubmit-worker' } },
        });
        workerReadyAt = before.readyAt;
        expect(before).toMatchObject({
          state: 'READY_FOR_REVIEW',
          round: 1,
          expectedSha: sha(2),
          reportFile: 'openspec/changes/resubmit-worker/report.md',
          summary: 'first summary text',
        });
      } finally {
        await workerDb.$disconnect();
      }
      const workerAgain = await callTool(
        workerConn.client,
        'dolphin_handoff',
        {
          ...handoffArgs(workerId, 'resubmit-worker', 'READY_FOR_REVIEW', 1, 3, 'second summary text'),
          reportFile: 'openspec/changes/resubmit-worker/verification.md',
        },
      );
      expect(workerAgain.result.isError).not.toBe(true);
      expect(workerAgain.payload).toEqual({
        state: 'READY_FOR_REVIEW',
        round: 1,
        nextTurn: 'REVIEWER',
      });
      const workerAfter = createPrismaClient(temp.url);
      try {
        const session = await workerAfter.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId: workerProjectId, changeName: 'resubmit-worker' } },
        });
        expect(session.expectedSha).toBe(sha(3));
        expect(session.state).toBe('READY_FOR_REVIEW');
        expect(session.round).toBe(1);
        expect(session.readyAt.toISOString()).toBe(workerReadyAt.toISOString());
        expect(session.reportFile).toBe('openspec/changes/resubmit-worker/report.md');
        expect(session.summary).toBe('first summary text');
        const events = await workerAfter.sessionEvent.findMany({
          where: { sessionId: session.id },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        });
        expect(events.filter((event) => event.event === 'READY_FOR_REVIEW')).toHaveLength(2);
        expect(events.at(-1)).toMatchObject({
          event: 'READY_FOR_REVIEW',
          fromState: 'READY_FOR_REVIEW',
          toState: 'READY_FOR_REVIEW',
          commitSha: sha(3),
          summary: 'second summary text',
        });
      } finally {
        await workerAfter.$disconnect();
      }

      // Reviewer resubmits CHANGES_REQUESTED in the same round before Worker acquires.
      const reviewerReg = await register(reviewerConn.client, {
        workspace: '/checkouts/reviewer',
        gitState: gitState('resubmit-review', 'READY_FOR_REVIEW', 1, 10),
      });
      const reviewerId = stringField(reviewerReg, 'agentId');
      const reviewerProjectId = stringField(reviewerReg, 'projectId');
      await callTool(reviewerConn.client, 'dolphin_acquire', {
        agentId: reviewerId,
        changeName: 'resubmit-review',
      });
      const firstReview = await callTool(
        reviewerConn.client,
        'dolphin_handoff',
        handoffArgs(reviewerId, 'resubmit-review', 'CHANGES_REQUESTED', 1, 11, 'first review text'),
      );
      expect(firstReview.result.isError).not.toBe(true);
      const reviewDb = createPrismaClient(temp.url);
      let reviewReadyAt: Date;
      try {
        const before = await reviewDb.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId: reviewerProjectId, changeName: 'resubmit-review' } },
        });
        reviewReadyAt = before.readyAt;
      } finally {
        await reviewDb.$disconnect();
      }
      const secondReview = await callTool(
        reviewerConn.client,
        'dolphin_handoff',
        handoffArgs(reviewerId, 'resubmit-review', 'CHANGES_REQUESTED', 1, 12, 'second review text'),
      );
      expect(secondReview.result.isError).not.toBe(true);
      expect(secondReview.payload).toEqual({
        state: 'CHANGES_REQUESTED',
        round: 1,
        nextTurn: 'WORKER',
      });
      const reviewAfter = createPrismaClient(temp.url);
      try {
        const session = await reviewAfter.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId: reviewerProjectId, changeName: 'resubmit-review' } },
        });
        expect(session).toMatchObject({
          state: 'CHANGES_REQUESTED',
          round: 1,
          expectedSha: sha(12),
          summary: 'first review text',
        });
        expect(session.readyAt.toISOString()).toBe(reviewReadyAt.toISOString());
      } finally {
        await reviewAfter.$disconnect();
      }

      // Owner feedback repeated in the same round updates expectedSha to the newest commit.
      const ownerReg = await register(reviewerConn.client, {
        workspace: '/checkouts/reviewer',
        gitState: gitState('resubmit-owner', 'APPROVED', 2, 20),
      });
      const ownerReviewerId = stringField(ownerReg, 'agentId');
      const ownerProjectId = stringField(ownerReg, 'projectId');
      const firstOwner = await callTool(
        reviewerConn.client,
        'dolphin_handoff',
        handoffArgs(ownerReviewerId, 'resubmit-owner', 'OWNER_FEEDBACK', 2, 21, 'owner feedback one'),
      );
      expect(firstOwner.result.isError).not.toBe(true);
      expect(firstOwner.payload).toEqual({
        state: 'OWNER_FEEDBACK',
        round: 2,
        nextTurn: 'WORKER',
      });
      const ownerDb = createPrismaClient(temp.url);
      let ownerReadyAt: Date;
      try {
        const before = await ownerDb.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId: ownerProjectId, changeName: 'resubmit-owner' } },
        });
        ownerReadyAt = before.readyAt;
      } finally {
        await ownerDb.$disconnect();
      }
      const secondOwner = await callTool(
        reviewerConn.client,
        'dolphin_handoff',
        handoffArgs(ownerReviewerId, 'resubmit-owner', 'OWNER_FEEDBACK', 2, 22, 'owner feedback two'),
      );
      expect(secondOwner.result.isError).not.toBe(true);
      expect(secondOwner.payload).toEqual({
        state: 'OWNER_FEEDBACK',
        round: 2,
        nextTurn: 'WORKER',
      });
      const ownerAfter = createPrismaClient(temp.url);
      try {
        const session = await ownerAfter.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId: ownerProjectId, changeName: 'resubmit-owner' } },
        });
        expect(session.expectedSha).toBe(sha(22));
        expect(session.state).toBe('OWNER_FEEDBACK');
        expect(session.round).toBe(2);
        expect(session.readyAt.toISOString()).toBe(ownerReadyAt.toISOString());
        const newest = await ownerAfter.sessionEvent.findFirstOrThrow({
          where: { sessionId: session.id, commitSha: sha(22) },
        });
        expect(newest).toMatchObject({
          event: 'OWNER_FEEDBACK',
          fromState: 'OWNER_FEEDBACK',
          toState: 'OWNER_FEEDBACK',
          round: 2,
        });
      } finally {
        await ownerAfter.$disconnect();
      }
    } finally {
      await workerConn.client.close();
      await workerConn.transport.close();
      await reviewerConn.client.close();
      await reviewerConn.transport.close();
    }
  });

  it('rejects STALE_ROUND and LEASE_LOST, and accepts an expired lease nobody else took, for both roles', async () => {
    const baseUrl = await startServer();
    await seedUser();
    const worker = await obtainToken(baseUrl, 'worker');
    const reviewer = await obtainToken(baseUrl, 'reviewer');
    const workerConn = await connectWithToken(`${baseUrl}/worker/mcp`, worker.accessToken);
    const reviewerConn = await connectWithToken(`${baseUrl}/reviewer/mcp`, reviewer.accessToken);
    try {
      const workerReg = await register(workerConn.client, {
        workspace: '/checkouts/worker-a',
        gitState: gitState('lease-expired-worker', 'SPEC_APPROVED', 1, 1),
      });
      const workerA = stringField(workerReg, 'agentId');
      const projectId = stringField(workerReg, 'projectId');
      const workerBReg = await register(workerConn.client, {
        workspace: '/checkouts/worker-b',
      });
      const workerB = stringField(workerBReg, 'agentId');

      const reviewerReg = await register(reviewerConn.client, {
        workspace: '/checkouts/reviewer-a',
        gitState: gitState('lease-expired-reviewer', 'READY_FOR_REVIEW', 1, 10),
      });
      const reviewerA = stringField(reviewerReg, 'agentId');
      const reviewerBReg = await register(reviewerConn.client, {
        workspace: '/checkouts/reviewer-b',
      });
      const reviewerB = stringField(reviewerBReg, 'agentId');

      await register(workerConn.client, {
        workspace: '/checkouts/worker-a',
        gitState: gitState('lease-lost-worker', 'SPEC_APPROVED', 1, 20),
      });
      await register(workerConn.client, {
        workspace: '/checkouts/worker-a',
        gitState: gitState('stale-worker', 'SPEC_APPROVED', 2, 30),
      });
      await register(reviewerConn.client, {
        workspace: '/checkouts/reviewer-a',
        gitState: gitState('lease-lost-reviewer', 'READY_FOR_REVIEW', 1, 40),
      });
      await register(reviewerConn.client, {
        workspace: '/checkouts/reviewer-a',
        gitState: gitState('stale-reviewer', 'READY_FOR_REVIEW', 2, 50),
      });

      const expire = async (changeName: string, holderId: string): Promise<void> => {
        const db = createPrismaClient(temp.url);
        try {
          await db.changeSession.update({
            where: { projectId_changeName: { projectId, changeName } },
            data: { leaseExpiresAt: new Date(Date.now() - 1000) },
          });
          const session = await db.changeSession.findUniqueOrThrow({
            where: { projectId_changeName: { projectId, changeName } },
          });
          expect(session.holderId).toBe(holderId);
        } finally {
          await db.$disconnect();
        }
      };

      // Expired lease with nobody else acquiring is still accepted, both roles.
      await callTool(workerConn.client, 'dolphin_acquire', {
        agentId: workerA,
        changeName: 'lease-expired-worker',
      });
      await expire('lease-expired-worker', workerA);
      const workerExpired = await callTool(
        workerConn.client,
        'dolphin_handoff',
        handoffArgs(workerA, 'lease-expired-worker', 'READY_FOR_REVIEW', 1, 2),
      );
      expect(workerExpired.result.isError).not.toBe(true);
      expect(workerExpired.payload).toEqual({
        state: 'READY_FOR_REVIEW',
        round: 1,
        nextTurn: 'REVIEWER',
      });

      await callTool(reviewerConn.client, 'dolphin_acquire', {
        agentId: reviewerA,
        changeName: 'lease-expired-reviewer',
      });
      await expire('lease-expired-reviewer', reviewerA);
      const reviewerExpired = await callTool(
        reviewerConn.client,
        'dolphin_handoff',
        handoffArgs(reviewerA, 'lease-expired-reviewer', 'CHANGES_REQUESTED', 1, 11),
      );
      expect(reviewerExpired.result.isError).not.toBe(true);
      expect(reviewerExpired.payload).toEqual({
        state: 'CHANGES_REQUESTED',
        round: 1,
        nextTurn: 'WORKER',
      });

      // Lease expired, another window acquired: the old holder gets LEASE_LOST, both roles.
      await callTool(workerConn.client, 'dolphin_acquire', {
        agentId: workerA,
        changeName: 'lease-lost-worker',
      });
      await expire('lease-lost-worker', workerA);
      const workerBClaim = await callTool(workerConn.client, 'dolphin_acquire', {
        agentId: workerB,
        changeName: 'lease-lost-worker',
      });
      expect(workerBClaim.payload).toMatchObject({ claimed: true, state: 'BUILDING' });

      const dbBeforeW = createPrismaClient(temp.url);
      let workerVersionBefore: number;
      try {
        const session = await dbBeforeW.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId, changeName: 'lease-lost-worker' } },
        });
        workerVersionBefore = session.version;
      } finally {
        await dbBeforeW.$disconnect();
      }
      const workerLost = await callTool(
        workerConn.client,
        'dolphin_handoff',
        handoffArgs(workerA, 'lease-lost-worker', 'READY_FOR_REVIEW', 1, 21),
      );
      expect(workerLost.result.isError).toBe(true);
      expect(workerLost.payload.code).toBe('LEASE_LOST');
      const dbAfterW = createPrismaClient(temp.url);
      try {
        const session = await dbAfterW.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId, changeName: 'lease-lost-worker' } },
        });
        expect(session).toMatchObject({
          state: 'BUILDING',
          holderId: workerB,
          expectedSha: sha(20),
          version: workerVersionBefore,
        });
      } finally {
        await dbAfterW.$disconnect();
      }

      await callTool(reviewerConn.client, 'dolphin_acquire', {
        agentId: reviewerA,
        changeName: 'lease-lost-reviewer',
      });
      await expire('lease-lost-reviewer', reviewerA);
      const reviewerBClaim = await callTool(reviewerConn.client, 'dolphin_acquire', {
        agentId: reviewerB,
        changeName: 'lease-lost-reviewer',
      });
      expect(reviewerBClaim.payload).toMatchObject({ claimed: true, state: 'REVIEWING' });

      const dbBeforeR = createPrismaClient(temp.url);
      let reviewerVersionBefore: number;
      try {
        const session = await dbBeforeR.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId, changeName: 'lease-lost-reviewer' } },
        });
        reviewerVersionBefore = session.version;
      } finally {
        await dbBeforeR.$disconnect();
      }
      const reviewerLost = await callTool(
        reviewerConn.client,
        'dolphin_handoff',
        handoffArgs(reviewerA, 'lease-lost-reviewer', 'CHANGES_REQUESTED', 1, 41),
      );
      expect(reviewerLost.result.isError).toBe(true);
      expect(reviewerLost.payload.code).toBe('LEASE_LOST');
      const dbAfterR = createPrismaClient(temp.url);
      try {
        const session = await dbAfterR.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId, changeName: 'lease-lost-reviewer' } },
        });
        expect(session).toMatchObject({
          state: 'REVIEWING',
          holderId: reviewerB,
          expectedSha: sha(40),
          version: reviewerVersionBefore,
        });
      } finally {
        await dbAfterR.$disconnect();
      }

      // Old round is stale, both roles.
      await callTool(workerConn.client, 'dolphin_acquire', {
        agentId: workerA,
        changeName: 'stale-worker',
      });
      const workerStale = await callTool(
        workerConn.client,
        'dolphin_handoff',
        handoffArgs(workerA, 'stale-worker', 'READY_FOR_REVIEW', 1, 31),
      );
      expect(workerStale.result.isError).toBe(true);
      expect(workerStale.payload.code).toBe('STALE_ROUND');

      await callTool(reviewerConn.client, 'dolphin_acquire', {
        agentId: reviewerA,
        changeName: 'stale-reviewer',
      });
      const reviewerStale = await callTool(
        reviewerConn.client,
        'dolphin_handoff',
        handoffArgs(reviewerA, 'stale-reviewer', 'CHANGES_REQUESTED', 1, 51),
      );
      expect(reviewerStale.result.isError).toBe(true);
      expect(reviewerStale.payload.code).toBe('STALE_ROUND');

      const dbCheck = createPrismaClient(temp.url);
      try {
        const workerSession = await dbCheck.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId, changeName: 'stale-worker' } },
        });
        expect(workerSession).toMatchObject({
          state: 'BUILDING',
          round: 2,
          expectedSha: sha(30),
          holderId: workerA,
        });
        const reviewerSession = await dbCheck.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId, changeName: 'stale-reviewer' } },
        });
        expect(reviewerSession).toMatchObject({
          state: 'REVIEWING',
          round: 2,
          expectedSha: sha(50),
          holderId: reviewerA,
        });
      } finally {
        await dbCheck.$disconnect();
      }
    } finally {
      await workerConn.client.close();
      await workerConn.transport.close();
      await reviewerConn.client.close();
      await reviewerConn.transport.close();
    }
  }, 20_000);

  it('changes readyAt only when the state changes', async () => {
    const baseUrl = await startServer();
    await seedUser();
    const worker = await obtainToken(baseUrl, 'worker');
    const conn = await connectWithToken(`${baseUrl}/worker/mcp`, worker.accessToken);
    try {
      const reg = await register(conn.client, {
        workspace: '/checkouts/worker',
        gitState: gitState('ready-change', 'SPEC_APPROVED', 1, 1),
      });
      const agentId = stringField(reg, 'agentId');
      const projectId = stringField(reg, 'projectId');
      await callTool(conn.client, 'dolphin_acquire', {
        agentId,
        changeName: 'ready-change',
      });

      const oldReadyAt = new Date('2020-01-01T00:00:00.000Z');
      const dbSet = createPrismaClient(temp.url);
      try {
        await dbSet.changeSession.update({
          where: { projectId_changeName: { projectId, changeName: 'ready-change' } },
          data: { readyAt: oldReadyAt },
        });
      } finally {
        await dbSet.$disconnect();
      }

      const changed = await callTool(
        conn.client,
        'dolphin_handoff',
        handoffArgs(agentId, 'ready-change', 'READY_FOR_REVIEW', 1, 2),
      );
      expect(changed.result.isError).not.toBe(true);

      const dbAfterChange = createPrismaClient(temp.url);
      let readyAtAfterStateChange: Date;
      try {
        const session = await dbAfterChange.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId, changeName: 'ready-change' } },
        });
        readyAtAfterStateChange = session.readyAt;
        expect(session.readyAt.getTime()).toBeGreaterThan(oldReadyAt.getTime());
      } finally {
        await dbAfterChange.$disconnect();
      }

      const sameState = await callTool(
        conn.client,
        'dolphin_handoff',
        handoffArgs(agentId, 'ready-change', 'READY_FOR_REVIEW', 1, 3),
      );
      expect(sameState.result.isError).not.toBe(true);

      const dbAfterSame = createPrismaClient(temp.url);
      try {
        const session = await dbAfterSame.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId, changeName: 'ready-change' } },
        });
        expect(session.readyAt.toISOString()).toBe(readyAtAfterStateChange.toISOString());
      } finally {
        await dbAfterSame.$disconnect();
      }
    } finally {
      await conn.client.close();
      await conn.transport.close();
    }
  });
});

describe('resubmission round guard', () => {
  async function rejectsLaterRoundResubmission(
    role: AgentRole,
    initialState: ChangeState,
    event: 'READY_FOR_REVIEW' | 'CHANGES_REQUESTED' | 'OWNER_FEEDBACK',
  ): Promise<void> {
    const db = createPrismaClient(temp.url);
    try {
      const user = await db.user.create({
        data: { username: `${role}-${initialState}`, passwordHash: 'not-used' },
      });
      const client = await db.oAuthClient.create({
        data: { name: `${role}-${initialState}`, redirectUris: [] },
      });
      const grant = await db.oAuthGrant.create({
        data: {
          userId: user.id,
          clientId: client.id,
          role,
          resource: `http://127.0.0.1:3000/${role.toLowerCase()}/mcp`,
        },
      });
      const project = await db.project.create({
        data: {
          slug: `resubmit-${initialState.toLowerCase()}`,
          name: `Resubmit ${initialState}`,
          normalizedRepo: `github.com/org/resubmit-${initialState.toLowerCase()}`,
          baseBranch: 'main',
          mergeBranch: 'develop',
        },
      });
      const agent = await db.agentInstance.create({
        data: {
          grantId: grant.id,
          projectId: project.id,
          hostname: 'host',
          workspace: `/checkouts/${role.toLowerCase()}`,
        },
      });
      const changeName = `later-round-${event.toLowerCase()}`;
      await db.changeSession.create({
        data: {
          projectId: project.id,
          changeName,
          branch: `change/0001-${changeName}`,
          state: initialState,
          round: 1,
          expectedSha: sha(1),
          reportFile: null,
          summary: 'initial summary',
          holderId: isHoldingState(initialState) ? agent.id : null,
          leaseExpiresAt: isHoldingState(initialState)
            ? new Date(Date.now() + 60 * 60 * 1000)
            : null,
        },
      });

      const first = await handoffChange(db, agent, role, {
        changeName,
        branch: `change/0001-${changeName}`,
        commitSha: sha(2),
        event,
        round: 1,
        reportFile: '',
        summary: 'round one handoff',
      });
      expect(first).toEqual({
        ok: true,
        state: event,
        round: 1,
        nextTurn: nextTurnFor(event),
      });

      const before = await db.changeSession.findUniqueOrThrow({
        where: { projectId_changeName: { projectId: project.id, changeName } },
      });
      const eventsBefore = await db.sessionEvent.count({ where: { sessionId: before.id } });
      expect(before).toMatchObject({
        state: event,
        round: 1,
        expectedSha: sha(2),
      });

      const rejected = await handoffChange(db, agent, role, {
        changeName,
        branch: `change/0001-${changeName}`,
        commitSha: sha(3),
        event,
        round: 2,
        reportFile: '',
        summary: 'round two resubmission',
      });
      expect(rejected).toEqual({
        ok: false,
        code: 'INVALID_TRANSITION',
        currentState: event,
      });

      const after = await db.changeSession.findUniqueOrThrow({
        where: { projectId_changeName: { projectId: project.id, changeName } },
      });
      expect(after).toMatchObject({
        state: event,
        round: 1,
        expectedSha: sha(2),
        version: before.version,
      });
      expect(await db.sessionEvent.count({ where: { sessionId: after.id } })).toBe(eventsBefore);
    } finally {
      await db.$disconnect();
    }
  }

  it('rejects a Worker resubmitting READY_FOR_REVIEW in round 2 while the change sits in round 1', async () => {
    await rejectsLaterRoundResubmission('WORKER', 'BUILDING', 'READY_FOR_REVIEW');
  });

  it('rejects a Reviewer resubmitting CHANGES_REQUESTED in round 2 while the change sits in round 1', async () => {
    await rejectsLaterRoundResubmission('REVIEWER', 'REVIEWING', 'CHANGES_REQUESTED');
  });

  it('rejects owner-feedback resubmission in round 2 while the change sits in round 1', async () => {
    await rejectsLaterRoundResubmission('REVIEWER', 'APPROVED', 'OWNER_FEEDBACK');
  });
});

describe('handoff authorization and scoping', () => {
  it('scopes handoff to the agent project, enforces credentials and rejects wrong-role events', async () => {
    const baseUrl = await startServer();
    await seedUser();
    const worker = await obtainToken(baseUrl, 'worker');
    const reviewer = await obtainToken(baseUrl, 'reviewer');
    const workerConn = await connectWithToken(`${baseUrl}/worker/mcp`, worker.accessToken);
    const reviewerConn = await connectWithToken(`${baseUrl}/reviewer/mcp`, reviewer.accessToken);
    try {
      const workerReg = await register(workerConn.client, {
        workspace: '/checkouts/worker',
        gitState: gitState('scoped-change', 'SPEC_APPROVED', 1, 1),
      });
      const workerId = stringField(workerReg, 'agentId');
      const projectId = stringField(workerReg, 'projectId');
      const reviewerReg = await register(reviewerConn.client, {
        workspace: '/checkouts/reviewer',
      });
      const reviewerId = stringField(reviewerReg, 'agentId');
      expect(stringField(reviewerReg, 'projectId')).toBe(projectId);

      await callTool(workerConn.client, 'dolphin_acquire', {
        agentId: workerId,
        changeName: 'scoped-change',
      });

      const dbSeed = createPrismaClient(temp.url);
      let otherProjectId: string;
      try {
        const otherProject = await dbSeed.project.create({
          data: {
            slug: 'other',
            name: 'Other',
            normalizedRepo: 'github.com/org/other',
            baseBranch: 'main',
            mergeBranch: 'develop',
          },
        });
        otherProjectId = otherProject.id;
        await dbSeed.changeSession.create({
          data: {
            projectId: otherProjectId,
            changeName: 'scoped-change',
            branch: 'change/0001-scoped-change',
            state: 'BUILDING',
            round: 1,
            expectedSha: sha(50),
            reportFile: null,
            holderId: workerId,
            leaseExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
          },
        });
        await dbSeed.changeSession.create({
          data: {
            projectId: otherProjectId,
            changeName: 'other-only',
            branch: 'change/0001-other-only',
            state: 'BUILDING',
            round: 1,
            expectedSha: sha(51),
            reportFile: null,
            holderId: workerId,
            leaseExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
          },
        });
      } finally {
        await dbSeed.$disconnect();
      }

      const own = await callTool(
        workerConn.client,
        'dolphin_handoff',
        handoffArgs(workerId, 'scoped-change', 'READY_FOR_REVIEW', 1, 2),
      );
      expect(own.result.isError).not.toBe(true);
      expect(own.payload).toEqual({
        state: 'READY_FOR_REVIEW',
        round: 1,
        nextTurn: 'REVIEWER',
      });

      const dbAfterOwn = createPrismaClient(temp.url);
      try {
        const ownSession = await dbAfterOwn.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId, changeName: 'scoped-change' } },
        });
        expect(ownSession).toMatchObject({
          state: 'READY_FOR_REVIEW',
          expectedSha: sha(2),
          holderId: null,
        });
        const otherSession = await dbAfterOwn.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId: otherProjectId, changeName: 'scoped-change' } },
        });
        expect(otherSession).toMatchObject({
          state: 'BUILDING',
          expectedSha: sha(50),
        });
        expect(
          await dbAfterOwn.sessionEvent.count({ where: { sessionId: otherSession.id } }),
        ).toBe(0);
      } finally {
        await dbAfterOwn.$disconnect();
      }

      const otherOnly = await callTool(
        workerConn.client,
        'dolphin_handoff',
        handoffArgs(workerId, 'other-only', 'READY_FOR_REVIEW', 1, 3),
      );
      expect(otherOnly.result.isError).toBe(true);
      expect(otherOnly.payload.code).toBe('INVALID_ARGUMENT');

      const dbAfterOtherOnly = createPrismaClient(temp.url);
      try {
        const otherSession = await dbAfterOtherOnly.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId: otherProjectId, changeName: 'other-only' } },
        });
        expect(otherSession).toMatchObject({
          state: 'BUILDING',
          expectedSha: sha(51),
        });
        expect(
          await dbAfterOtherOnly.sessionEvent.count({ where: { sessionId: otherSession.id } }),
        ).toBe(0);
      } finally {
        await dbAfterOtherOnly.$disconnect();
      }

      const foreignAgent = await callTool(
        reviewerConn.client,
        'dolphin_handoff',
        handoffArgs(workerId, 'scoped-change', 'CHANGES_REQUESTED', 1, 4),
      );
      expect(foreignAgent.result.isError).toBe(true);
      expect(foreignAgent.payload.code).toBe('UNKNOWN_AGENT');

      const wrongWorkerEvent = await callTool(
        workerConn.client,
        'dolphin_handoff',
        handoffArgs(workerId, 'scoped-change', 'CHANGES_REQUESTED', 1, 5),
      );
      expect(wrongWorkerEvent.result.isError).toBe(true);
      expect(wrongWorkerEvent.payload).toMatchObject({
        code: 'INVALID_TRANSITION',
        currentState: 'READY_FOR_REVIEW',
      });

      const wrongReviewerEvent = await callTool(
        reviewerConn.client,
        'dolphin_handoff',
        handoffArgs(reviewerId, 'scoped-change', 'READY_FOR_REVIEW', 1, 6),
      );
      expect(wrongReviewerEvent.result.isError).toBe(true);
      expect(wrongReviewerEvent.payload).toMatchObject({
        code: 'INVALID_TRANSITION',
        currentState: 'READY_FOR_REVIEW',
      });
    } finally {
      await workerConn.client.close();
      await workerConn.transport.close();
      await reviewerConn.client.close();
      await reviewerConn.transport.close();
    }
  });
});
