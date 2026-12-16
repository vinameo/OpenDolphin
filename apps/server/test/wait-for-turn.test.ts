import 'reflect-metadata';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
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
import {
  ChangeEventBus,
  InMemoryChangeEventBus,
} from '../src/coordinator/change-event-bus.js';
import { ownerActionFor } from '../src/notifications/message.js';
import { createPrismaClient } from '../src/prisma/client.js';
import { createTempDatabase, type TempDatabase } from './helpers/multi-process.js';

const REDIRECT_URI = 'https://antigravity.google/oauth-callback';
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const PASSWORD = 'correct-horse-battery-staple';
const JWT_SECRET = '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0';
const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.resolve(SERVER_ROOT, '../..');
const DOLPHIN_SCRIPT = path.join(REPO_ROOT, 'scripts', 'dolphin', 'dolphin.py');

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

async function startServer(extraEnv: Record<string, string> = {}): Promise<{
  baseUrl: string;
  app: NestExpressApplication;
}> {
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
  return { baseUrl, app };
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
  const reqId = location.searchParams.get('reqId') ?? location.searchParams.get('req_id');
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

const REPO_A = 'https://github.com/Org/Demo.git';

async function register(
  client: Client,
  workspace: string,
  extra: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const result = await client.callTool({
    name: 'dolphin_register',
    arguments: {
      repoUrl: REPO_A,
      hostname: 'machine-1',
      workspace,
      baseBranch: 'production',
      mergeBranch: 'develop',
      ...extra,
    },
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

async function setSession(
  projectId: string,
  changeName: string,
  data: Record<string, unknown>,
): Promise<void> {
  const db = createPrismaClient(temp.url);
  try {
    await db.changeSession.update({
      where: { projectId_changeName: { projectId, changeName } },
      data: data as Parameters<typeof db.changeSession.update>[0]['data'],
    });
  } finally {
    await db.$disconnect();
  }
  return undefined;
}

async function createChange(
  client: Client,
  workspace: string,
  changeName: string,
  event: string,
  seed: number,
): Promise<Record<string, unknown>> {
  return register(client, workspace, {
    gitState: gitState(changeName, event, 1, seed),
  });
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2000,
  intervalMs = 10,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  if (!predicate()) throw new Error('Timed out waiting for condition');
}

function findKitScripts(): string {
  const configured = process.env.DOLPHIN_KIT_REPO;
  const kit = configured ? path.resolve(configured) : path.resolve(REPO_ROOT, '..', 'OpenSpec-Workflow-Kit');
  for (const rel of ['kit/openspec/scripts', 'openspec/scripts']) {
    const candidate = path.join(kit, rel);
    if (existsSync(path.join(candidate, 'wfconfig.py'))) return candidate;
  }
  throw new Error(`wfconfig.py not found in ${kit} (set DOLPHIN_KIT_REPO)`);
}

interface PythonWait {
  child: ChildProcess;
  stdout: string;
  stderr: string;
  exited: Promise<number>;
}

function startPythonWait(url: string, ticket: string): PythonWait {
  const child = spawn(
    'python3',
    [DOLPHIN_SCRIPT, 'wait', '--url', url, '--ticket', ticket],
    {
      env: { ...process.env, PYTHONPATH: findKitScripts() },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const state: PythonWait = {
    child,
    stdout: '',
    stderr: '',
    exited: new Promise((resolve) => {
      child.on('close', (code) => resolve(code ?? -1));
    }),
  };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => { state.stdout += chunk; });
  child.stderr.on('data', (chunk: string) => { state.stderr += chunk; });
  return state;
}

describe('dolphin_wait', () => {
  it('follows the Worker status table, ownerAction, checkAfterSec and stays under 1 second', async () => {
    const { baseUrl } = await startServer();
    await seedUser();
    const workerToken = await obtainToken(baseUrl, 'worker');
    const conn = await connectWithToken(`${baseUrl}/worker/mcp`, workerToken.accessToken);
    try {
      const first = await register(conn.client, '/worker', {
        gitState: gitState('seed-change', 'SPEC_APPROVED', 1, 1),
      });
      const agentId = stringField(first, 'agentId');
      const projectId = stringField(first, 'projectId');
      const other = await register(conn.client, '/worker-other', {
        gitState: gitState('held-by-other', 'SPEC_APPROVED', 1, 99),
      });
      const otherAgentId = stringField(other, 'agentId');

      const cases: {
        changeName: string;
        setup: () => Promise<unknown>;
        status: string;
        state?: string;
        ownerAction?: string;
      }[] = [
        {
          changeName: 'ready-build',
          setup: async () => createChange(conn.client, '/worker', 'ready-build', 'SPEC_APPROVED', 2),
          status: 'ACTION_REQUIRED',
          state: 'READY_TO_BUILD',
        },
        {
          changeName: 'changes-req',
          setup: async () => createChange(conn.client, '/worker', 'changes-req', 'CHANGES_REQUESTED', 3),
          status: 'ACTION_REQUIRED',
          state: 'CHANGES_REQUESTED',
        },
        {
          changeName: 'owner-feedback',
          setup: async () => createChange(conn.client, '/worker', 'owner-feedback', 'OWNER_FEEDBACK', 4),
          status: 'ACTION_REQUIRED',
          state: 'OWNER_FEEDBACK',
        },
        {
          changeName: 'building-mine',
          setup: async () => {
            await createChange(conn.client, '/worker', 'building-mine', 'SPEC_APPROVED', 5);
            await setSession(projectId, 'building-mine', {
              state: 'BUILDING',
              holderId: agentId,
              leaseExpiresAt: new Date(Date.now() + 60_000),
            });
          },
          status: 'ACTION_REQUIRED',
          state: 'BUILDING',
        },
        {
          changeName: 'fixing-mine',
          setup: async () => {
            await createChange(conn.client, '/worker', 'fixing-mine', 'CHANGES_REQUESTED', 6);
            await setSession(projectId, 'fixing-mine', {
              state: 'FIXING',
              holderId: agentId,
              leaseExpiresAt: new Date(Date.now() + 60_000),
            });
          },
          status: 'ACTION_REQUIRED',
          state: 'FIXING',
        },
        {
          changeName: 'building-other',
          setup: async () => {
            await createChange(conn.client, '/worker', 'building-other', 'SPEC_APPROVED', 7);
            await setSession(projectId, 'building-other', {
              state: 'BUILDING',
              holderId: otherAgentId,
              leaseExpiresAt: new Date(Date.now() + 60_000),
            });
          },
          status: 'WAIT',
          state: 'BUILDING',
        },
        {
          changeName: 'building-expired',
          setup: async () => {
            await createChange(conn.client, '/worker', 'building-expired', 'SPEC_APPROVED', 8);
            await setSession(projectId, 'building-expired', {
              state: 'BUILDING',
              holderId: otherAgentId,
              leaseExpiresAt: new Date(Date.now() - 1000),
            });
          },
          status: 'ACTION_REQUIRED',
          state: 'BUILDING',
        },
        {
          changeName: 'waiting-repair',
          setup: async () => {
            await createChange(conn.client, '/worker', 'waiting-repair', 'SPEC_APPROVED', 9);
            await setSession(projectId, 'waiting-repair', {
              state: 'BUILDING',
              holderId: null,
              leaseExpiresAt: null,
            });
          },
          status: 'ACTION_REQUIRED',
          state: 'BUILDING',
        },
        {
          changeName: 'in-review',
          setup: async () => createChange(conn.client, '/worker', 'in-review', 'READY_FOR_REVIEW', 10),
          status: 'WAIT',
          state: 'READY_FOR_REVIEW',
        },
        {
          changeName: 'approved',
          setup: async () => createChange(conn.client, '/worker', 'approved', 'APPROVED', 11),
          status: 'WAIT',
          state: 'APPROVED',
          ownerAction: ownerActionFor('APPROVED'),
        },
        {
          changeName: 'in-uat',
          setup: async () => createChange(conn.client, '/worker', 'in-uat', 'MERGED_FOR_UAT', 12),
          status: 'WAIT',
          state: 'IN_UAT',
          ownerAction: ownerActionFor('IN_UAT'),
        },
        {
          changeName: 'release-pr',
          setup: async () => createChange(conn.client, '/worker', 'release-pr', 'RELEASE_PR', 13),
          status: 'TERMINAL',
          state: 'RELEASE_PR',
        },
        {
          changeName: 'blocked',
          setup: async () => {
            await createChange(conn.client, '/worker', 'blocked', 'SPEC_APPROVED', 14);
            await setSession(projectId, 'blocked', { state: 'BLOCKED' });
          },
          status: 'WAIT',
          state: 'BLOCKED',
          ownerAction: ownerActionFor('BLOCKED'),
        },
        {
          changeName: 'done',
          setup: async () => createChange(conn.client, '/worker', 'done', 'DONE', 15),
          status: 'TERMINAL',
          state: 'DONE',
        },
        {
          changeName: 'dropped',
          setup: async () => {
            await createChange(conn.client, '/worker', 'dropped', 'SPEC_APPROVED', 16);
            await setSession(projectId, 'dropped', { state: 'DROPPED' });
          },
          status: 'TERMINAL',
          state: 'DROPPED',
        },
      ];

      for (const item of cases) {
        await item.setup();
        const started = Date.now();
        const { result, payload } = await callTool(conn.client, 'dolphin_wait', {
          agentId,
          changeName: item.changeName,
        });
        expect(Date.now() - started).toBeLessThan(1000);
        expect(result.isError).not.toBe(true);
        expect(payload).toMatchObject({
          status: item.status,
          changeName: item.changeName,
          state: item.state,
        });
        if (item.ownerAction) expect(payload.ownerAction).toBe(item.ownerAction);
        else expect(payload.ownerAction).toBeUndefined();
        if (item.status === 'WAIT') {
          expect(payload.ticket).toMatch(/^dt_/);
          expect(payload.turnUrl).toBe(`${baseUrl}/api/turn`);
          expect([300, 600, 1200]).toContain(payload.checkAfterSec);
        } else {
          expect(payload.ticket).toBeUndefined();
          expect(payload.turnUrl).toBeUndefined();
          expect(payload.checkAfterSec).toBeUndefined();
        }
      }

      // Reopened by the owner before the release PR was merged: the Worker gets its turn again.
      await createChange(conn.client, '/worker', 'release-pr', 'OWNER_FEEDBACK', 17);
      const reopened = await callTool(conn.client, 'dolphin_wait', { agentId, changeName: 'release-pr' });
      expect(reopened.payload).toMatchObject({ status: 'ACTION_REQUIRED', state: 'OWNER_FEEDBACK' });

      const missing = await callTool(conn.client, 'dolphin_wait', { agentId });
      expect(missing.result.isError).toBe(true);
      expect(missing.payload.code).toBe('INVALID_ARGUMENT');
    } finally {
      await conn.client.close();
      await conn.transport.close();
    }
  });

  it('computes checkAfterSec from the time the change has been in the current state', async () => {
    const { baseUrl } = await startServer();
    await seedUser();
    const workerToken = await obtainToken(baseUrl, 'worker');
    const conn = await connectWithToken(`${baseUrl}/worker/mcp`, workerToken.accessToken);
    try {
      const reg = await register(conn.client, '/worker', {
        gitState: gitState('timed', 'MERGED_FOR_UAT', 1, 1),
      });
      const agentId = stringField(reg, 'agentId');
      const projectId = stringField(reg, 'projectId');
      const now = Date.now();
      for (const [minutes, expected] of [[1, 300], [6, 600], [16, 1200]] as const) {
        await setSession(projectId, 'timed', {
          readyAt: new Date(now - minutes * 60 * 1000),
        });
        const { payload } = await callTool(conn.client, 'dolphin_wait', {
          agentId,
          changeName: 'timed',
        });
        expect(payload).toMatchObject({ status: 'WAIT', checkAfterSec: expected });
      }
    } finally {
      await conn.client.close();
      await conn.transport.close();
    }
  });

  it('follows the Reviewer Pinned status table for both roles and modes', async () => {
    const { baseUrl } = await startServer();
    await seedUser();
    const workerToken = await obtainToken(baseUrl, 'worker');
    const reviewerToken = await obtainToken(baseUrl, 'reviewer');
    const workerConn = await connectWithToken(`${baseUrl}/worker/mcp`, workerToken.accessToken);
    const reviewerConn = await connectWithToken(`${baseUrl}/reviewer/mcp`, reviewerToken.accessToken);
    try {
      const workerReg = await register(workerConn.client, '/worker', {
        gitState: gitState('seed', 'SPEC_APPROVED', 1, 1),
      });
      const projectId = stringField(workerReg, 'projectId');
      const reviewerReg = await register(reviewerConn.client, '/reviewer');
      const reviewerId = stringField(reviewerReg, 'agentId');
      const otherReviewer = await register(reviewerConn.client, '/reviewer-other');
      const otherReviewerId = stringField(otherReviewer, 'agentId');

      const cases: {
        changeName: string;
        setup: () => Promise<unknown>;
        status: string;
        state: string;
        ownerAction?: string;
      }[] = [
        {
          changeName: 'review-ready',
          setup: async () => createChange(workerConn.client, '/worker', 'review-ready', 'READY_FOR_REVIEW', 2),
          status: 'ACTION_REQUIRED',
          state: 'READY_FOR_REVIEW',
        },
        {
          changeName: 'reviewing-mine',
          setup: async () => {
            await createChange(workerConn.client, '/worker', 'reviewing-mine', 'READY_FOR_REVIEW', 3);
            await setSession(projectId, 'reviewing-mine', {
              state: 'REVIEWING',
              holderId: reviewerId,
              leaseExpiresAt: new Date(Date.now() + 60_000),
            });
          },
          status: 'ACTION_REQUIRED',
          state: 'REVIEWING',
        },
        {
          changeName: 'reviewing-other',
          setup: async () => {
            await createChange(workerConn.client, '/worker', 'reviewing-other', 'READY_FOR_REVIEW', 4);
            await setSession(projectId, 'reviewing-other', {
              state: 'REVIEWING',
              holderId: otherReviewerId,
              leaseExpiresAt: new Date(Date.now() + 60_000),
            });
          },
          status: 'WAIT',
          state: 'REVIEWING',
        },
        {
          changeName: 'reviewing-expired',
          setup: async () => {
            await createChange(workerConn.client, '/worker', 'reviewing-expired', 'READY_FOR_REVIEW', 5);
            await setSession(projectId, 'reviewing-expired', {
              state: 'REVIEWING',
              holderId: otherReviewerId,
              leaseExpiresAt: new Date(Date.now() - 1000),
            });
          },
          status: 'ACTION_REQUIRED',
          state: 'REVIEWING',
        },
        {
          changeName: 'reviewing-nobody',
          setup: async () => {
            await createChange(workerConn.client, '/worker', 'reviewing-nobody', 'READY_FOR_REVIEW', 6);
            await setSession(projectId, 'reviewing-nobody', {
              state: 'REVIEWING',
              holderId: null,
              leaseExpiresAt: null,
            });
          },
          status: 'ACTION_REQUIRED',
          state: 'REVIEWING',
        },
        {
          changeName: 'ready-build',
          setup: async () => createChange(workerConn.client, '/worker', 'ready-build', 'SPEC_APPROVED', 7),
          status: 'WAIT',
          state: 'READY_TO_BUILD',
        },
        {
          changeName: 'changes-req',
          setup: async () => createChange(workerConn.client, '/worker', 'changes-req', 'CHANGES_REQUESTED', 8),
          status: 'WAIT',
          state: 'CHANGES_REQUESTED',
        },
        {
          changeName: 'owner-feedback',
          setup: async () => createChange(workerConn.client, '/worker', 'owner-feedback', 'OWNER_FEEDBACK', 9),
          status: 'WAIT',
          state: 'OWNER_FEEDBACK',
        },
        {
          changeName: 'approved',
          setup: async () => createChange(workerConn.client, '/worker', 'approved', 'APPROVED', 10),
          status: 'OWNER_TURN',
          state: 'APPROVED',
          ownerAction: ownerActionFor('APPROVED'),
        },
        {
          changeName: 'in-uat',
          setup: async () => createChange(workerConn.client, '/worker', 'in-uat', 'MERGED_FOR_UAT', 11),
          status: 'OWNER_TURN',
          state: 'IN_UAT',
          ownerAction: ownerActionFor('IN_UAT'),
        },
        {
          changeName: 'release-pr',
          setup: async () => createChange(workerConn.client, '/worker', 'release-pr', 'RELEASE_PR', 12),
          status: 'OWNER_TURN',
          state: 'RELEASE_PR',
          ownerAction: ownerActionFor('RELEASE_PR'),
        },
        {
          changeName: 'blocked',
          setup: async () => {
            await createChange(workerConn.client, '/worker', 'blocked', 'SPEC_APPROVED', 13);
            await setSession(projectId, 'blocked', { state: 'BLOCKED' });
          },
          status: 'OWNER_TURN',
          state: 'BLOCKED',
          ownerAction: ownerActionFor('BLOCKED'),
        },
        {
          changeName: 'done',
          setup: async () => createChange(workerConn.client, '/worker', 'done', 'DONE', 14),
          status: 'TERMINAL',
          state: 'DONE',
        },
        {
          changeName: 'dropped',
          setup: async () => {
            await createChange(workerConn.client, '/worker', 'dropped', 'SPEC_APPROVED', 15);
            await setSession(projectId, 'dropped', { state: 'DROPPED' });
          },
          status: 'TERMINAL',
          state: 'DROPPED',
        },
      ];

      for (const item of cases) {
        await item.setup();
        const started = Date.now();
        const { result, payload } = await callTool(reviewerConn.client, 'dolphin_wait', {
          agentId: reviewerId,
          changeName: item.changeName,
        });
        expect(Date.now() - started).toBeLessThan(1000);
        expect(result.isError).not.toBe(true);
        expect(payload).toMatchObject({
          status: item.status,
          changeName: item.changeName,
          state: item.state,
        });
        if (item.ownerAction) expect(payload.ownerAction).toBe(item.ownerAction);
        else expect(payload.ownerAction).toBeUndefined();
        if (item.status === 'WAIT') {
          expect(payload.ticket).toMatch(/^dt_/);
          expect(payload.turnUrl).toBe(`${baseUrl}/api/turn`);
          expect([300, 600, 1200]).toContain(payload.checkAfterSec);
        } else {
          expect(payload.ticket).toBeUndefined();
          expect(payload.checkAfterSec).toBeUndefined();
        }
      }

      await setSession(projectId, 'reviewing-other', {
        readyAt: new Date(Date.now() - 6 * 60 * 1000),
      });
      const timed = await callTool(reviewerConn.client, 'dolphin_wait', {
        agentId: reviewerId,
        changeName: 'reviewing-other',
      });
      expect(timed.payload).toMatchObject({ status: 'WAIT', checkAfterSec: 600 });
    } finally {
      await workerConn.client.close();
      await workerConn.transport.close();
      await reviewerConn.client.close();
      await reviewerConn.transport.close();
    }
  });

  it('follows the Reviewer Pool table and keeps every agent inside its own project and change', async () => {
    const { baseUrl } = await startServer();
    await seedUser();
    const workerToken = await obtainToken(baseUrl, 'worker');
    const reviewerToken = await obtainToken(baseUrl, 'reviewer');
    const workerConn = await connectWithToken(`${baseUrl}/worker/mcp`, workerToken.accessToken);
    const reviewerConn = await connectWithToken(`${baseUrl}/reviewer/mcp`, reviewerToken.accessToken);
    try {
      const pool = await register(reviewerConn.client, '/pool-main');
      const poolId = stringField(pool, 'agentId');
      const poolProjectId = stringField(pool, 'projectId');

      const empty = await callTool(reviewerConn.client, 'dolphin_wait', { agentId: poolId });
      expect(empty.payload).toMatchObject({ status: 'WAIT', checkAfterSec: 300 });
      expect(empty.payload.ticket).toMatch(/^dt_/);

      const workerReg = await register(workerConn.client, '/worker-main', {
        gitState: gitState('pool-change', 'READY_FOR_REVIEW', 1, 2),
      });
      expect(stringField(workerReg, 'projectId')).toBe(poolProjectId);

      const ready = await callTool(reviewerConn.client, 'dolphin_wait', { agentId: poolId });
      expect(ready.payload).toMatchObject({
        status: 'ACTION_REQUIRED',
        changeName: 'pool-change',
        state: 'READY_FOR_REVIEW',
      });

      await setSession(poolProjectId, 'pool-change', {
        state: 'REVIEWING',
        holderId: stringField(workerReg, 'agentId'),
        leaseExpiresAt: new Date(Date.now() + 60_000),
      });
      const held = await callTool(reviewerConn.client, 'dolphin_wait', { agentId: poolId });
      expect(held.payload).toMatchObject({ status: 'WAIT', checkAfterSec: 300 });

      await setSession(poolProjectId, 'pool-change', {
        readyAt: new Date(Date.now() - 16 * 60 * 1000),
      });
      const heldLong = await callTool(reviewerConn.client, 'dolphin_wait', { agentId: poolId });
      expect(heldLong.payload).toMatchObject({ status: 'WAIT', checkAfterSec: 1200 });

      await setSession(poolProjectId, 'pool-change', {
        leaseExpiresAt: new Date(Date.now() - 1000),
      });
      const expired = await callTool(reviewerConn.client, 'dolphin_wait', { agentId: poolId });
      expect(expired.payload).toMatchObject({
        status: 'ACTION_REQUIRED',
        changeName: 'pool-change',
        state: 'REVIEWING',
      });

      await setSession(poolProjectId, 'pool-change', {
        state: 'APPROVED',
        holderId: null,
        leaseExpiresAt: null,
      });
      const owner = await callTool(reviewerConn.client, 'dolphin_wait', { agentId: poolId });
      expect(owner.payload).toMatchObject({
        status: 'WAIT',
        changeName: 'pool-change',
        state: 'APPROVED',
      });
      expect(owner.payload.ticket).toMatch(/^dt_/);

      await setSession(poolProjectId, 'pool-change', { state: 'BUILDING' });
      const unfinished = await callTool(reviewerConn.client, 'dolphin_wait', { agentId: poolId });
      expect(unfinished.payload).toMatchObject({
        status: 'WAIT',
        changeName: 'pool-change',
        state: 'BUILDING',
      });

      // Project scoping: a ready change in another project does not wake this Pool reviewer.
      const otherWorker = await register(workerConn.client, '/worker-other-project', {
        repoUrl: 'https://github.com/Org/Other.git',
        gitState: gitState('other-change', 'READY_FOR_REVIEW', 1, 3),
      });
      const otherProjectId = stringField(otherWorker, 'projectId');
      expect(otherProjectId).not.toBe(poolProjectId);
      const stillWaiting = await callTool(reviewerConn.client, 'dolphin_wait', { agentId: poolId });
      expect(stillWaiting.payload.status).toBe('WAIT');

      // Pinned Reviewer also ignores another change in the same project.
      const pinned = await register(reviewerConn.client, '/pinned-scope');
      const pinnedId = stringField(pinned, 'agentId');
      const pinnedWait = await callTool(reviewerConn.client, 'dolphin_wait', {
        agentId: pinnedId,
        changeName: 'pool-change',
      });
      expect(pinnedWait.payload).toMatchObject({ status: 'WAIT', state: 'BUILDING' });

      await setSession(poolProjectId, 'pool-change', { state: 'DONE' });
      const terminal = await callTool(reviewerConn.client, 'dolphin_wait', { agentId: poolId });
      expect(terminal.payload).toMatchObject({ status: 'WAIT', checkAfterSec: 300 });
      expect(terminal.payload.ticket).toMatch(/^dt_/);

      const noProjectChange = await callTool(workerConn.client, 'dolphin_wait', {
        agentId: stringField(otherWorker, 'agentId'),
        changeName: 'pool-change',
      });
      expect(noProjectChange.payload.status).toBe('WAIT');
    } finally {
      await workerConn.client.close();
      await workerConn.transport.close();
      await reviewerConn.client.close();
      await reviewerConn.transport.close();
    }
  });

  it('rejects an agentId from another grant for both roles with UNKNOWN_AGENT', async () => {
    const { baseUrl } = await startServer();
    await seedUser();
    const workerToken = await obtainToken(baseUrl, 'worker');
    const reviewerToken = await obtainToken(baseUrl, 'reviewer');
    const workerConn = await connectWithToken(`${baseUrl}/worker/mcp`, workerToken.accessToken);
    const reviewerConn = await connectWithToken(`${baseUrl}/reviewer/mcp`, reviewerToken.accessToken);
    try {
      const workerReg = await register(workerConn.client, '/worker', {
        gitState: gitState('scope', 'SPEC_APPROVED', 1, 1),
      });
      const reviewerReg = await register(reviewerConn.client, '/reviewer');
      const workerId = stringField(workerReg, 'agentId');
      const reviewerId = stringField(reviewerReg, 'agentId');

      const workerUsingReviewer = await callTool(workerConn.client, 'dolphin_wait', {
        agentId: reviewerId,
        changeName: 'scope',
      });
      expect(workerUsingReviewer.result.isError).toBe(true);
      expect(workerUsingReviewer.payload.code).toBe('UNKNOWN_AGENT');

      const reviewerUsingWorker = await callTool(reviewerConn.client, 'dolphin_wait', {
        agentId: workerId,
      });
      expect(reviewerUsingWorker.result.isError).toBe(true);
      expect(reviewerUsingWorker.payload.code).toBe('UNKNOWN_AGENT');
    } finally {
      await workerConn.client.close();
      await workerConn.transport.close();
      await reviewerConn.client.close();
      await reviewerConn.transport.close();
    }
  });
});

describe('/api/turn tickets and waking', () => {
  it('stores only sha256, replaces old tickets and enforces endpoint separation', async () => {
    const { baseUrl } = await startServer();
    await seedUser();
    const workerToken = await obtainToken(baseUrl, 'worker');
    const reviewerToken = await obtainToken(baseUrl, 'reviewer');
    const workerConn = await connectWithToken(`${baseUrl}/worker/mcp`, workerToken.accessToken);
    const reviewerConn = await connectWithToken(`${baseUrl}/reviewer/mcp`, reviewerToken.accessToken);
    try {
      const workerReg = await register(workerConn.client, '/worker', {
        gitState: gitState('ticket-change', 'MERGED_FOR_UAT', 1, 1),
      });
      const workerId = stringField(workerReg, 'agentId');
      const projectId = stringField(workerReg, 'projectId');
      const reviewerReg = await register(reviewerConn.client, '/reviewer');
      const reviewerId = stringField(reviewerReg, 'agentId');

      const workerWait = await callTool(workerConn.client, 'dolphin_wait', {
        agentId: workerId,
        changeName: 'ticket-change',
      });
      const ticket = stringField(workerWait.payload, 'ticket');
      expect(ticket).toMatch(/^dt_/);

      const db = createPrismaClient(temp.url);
      try {
        const agent = await db.agentInstance.findUniqueOrThrow({ where: { id: workerId } });
        expect(agent.waitTicketHash).toBe(createHash('sha256').update(ticket).digest('hex'));
        expect(agent.waitTicketHash).not.toBe(ticket);
        expect(agent.waitChangeName).toBe('ticket-change');
        const ttl = agent.waitTicketExpiresAt!.getTime() - Date.now();
        expect(ttl).toBeGreaterThan(6.9 * 24 * 60 * 60 * 1000);
        expect(ttl).toBeLessThan(7.1 * 24 * 60 * 60 * 1000);
      } finally {
        await db.$disconnect();
      }

      const ok = await fetch(`${baseUrl}/api/turn?hold=0`, {
        headers: { Authorization: `Bearer ${ticket}` },
      });
      expect(ok.status).toBe(200);
      const body = await jsonObject(ok);
      expect(body).toMatchObject({ status: 'WAIT', changeName: 'ticket-change' });
      expect(body.ticket).toBeUndefined();

      // Replacing the ticket invalidates the old one.
      const secondWait = await callTool(workerConn.client, 'dolphin_wait', {
        agentId: workerId,
        changeName: 'ticket-change',
      });
      const secondTicket = stringField(secondWait.payload, 'ticket');
      expect(secondTicket).not.toBe(ticket);
      expect(
        (await fetch(`${baseUrl}/api/turn?hold=0`, {
          headers: { Authorization: `Bearer ${ticket}` },
        })).status,
      ).toBe(401);
      expect(
        (await fetch(`${baseUrl}/api/turn?hold=0`, {
          headers: { Authorization: `Bearer ${secondTicket}` },
        })).status,
      ).toBe(200);

      // Bad, expired and revoked tickets are rejected.
      expect(
        (await fetch(`${baseUrl}/api/turn?hold=0`, {
          headers: { Authorization: 'Bearer dt_unknown' },
        })).status,
      ).toBe(401);
      const dbExpire = createPrismaClient(temp.url);
      try {
        await dbExpire.agentInstance.update({
          where: { id: workerId },
          data: { waitTicketExpiresAt: new Date(Date.now() - 1000) },
        });
      } finally {
        await dbExpire.$disconnect();
      }
      expect(
        (await fetch(`${baseUrl}/api/turn?hold=0`, {
          headers: { Authorization: `Bearer ${secondTicket}` },
        })).status,
      ).toBe(401);

      // MCP tokens cannot call /api/turn.
      expect(
        (await fetch(`${baseUrl}/api/turn?hold=0`, {
          headers: { Authorization: `Bearer ${workerToken.accessToken}` },
        })).status,
      ).toBe(401);
      expect(
        (await fetch(`${baseUrl}/api/turn?hold=0`, {
          headers: { Authorization: `Bearer ${reviewerToken.accessToken}` },
        })).status,
      ).toBe(401);

      // Wait tickets cannot call either MCP endpoint.
      for (const endpoint of ['worker', 'reviewer']) {
        for (const t of [ticket, secondTicket]) {
          const response = await fetch(`${baseUrl}/${endpoint}/mcp`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              accept: 'application/json, text/event-stream',
              authorization: `Bearer ${t}`,
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'initialize',
              params: {
                protocolVersion: '2025-03-26',
                capabilities: {},
                clientInfo: { name: 'raw-test', version: '1.0.0' },
              },
            }),
          });
          expect(response.status).toBe(401);
        }
      }

      // A revoked grant invalidates its ticket, and a Worker only sees its own change.
      await createChange(workerConn.client, '/worker', 'other-ready', 'SPEC_APPROVED', 2);
      const workerWaitAgain = await callTool(workerConn.client, 'dolphin_wait', {
        agentId: workerId,
        changeName: 'ticket-change',
      });
      const freshTicket = stringField(workerWaitAgain.payload, 'ticket');
      expect(workerWaitAgain.payload.status).toBe('WAIT');
      const scoped = await fetch(`${baseUrl}/api/turn?hold=0`, {
        headers: { Authorization: `Bearer ${freshTicket}` },
      });
      expect(scoped.status).toBe(200);
      expect(await jsonObject(scoped)).toMatchObject({
        status: 'WAIT',
        changeName: 'ticket-change',
      });

      const reviewerWait = await callTool(reviewerConn.client, 'dolphin_wait', {
        agentId: reviewerId,
        changeName: 'other-ready',
      });
      const reviewerTicket = stringField(reviewerWait.payload, 'ticket');
      expect(reviewerWait.payload.status).toBe('WAIT');
      const stdout: string[] = [];
      const code = await runCli(['grant:revoke', reviewerToken.grantId], {
        env: { DATABASE_URL: temp.url },
        stdin: Readable.from([]),
        stdout: { write: (text: string) => stdout.push(text) },
        stderr: { write: () => undefined },
      });
      expect(code).toBe(0);
      expect(
        (await fetch(`${baseUrl}/api/turn?hold=0`, {
          headers: { Authorization: `Bearer ${reviewerTicket}` },
        })).status,
      ).toBe(401);

      const dbCheck = createPrismaClient(temp.url);
      try {
        const worker = await dbCheck.agentInstance.findUniqueOrThrow({ where: { id: workerId } });
        expect(worker.waitTicketHash).toBe(
          createHash('sha256').update(freshTicket).digest('hex'),
        );
        const project = await dbCheck.project.findUniqueOrThrow({ where: { id: projectId } });
        expect(project.id).toBe(projectId);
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

  it('wakes a waiting Worker on handoff and on OWNER_FEEDBACK from IN_UAT within 2 seconds', async () => {
    const { baseUrl, app } = await startServer();
    await seedUser();
    const workerToken = await obtainToken(baseUrl, 'worker');
    const reviewerToken = await obtainToken(baseUrl, 'reviewer');
    const workerConn = await connectWithToken(`${baseUrl}/worker/mcp`, workerToken.accessToken);
    const reviewerConn = await connectWithToken(`${baseUrl}/reviewer/mcp`, reviewerToken.accessToken);
    try {
      const workerReg = await register(workerConn.client, '/worker', {
        gitState: gitState('wake-review', 'READY_FOR_REVIEW', 1, 1),
      });
      const workerId = stringField(workerReg, 'agentId');
      const reviewerReg = await register(reviewerConn.client, '/reviewer');
      const reviewerId = stringField(reviewerReg, 'agentId');

      // Worker is waiting while the change is with the Reviewer.
      const wait1 = await callTool(workerConn.client, 'dolphin_wait', {
        agentId: workerId,
        changeName: 'wake-review',
      });
      const ticket1 = stringField(wait1.payload, 'ticket');
      const bus = app.get(ChangeEventBus) as InMemoryChangeEventBus;
      const projectId = stringField(workerReg, 'projectId');
      const request1 = fetch(`${baseUrl}/api/turn?hold=50`, {
        headers: { Authorization: `Bearer ${ticket1}` },
      });
      await waitFor(() => bus.listenerCount(projectId) === 1);

      // Reviewer acquires and hands back.
      const acquired = await callTool(reviewerConn.client, 'dolphin_acquire', {
        agentId: reviewerId,
        changeName: 'wake-review',
      });
      expect(acquired.payload).toMatchObject({ claimed: true, state: 'REVIEWING' });
      const handed = await callTool(reviewerConn.client, 'dolphin_handoff', {
        agentId: reviewerId,
        ...gitState('wake-review', 'CHANGES_REQUESTED', 1, 2),
        summary: 'Please adjust the greeting',
      });
      expect(handed.result.isError).not.toBe(true);
      const started = Date.now();
      const response1 = await request1;
      expect(Date.now() - started).toBeLessThan(2000);
      expect(response1.status).toBe(200);
      expect(await jsonObject(response1)).toMatchObject({
        status: 'ACTION_REQUIRED',
        changeName: 'wake-review',
        state: 'CHANGES_REQUESTED',
      });

      // Worker is waiting through IN_UAT and OWNER_FEEDBACK wakes it.
      const uatReg = await register(workerConn.client, '/worker', {
        gitState: gitState('wake-uat', 'MERGED_FOR_UAT', 1, 3),
      });
      expect(stringField(uatReg, 'agentId')).toBe(workerId);
      const waitUat = await callTool(workerConn.client, 'dolphin_wait', {
        agentId: workerId,
        changeName: 'wake-uat',
      });
      expect(waitUat.payload).toMatchObject({
        status: 'WAIT',
        state: 'IN_UAT',
        ownerAction: ownerActionFor('IN_UAT'),
      });
      const ticketUat = stringField(waitUat.payload, 'ticket');
      const requestUat = fetch(`${baseUrl}/api/turn?hold=50`, {
        headers: { Authorization: `Bearer ${ticketUat}` },
      });
      await waitFor(() => bus.listenerCount(projectId) === 1);

      const feedback = await callTool(reviewerConn.client, 'dolphin_handoff', {
        agentId: reviewerId,
        ...gitState('wake-uat', 'OWNER_FEEDBACK', 1, 4),
        summary: 'Owner found a UAT problem',
      });
      expect(feedback.result.isError).not.toBe(true);
      const startedUat = Date.now();
      const responseUat = await requestUat;
      expect(Date.now() - startedUat).toBeLessThan(2000);
      const bodyUat = await jsonObject(responseUat);
      expect(bodyUat).toMatchObject({
        status: 'ACTION_REQUIRED',
        changeName: 'wake-uat',
        state: 'OWNER_FEEDBACK',
      });
      expect(bodyUat.ticket).toBeUndefined();
    } finally {
      await workerConn.client.close();
      await workerConn.transport.close();
      await reviewerConn.client.close();
      await reviewerConn.transport.close();
    }
  });

  it('does not miss a handoff that happens right as /api/turn is called', async () => {
    const { baseUrl, app } = await startServer();
    await seedUser();
    const workerToken = await obtainToken(baseUrl, 'worker');
    const reviewerToken = await obtainToken(baseUrl, 'reviewer');
    const workerConn = await connectWithToken(`${baseUrl}/worker/mcp`, workerToken.accessToken);
    const reviewerConn = await connectWithToken(`${baseUrl}/reviewer/mcp`, reviewerToken.accessToken);
    try {
      const workerReg = await register(workerConn.client, '/worker', {
        gitState: gitState('race-wake', 'READY_FOR_REVIEW', 1, 1),
      });
      const workerId = stringField(workerReg, 'agentId');
      const projectId = stringField(workerReg, 'projectId');
      const reviewerReg = await register(reviewerConn.client, '/reviewer');
      const reviewerId = stringField(reviewerReg, 'agentId');

      await callTool(reviewerConn.client, 'dolphin_acquire', {
        agentId: reviewerId,
        changeName: 'race-wake',
      });
      const wait = await callTool(workerConn.client, 'dolphin_wait', {
        agentId: workerId,
        changeName: 'race-wake',
      });
      const ticket = stringField(wait.payload, 'ticket');

      const request = fetch(`${baseUrl}/api/turn?hold=50`, {
        headers: { Authorization: `Bearer ${ticket}` },
      });
      const handoff = callTool(reviewerConn.client, 'dolphin_handoff', {
        agentId: reviewerId,
        ...gitState('race-wake', 'CHANGES_REQUESTED', 1, 2),
        summary: 'Race handoff',
      });
      const [, handed] = await Promise.all([request, handoff]);
      expect(handed.result.isError).not.toBe(true);
      const response = await fetch(`${baseUrl}/api/turn?hold=0`, {
        headers: { Authorization: `Bearer ${ticket}` },
      });
      expect(response.status).toBe(200);
      expect(await jsonObject(response)).toMatchObject({
        status: 'ACTION_REQUIRED',
        changeName: 'race-wake',
        state: 'CHANGES_REQUESTED',
      });
      const bus = app.get(ChangeEventBus) as InMemoryChangeEventBus;
      expect(bus.listenerCount(projectId)).toBe(0);
    } finally {
      await workerConn.client.close();
      await workerConn.transport.close();
      await reviewerConn.client.close();
      await reviewerConn.transport.close();
    }
  });

  it('waits up to hold, updates lastSeenAt and cleans up on client disconnect', async () => {
    const { baseUrl, app } = await startServer();
    await seedUser();
    const workerToken = await obtainToken(baseUrl, 'worker');
    const conn = await connectWithToken(`${baseUrl}/worker/mcp`, workerToken.accessToken);
    try {
      const reg = await register(conn.client, '/worker', {
        gitState: gitState('hold-change', 'MERGED_FOR_UAT', 1, 1),
      });
      const agentId = stringField(reg, 'agentId');
      const projectId = stringField(reg, 'projectId');
      const wait = await callTool(conn.client, 'dolphin_wait', {
        agentId,
        changeName: 'hold-change',
      });
      const ticket = stringField(wait.payload, 'ticket');

      const db = createPrismaClient(temp.url);
      try {
        await db.agentInstance.update({
          where: { id: agentId },
          data: { lastSeenAt: new Date(0) },
        });
      } finally {
        await db.$disconnect();
      }
      const started = Date.now();
      const held = await fetch(`${baseUrl}/api/turn?hold=1`, {
        headers: { Authorization: `Bearer ${ticket}` },
      });
      expect(held.status).toBe(200);
      const elapsed = Date.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(900);
      expect(elapsed).toBeLessThan(2000);
      expect(await jsonObject(held)).toMatchObject({ status: 'WAIT', checkAfterSec: 300 });
      const dbCheck = createPrismaClient(temp.url);
      try {
        const agent = await dbCheck.agentInstance.findUniqueOrThrow({ where: { id: agentId } });
        expect(agent.lastSeenAt.getTime()).toBeGreaterThan(Date.now() - 5000);
      } finally {
        await dbCheck.$disconnect();
      }

      const bus = app.get(ChangeEventBus) as InMemoryChangeEventBus;
      expect(bus.listenerCount(projectId)).toBe(0);
      const controller = new AbortController();
      const pending = fetch(`${baseUrl}/api/turn?hold=50`, {
        headers: { Authorization: `Bearer ${ticket}` },
        signal: controller.signal,
      });
      await waitFor(() => bus.listenerCount(projectId) === 1);
      controller.abort();
      await expect(pending).rejects.toThrow();
      await waitFor(() => bus.listenerCount(projectId) === 0);
    } finally {
      await conn.client.close();
      await conn.transport.close();
    }
  });

  it('does not write lastSeenAt when it was updated less than 4 seconds ago', async () => {
    const { baseUrl } = await startServer();
    await seedUser();
    const workerToken = await obtainToken(baseUrl, 'worker');
    const conn = await connectWithToken(`${baseUrl}/worker/mcp`, workerToken.accessToken);
    try {
      const reg = await register(conn.client, '/worker', {
        gitState: gitState('fresh-seen', 'MERGED_FOR_UAT', 1, 1),
      });
      const agentId = stringField(reg, 'agentId');
      const wait = await callTool(conn.client, 'dolphin_wait', {
        agentId,
        changeName: 'fresh-seen',
      });
      const ticket = stringField(wait.payload, 'ticket');

      const fresh = new Date(Date.now() - 500);
      const db = createPrismaClient(temp.url);
      try {
        const agent = await db.agentInstance.findUniqueOrThrow({ where: { id: agentId } });
        await db.agentInstance.update({
          where: { id: agentId },
          data: { lastSeenAt: fresh },
        });
        await db.oAuthGrant.update({
          where: { id: agent.grantId },
          data: { lastSeenAt: fresh },
        });
      } finally {
        await db.$disconnect();
      }

      const response = await fetch(`${baseUrl}/api/turn?hold=0`, {
        headers: { Authorization: `Bearer ${ticket}` },
      });
      expect(response.status).toBe(200);
      expect(await jsonObject(response)).toMatchObject({ status: 'WAIT' });

      const dbCheck = createPrismaClient(temp.url);
      try {
        const agent = await dbCheck.agentInstance.findUniqueOrThrow({ where: { id: agentId } });
        const grant = await dbCheck.oAuthGrant.findUniqueOrThrow({ where: { id: agent.grantId } });
        expect(agent.lastSeenAt.getTime()).toBe(fresh.getTime());
        expect(grant.lastSeenAt.getTime()).toBe(fresh.getTime());
      } finally {
        await dbCheck.$disconnect();
      }
    } finally {
      await conn.client.close();
      await conn.transport.close();
    }
  });

  it('returns WAIT for held requests when the server shuts down', async () => {
    const { baseUrl, app } = await startServer();
    await seedUser();
    const workerToken = await obtainToken(baseUrl, 'worker');
    const conn = await connectWithToken(`${baseUrl}/worker/mcp`, workerToken.accessToken);
    try {
      const reg = await register(conn.client, '/worker', {
        gitState: gitState('shutdown-change', 'MERGED_FOR_UAT', 1, 1),
      });
      const agentId = stringField(reg, 'agentId');
      const projectId = stringField(reg, 'projectId');
      const wait = await callTool(conn.client, 'dolphin_wait', {
        agentId,
        changeName: 'shutdown-change',
      });
      const ticket = stringField(wait.payload, 'ticket');
      const bus = app.get(ChangeEventBus) as InMemoryChangeEventBus;
      const pending = fetch(`${baseUrl}/api/turn?hold=50`, {
        headers: { Authorization: `Bearer ${ticket}` },
      });
      await waitFor(() => bus.listenerCount(projectId) === 1);

      activeApp = null;
      await app.close();
      const response = await pending;
      expect(response.status).toBe(200);
      expect(await jsonObject(response)).toMatchObject({ status: 'WAIT' });
      expect(bus.listenerCount(projectId)).toBe(0);
    } finally {
      await conn.client.close();
      await conn.transport.close();
    }
  });

  it('rejects invalid hold values and tickets with wrong prefix', async () => {
    const { baseUrl } = await startServer();
    const badHold = await fetch(`${baseUrl}/api/turn?hold=abc`, {
      headers: { Authorization: 'Bearer dt_unknown' },
    });
    expect(badHold.status).toBe(400);
    const noPrefix = await fetch(`${baseUrl}/api/turn?hold=0`, {
      headers: { Authorization: 'Bearer not-a-ticket' },
    });
    expect(noPrefix.status).toBe(401);
    const missing = await fetch(`${baseUrl}/api/turn?hold=0`);
    expect(missing.status).toBe(401);
  });

  it('exits the Python wait script with code 4 and detects eventless changes within 30 seconds', async () => {
    const { baseUrl, app } = await startServer();
    await seedUser();
    const workerToken = await obtainToken(baseUrl, 'worker');
    const reviewerToken = await obtainToken(baseUrl, 'reviewer');
    const extraReviewerToken = await obtainToken(baseUrl, 'reviewer');
    const workerConn = await connectWithToken(`${baseUrl}/worker/mcp`, workerToken.accessToken);
    const reviewerConn = await connectWithToken(`${baseUrl}/reviewer/mcp`, reviewerToken.accessToken);
    const extraReviewerConn = await connectWithToken(
      `${baseUrl}/reviewer/mcp`,
      extraReviewerToken.accessToken,
    );
    const bus = app.get(ChangeEventBus) as InMemoryChangeEventBus;
    try {
      const workerReg = await register(workerConn.client, '/worker', {
        gitState: gitState('release-change', 'READY_FOR_REVIEW', 1, 1),
      });
      const projectId = stringField(workerReg, 'projectId');
      const projectSlug = stringField(workerReg, 'projectSlug');
      const reviewerA = await register(reviewerConn.client, '/reviewer-a');
      const reviewerB = await register(reviewerConn.client, '/reviewer-b');
      const reviewerC = await register(reviewerConn.client, '/reviewer-c');
      const reviewerD = await register(reviewerConn.client, '/reviewer-d');
      const reviewerAId = stringField(reviewerA, 'agentId');
      const reviewerBId = stringField(reviewerB, 'agentId');
      const reviewerCId = stringField(reviewerC, 'agentId');
      const reviewerDId = stringField(reviewerD, 'agentId');

      await createChange(workerConn.client, '/worker', 'lease-change', 'READY_FOR_REVIEW', 2);
      await createChange(workerConn.client, '/worker', 'revoke-script', 'SPEC_APPROVED', 3);
      const workerId = stringField(workerReg, 'agentId');
      const uatReg = await register(workerConn.client, '/worker', {
        gitState: gitState('replace-ticket', 'MERGED_FOR_UAT', 1, 4),
      });
      expect(stringField(uatReg, 'agentId')).toBe(workerId);

      const revokeAgent = await register(extraReviewerConn.client, '/reviewer-revoke');
      const revokeAgentId = stringField(revokeAgent, 'agentId');

      // reviewerA holds release-change with a live lease, so reviewerB waits.
      await callTool(reviewerConn.client, 'dolphin_acquire', {
        agentId: reviewerAId,
        changeName: 'release-change',
      });
      // reviewerC holds lease-change with a live lease, so reviewerB waits until it expires.
      await callTool(reviewerConn.client, 'dolphin_acquire', {
        agentId: reviewerCId,
        changeName: 'lease-change',
      });
      const waitRelease = await callTool(reviewerConn.client, 'dolphin_wait', {
        agentId: reviewerBId,
        changeName: 'release-change',
      });
      const waitLease = await callTool(reviewerConn.client, 'dolphin_wait', {
        agentId: reviewerDId,
        changeName: 'lease-change',
      });
      expect(waitRelease.payload.status).toBe('WAIT');
      expect(waitLease.payload.status).toBe('WAIT');
      const releaseTicket = stringField(waitRelease.payload, 'ticket');
      const leaseTicket = stringField(waitLease.payload, 'ticket');

      // Worker ticket that gets replaced while its script waits.
      const workerWait = await callTool(workerConn.client, 'dolphin_wait', {
        agentId: workerId,
        changeName: 'replace-ticket',
      });
      expect(workerWait.payload.status).toBe('WAIT');
      // Reviewer ticket whose grant is revoked while its script waits.
      const revokeWait = await callTool(extraReviewerConn.client, 'dolphin_wait', {
        agentId: revokeAgentId,
        changeName: 'revoke-script',
      });
      expect(revokeWait.payload.status).toBe('WAIT');

      const releaseStarted = Date.now();
      const requestRelease = fetch(`${baseUrl}/api/turn?hold=50`, {
        headers: { Authorization: `Bearer ${releaseTicket}` },
      });
      const requestLease = fetch(`${baseUrl}/api/turn?hold=50`, {
        headers: { Authorization: `Bearer ${leaseTicket}` },
      });
      await waitFor(() => bus.listenerCount(projectId) === 2);

      const replaceScript = startPythonWait(
        stringField(workerWait.payload, 'turnUrl'),
        stringField(workerWait.payload, 'ticket'),
      );
      const revokeScript = startPythonWait(
        stringField(revokeWait.payload, 'turnUrl'),
        stringField(revokeWait.payload, 'ticket'),
      );
      await waitFor(() => bus.listenerCount(projectId) === 4, 5000);

      // Eventless changes: CLI release and lease expiry.
      const stdout: string[] = [];
      const cliCode = await runCli(['session:release', projectSlug, 'release-change'], {
        env: { DATABASE_URL: temp.url },
        stdin: Readable.from([]),
        stdout: { write: (text: string) => stdout.push(text) },
        stderr: { write: () => undefined },
      });
      expect(cliCode).toBe(0);
      const dbLease = createPrismaClient(temp.url);
      try {
        const leaseChange = await dbLease.changeSession.findUniqueOrThrow({
          where: { projectId_changeName: { projectId, changeName: 'lease-change' } },
        });
        await dbLease.changeSession.update({
          where: { id: leaseChange.id },
          data: { leaseExpiresAt: new Date(Date.now() - 1000) },
        });
      } finally {
        await dbLease.$disconnect();
      }

      // Replace the first script's ticket and revoke the second script's grant.
      await callTool(workerConn.client, 'dolphin_wait', {
        agentId: workerId,
        changeName: 'replace-ticket',
      });
      const revokeCliOut: string[] = [];
      const revokeCode = await runCli(['grant:revoke', extraReviewerToken.grantId], {
        env: { DATABASE_URL: temp.url },
        stdin: Readable.from([]),
        stdout: { write: (text: string) => revokeCliOut.push(text) },
        stderr: { write: () => undefined },
      });
      expect(revokeCode).toBe(0);

      const responseRelease = await requestRelease;
      const responseLease = await requestLease;
      const elapsed = Date.now() - releaseStarted;
      expect(elapsed).toBeGreaterThanOrEqual(20_000);
      expect(elapsed).toBeLessThan(32_000);
      expect(responseRelease.status).toBe(200);
      expect(await jsonObject(responseRelease)).toMatchObject({
        status: 'ACTION_REQUIRED',
        changeName: 'release-change',
        state: 'READY_FOR_REVIEW',
      });
      expect(responseLease.status).toBe(200);
      expect(await jsonObject(responseLease)).toMatchObject({
        status: 'ACTION_REQUIRED',
        changeName: 'lease-change',
        state: 'REVIEWING',
      });

      const [replaceCode, revokeExitCode] = await Promise.all([
        replaceScript.exited,
        revokeScript.exited,
      ]);
      expect(replaceCode).toBe(4);
      expect(replaceScript.stdout).toBe('');
      expect(revokeExitCode).toBe(4);
      expect(revokeScript.stdout).toBe('');
    } finally {
      await workerConn.client.close();
      await workerConn.transport.close();
      await reviewerConn.client.close();
      await reviewerConn.transport.close();
      await extraReviewerConn.client.close();
      await extraReviewerConn.transport.close();
    }
  }, 45_000);

  it('keeps a Pool Reviewer waiting when another change moves to APPROVED and wakes it on READY_FOR_REVIEW', async () => {
    const { baseUrl, app } = await startServer();
    await seedUser();
    const workerToken = await obtainToken(baseUrl, 'worker');
    const reviewerToken = await obtainToken(baseUrl, 'reviewer');
    const workerConn = await connectWithToken(`${baseUrl}/worker/mcp`, workerToken.accessToken);
    const reviewerConn = await connectWithToken(`${baseUrl}/reviewer/mcp`, reviewerToken.accessToken);
    try {
      const workerReg = await register(workerConn.client, '/worker', {
        gitState: gitState('pool-hold-a', 'SPEC_APPROVED', 1, 1),
      });
      const workerId = stringField(workerReg, 'agentId');
      const projectId = stringField(workerReg, 'projectId');
      await setSession(projectId, 'pool-hold-a', {
        state: 'BUILDING',
        holderId: workerId,
        leaseExpiresAt: new Date(Date.now() + 60_000),
      });
      await createChange(workerConn.client, '/worker', 'pool-hold-b', 'READY_FOR_REVIEW', 2);

      const pool = await register(reviewerConn.client, '/pool-wake');
      const poolId = stringField(pool, 'agentId');
      const mover = await register(reviewerConn.client, '/pool-mover');
      const moverId = stringField(mover, 'agentId');

      const acquired = await callTool(reviewerConn.client, 'dolphin_acquire', {
        agentId: moverId,
        changeName: 'pool-hold-b',
      });
      expect(acquired.payload).toMatchObject({ claimed: true, state: 'REVIEWING' });

      const wait = await callTool(reviewerConn.client, 'dolphin_wait', { agentId: poolId });
      expect(wait.payload).toMatchObject({ status: 'WAIT', checkAfterSec: 300 });
      const ticket = stringField(wait.payload, 'ticket');

      const bus = app.get(ChangeEventBus) as InMemoryChangeEventBus;
      let settled = false;
      const held = fetch(`${baseUrl}/api/turn?hold=50`, {
        headers: { Authorization: `Bearer ${ticket}` },
      }).then((response) => {
        settled = true;
        return response;
      });
      await waitFor(() => bus.listenerCount(projectId) === 1);

      const approved = await callTool(reviewerConn.client, 'dolphin_handoff', {
        agentId: moverId,
        ...gitState('pool-hold-b', 'APPROVED', 1, 3),
        summary: 'Approved',
      });
      expect(approved.result.isError).not.toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(settled).toBe(false);

      const started = Date.now();
      const handed = await callTool(workerConn.client, 'dolphin_handoff', {
        agentId: workerId,
        ...gitState('pool-hold-a', 'READY_FOR_REVIEW', 1, 4),
        summary: 'Ready for review',
      });
      expect(handed.result.isError).not.toBe(true);
      const response = await held;
      expect(Date.now() - started).toBeLessThan(2000);
      expect(response.status).toBe(200);
      expect(await jsonObject(response)).toMatchObject({
        status: 'ACTION_REQUIRED',
        changeName: 'pool-hold-a',
        state: 'READY_FOR_REVIEW',
      });
    } finally {
      await workerConn.client.close();
      await workerConn.transport.close();
      await reviewerConn.client.close();
      await reviewerConn.transport.close();
    }
  });
});
