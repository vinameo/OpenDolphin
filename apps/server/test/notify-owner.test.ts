import 'reflect-metadata';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createServer as createHttpServer,
  type IncomingHttpHeaders,
  type ServerResponse,
} from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { Logger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { decodeJwt } from 'jose';
import argon2 from 'argon2';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { parseEnv } from '../src/config/env.js';
import { controlChange } from '../src/coordinator/control.js';
import { handoffChange } from '../src/coordinator/handoff.js';
import { createPrismaClient } from '../src/prisma/client.js';
import { ownerActionFor } from '../src/notifications/message.js';
import { NotificationSender } from '../src/notifications/notification-sender.js';
import type {
  OwnerNotificationEvent,
  NotifyKind,
} from '../src/notifications/types.js';
import { createTempDatabase, runProcesses, type TempDatabase } from './helpers/multi-process.js';

const NOTIFY_HANDOFF_FIXTURE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/notify-handoff.ts',
);
const REDIRECT_URI = 'https://antigravity.google/oauth-callback';
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const PASSWORD = 'correct-horse-battery-staple';
const JWT_SECRET = '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0';

interface RecordedRequest {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

type FakeHandler = (request: RecordedRequest, response: ServerResponse) => void | Promise<void>;

interface FakeServer {
  url: string;
  requests: RecordedRequest[];
  close(): Promise<void>;
}

let fakeServers: FakeServer[] = [];
let temp: TempDatabase | null = null;
let activeApp: NestExpressApplication | null = null;

async function startFakeServer(handler: FakeHandler): Promise<FakeServer> {
  const requests: RecordedRequest[] = [];
  const server = createHttpServer(async (request, response) => {
    const body = await new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      request.on('error', reject);
    });
    const record: RecordedRequest = {
      method: request.method ?? '',
      url: request.url ?? '',
      headers: request.headers,
      body,
    };
    requests.push(record);
    try {
      await handler(record, response);
    } catch {
      if (!response.writableEnded) {
        response.writeHead(500);
        response.end('handler error');
      }
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not get fake server port');
  const fake: FakeServer = {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
  fakeServers.push(fake);
  return fake;
}

function newTemp(): TempDatabase {
  temp = createTempDatabase();
  return temp;
}

beforeEach(() => {
  activeApp = null;
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (activeApp) {
    await activeApp.close();
    activeApp = null;
  }
  for (const server of fakeServers.splice(0)) await server.close();
  if (temp) {
    temp.cleanup();
    temp = null;
  }
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await delay(20);
  }
  throw new Error('Timed out waiting for condition');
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

async function startServer(extraEnv: Record<string, string> = {}): Promise<string> {
  if (!temp) throw new Error('Test database was not created');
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
  if (!temp) throw new Error('Test database was not created');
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

function senderConfig(kind: NotifyKind, overrides: Partial<{
  url: string;
  telegramToken: string;
  telegramChatId: string;
}> = {}) {
  return {
    kind,
    url: overrides.url ?? '',
    telegramToken: overrides.telegramToken ?? '',
    telegramChatId: overrides.telegramChatId ?? '',
  };
}

const SEND_CONTEXT = {
  project: 'demo',
  change: 'demo-change',
  round: 2,
  state: 'APPROVED',
};

describe('NotificationSender', () => {
  it('sends all four channels to a fake HTTP server and does nothing for none', async () => {
    const fake = await startFakeServer((_request, response) => {
      response.writeHead(200);
      response.end('ok');
    });
    const message = 'Project: demo\nChange: demo-change\nRound: 2';

    const none = new NotificationSender(senderConfig('none'), { retryDelayMs: 1 });
    expect(none.enabled).toBe(false);
    expect(await none.send(message, SEND_CONTEXT)).toBe(true);
    expect(fake.requests).toHaveLength(0);

    const ntfy = new NotificationSender(senderConfig('ntfy', { url: `${fake.url}/ntfy` }), {
      retryDelayMs: 1,
    });
    expect(await ntfy.send(message, SEND_CONTEXT)).toBe(true);
    expect(fake.requests[0]).toMatchObject({ method: 'POST', url: '/ntfy', body: message });
    expect(fake.requests[0]!.headers['content-type']).toContain('text/plain');

    const discord = new NotificationSender(senderConfig('discord', { url: `${fake.url}/discord` }), {
      retryDelayMs: 1,
    });
    expect(await discord.send(message, SEND_CONTEXT)).toBe(true);
    expect(fake.requests[1]).toMatchObject({ method: 'POST', url: '/discord' });
    expect(JSON.parse(fake.requests[1]!.body)).toEqual({ content: message });

    const slack = new NotificationSender(senderConfig('slack', { url: `${fake.url}/slack` }), {
      retryDelayMs: 1,
    });
    expect(await slack.send(message, SEND_CONTEXT)).toBe(true);
    expect(fake.requests[2]).toMatchObject({ method: 'POST', url: '/slack' });
    expect(JSON.parse(fake.requests[2]!.body)).toEqual({ text: message });

    const telegram = new NotificationSender(
      senderConfig('telegram', { telegramToken: 'telegram-token', telegramChatId: 'chat-42' }),
      { retryDelayMs: 1, telegramApiBaseUrl: fake.url },
    );
    expect(await telegram.send(message, SEND_CONTEXT)).toBe(true);
    expect(fake.requests[3]).toMatchObject({
      method: 'POST',
      url: '/bottelegram-token/sendMessage',
    });
    expect(JSON.parse(fake.requests[3]!.body)).toEqual({
      chat_id: 'chat-42',
      text: message,
    });
    expect(fake.requests).toHaveLength(4);
  });

  it('retries twice then succeeds on the third attempt', async () => {
    let attempts = 0;
    const fake = await startFakeServer((_request, response) => {
      attempts++;
      if (attempts < 3) {
        response.writeHead(500);
        response.end('temporary failure');
      } else {
        response.writeHead(200);
        response.end('ok');
      }
    });
    const logs: string[] = [];
    const sender = new NotificationSender(senderConfig('ntfy', { url: `${fake.url}/hook` }), {
      retryDelayMs: 1,
      logger: (line) => logs.push(line),
    });
    expect(await sender.send('hello', SEND_CONTEXT)).toBe(true);
    expect(fake.requests).toHaveLength(3);
    expect(logs).toHaveLength(2);
    expect(logs.every((line) => line.includes('status=500'))).toBe(true);
  });

  it('stops after 3 attempts when the channel keeps failing, logging no URL', async () => {
    const fake = await startFakeServer((_request, response) => {
      response.writeHead(503);
      response.end('down');
    });
    const secretUrl = `${fake.url}/notify/url-secret-path?token=url-secret-token`;
    const logs: string[] = [];
    const sender = new NotificationSender(senderConfig('discord', { url: secretUrl }), {
      retryDelayMs: 1,
      logger: (line) => logs.push(line),
    });
    expect(await sender.send('hello', SEND_CONTEXT)).toBe(false);
    expect(fake.requests).toHaveLength(3);
    expect(logs).toHaveLength(3);
    const joined = logs.join('\n');
    expect(joined).not.toContain(secretUrl);
    expect(joined).not.toContain('url-secret-path');
    expect(joined).not.toContain('url-secret-token');
    expect(joined).toContain('status=503');
  });

  it('logs 3 telegram failures without the token or API URL', async () => {
    const fake = await startFakeServer((_request, response) => {
      response.writeHead(500);
      response.end('down');
    });
    const token = 'telegram-secret-token-456';
    const logs: string[] = [];
    const sender = new NotificationSender(
      senderConfig('telegram', { telegramToken: token, telegramChatId: 'chat-1' }),
      { retryDelayMs: 1, telegramApiBaseUrl: fake.url, logger: (line) => logs.push(line) },
    );
    expect(await sender.send('hello', SEND_CONTEXT)).toBe(false);
    expect(fake.requests).toHaveLength(3);
    expect(fake.requests.every((request) => request.url === `/bot${token}/sendMessage`)).toBe(true);
    expect(logs).toHaveLength(3);
    const joined = logs.join('\n');
    expect(joined).not.toContain(token);
    expect(joined).not.toContain(fake.url);
  });

  it('logs network failures without leaking a URL that an error message may contain', async () => {
    const logs: string[] = [];
    const sender = new NotificationSender(senderConfig('ntfy', { url: 'https://example.invalid/secret' }), {
      retryDelayMs: 1,
      logger: (line) => logs.push(line),
      fetchImpl: async () => {
        throw new Error('connect failed for https://example.invalid/secret?token=network-secret');
      },
    });
    expect(await sender.send('hello', SEND_CONTEXT)).toBe(false);
    expect(logs).toHaveLength(3);
    const joined = logs.join('\n');
    expect(joined).not.toContain('example.invalid');
    expect(joined).not.toContain('network-secret');
    expect(joined).toContain('reason=Error');
  });
});

describe('owner notifications through MCP', () => {
  it('notifies once for each owner state with project, change, round and action, and not for repeats', async () => {
    const fake = await startFakeServer((_request, response) => {
      response.writeHead(200);
      response.end('ok');
    });
    newTemp();
    const baseUrl = await startServer({ NOTIFY_KIND: 'ntfy', NOTIFY_URL: `${fake.url}/notify` });
    await seedUser();
    const worker = await obtainToken(baseUrl, 'worker');
    const reviewer = await obtainToken(baseUrl, 'reviewer');
    const workerConn = await connectWithToken(`${baseUrl}/worker/mcp`, worker.accessToken);
    const reviewerConn = await connectWithToken(`${baseUrl}/reviewer/mcp`, reviewer.accessToken);
    try {
      const changeName = 'owner-notify-flow';
      const workerReg = await register(workerConn.client, {
        workspace: '/checkouts/worker',
        gitState: gitState(changeName, 'SPEC_APPROVED', 1, 1),
      });
      const workerId = stringField(workerReg, 'agentId');
      const projectSlug = stringField(workerReg, 'projectSlug');
      const reviewerReg = await register(reviewerConn.client, {
        workspace: '/checkouts/reviewer',
      });
      const reviewerId = stringField(reviewerReg, 'agentId');

      await callTool(workerConn.client, 'dolphin_acquire', {
        agentId: workerId,
        changeName,
      });
      const ready = await callTool(
        workerConn.client,
        'dolphin_handoff',
        handoffArgs(workerId, changeName, 'READY_FOR_REVIEW', 1, 2),
      );
      expect(ready.result.isError).not.toBe(true);
      expect(fake.requests).toHaveLength(0);

      await callTool(reviewerConn.client, 'dolphin_acquire', {
        agentId: reviewerId,
        changeName,
      });
      const approveArgs = handoffArgs(reviewerId, changeName, 'APPROVED', 1, 3);
      const approved = await callTool(reviewerConn.client, 'dolphin_handoff', approveArgs);
      expect(approved.result.isError).not.toBe(true);
      expect(approved.payload).toMatchObject({ state: 'APPROVED', round: 1, nextTurn: 'OWNER' });
      await waitFor(() => fake.requests.length === 1);
      expect(fake.requests[0]!.body).toContain(`Project: ${projectSlug}`);
      expect(fake.requests[0]!.body).toContain('Change: owner-notify-flow');
      expect(fake.requests[0]!.body).toContain('Round: 1');
      expect(fake.requests[0]!.body).toContain('State: APPROVED');
      expect(fake.requests[0]!.body).toContain(ownerActionFor('APPROVED'));

      const duplicate = await callTool(reviewerConn.client, 'dolphin_handoff', approveArgs);
      expect(duplicate.payload).toEqual(approved.payload);
      await delay(300);
      expect(fake.requests).toHaveLength(1);

      const uat = await callTool(
        reviewerConn.client,
        'dolphin_handoff',
        handoffArgs(reviewerId, changeName, 'MERGED_FOR_UAT', 1, 4),
      );
      expect(uat.result.isError).not.toBe(true);
      await waitFor(() => fake.requests.length === 2);
      expect(fake.requests[1]!.body).toContain('State: IN_UAT');
      expect(fake.requests[1]!.body).toContain(ownerActionFor('IN_UAT'));

      const release = await callTool(
        reviewerConn.client,
        'dolphin_handoff',
        handoffArgs(reviewerId, changeName, 'RELEASE_PR', 1, 5),
      );
      expect(release.result.isError).not.toBe(true);
      await waitFor(() => fake.requests.length === 3);
      expect(fake.requests[2]!.body).toContain('State: RELEASE_PR');
      expect(fake.requests[2]!.body).toContain(ownerActionFor('RELEASE_PR'));

      const done = await callTool(
        reviewerConn.client,
        'dolphin_handoff',
        handoffArgs(reviewerId, changeName, 'DONE', 1, 6),
      );
      expect(done.result.isError).not.toBe(true);
      await delay(300);
      expect(fake.requests).toHaveLength(3);

      const blockedChange = 'notify-control-block';
      await register(workerConn.client, {
        workspace: '/checkouts/worker',
        gitState: gitState(blockedChange, 'SPEC_APPROVED', 1, 10),
      });
      const blocked = await callTool(workerConn.client, 'dolphin_control', {
        agentId: workerId,
        changeName: blockedChange,
        action: 'BLOCK',
        reason: 'stuck on merge conflict',
      });
      expect(blocked.result.isError).not.toBe(true);
      await waitFor(() => fake.requests.length === 4);
      expect(fake.requests[3]!.body).toContain(`Project: ${projectSlug}`);
      expect(fake.requests[3]!.body).toContain('Change: notify-control-block');
      expect(fake.requests[3]!.body).toContain('Round: 1');
      expect(fake.requests[3]!.body).toContain('State: BLOCKED');
      expect(fake.requests[3]!.body).toContain(ownerActionFor('BLOCKED'));
      expect(fake.requests[3]!.body).toContain('stuck on merge conflict');

      const blockedAgain = await callTool(workerConn.client, 'dolphin_control', {
        agentId: workerId,
        changeName: blockedChange,
        action: 'BLOCK',
        reason: 'still stuck',
      });
      expect(blockedAgain.result.isError).not.toBe(true);
      await delay(300);
      expect(fake.requests).toHaveLength(4);
    } finally {
      await workerConn.client.close();
      await workerConn.transport.close();
      await reviewerConn.client.close();
      await reviewerConn.transport.close();
    }
  }, 20_000);

  it('retries a failing channel 3 times, logs without URL or token, and handoff still succeeds', async () => {
    const fake = await startFakeServer((_request, response) => {
      response.writeHead(500);
      response.end('down');
    });
    newTemp();
    const secretPath = 'notify/url-secret-path';
    const secretToken = 'url-secret-token';
    const notifyUrl = `${fake.url}/${secretPath}?token=${secretToken}`;
    const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const baseUrl = await startServer({ NOTIFY_KIND: 'discord', NOTIFY_URL: notifyUrl });
    await seedUser();
    const reviewer = await obtainToken(baseUrl, 'reviewer');
    const conn = await connectWithToken(`${baseUrl}/reviewer/mcp`, reviewer.accessToken);
    try {
      const changeName = 'notify-failure';
      const reg = await register(conn.client, {
        workspace: '/checkouts/reviewer',
        gitState: gitState(changeName, 'READY_FOR_REVIEW', 1, 1),
      });
      const reviewerId = stringField(reg, 'agentId');
      await callTool(conn.client, 'dolphin_acquire', { agentId: reviewerId, changeName });
      const handoff = await callTool(
        conn.client,
        'dolphin_handoff',
        handoffArgs(reviewerId, changeName, 'APPROVED', 1, 2),
      );
      expect(handoff.result.isError).not.toBe(true);
      expect(handoff.payload).toMatchObject({ state: 'APPROVED', nextTurn: 'OWNER' });

      await waitFor(() => fake.requests.length === 3);
      await waitFor(() => errorSpy.mock.calls.length >= 3);
      await delay(300);
      expect(fake.requests).toHaveLength(3);
      const logs = errorSpy.mock.calls
        .map((call) => call.map((arg: unknown) => String(arg)).join(' '))
        .join('\n');
      expect(logs).not.toContain(notifyUrl);
      expect(logs).not.toContain(secretPath);
      expect(logs).not.toContain(secretToken);
      expect(logs).toContain('status=500');
    } finally {
      await conn.client.close();
      await conn.transport.close();
    }
  }, 20_000);

  it('returns the handoff without waiting for a slow notification channel', async () => {
    let releaseNotification: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseNotification = resolve;
    });
    const fake = await startFakeServer(async (_request, response) => {
      await gate;
      response.writeHead(200);
      response.end('ok');
    });
    newTemp();
    const baseUrl = await startServer({ NOTIFY_KIND: 'slack', NOTIFY_URL: `${fake.url}/slow` });
    await seedUser();
    const reviewer = await obtainToken(baseUrl, 'reviewer');
    const conn = await connectWithToken(`${baseUrl}/reviewer/mcp`, reviewer.accessToken);
    try {
      const changeName = 'notify-slow';
      const reg = await register(conn.client, {
        workspace: '/checkouts/reviewer',
        gitState: gitState(changeName, 'READY_FOR_REVIEW', 1, 1),
      });
      const reviewerId = stringField(reg, 'agentId');
      await callTool(conn.client, 'dolphin_acquire', { agentId: reviewerId, changeName });

      const started = Date.now();
      const callPromise = callTool(
        conn.client,
        'dolphin_handoff',
        handoffArgs(reviewerId, changeName, 'APPROVED', 1, 2),
      );
      let timer: NodeJS.Timeout | undefined;
      const raced = await Promise.race([
        callPromise.then((result) => ({ finished: true as const, result })),
        new Promise<{ finished: false }>((resolve) => {
          timer = setTimeout(() => resolve({ finished: false }), 1500);
        }),
      ]);
      if (timer) clearTimeout(timer);
      const elapsed = Date.now() - started;
      releaseNotification();
      const outcome = raced.finished ? raced.result : await callPromise;
      expect(raced.finished).toBe(true);
      expect(elapsed).toBeLessThan(1000);
      expect(outcome.result.isError).not.toBe(true);
      expect(outcome.payload).toMatchObject({ state: 'APPROVED' });
      await waitFor(() => fake.requests.length === 1);
      await delay(50);
    } finally {
      releaseNotification();
      await conn.client.close();
      await conn.transport.close();
    }
  }, 20_000);

  it('notifies when git sync enters an owner state and not on repeated sync', async () => {
    const fake = await startFakeServer((_request, response) => {
      response.writeHead(200);
      response.end('ok');
    });
    newTemp();
    const baseUrl = await startServer({ NOTIFY_KIND: 'ntfy', NOTIFY_URL: `${fake.url}/sync` });
    await seedUser();
    const reviewer = await obtainToken(baseUrl, 'reviewer');
    const conn = await connectWithToken(`${baseUrl}/reviewer/mcp`, reviewer.accessToken);
    try {
      const changeName = 'notify-sync';
      const reg = await register(conn.client, {
        workspace: '/checkouts/reviewer',
        gitState: gitState(changeName, 'APPROVED', 2, 1),
      });
      const projectSlug = stringField(reg, 'projectSlug');
      await waitFor(() => fake.requests.length === 1);
      expect(fake.requests[0]!.body).toContain(`Project: ${projectSlug}`);
      expect(fake.requests[0]!.body).toContain('Change: notify-sync');
      expect(fake.requests[0]!.body).toContain('Round: 2');
      expect(fake.requests[0]!.body).toContain('State: APPROVED');

      await register(conn.client, {
        workspace: '/checkouts/reviewer',
        gitState: gitState(changeName, 'APPROVED', 2, 1),
      });
      await delay(300);
      expect(fake.requests).toHaveLength(1);

      await register(conn.client, {
        workspace: '/checkouts/reviewer',
        gitState: gitState(changeName, 'MERGED_FOR_UAT', 2, 2),
      });
      await waitFor(() => fake.requests.length === 2);
      expect(fake.requests[1]!.body).toContain('State: IN_UAT');
      expect(fake.requests[1]!.body).toContain('Round: 2');

      await register(conn.client, {
        workspace: '/checkouts/reviewer',
        gitState: gitState(changeName, 'MERGED_FOR_UAT', 2, 2),
      });
      await delay(300);
      expect(fake.requests).toHaveLength(2);
    } finally {
      await conn.client.close();
      await conn.transport.close();
    }
  }, 20_000);
});

describe('coordinator notification hooks', () => {
  async function seedProject(db: ReturnType<typeof createPrismaClient>) {
    const user = await db.user.create({
      data: { username: 'notify-hook', passwordHash: 'not-used' },
    });
    const client = await db.oAuthClient.create({
      data: { name: 'notify-hook', redirectUris: [] },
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
        slug: 'notify-hook',
        name: 'Notify Hook',
        normalizedRepo: 'github.com/org/notify-hook',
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

  it('fires for a stop-rule BLOCKED transition and not for a duplicate handoff', async () => {
    const dbTemp = newTemp();
    const db = createPrismaClient(dbTemp.url);
    try {
      const { project, reviewer } = await seedProject(db);
      const changeName = 'stop-notify';
      await db.changeSession.create({
        data: {
          projectId: project.id,
          changeName,
          branch: 'change/0001-stop-notify',
          state: 'REVIEWING',
          round: 3,
          expectedSha: sha(20),
          reportFile: null,
          consecutiveRejects: 2,
          holderId: reviewer.id,
          leaseExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
        },
      });
      const events: OwnerNotificationEvent[] = [];
      const input = {
        changeName,
        branch: 'change/0001-stop-notify',
        commitSha: sha(21),
        event: 'CHANGES_REQUESTED' as const,
        round: 3,
        reportFile: 'openspec/changes/stop-notify/report.md',
        summary: 'third rejection',
      };
      const hooks = { onOwnerNotify: (event: OwnerNotificationEvent) => events.push(event) };
      const outcome = await handoffChange(db, reviewer, 'REVIEWER', input, 3, hooks);
      expect(outcome).toEqual({
        ok: true,
        state: 'BLOCKED',
        round: 3,
        nextTurn: 'OWNER',
      });
      expect(events).toEqual([
        {
          projectId: project.id,
          changeName,
          round: 3,
          state: 'BLOCKED',
          reason: 'third rejection',
        },
      ]);

      const duplicate = await handoffChange(db, reviewer, 'REVIEWER', input, 3, hooks);
      expect(duplicate).toEqual(outcome);
      expect(events).toHaveLength(1);
    } finally {
      await db.$disconnect();
    }
  });

  it('fires for control BLOCK and only once when already blocked', async () => {
    const dbTemp = newTemp();
    const db = createPrismaClient(dbTemp.url);
    try {
      const { project, worker, reviewer } = await seedProject(db);
      const changeName = 'control-notify';
      await db.changeSession.create({
        data: {
          projectId: project.id,
          changeName,
          branch: 'change/0001-control-notify',
          state: 'READY_TO_BUILD',
          round: 2,
          expectedSha: sha(30),
          reportFile: null,
        },
      });
      const events: OwnerNotificationEvent[] = [];
      const hooks = { onOwnerNotify: (event: OwnerNotificationEvent) => events.push(event) };
      const first = await controlChange(
        db,
        worker,
        'WORKER',
        changeName,
        'BLOCK',
        'branch diverged',
        hooks,
      );
      expect(first).toEqual({ ok: true, state: 'BLOCKED' });
      expect(events).toEqual([
        {
          projectId: project.id,
          changeName,
          round: 2,
          state: 'BLOCKED',
          reason: 'branch diverged',
        },
      ]);
      const again = await controlChange(
        db,
        reviewer,
        'REVIEWER',
        changeName,
        'BLOCK',
        'new reason',
        hooks,
      );
      expect(again).toEqual({ ok: true, state: 'BLOCKED' });
      expect(events).toHaveLength(1);
    } finally {
      await db.$disconnect();
    }
  });

  it('fires when RESUME returns a blocked change to an owner state', async () => {
    const dbTemp = newTemp();
    const db = createPrismaClient(dbTemp.url);
    try {
      const { project, reviewer } = await seedProject(db);
      const changeName = 'resume-notify';
      await db.changeSession.create({
        data: {
          projectId: project.id,
          changeName,
          branch: 'change/0001-resume-notify',
          state: 'BLOCKED',
          round: 4,
          expectedSha: sha(40),
          reportFile: null,
          resumeState: 'APPROVED',
          blockReason: 'paused',
        },
      });
      const events: OwnerNotificationEvent[] = [];
      const outcome = await controlChange(
        db,
        reviewer,
        'REVIEWER',
        changeName,
        'RESUME',
        'owner agreed',
        { onOwnerNotify: (event) => events.push(event) },
      );
      expect(outcome).toEqual({ ok: true, state: 'APPROVED' });
      expect(events).toEqual([
        {
          projectId: project.id,
          changeName,
          round: 4,
          state: 'APPROVED',
        },
      ]);
    } finally {
      await db.$disconnect();
    }
  });

  it('notifies once when 5 OS processes race the same handoff into APPROVED', async () => {
    const dbTemp = newTemp();
    const db = createPrismaClient(dbTemp.url);
    let reviewerId: string;
    try {
      const { project, reviewer } = await seedProject(db);
      reviewerId = reviewer.id;
      await db.changeSession.create({
        data: {
          projectId: project.id,
          changeName: 'race-notify',
          branch: 'change/0001-race-notify',
          state: 'REVIEWING',
          round: 2,
          expectedSha: sha(50),
          reportFile: null,
          holderId: reviewer.id,
          leaseExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
        },
      });
    } finally {
      await db.$disconnect();
    }

    const notificationLog = path.join(dbTemp.directory, 'notifications.log');
    const handoff = {
      changeName: 'race-notify',
      branch: 'change/0001-race-notify',
      commitSha: sha(51),
      event: 'APPROVED',
      round: 2,
      reportFile: 'openspec/changes/race-notify/report.md',
      summary: 'race approval',
    };
    const results = await runProcesses<
      {
        agentId: string;
        role: 'REVIEWER';
        notificationLog: string;
        handoff: typeof handoff;
      },
      { pid: number; ok: boolean; state?: string; nextTurn?: string }
    >({
      script: NOTIFY_HANDOFF_FIXTURE,
      inputs: Array.from({ length: 5 }, () => ({
        agentId: reviewerId,
        role: 'REVIEWER' as const,
        notificationLog,
        handoff,
      })),
      env: { DATABASE_URL: dbTemp.url },
    });

    expect(new Set(results.map((result) => result.output.pid)).size).toBe(5);
    for (const result of results) {
      expect(result.output).toMatchObject({
        ok: true,
        state: 'APPROVED',
        round: 2,
        nextTurn: 'OWNER',
      });
    }
    const lines = readFileSync(notificationLog, 'utf8').trim().split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      changeName: 'race-notify',
      round: 2,
      state: 'APPROVED',
    });
  });
});
