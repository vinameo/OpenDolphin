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
import { controlChange } from '../src/coordinator/control.js';
import type { GitEvent } from '../src/coordinator/git-state.js';
import { handoffChange } from '../src/coordinator/handoff.js';
import {
  fallbackReleaseState,
  isHoldingState,
} from '../src/coordinator/session-claims.js';
import type { AgentRole, ChangeState } from '../src/generated/prisma/client.js';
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
const CONTROL_FIXTURE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/control.ts',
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

async function startServer(extraEnv: Record<string, string> = {}): Promise<string> {
  const port = await reservePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const app = await createApp(parseEnv({
    PUBLIC_BASE_URL: baseUrl,
    DATABASE_URL: temp.url,
    JWT_SECRET,
    OAUTH_ALLOWED_REDIRECTS: REDIRECT_URI,
    PROJECT_POLICY: 'AUTO_REGISTER',
    ...extraEnv,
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

function controlArgs(
  agentId: string,
  changeName: string,
  action: 'RELEASE' | 'BLOCK' | 'RESUME' | 'DROP',
  reason = 'owner asked',
): Record<string, unknown> {
  return { agentId, changeName, action, reason };
}

const UNFINISHED_STATES: ChangeState[] = [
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
];

const TERMINAL_STATES: ChangeState[] = ['DONE', 'DROPPED'];
const ROLES: AgentRole[] = ['WORKER', 'REVIEWER'];

function handoffInput(
  changeName: string,
  event: GitEvent,
  round: number,
  commitSeed: number,
  summary = 'handoff summary text',
) {
  return {
    changeName,
    branch: `change/0001-${changeName}`,
    commitSha: sha(commitSeed),
    event,
    round,
    reportFile: `openspec/changes/${changeName}/report.md`,
    summary,
  };
}

async function seedProject(db: ReturnType<typeof createPrismaClient>) {
  const user = await db.user.create({
    data: { username: 'tester', passwordHash: 'not-used' },
  });
  const client = await db.oAuthClient.create({
    data: { name: 'tester', redirectUris: [] },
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
      slug: 'tester',
      name: 'Tester',
      normalizedRepo: 'github.com/org/tester',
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
  return { project, worker, reviewer };
}

describe('stop rule and reject counter', () => {
  it('increments once per round, ignores a resend in the same round, and resets on APPROVED, OWNER_FEEDBACK and RESUME', async () => {
    const db = createPrismaClient(temp.url);
    try {
      const { project, worker, reviewer } = await seedProject(db);
      const future = new Date(Date.now() + 60 * 60 * 1000);

      const sameRound = await db.changeSession.create({
        data: {
          projectId: project.id,
          changeName: 'same-round',
          branch: 'change/0001-same-round',
          state: 'REVIEWING',
          round: 1,
          expectedSha: sha(1),
          reportFile: null,
          consecutiveRejects: 1,
          holderId: reviewer.id,
          leaseExpiresAt: future,
        },
      });
      await db.sessionEvent.create({
        data: {
          sessionId: sameRound.id,
          event: 'CHANGES_REQUESTED',
          fromState: 'REVIEWING',
          toState: 'CHANGES_REQUESTED',
          round: 1,
          commitSha: sha(1),
          agentId: reviewer.id,
        },
      });
      const sameRoundOutcome = await handoffChange(
        db,
        reviewer,
        'REVIEWER',
        handoffInput('same-round', 'CHANGES_REQUESTED', 1, 2),
      );
      expect(sameRoundOutcome).toEqual({
        ok: true,
        state: 'CHANGES_REQUESTED',
        round: 1,
        nextTurn: 'WORKER',
      });
      const afterSameRound = await db.changeSession.findUniqueOrThrow({
        where: { id: sameRound.id },
      });
      expect(afterSameRound.state).toBe('CHANGES_REQUESTED');
      expect(afterSameRound.consecutiveRejects).toBe(1);

      const resubmit = await db.changeSession.create({
        data: {
          projectId: project.id,
          changeName: 'resubmit-same-round',
          branch: 'change/0001-resubmit-same-round',
          state: 'CHANGES_REQUESTED',
          round: 1,
          expectedSha: sha(3),
          reportFile: null,
          consecutiveRejects: 1,
        },
      });
      const resubmitOutcome = await handoffChange(
        db,
        reviewer,
        'REVIEWER',
        handoffInput('resubmit-same-round', 'CHANGES_REQUESTED', 1, 4),
      );
      expect(resubmitOutcome).toEqual({
        ok: true,
        state: 'CHANGES_REQUESTED',
        round: 1,
        nextTurn: 'WORKER',
      });
      const afterResubmit = await db.changeSession.findUniqueOrThrow({
        where: { id: resubmit.id },
      });
      expect(afterResubmit.consecutiveRejects).toBe(1);

      const nextRound = await db.changeSession.create({
        data: {
          projectId: project.id,
          changeName: 'next-round',
          branch: 'change/0001-next-round',
          state: 'REVIEWING',
          round: 2,
          expectedSha: sha(5),
          reportFile: null,
          consecutiveRejects: 1,
          holderId: reviewer.id,
          leaseExpiresAt: future,
        },
      });
      await db.sessionEvent.create({
        data: {
          sessionId: nextRound.id,
          event: 'CHANGES_REQUESTED',
          fromState: 'REVIEWING',
          toState: 'CHANGES_REQUESTED',
          round: 1,
          commitSha: sha(5),
          agentId: reviewer.id,
        },
      });
      const nextRoundOutcome = await handoffChange(
        db,
        reviewer,
        'REVIEWER',
        handoffInput('next-round', 'CHANGES_REQUESTED', 2, 6),
      );
      expect(nextRoundOutcome).toEqual({
        ok: true,
        state: 'CHANGES_REQUESTED',
        round: 2,
        nextTurn: 'WORKER',
      });
      const afterNextRound = await db.changeSession.findUniqueOrThrow({
        where: { id: nextRound.id },
      });
      expect(afterNextRound.consecutiveRejects).toBe(2);

      const approved = await db.changeSession.create({
        data: {
          projectId: project.id,
          changeName: 'approved-reset',
          branch: 'change/0001-approved-reset',
          state: 'REVIEWING',
          round: 2,
          expectedSha: sha(7),
          reportFile: null,
          consecutiveRejects: 2,
          holderId: reviewer.id,
          leaseExpiresAt: future,
        },
      });
      const approvedOutcome = await handoffChange(
        db,
        reviewer,
        'REVIEWER',
        handoffInput('approved-reset', 'APPROVED', 2, 8),
      );
      expect(approvedOutcome).toEqual({
        ok: true,
        state: 'APPROVED',
        round: 2,
        nextTurn: 'OWNER',
      });
      const afterApproved = await db.changeSession.findUniqueOrThrow({
        where: { id: approved.id },
      });
      expect(afterApproved.consecutiveRejects).toBe(0);

      const ownerFeedback = await db.changeSession.create({
        data: {
          projectId: project.id,
          changeName: 'owner-feedback-reset',
          branch: 'change/0001-owner-feedback-reset',
          state: 'APPROVED',
          round: 2,
          expectedSha: sha(9),
          reportFile: null,
          consecutiveRejects: 2,
        },
      });
      const ownerOutcome = await handoffChange(
        db,
        reviewer,
        'REVIEWER',
        handoffInput('owner-feedback-reset', 'OWNER_FEEDBACK', 2, 10),
      );
      expect(ownerOutcome).toEqual({
        ok: true,
        state: 'OWNER_FEEDBACK',
        round: 2,
        nextTurn: 'WORKER',
      });
      const afterOwner = await db.changeSession.findUniqueOrThrow({
        where: { id: ownerFeedback.id },
      });
      expect(afterOwner.consecutiveRejects).toBe(0);

      const ownerResubmit = await db.changeSession.create({
        data: {
          projectId: project.id,
          changeName: 'owner-feedback-resubmit',
          branch: 'change/0001-owner-feedback-resubmit',
          state: 'OWNER_FEEDBACK',
          round: 2,
          expectedSha: sha(11),
          reportFile: null,
          consecutiveRejects: 2,
        },
      });
      const ownerResubmitOutcome = await handoffChange(
        db,
        reviewer,
        'REVIEWER',
        handoffInput('owner-feedback-resubmit', 'OWNER_FEEDBACK', 2, 12),
      );
      expect(ownerResubmitOutcome).toEqual({
        ok: true,
        state: 'OWNER_FEEDBACK',
        round: 2,
        nextTurn: 'WORKER',
      });
      const afterOwnerResubmit = await db.changeSession.findUniqueOrThrow({
        where: { id: ownerResubmit.id },
      });
      expect(afterOwnerResubmit.consecutiveRejects).toBe(0);

      const threshold = await db.changeSession.create({
        data: {
          projectId: project.id,
          changeName: 'threshold-two',
          branch: 'change/0001-threshold-two',
          state: 'REVIEWING',
          round: 2,
          expectedSha: sha(13),
          reportFile: null,
          consecutiveRejects: 1,
          holderId: reviewer.id,
          leaseExpiresAt: future,
        },
      });
      await db.sessionEvent.create({
        data: {
          sessionId: threshold.id,
          event: 'CHANGES_REQUESTED',
          fromState: 'REVIEWING',
          toState: 'CHANGES_REQUESTED',
          round: 1,
          commitSha: sha(13),
          agentId: reviewer.id,
        },
      });
      const thresholdOutcome = await handoffChange(
        db,
        reviewer,
        'REVIEWER',
        handoffInput('threshold-two', 'CHANGES_REQUESTED', 2, 14),
        2,
      );
      expect(thresholdOutcome).toEqual({
        ok: true,
        state: 'BLOCKED',
        round: 2,
        nextTurn: 'OWNER',
      });
      const afterThreshold = await db.changeSession.findUniqueOrThrow({
        where: { id: threshold.id },
      });
      expect(afterThreshold).toMatchObject({
        state: 'BLOCKED',
        consecutiveRejects: 2,
        resumeState: 'CHANGES_REQUESTED',
        holderId: null,
        leaseExpiresAt: null,
      });

      // Quiet the unused worker variable while keeping the fixture symmetrical.
      expect(worker.id).toBeTruthy();
    } finally {
      await db.$disconnect();
    }
  });

  it('blocks on the third consecutive reject and RESUME returns to CHANGES_REQUESTED through MCP', async () => {
    const baseUrl = await startServer();
    await seedUser();
    const worker = await obtainToken(baseUrl, 'worker');
    const reviewer = await obtainToken(baseUrl, 'reviewer');
    const workerConn = await connectWithToken(`${baseUrl}/worker/mcp`, worker.accessToken);
    const reviewerConn = await connectWithToken(`${baseUrl}/reviewer/mcp`, reviewer.accessToken);
    try {
      const changeName = 'three-rejects';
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

      for (const round of [1, 2, 3]) {
        const acquiredW = await callTool(workerConn.client, 'dolphin_acquire', {
          agentId: workerId,
          changeName,
        });
        expect(acquiredW.payload).toMatchObject({ claimed: true, state: round === 1 ? 'BUILDING' : 'FIXING' });
        const workerHandoff = await callTool(
          workerConn.client,
          'dolphin_handoff',
          handoffArgs(workerId, changeName, 'READY_FOR_REVIEW', round, round * 2),
        );
        expect(workerHandoff.result.isError).not.toBe(true);
        expect(workerHandoff.payload).toEqual({
          state: 'READY_FOR_REVIEW',
          round,
          nextTurn: 'REVIEWER',
        });

        const acquiredR = await callTool(reviewerConn.client, 'dolphin_acquire', {
          agentId: reviewerId,
          changeName,
        });
        expect(acquiredR.payload).toMatchObject({ claimed: true, state: 'REVIEWING' });
        const rejected = await callTool(
          reviewerConn.client,
          'dolphin_handoff',
          handoffArgs(reviewerId, changeName, 'CHANGES_REQUESTED', round, round * 2 + 1),
        );
        expect(rejected.result.isError).not.toBe(true);
        if (round < 3) {
          expect(rejected.payload).toEqual({
            state: 'CHANGES_REQUESTED',
            round,
            nextTurn: 'WORKER',
          });
        } else {
          expect(rejected.payload).toEqual({
            state: 'BLOCKED',
            round: 3,
            nextTurn: 'OWNER',
          });
        }
      }

      const dbBeforeResume = createPrismaClient(temp.url);
      try {
        const session = await dbBeforeResume.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId, changeName } },
        });
        expect(session).toMatchObject({
          state: 'BLOCKED',
          consecutiveRejects: 3,
          resumeState: 'CHANGES_REQUESTED',
          holderId: null,
          leaseExpiresAt: null,
        });
      } finally {
        await dbBeforeResume.$disconnect();
      }

      const workerBlocked = await callTool(workerConn.client, 'dolphin_acquire', {
        agentId: workerId,
        changeName,
      });
      expect(workerBlocked.payload).toMatchObject({ claimed: false, state: 'BLOCKED' });

      const resumed = await callTool(
        reviewerConn.client,
        'dolphin_control',
        controlArgs(reviewerId, changeName, 'RESUME', 'owner agreed to fix'),
      );
      expect(resumed.result.isError).not.toBe(true);
      expect(resumed.payload).toEqual({ changeName, state: 'CHANGES_REQUESTED' });

      const dbAfterResume = createPrismaClient(temp.url);
      try {
        const session = await dbAfterResume.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId, changeName } },
        });
        expect(session).toMatchObject({
          state: 'CHANGES_REQUESTED',
          consecutiveRejects: 0,
          resumeState: null,
          blockReason: null,
        });
        const resumedEvent = await dbAfterResume.sessionEvent.findFirstOrThrow({
          where: { sessionId: session.id, event: 'RESUMED' },
        });
        expect(resumedEvent).toMatchObject({
          fromState: 'BLOCKED',
          toState: 'CHANGES_REQUESTED',
          summary: 'owner agreed to fix',
          agentId: reviewerId,
        });
      } finally {
        await dbAfterResume.$disconnect();
      }

      const canAcquireAgain = await callTool(workerConn.client, 'dolphin_acquire', {
        agentId: workerId,
        changeName,
      });
      expect(canAcquireAgain.payload).toMatchObject({ claimed: true, state: 'FIXING' });
    } finally {
      await workerConn.client.close();
      await workerConn.transport.close();
      await reviewerConn.client.close();
      await reviewerConn.transport.close();
    }
  }, 20_000);

  it('uses STOP_RULE_ROUNDS from the environment', async () => {
    const baseUrl = await startServer({ STOP_RULE_ROUNDS: '2' });
    await seedUser();
    const reviewer = await obtainToken(baseUrl, 'reviewer');
    const reviewerConn = await connectWithToken(`${baseUrl}/reviewer/mcp`, reviewer.accessToken);
    try {
      const changeName = 'env-threshold';
      const reg = await register(reviewerConn.client, {
        workspace: '/checkouts/reviewer',
        gitState: gitState(changeName, 'READY_FOR_REVIEW', 2, 1),
      });
      const reviewerId = stringField(reg, 'agentId');
      const projectId = stringField(reg, 'projectId');
      const db = createPrismaClient(temp.url);
      try {
        const session = await db.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId, changeName } },
        });
        await db.changeSession.update({
          where: { id: session.id },
          data: {
            state: 'REVIEWING',
            consecutiveRejects: 1,
            holderId: reviewerId,
            leaseExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
          },
        });
        await db.sessionEvent.create({
          data: {
            sessionId: session.id,
            event: 'CHANGES_REQUESTED',
            fromState: 'REVIEWING',
            toState: 'CHANGES_REQUESTED',
            round: 1,
            commitSha: sha(1),
            agentId: reviewerId,
          },
        });
      } finally {
        await db.$disconnect();
      }

      const rejected = await callTool(
        reviewerConn.client,
        'dolphin_handoff',
        handoffArgs(reviewerId, changeName, 'CHANGES_REQUESTED', 2, 2),
      );
      expect(rejected.result.isError).not.toBe(true);
      expect(rejected.payload).toEqual({
        state: 'BLOCKED',
        round: 2,
        nextTurn: 'OWNER',
      });
    } finally {
      await reviewerConn.client.close();
      await reviewerConn.transport.close();
    }
  }, 20_000);
});

describe('dolphin_control BLOCK, RESUME, DROP', () => {
  it('lets both roles BLOCK every unfinished state, clears leases, stores the reason, and refuses DONE or DROPPED', async () => {
    const db = createPrismaClient(temp.url);
    try {
      const { project, worker, reviewer } = await seedProject(db);
      const future = new Date(Date.now() + 60 * 60 * 1000);
      const beforeAcquire: Partial<Record<ChangeState, ChangeState>> = {
        BUILDING: 'READY_TO_BUILD',
        FIXING: 'OWNER_FEEDBACK',
        REVIEWING: 'READY_FOR_REVIEW',
      };

      for (const state of [...UNFINISHED_STATES, ...TERMINAL_STATES]) {
        for (const role of ROLES) {
          const actor = role === 'WORKER' ? worker : reviewer;
          const changeName = `block-${state.toLowerCase()}-${role.toLowerCase()}`;
          const session = await db.changeSession.create({
            data: {
              projectId: project.id,
              changeName,
              branch: `change/0001-${changeName}`,
              state,
              round: 2,
              expectedSha: sha(2),
              reportFile: null,
              consecutiveRejects: 1,
              resumeState: state === 'BLOCKED' ? 'CHANGES_REQUESTED' : null,
              blockReason: state === 'BLOCKED' ? 'older reason' : null,
              holderId: isHoldingState(state) ? worker.id : null,
              leaseExpiresAt: isHoldingState(state) ? future : null,
            },
          });
          if (isHoldingState(state)) {
            await db.sessionEvent.create({
              data: {
                sessionId: session.id,
                event: 'ACQUIRED',
                fromState: beforeAcquire[state] ?? null,
                toState: state,
                round: 2,
                commitSha: sha(2),
                agentId: worker.id,
              },
            });
          }
          const eventsBefore = await db.sessionEvent.count({
            where: { sessionId: session.id },
          });

          const outcome = await controlChange(
            db,
            actor,
            role,
            changeName,
            'BLOCK',
            'stuck on merge conflict',
          );
          const after = await db.changeSession.findUniqueOrThrow({
            where: { id: session.id },
          });
          const eventsAfter = await db.sessionEvent.count({
            where: { sessionId: session.id },
          });

          if (TERMINAL_STATES.includes(state)) {
            expect(outcome, `${state}/${role}`).toEqual({
              ok: false,
              code: 'INVALID_TRANSITION',
              currentState: state,
            });
            expect(after.state).toBe(state);
            expect(after.version).toBe(session.version);
            expect(eventsAfter).toBe(eventsBefore);
            continue;
          }

          expect(outcome, `${state}/${role}`).toEqual({ ok: true, state: 'BLOCKED' });

          if (state === 'BLOCKED') {
            expect(after).toMatchObject({
              state: 'BLOCKED',
              resumeState: 'CHANGES_REQUESTED',
              blockReason: 'older reason',
              version: session.version,
            });
            expect(eventsAfter).toBe(eventsBefore);
            continue;
          }

          expect(after).toMatchObject({
            state: 'BLOCKED',
            resumeState:
              beforeAcquire[state] ?? fallbackReleaseState(state) ?? state,
            blockReason: 'stuck on merge conflict',
            holderId: null,
            leaseExpiresAt: null,
            version: session.version + 1,
          });
          expect(eventsAfter).toBe(eventsBefore + 1);
          const event = await db.sessionEvent.findFirstOrThrow({
            where: { sessionId: session.id, event: 'BLOCKED' },
          });
          expect(event).toMatchObject({
            fromState: state,
            toState: 'BLOCKED',
            summary: 'stuck on merge conflict',
            agentId: actor.id,
          });
        }
      }
    } finally {
      await db.$disconnect();
    }
  }, 30_000);

  it('only lets Reviewer call RESUME and DROP, and DROP clears the lease', async () => {
    const db = createPrismaClient(temp.url);
    try {
      const { project, worker, reviewer } = await seedProject(db);
      const future = new Date(Date.now() + 60 * 60 * 1000);

      for (const state of [...UNFINISHED_STATES, ...TERMINAL_STATES]) {
        for (const role of ROLES) {
          const actor = role === 'WORKER' ? worker : reviewer;
          const changeName = `drop-${state.toLowerCase()}-${role.toLowerCase()}`;
          const session = await db.changeSession.create({
            data: {
              projectId: project.id,
              changeName,
              branch: `change/0001-${changeName}`,
              state,
              round: 2,
              expectedSha: sha(3),
              reportFile: null,
              holderId: isHoldingState(state) ? worker.id : null,
              leaseExpiresAt: isHoldingState(state) ? future : null,
            },
          });
          const outcome = await controlChange(db, actor, role, changeName, 'DROP', 'owner cancelled');
          const after = await db.changeSession.findUniqueOrThrow({ where: { id: session.id } });
          if (role === 'WORKER' || TERMINAL_STATES.includes(state)) {
            expect(outcome, `${state}/${role}`).toMatchObject({
              ok: false,
              code: 'INVALID_TRANSITION',
              currentState: state,
            });
            expect(after.state).toBe(state);
            expect(after.version).toBe(session.version);
            continue;
          }
          expect(outcome, `${state}/${role}`).toEqual({ ok: true, state: 'DROPPED' });
          expect(after).toMatchObject({
            state: 'DROPPED',
            holderId: null,
            leaseExpiresAt: null,
            version: session.version + 1,
          });
          const event = await db.sessionEvent.findFirstOrThrow({
            where: { sessionId: session.id, event: 'DROPPED' },
          });
          expect(event).toMatchObject({
            fromState: state,
            toState: 'DROPPED',
            summary: 'owner cancelled',
            agentId: reviewer.id,
          });
        }
      }

      const blocked = await db.changeSession.create({
        data: {
          projectId: project.id,
          changeName: 'resume-target',
          branch: 'change/0001-resume-target',
          state: 'BLOCKED',
          round: 2,
          expectedSha: sha(4),
          reportFile: null,
          consecutiveRejects: 3,
          resumeState: 'CHANGES_REQUESTED',
          blockReason: 'stuck',
        },
      });
      const workerResume = await controlChange(
        db,
        worker,
        'WORKER',
        'resume-target',
        'RESUME',
        'owner agreed',
      );
      expect(workerResume).toMatchObject({
        ok: false,
        code: 'INVALID_TRANSITION',
        currentState: 'BLOCKED',
      });
      expect((await db.changeSession.findUniqueOrThrow({ where: { id: blocked.id } })).state).toBe('BLOCKED');

      const reviewerResume = await controlChange(
        db,
        reviewer,
        'REVIEWER',
        'resume-target',
        'RESUME',
        'owner agreed',
      );
      expect(reviewerResume).toEqual({ ok: true, state: 'CHANGES_REQUESTED' });
      const afterResume = await db.changeSession.findUniqueOrThrow({ where: { id: blocked.id } });
      expect(afterResume).toMatchObject({
        state: 'CHANGES_REQUESTED',
        consecutiveRejects: 0,
        blockReason: null,
        resumeState: null,
        version: blocked.version + 1,
      });

      const notBlocked = await db.changeSession.create({
        data: {
          projectId: project.id,
          changeName: 'resume-not-blocked',
          branch: 'change/0001-resume-not-blocked',
          state: 'REVIEWING',
          round: 2,
          expectedSha: sha(5),
          reportFile: null,
          resumeState: 'CHANGES_REQUESTED',
        },
      });
      const wrongState = await controlChange(
        db,
        reviewer,
        'REVIEWER',
        'resume-not-blocked',
        'RESUME',
        'owner agreed',
      );
      expect(wrongState).toEqual({
        ok: false,
        code: 'INVALID_TRANSITION',
        currentState: 'REVIEWING',
      });
      expect((await db.changeSession.findUniqueOrThrow({ where: { id: notBlocked.id } })).state).toBe('REVIEWING');

      const noResumeState = await db.changeSession.create({
        data: {
          projectId: project.id,
          changeName: 'resume-no-target',
          branch: 'change/0001-resume-no-target',
          state: 'BLOCKED',
          round: 2,
          expectedSha: sha(6),
          reportFile: null,
          resumeState: null,
        },
      });
      const missingTarget = await controlChange(
        db,
        reviewer,
        'REVIEWER',
        'resume-no-target',
        'RESUME',
        'owner agreed',
      );
      expect(missingTarget).toEqual({
        ok: false,
        code: 'INVALID_TRANSITION',
        currentState: 'BLOCKED',
      });
      expect((await db.changeSession.findUniqueOrThrow({ where: { id: noResumeState.id } })).state).toBe('BLOCKED');
    } finally {
      await db.$disconnect();
    }
  }, 30_000);

  it('lets both roles BLOCK through MCP, clears the holder lease, and the old holder cannot hand off', async () => {
    const baseUrl = await startServer();
    await seedUser();
    const worker = await obtainToken(baseUrl, 'worker');
    const reviewer = await obtainToken(baseUrl, 'reviewer');
    const workerConn = await connectWithToken(`${baseUrl}/worker/mcp`, worker.accessToken);
    const reviewerConn = await connectWithToken(`${baseUrl}/reviewer/mcp`, reviewer.accessToken);
    try {
      const workerReg = await register(workerConn.client, {
        workspace: '/checkouts/worker',
        gitState: gitState('block-by-reviewer', 'SPEC_APPROVED', 1, 1),
      });
      const workerId = stringField(workerReg, 'agentId');
      const projectId = stringField(workerReg, 'projectId');
      const reviewerReg = await register(reviewerConn.client, {
        workspace: '/checkouts/reviewer',
      });
      const reviewerId = stringField(reviewerReg, 'agentId');

      await callTool(workerConn.client, 'dolphin_acquire', {
        agentId: workerId,
        changeName: 'block-by-reviewer',
      });
      const blocked = await callTool(
        reviewerConn.client,
        'dolphin_control',
        controlArgs(reviewerId, 'block-by-reviewer', 'BLOCK', 'branch diverged'),
      );
      expect(blocked.result.isError).not.toBe(true);
      expect(blocked.payload).toEqual({
        changeName: 'block-by-reviewer',
        state: 'BLOCKED',
      });

      const db1 = createPrismaClient(temp.url);
      try {
        const session = await db1.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId, changeName: 'block-by-reviewer' } },
        });
        expect(session).toMatchObject({
          state: 'BLOCKED',
          resumeState: 'READY_TO_BUILD',
          blockReason: 'branch diverged',
          holderId: null,
          leaseExpiresAt: null,
        });
      } finally {
        await db1.$disconnect();
      }

      const oldHeartbeat = await callTool(workerConn.client, 'dolphin_heartbeat', {
        agentId: workerId,
        changeName: 'block-by-reviewer',
      });
      expect(oldHeartbeat.result.isError).toBe(true);
      expect(oldHeartbeat.payload.code).toBe('LEASE_LOST');
      const oldHandoff = await callTool(
        workerConn.client,
        'dolphin_handoff',
        handoffArgs(workerId, 'block-by-reviewer', 'READY_FOR_REVIEW', 1, 2),
      );
      expect(oldHandoff.result.isError).toBe(true);
      expect(oldHandoff.payload.code).toBe('INVALID_TRANSITION');

      const again = await callTool(
        reviewerConn.client,
        'dolphin_control',
        controlArgs(reviewerId, 'block-by-reviewer', 'BLOCK', 'new reason should not replace'),
      );
      expect(again.result.isError).not.toBe(true);
      expect(again.payload).toEqual({
        changeName: 'block-by-reviewer',
        state: 'BLOCKED',
      });
      const db2 = createPrismaClient(temp.url);
      try {
        const session = await db2.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId, changeName: 'block-by-reviewer' } },
        });
        expect(session.blockReason).toBe('branch diverged');
        expect(await db2.sessionEvent.count({ where: { sessionId: session.id, event: 'BLOCKED' } })).toBe(1);
      } finally {
        await db2.$disconnect();
      }

      await callTool(reviewerConn.client, 'dolphin_control', controlArgs(reviewerId, 'block-by-reviewer', 'RESUME'));
      const resumedAcquire = await callTool(workerConn.client, 'dolphin_acquire', {
        agentId: workerId,
        changeName: 'block-by-reviewer',
      });
      expect(resumedAcquire.payload).toMatchObject({ claimed: true, state: 'BUILDING' });

      // Worker can also BLOCK, including a change Reviewer currently holds.
      await register(reviewerConn.client, {
        workspace: '/checkouts/reviewer',
        gitState: gitState('block-by-worker', 'READY_FOR_REVIEW', 1, 10),
      });
      await callTool(reviewerConn.client, 'dolphin_acquire', {
        agentId: reviewerId,
        changeName: 'block-by-worker',
      });
      const workerBlock = await callTool(
        workerConn.client,
        'dolphin_control',
        controlArgs(workerId, 'block-by-worker', 'BLOCK', 'sha missing on origin'),
      );
      expect(workerBlock.result.isError).not.toBe(true);
      expect(workerBlock.payload).toEqual({
        changeName: 'block-by-worker',
        state: 'BLOCKED',
      });
      const db3 = createPrismaClient(temp.url);
      try {
        const session = await db3.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId, changeName: 'block-by-worker' } },
        });
        expect(session).toMatchObject({
          state: 'BLOCKED',
          resumeState: 'READY_FOR_REVIEW',
          blockReason: 'sha missing on origin',
          holderId: null,
          leaseExpiresAt: null,
        });
      } finally {
        await db3.$disconnect();
      }
      const reviewerHeartbeat = await callTool(reviewerConn.client, 'dolphin_heartbeat', {
        agentId: reviewerId,
        changeName: 'block-by-worker',
      });
      expect(reviewerHeartbeat.result.isError).toBe(true);
      expect(reviewerHeartbeat.payload.code).toBe('LEASE_LOST');
      const reviewerHandoff = await callTool(
        reviewerConn.client,
        'dolphin_handoff',
        handoffArgs(reviewerId, 'block-by-worker', 'CHANGES_REQUESTED', 1, 11),
      );
      expect(reviewerHandoff.result.isError).toBe(true);
      expect(reviewerHandoff.payload.code).toBe('INVALID_TRANSITION');
    } finally {
      await workerConn.client.close();
      await workerConn.transport.close();
      await reviewerConn.client.close();
      await reviewerConn.transport.close();
    }
  }, 20_000);

  it('rejects RESUME and DROP for Worker, lets Reviewer DROP and blocks the old holder handoff, and scopes control to the agent project', async () => {
    const baseUrl = await startServer();
    await seedUser();
    const worker = await obtainToken(baseUrl, 'worker');
    const reviewer = await obtainToken(baseUrl, 'reviewer');
    const workerConn = await connectWithToken(`${baseUrl}/worker/mcp`, worker.accessToken);
    const reviewerConn = await connectWithToken(`${baseUrl}/reviewer/mcp`, reviewer.accessToken);
    try {
      const workerReg = await register(workerConn.client, {
        workspace: '/checkouts/worker',
        gitState: gitState('role-check', 'READY_FOR_REVIEW', 1, 1),
      });
      const workerId = stringField(workerReg, 'agentId');
      const projectId = stringField(workerReg, 'projectId');
      const reviewerReg = await register(reviewerConn.client, {
        workspace: '/checkouts/reviewer',
        gitState: gitState('other-project-change', 'READY_FOR_REVIEW', 1, 30),
        repoUrl: 'https://github.com/Org/Other.git',
      });
      const reviewerOtherId = stringField(reviewerReg, 'agentId');

      const reviewerSameReg = await register(reviewerConn.client, {
        workspace: '/checkouts/reviewer-demo',
      });
      const reviewerId = stringField(reviewerSameReg, 'agentId');

      await callTool(reviewerConn.client, 'dolphin_control', controlArgs(reviewerId, 'role-check', 'BLOCK', 'stuck'));
      const workerResume = await callTool(
        workerConn.client,
        'dolphin_control',
        controlArgs(workerId, 'role-check', 'RESUME', 'let me in'),
      );
      expect(workerResume.result.isError).toBe(true);
      expect(workerResume.payload.code).toBe('INVALID_TRANSITION');
      const workerDrop = await callTool(
        workerConn.client,
        'dolphin_control',
        controlArgs(workerId, 'role-check', 'DROP', 'let me drop'),
      );
      expect(workerDrop.result.isError).toBe(true);
      expect(workerDrop.payload.code).toBe('INVALID_TRANSITION');

      const dbBlocked = createPrismaClient(temp.url);
      try {
        const session = await dbBlocked.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId, changeName: 'role-check' } },
        });
        expect(session.state).toBe('BLOCKED');
      } finally {
        await dbBlocked.$disconnect();
      }

      const reviewerResume = await callTool(
        reviewerConn.client,
        'dolphin_control',
        controlArgs(reviewerId, 'role-check', 'RESUME', 'owner agreed'),
      );
      expect(reviewerResume.result.isError).not.toBe(true);
      expect(reviewerResume.payload.state).toBe('READY_FOR_REVIEW');

      const acquired = await callTool(reviewerConn.client, 'dolphin_acquire', {
        agentId: reviewerId,
        changeName: 'role-check',
      });
      expect(acquired.payload).toMatchObject({ claimed: true, state: 'REVIEWING' });

      const dropped = await callTool(
        reviewerConn.client,
        'dolphin_control',
        controlArgs(reviewerId, 'role-check', 'DROP', 'owner cancelled'),
      );
      expect(dropped.result.isError).not.toBe(true);
      expect(dropped.payload).toEqual({ changeName: 'role-check', state: 'DROPPED' });

      const dbDropped = createPrismaClient(temp.url);
      try {
        const session = await dbDropped.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId, changeName: 'role-check' } },
        });
        expect(session).toMatchObject({
          state: 'DROPPED',
          holderId: null,
          leaseExpiresAt: null,
        });
      } finally {
        await dbDropped.$disconnect();
      }

      const oldHeartbeat = await callTool(reviewerConn.client, 'dolphin_heartbeat', {
        agentId: reviewerId,
        changeName: 'role-check',
      });
      expect(oldHeartbeat.result.isError).toBe(true);
      expect(oldHeartbeat.payload.code).toBe('LEASE_LOST');
      const oldHandoff = await callTool(
        reviewerConn.client,
        'dolphin_handoff',
        handoffArgs(reviewerId, 'role-check', 'CHANGES_REQUESTED', 1, 2),
      );
      expect(oldHandoff.result.isError).toBe(true);
      expect(oldHandoff.payload.code).toBe('INVALID_TRANSITION');

      // A different project cannot touch those changes.
      const crossProject = await callTool(
        reviewerConn.client,
        'dolphin_control',
        controlArgs(reviewerOtherId, 'role-check', 'BLOCK', 'wrong scope'),
      );
      expect(crossProject.result.isError).toBe(true);
      expect(crossProject.payload.code).toBe('INVALID_ARGUMENT');
      const crossFromWorker = await callTool(
        workerConn.client,
        'dolphin_control',
        controlArgs(workerId, 'other-project-change', 'BLOCK', 'wrong scope'),
      );
      expect(crossFromWorker.result.isError).toBe(true);
      expect(crossFromWorker.payload.code).toBe('INVALID_ARGUMENT');

      const unknown = await callTool(
        reviewerConn.client,
        'dolphin_control',
        controlArgs('not-a-real-agent', 'role-check', 'DROP', 'unknown'),
      );
      expect(unknown.result.isError).toBe(true);
      expect(unknown.payload.code).toBe('UNKNOWN_AGENT');
    } finally {
      await workerConn.client.close();
      await workerConn.transport.close();
      await reviewerConn.client.close();
      await reviewerConn.transport.close();
    }
  }, 20_000);
});

describe('control races across processes', () => {
  it('lets 5 processes BLOCK the same change: same result and one BLOCKED event', async () => {
    const db = createPrismaClient(temp.url);
    let agentId: string;
    let sessionId: string;
    try {
      const { project, reviewer } = await seedProject(db);
      agentId = reviewer.id;
      const session = await db.changeSession.create({
        data: {
          projectId: project.id,
          changeName: 'race-block',
          branch: 'change/0001-race-block',
          state: 'BUILDING',
          round: 1,
          expectedSha: sha(1),
          reportFile: null,
          holderId: reviewer.id,
          leaseExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
        },
      });
      sessionId = session.id;
    } finally {
      await db.$disconnect();
    }

    const results = await runProcesses<
      {
        agentId: string;
        role: 'REVIEWER';
        changeName: string;
        action: 'BLOCK';
        reason: string;
      },
      { pid: number; ok: boolean; state?: string; code?: string }
    >({
      script: CONTROL_FIXTURE,
      inputs: Array.from({ length: 5 }, (_, index) => ({
        agentId,
        role: 'REVIEWER' as const,
        changeName: 'race-block',
        action: 'BLOCK' as const,
        reason: `stuck from process ${index}`,
      })),
      env: { DATABASE_URL: temp.url },
    });

    expect(new Set(results.map((result) => result.output.pid)).size).toBe(5);
    for (const result of results) {
      expect(result.output).toMatchObject({ ok: true, state: 'BLOCKED' });
    }

    const check = createPrismaClient(temp.url);
    try {
      const session = await check.changeSession.findUniqueOrThrow({ where: { id: sessionId } });
      expect(session).toMatchObject({
        state: 'BLOCKED',
        resumeState: 'READY_TO_BUILD',
        holderId: null,
        leaseExpiresAt: null,
        version: 2,
      });
      expect(
        await check.sessionEvent.count({ where: { sessionId, event: 'BLOCKED' } }),
      ).toBe(1);
    } finally {
      await check.$disconnect();
    }
  });

  it('lets 5 processes race the third reject: one BLOCKED transition and the counter increments once', async () => {
    const db = createPrismaClient(temp.url);
    let reviewerId: string;
    let sessionId: string;
    try {
      const { project, reviewer } = await seedProject(db);
      reviewerId = reviewer.id;
      const session = await db.changeSession.create({
        data: {
          projectId: project.id,
          changeName: 'race-reject',
          branch: 'change/0001-race-reject',
          state: 'REVIEWING',
          round: 3,
          expectedSha: sha(20),
          reportFile: null,
          consecutiveRejects: 2,
          holderId: reviewer.id,
          leaseExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
        },
      });
      sessionId = session.id;
    } finally {
      await db.$disconnect();
    }

    const results = await runProcesses<
      {
        agentId: string;
        role: 'REVIEWER';
        handoff: {
          changeName: string;
          branch: string;
          commitSha: string;
          event: string;
          round: number;
          reportFile: string;
          summary: string;
        };
      },
      {
        pid: number;
        ok: boolean;
        state?: string;
        nextTurn?: string;
        code?: string;
        currentState?: string;
      }
    >({
      script: HANDOFF_FIXTURE,
      inputs: Array.from({ length: 5 }, (_, index) => ({
        agentId: reviewerId,
        role: 'REVIEWER' as const,
        handoff: {
          changeName: 'race-reject',
          branch: 'change/0001-race-reject',
          commitSha: sha(100 + index),
          event: 'CHANGES_REQUESTED',
          round: 3,
          reportFile: 'openspec/changes/race-reject/report.md',
          summary: `reject from process ${index}`,
        },
      })),
      env: { DATABASE_URL: temp.url },
    });

    expect(new Set(results.map((result) => result.output.pid)).size).toBe(5);
    const winners = results.filter((result) => result.output.ok);
    expect(winners).toHaveLength(1);
    expect(winners[0]!.output).toMatchObject({
      ok: true,
      state: 'BLOCKED',
      round: 3,
      nextTurn: 'OWNER',
    });
    for (const result of results.filter((r) => !r.output.ok)) {
      expect(result.output).toMatchObject({
        ok: false,
        code: 'INVALID_TRANSITION',
        currentState: 'BLOCKED',
      });
    }

    const check = createPrismaClient(temp.url);
    try {
      const session = await check.changeSession.findUniqueOrThrow({ where: { id: sessionId } });
      expect(session).toMatchObject({
        state: 'BLOCKED',
        consecutiveRejects: 3,
        resumeState: 'CHANGES_REQUESTED',
        holderId: null,
        leaseExpiresAt: null,
        version: 2,
      });
      expect(await check.sessionEvent.count({ where: { sessionId } })).toBe(1);
    } finally {
      await check.$disconnect();
    }
  });
});
