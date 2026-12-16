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
  UnauthorizedError,
  type OAuthClientInformationMixed,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type OAuthTokens,
} from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/server';
import argon2 from 'argon2';
import { decodeJwt, SignJWT } from 'jose';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { OAuthService } from '../src/auth/oauth.service.js';
import { runCli } from '../src/cli.js';
import { AgentContextService } from '../src/mcp/common/agent-context.service.js';
import { parseEnv } from '../src/config/env.js';
import { createPrismaClient } from '../src/prisma/client.js';
import { createTempDatabase, runProcesses, type TempDatabase } from './helpers/multi-process.js';

const REDIRECT_URI = 'https://antigravity.google/oauth-callback';
const TEST_REDIRECT_URI = 'http://localhost:4321/oauth/callback';
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const PASSWORD = 'correct-horse-battery-staple';
const JWT_SECRET = '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0';
const FIXTURE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/exchange-code.ts',
);
const REFRESH_FIXTURE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/refresh-token.ts',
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

async function startServer(options: { projectPolicy?: 'AUTO_REGISTER' | 'STRICT' } = {}): Promise<{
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
    PROJECT_POLICY: options.projectPolicy ?? 'AUTO_REGISTER',
  }));
  await app.listen(port, '127.0.0.1');
  activeApp = app;
  return { baseUrl, app };
}

async function seedUser(username = 'admin'): Promise<void> {
  const db = createPrismaClient(temp.url);
  try {
    const passwordHash = await argon2.hash(PASSWORD, { type: argon2.argon2id });
    await db.user.create({ data: { username, passwordHash } });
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
  verifier = VERIFIER,
): Promise<{ code: string; clientId: string; redirectUri: string; verifier: string }> {
  const registerResponse = await fetch(`${baseUrl}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Test client', redirect_uris: [REDIRECT_URI] }),
  });
  expect(registerResponse.status).toBe(201);
  const clientId = stringField(await jsonObject(registerResponse), 'client_id');

  const challenge = createHash('sha256').update(verifier).digest('base64url');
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
  return { code, clientId, redirectUri: REDIRECT_URI, verifier };
}

async function exchangeCode(
  baseUrl: string,
  input: { code: string; clientId: string; redirectUri: string; codeVerifier: string },
): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }> {
  const response = await fetch(`${baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: input.code,
      client_id: input.clientId,
      redirect_uri: input.redirectUri,
      code_verifier: input.codeVerifier,
    }),
  });
  return { status: response.status, body: await jsonObject(response), headers: response.headers };
}

async function exchangeRefreshToken(
  baseUrl: string,
  refreshToken: string,
  clientId?: string,
): Promise<{ response: Response; status: number; body: Record<string, unknown> }> {
  const params = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });
  if (clientId) params.set('client_id', clientId);
  const response = await fetch(`${baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: params,
  });
  return { response, status: response.status, body: await jsonObject(response) };
}

async function revokeToken(baseUrl: string, token: string): Promise<Response> {
  return fetch(`${baseUrl}/oauth/revoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }),
  });
}

async function obtainToken(
  baseUrl: string,
  role: 'worker' | 'reviewer',
): Promise<{ accessToken: string; refreshToken: string; grantId: string; clientId: string }> {
  const created = await createAuthorizationCode(baseUrl, role);
  const exchanged = await exchangeCode(baseUrl, {
    code: created.code,
    clientId: created.clientId,
    redirectUri: created.redirectUri,
    codeVerifier: created.verifier,
  });
  expect(exchanged.status).toBe(200);
  const accessToken = stringField(exchanged.body, 'access_token');
  const payload = decodeJwt(accessToken);
  if (typeof payload.grant_id !== 'string') throw new Error('Missing grant_id claim');
  return {
    accessToken,
    refreshToken: stringField(exchanged.body, 'refresh_token'),
    grantId: payload.grant_id,
    clientId: created.clientId,
  };
}

class TestOAuthProvider implements OAuthClientProvider {
  readonly redirectUrl = TEST_REDIRECT_URI;
  authorizationUrl: URL | undefined;
  private clientInfo: OAuthClientInformationMixed | undefined;
  private savedTokens: OAuthTokens | undefined;
  private verifier: string | undefined;
  private discovery: OAuthDiscoveryState | undefined;

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'OpenDolphin SDK test',
      redirect_uris: [TEST_REDIRECT_URI],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }

  state(): string {
    return 'sdk-state-123';
  }

  clientInformation(): OAuthClientInformationMixed | undefined {
    return this.clientInfo;
  }

  saveClientInformation(clientInformation: OAuthClientInformationMixed): void {
    this.clientInfo = clientInformation;
  }

  tokens(): OAuthTokens | undefined {
    return this.savedTokens;
  }

  saveTokens(tokens: OAuthTokens): void {
    this.savedTokens = tokens;
  }

  redirectToAuthorization(authorizationUrl: URL): void {
    this.authorizationUrl = authorizationUrl;
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.verifier = codeVerifier;
  }

  codeVerifier(): string {
    if (!this.verifier) throw new Error('No code verifier saved');
    return this.verifier;
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    return this.discovery;
  }

  saveDiscoveryState(state: OAuthDiscoveryState): void {
    this.discovery = state;
  }
}

interface ConnectedClient {
  client: Client;
  transport: StreamableHTTPClientTransport;
}

async function connectWithToken(endpoint: string, token: string): Promise<ConnectedClient> {
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: 'opendolphin-test', version: '1.0.0' });
  await client.connect(transport);
  return { client, transport };
}

async function connectWithOAuth(
  baseUrl: string,
  role: 'worker' | 'reviewer',
): Promise<ConnectedClient> {
  const endpoint = `${baseUrl}/${role}/mcp`;
  const provider = new TestOAuthProvider();
  const firstTransport = new StreamableHTTPClientTransport(new URL(endpoint), {
    authProvider: provider,
  });
  const firstClient = new Client({ name: 'opendolphin-test', version: '1.0.0' });
  let caught: unknown;
  try {
    await firstClient.connect(firstTransport);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(UnauthorizedError);
  expect(provider.authorizationUrl).toBeDefined();

  const authorizeResponse = await fetch(provider.authorizationUrl!, { redirect: 'manual' });
  expect(authorizeResponse.status).toBe(302);
  const location = new URL(authorizeResponse.headers.get('location')!, baseUrl);
  expect(location.pathname).toBe('/connect/login');
  const reqId = location.searchParams.get('req_id');
  if (!reqId) throw new Error('Missing req_id in authorize redirect');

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
  const callback = new URL(stringField(await jsonObject(consentResponse), 'redirectUrl'));
  expect(callback.searchParams.get('state')).toBe('sdk-state-123');
  expect(callback.searchParams.get('iss')).toBe(baseUrl);

  await firstTransport.finishAuth(callback.searchParams);
  await firstTransport.close();

  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    authProvider: provider,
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

async function mcpInitialize(baseUrl: string, role: 'worker' | 'reviewer', token?: string): Promise<Response> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (token) headers.authorization = `Bearer ${token}`;
  return fetch(`${baseUrl}/${role}/mcp`, {
    method: 'POST',
    headers,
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
}

describe('OAuth token endpoint', () => {
  it('exchanges a code for an access token and a stored-hash refresh token', async () => {
    const { baseUrl } = await startServer();
    await seedUser();
    const created = await createAuthorizationCode(baseUrl, 'worker');
    const exchanged = await exchangeCode(baseUrl, {
      code: created.code,
      clientId: created.clientId,
      redirectUri: created.redirectUri,
      codeVerifier: created.verifier,
    });
    expect(exchanged.status).toBe(200);
    expect(exchanged.headers.get('cache-control')).toBe('no-store');
    expect(exchanged.headers.get('pragma')).toBe('no-cache');
    expect(exchanged.body.token_type).toBe('Bearer');
    expect(exchanged.body.expires_in).toBe(86400);
    expect(exchanged.body.scope).toBe('dolphin:worker');
    const accessToken = stringField(exchanged.body, 'access_token');
    const refreshToken = stringField(exchanged.body, 'refresh_token');

    const claims = decodeJwt(accessToken);
    expect(claims).toMatchObject({
      iss: baseUrl,
      aud: `${baseUrl}/worker/mcp`,
      sub: 'admin',
      client_id: created.clientId,
      scope: 'dolphin:worker',
    });
    expect(typeof claims.grant_id).toBe('string');
    expect(typeof claims.iat).toBe('number');
    expect(typeof claims.exp).toBe('number');
    expect(claims.exp! - claims.iat!).toBe(86400);

    const db = createPrismaClient(temp.url);
    try {
      expect(await db.oAuthRequest.count()).toBe(0);
      const grant = await db.oAuthGrant.findUniqueOrThrow({
        where: { id: claims.grant_id as string },
      });
      expect(grant).toMatchObject({ role: 'WORKER', resource: `${baseUrl}/worker/mcp` });
      const refresh = await db.refreshToken.findMany({ where: { grantId: grant.id } });
      expect(refresh).toHaveLength(1);
      expect(refresh[0]!.hash).toBe(createHash('sha256').update(refreshToken).digest('hex'));
      expect(refresh[0]!.hash).not.toBe(refreshToken);
      const ttlMs = refresh[0]!.expiresAt.getTime() - Date.now();
      expect(ttlMs).toBeGreaterThan(29 * 24 * 60 * 60 * 1000);
    } finally {
      await db.$disconnect();
    }
  });

  it('consumes the code even when the first exchange has wrong PKCE', async () => {
    const { baseUrl } = await startServer();
    await seedUser();
    const created = await createAuthorizationCode(baseUrl, 'worker');

    const wrongPkce = await exchangeCode(baseUrl, {
      code: created.code,
      clientId: created.clientId,
      redirectUri: created.redirectUri,
      codeVerifier: 'wrong-verifier-with-enough-length-0123456789abcdef',
    });
    expect(wrongPkce.status).toBe(400);
    expect(wrongPkce.headers.get('cache-control')).toBe('no-store');
    expect(wrongPkce.headers.get('pragma')).toBe('no-cache');
    expect(wrongPkce.body.error).toBe('invalid_grant');

    const retry = await exchangeCode(baseUrl, {
      code: created.code,
      clientId: created.clientId,
      redirectUri: created.redirectUri,
      codeVerifier: created.verifier,
    });
    expect(retry.status).toBe(400);
    expect(retry.body.error).toBe('invalid_grant');

    const db = createPrismaClient(temp.url);
    try {
      expect(await db.oAuthGrant.count()).toBe(0);
    } finally {
      await db.$disconnect();
    }
  });

  it('lets only one process claim the same code in a multi-process race', async () => {
    const { baseUrl } = await startServer();
    await seedUser();
    const created = await createAuthorizationCode(baseUrl, 'worker');
    const input = {
      code: created.code,
      clientId: created.clientId,
      redirectUri: created.redirectUri,
      codeVerifier: created.verifier,
    };
    const results = await runProcesses<typeof input, { ok: boolean; code?: string }>({
      script: FIXTURE,
      inputs: Array.from({ length: 5 }, () => input),
      env: { DATABASE_URL: temp.url },
    });
    const winners = results.filter((result) => result.output.ok);
    const losers = results.filter((result) => !result.output.ok);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(4);
    expect(losers.every((result) => result.output.code === 'invalid_grant')).toBe(true);
  });
});

describe('refresh tokens', () => {
  it('rotates an unused refresh token and issues a working child token', async () => {
    const { baseUrl } = await startServer();
    await seedUser();
    const worker = await obtainToken(baseUrl, 'worker');

    const refreshed = await exchangeRefreshToken(baseUrl, worker.refreshToken, worker.clientId);
    expect(refreshed.status).toBe(200);
    expect(refreshed.response.headers.get('cache-control')).toBe('no-store');
    expect(refreshed.response.headers.get('pragma')).toBe('no-cache');
    expect(refreshed.body.token_type).toBe('Bearer');
    expect(refreshed.body.expires_in).toBe(86400);
    expect(refreshed.body.scope).toBe('dolphin:worker');
    const childRefresh = stringField(refreshed.body, 'refresh_token');
    const childAccess = stringField(refreshed.body, 'access_token');
    expect(childRefresh).not.toBe(worker.refreshToken);
    expect(decodeJwt(childAccess).grant_id).toBe(worker.grantId);
    expect((await mcpInitialize(baseUrl, 'worker', childAccess)).status).toBe(200);

    const db = createPrismaClient(temp.url);
    try {
      const tokens = await db.refreshToken.findMany({ where: { grantId: worker.grantId } });
      expect(tokens).toHaveLength(2);
      const old = tokens.find(
        (token) => token.hash === createHash('sha256').update(worker.refreshToken).digest('hex'),
      );
      expect(old?.rotatedAt).not.toBeNull();
      const child = tokens.find(
        (token) => token.hash === createHash('sha256').update(childRefresh).digest('hex'),
      );
      expect(child?.rotatedAt).toBeNull();
      expect(child!.expiresAt.getTime() - Date.now()).toBeGreaterThan(29 * 24 * 60 * 60 * 1000);
      const grant = await db.oAuthGrant.findUniqueOrThrow({ where: { id: worker.grantId } });
      expect(grant.revokedAt).toBeNull();
    } finally {
      await db.$disconnect();
    }
  });

  it('accepts a token rotated within 30 seconds and keeps every child usable', async () => {
    const { baseUrl } = await startServer();
    await seedUser();
    const worker = await obtainToken(baseUrl, 'worker');

    const first = await exchangeRefreshToken(baseUrl, worker.refreshToken, worker.clientId);
    expect(first.status).toBe(200);
    const second = await exchangeRefreshToken(baseUrl, worker.refreshToken, worker.clientId);
    expect(second.status).toBe(200);
    const firstChild = stringField(first.body, 'refresh_token');
    const secondChild = stringField(second.body, 'refresh_token');
    expect(firstChild).not.toBe(secondChild);

    expect((await exchangeRefreshToken(baseUrl, firstChild, worker.clientId)).status).toBe(200);
    expect((await exchangeRefreshToken(baseUrl, secondChild, worker.clientId)).status).toBe(200);

    const db = createPrismaClient(temp.url);
    try {
      const grant = await db.oAuthGrant.findUniqueOrThrow({ where: { id: worker.grantId } });
      expect(grant.revokedAt).toBeNull();
      expect(await db.refreshToken.count({ where: { grantId: worker.grantId } })).toBe(5);
    } finally {
      await db.$disconnect();
    }
  });

  it('revokes the grant when an old token is reused after 30 seconds', async () => {
    const { baseUrl } = await startServer();
    await seedUser();
    const worker = await obtainToken(baseUrl, 'worker');

    const refreshed = await exchangeRefreshToken(baseUrl, worker.refreshToken, worker.clientId);
    expect(refreshed.status).toBe(200);
    const childAccess = stringField(refreshed.body, 'access_token');
    const childRefresh = stringField(refreshed.body, 'refresh_token');
    expect((await mcpInitialize(baseUrl, 'worker', childAccess)).status).toBe(200);

    const db = createPrismaClient(temp.url);
    try {
      const oldHash = createHash('sha256').update(worker.refreshToken).digest('hex');
      await db.refreshToken.update({
        where: { hash: oldHash },
        data: { rotatedAt: new Date(Date.now() - 31_000) },
      });
    } finally {
      await db.$disconnect();
    }

    const reused = await exchangeRefreshToken(baseUrl, worker.refreshToken, worker.clientId);
    expect(reused.status).toBe(400);
    expect(reused.body.error).toBe('invalid_grant');

    const dbAfter = createPrismaClient(temp.url);
    try {
      const grant = await dbAfter.oAuthGrant.findUniqueOrThrow({ where: { id: worker.grantId } });
      expect(grant.revokedAt).not.toBeNull();
    } finally {
      await dbAfter.$disconnect();
    }

    const childRefreshed = await exchangeRefreshToken(baseUrl, childRefresh, worker.clientId);
    expect(childRefreshed.status).toBe(400);
    expect(childRefreshed.body.error).toBe('invalid_grant');
    expect((await mcpInitialize(baseUrl, 'worker', childAccess)).status).toBe(401);
  });

  it('rejects a missing, unknown or expired refresh token with 400 invalid_grant', async () => {
    const { baseUrl } = await startServer();
    await seedUser();
    const worker = await obtainToken(baseUrl, 'worker');

    const missing = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token' }),
    });
    expect(missing.status).toBe(400);
    expect((await jsonObject(missing)).error).toBe('invalid_grant');

    const unknown = await exchangeRefreshToken(baseUrl, 'not-a-real-refresh-token', worker.clientId);
    expect(unknown.status).toBe(400);
    expect(unknown.body.error).toBe('invalid_grant');

    const db = createPrismaClient(temp.url);
    try {
      const hash = createHash('sha256').update(worker.refreshToken).digest('hex');
      await db.refreshToken.update({
        where: { hash },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
    } finally {
      await db.$disconnect();
    }
    const expired = await exchangeRefreshToken(baseUrl, worker.refreshToken, worker.clientId);
    expect(expired.status).toBe(400);
    expect(expired.body.error).toBe('invalid_grant');

    const dbAfter = createPrismaClient(temp.url);
    try {
      const grant = await dbAfter.oAuthGrant.findUniqueOrThrow({ where: { id: worker.grantId } });
      expect(grant.revokedAt).toBeNull();
    } finally {
      await dbAfter.$disconnect();
    }
  });

  it('lets several processes refresh the same token at once and keeps every child usable', async () => {
    const { baseUrl } = await startServer();
    await seedUser();
    const worker = await obtainToken(baseUrl, 'worker');

    const results = await runProcesses<
      { refreshToken: string; clientId: string },
      { ok: true; refreshToken: string } | { ok: false; description: string }
    >({
      script: REFRESH_FIXTURE,
      inputs: Array.from({ length: 5 }, () => ({
        refreshToken: worker.refreshToken,
        clientId: worker.clientId,
      })),
      env: { DATABASE_URL: temp.url },
    });
    expect(results.every((result) => result.output.ok)).toBe(true);
    const childTokens = results.map((result) =>
      result.output.ok ? result.output.refreshToken : '',
    );
    expect(new Set(childTokens).size).toBe(5);

    for (const child of childTokens) {
      const next = await exchangeRefreshToken(baseUrl, child, worker.clientId);
      expect(next.status).toBe(200);
    }

    const db = createPrismaClient(temp.url);
    try {
      const grant = await db.oAuthGrant.findUniqueOrThrow({ where: { id: worker.grantId } });
      expect(grant.revokedAt).toBeNull();
    } finally {
      await db.$disconnect();
    }
  });
});

describe('grant revocation', () => {
  it('revokes a grant through POST /oauth/revoke and rejects the next MCP request', async () => {
    const { baseUrl } = await startServer();
    await seedUser();
    const worker = await obtainToken(baseUrl, 'worker');

    const response = await revokeToken(baseUrl, worker.refreshToken);
    expect(response.status).toBe(200);

    const db = createPrismaClient(temp.url);
    try {
      const grant = await db.oAuthGrant.findUniqueOrThrow({ where: { id: worker.grantId } });
      expect(grant.revokedAt).not.toBeNull();
    } finally {
      await db.$disconnect();
    }

    expect((await mcpInitialize(baseUrl, 'worker', worker.accessToken)).status).toBe(401);
    const refreshed = await exchangeRefreshToken(baseUrl, worker.refreshToken, worker.clientId);
    expect(refreshed.status).toBe(400);
    expect(refreshed.body.error).toBe('invalid_grant');
  });

  it('revokes a grant when the access token is submitted and ignores unknown tokens', async () => {
    const { baseUrl } = await startServer();
    await seedUser();
    const worker = await obtainToken(baseUrl, 'worker');

    expect((await revokeToken(baseUrl, 'unknown-token')).status).toBe(200);
    expect((await revokeToken(baseUrl, worker.accessToken)).status).toBe(200);
    expect((await mcpInitialize(baseUrl, 'worker', worker.accessToken)).status).toBe(401);
  });

  it('revokes a grant with the CLI grant:revoke command and rejects the next MCP request', async () => {
    const { baseUrl } = await startServer();
    await seedUser();
    const worker = await obtainToken(baseUrl, 'worker');

    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(['grant:revoke', worker.grantId], {
      env: { DATABASE_URL: temp.url },
      stdin: Readable.from([]),
      stdout: { write: (text: string) => stdout.push(text) },
      stderr: { write: (text: string) => stderr.push(text) },
    });
    expect(code).toBe(0);
    expect(stdout.join('')).toContain(worker.grantId);
    expect(stderr.join('')).toBe('');

    expect((await mcpInitialize(baseUrl, 'worker', worker.accessToken)).status).toBe(401);
  });
});

describe('daily cleanup', () => {
  it('deletes expired sign-in requests and refresh tokens but keeps active rows', async () => {
    const { baseUrl, app } = await startServer();
    await seedUser();
    const worker = await obtainToken(baseUrl, 'worker');

    const db = createPrismaClient(temp.url);
    try {
      const client = await db.oAuthClient.findFirstOrThrow();
      const expiredRequest = await db.oAuthRequest.create({
        data: {
          clientId: client.id,
          redirectUri: REDIRECT_URI,
          codeChallenge: CHALLENGE,
          role: 'WORKER',
          resource: `${baseUrl}/worker/mcp`,
          expiresAt: new Date(Date.now() - 60_000),
        },
      });
      const activeRequest = await db.oAuthRequest.create({
        data: {
          clientId: client.id,
          redirectUri: REDIRECT_URI,
          codeChallenge: CHALLENGE,
          role: 'WORKER',
          resource: `${baseUrl}/worker/mcp`,
          expiresAt: new Date(Date.now() + 10 * 60_000),
        },
      });
      const expiredHash = createHash('sha256').update('expired-refresh-token').digest('hex');
      await db.refreshToken.create({
        data: {
          grantId: worker.grantId,
          hash: expiredHash,
          expiresAt: new Date(Date.now() - 60_000),
        },
      });

      const oauth = app.get(OAuthService);
      await oauth.deleteExpired();

      expect(await db.oAuthRequest.findUnique({ where: { id: expiredRequest.id } })).toBeNull();
      expect(
        await db.oAuthRequest.findUnique({ where: { id: activeRequest.id } }),
      ).not.toBeNull();
      expect(await db.refreshToken.findUnique({ where: { hash: expiredHash } })).toBeNull();
      expect(
        await db.refreshToken.findUnique({
          where: { hash: createHash('sha256').update(worker.refreshToken).digest('hex') },
        }),
      ).not.toBeNull();
    } finally {
      await db.$disconnect();
    }
  });
});

describe('MCP endpoints authentication', () => {
  it('answers 401 without a token with resource_metadata for each endpoint', async () => {
    const { baseUrl } = await startServer();
    for (const role of ['worker', 'reviewer'] as const) {
      const response = await mcpInitialize(baseUrl, role);
      expect(response.status).toBe(401);
      const challenge = response.headers.get('www-authenticate') ?? '';
      expect(challenge).toContain(
        `resource_metadata="${baseUrl}/.well-known/oauth-protected-resource/${role}/mcp"`,
      );
      const metadataResponse = await fetch(
        `${baseUrl}/.well-known/oauth-protected-resource/${role}/mcp`,
      );
      expect(metadataResponse.status).toBe(200);
      expect(await jsonObject(metadataResponse)).toMatchObject({
        resource: `${baseUrl}/${role}/mcp`,
        authorization_servers: [baseUrl],
      });
    }
  });

  it('rejects worker token on reviewer, missing aud, wrong iss, expired token and revoked grant', async () => {
    const { baseUrl } = await startServer();
    await seedUser();
    const worker = await obtainToken(baseUrl, 'worker');

    const crossRole = await mcpInitialize(baseUrl, 'reviewer', worker.accessToken);
    expect(crossRole.status).toBe(401);

    const now = Math.floor(Date.now() / 1000);
    const secret = new TextEncoder().encode(JWT_SECRET);
    const baseClaims = {
      client_id: worker.clientId,
      grant_id: worker.grantId,
      scope: 'dolphin:worker',
    };
    const missingAud = await new SignJWT(baseClaims)
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(baseUrl)
      .setSubject('admin')
      .setIssuedAt(now)
      .setExpirationTime(now + 3600)
      .sign(secret);
    expect((await mcpInitialize(baseUrl, 'worker', missingAud)).status).toBe(401);

    const wrongIssuer = await new SignJWT(baseClaims)
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(`${baseUrl}/wrong`)
      .setAudience(`${baseUrl}/worker/mcp`)
      .setSubject('admin')
      .setIssuedAt(now)
      .setExpirationTime(now + 3600)
      .sign(secret);
    expect((await mcpInitialize(baseUrl, 'worker', wrongIssuer)).status).toBe(401);

    const expired = await new SignJWT(baseClaims)
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(baseUrl)
      .setAudience(`${baseUrl}/worker/mcp`)
      .setSubject('admin')
      .setIssuedAt(now - 7200)
      .setExpirationTime(now - 3600)
      .sign(secret);
    expect((await mcpInitialize(baseUrl, 'worker', expired)).status).toBe(401);

    const valid = await mcpInitialize(baseUrl, 'worker', worker.accessToken);
    expect(valid.status).toBe(200);

    const db = createPrismaClient(temp.url);
    try {
      await db.oAuthGrant.update({
        where: { id: worker.grantId },
        data: { revokedAt: new Date() },
      });
    } finally {
      await db.$disconnect();
    }
    const revoked = await mcpInitialize(baseUrl, 'worker', worker.accessToken);
    expect(revoked.status).toBe(401);
  });

  it('runs the full MCP SDK OAuth flow and calls dolphin_register for both roles', async () => {
    const { baseUrl } = await startServer();
    await seedUser();

    for (const role of ['worker', 'reviewer'] as const) {
      const { client, transport } = await connectWithOAuth(baseUrl, role);
      try {
        const result = await client.callTool({
          name: 'dolphin_register',
          arguments: {
            repoUrl: `git@github.com:Org/${role}-demo.git`,
            hostname: `host-${role}`,
            workspace: `/work/${role}`,
            baseBranch: 'production',
            mergeBranch: 'develop',
          },
        });
        expect(result.isError).not.toBe(true);
        const payload = parseToolPayload(result);
        expect(typeof payload.agentId).toBe('string');
        expect(typeof payload.projectId).toBe('string');
        expect(typeof payload.projectSlug).toBe('string');
      } finally {
        await client.close();
        await transport.close();
      }
    }
  });
});

describe('dolphin_register', () => {
  const registration = {
    repoUrl: 'https://github.com/Org/Demo.git',
    hostname: 'machine-1',
    workspace: '/checkouts/demo',
    baseBranch: 'production',
    mergeBranch: 'develop',
  };

  it('creates or finds the project and keeps the same agentId for the same grant, hostname and workspace', async () => {
    const { baseUrl } = await startServer();
    await seedUser();
    const worker = await obtainToken(baseUrl, 'worker');
    const connected = await connectWithToken(`${baseUrl}/worker/mcp`, worker.accessToken);
    try {
      const firstResult = await connected.client.callTool({
        name: 'dolphin_register',
        arguments: registration,
      });
      expect(firstResult.isError).not.toBe(true);
      const first = parseToolPayload(firstResult);

      const secondResult = await connected.client.callTool({
        name: 'dolphin_register',
        arguments: { ...registration, repoUrl: 'git@github.com:Org/Demo.git' },
      });
      expect(secondResult.isError).not.toBe(true);
      const second = parseToolPayload(secondResult);
      expect(second.agentId).toBe(first.agentId);
      expect(second.projectId).toBe(first.projectId);

      const otherResult = await connected.client.callTool({
        name: 'dolphin_register',
        arguments: { ...registration, workspace: '/checkouts/demo-2' },
      });
      expect(otherResult.isError).not.toBe(true);
      const other = parseToolPayload(otherResult);
      expect(other.projectId).toBe(first.projectId);
      expect(other.agentId).not.toBe(first.agentId);

      const db = createPrismaClient(temp.url);
      try {
        expect(await db.project.count()).toBe(1);
        expect(await db.agentInstance.count()).toBe(2);
      } finally {
        await db.$disconnect();
      }
    } finally {
      await connected.client.close();
      await connected.transport.close();
    }
  });

  it('keeps the stored branches of an existing project when registering with different branches', async () => {
    const { baseUrl } = await startServer();
    await seedUser();
    const worker = await obtainToken(baseUrl, 'worker');
    const connected = await connectWithToken(`${baseUrl}/worker/mcp`, worker.accessToken);
    try {
      const firstResult = await connected.client.callTool({
        name: 'dolphin_register',
        arguments: registration,
      });
      expect(firstResult.isError).not.toBe(true);

      const secondResult = await connected.client.callTool({
        name: 'dolphin_register',
        arguments: {
          ...registration,
          baseBranch: 'main',
          mergeBranch: 'release',
        },
      });
      expect(secondResult.isError).not.toBe(true);

      const db = createPrismaClient(temp.url);
      try {
        const project = await db.project.findFirstOrThrow();
        expect(project.baseBranch).toBe(registration.baseBranch);
        expect(project.mergeBranch).toBe(registration.mergeBranch);
      } finally {
        await db.$disconnect();
      }
    } finally {
      await connected.client.close();
      await connected.transport.close();
    }
  });

  it('returns PROJECT_NOT_ALLOWED in STRICT mode when the repo was not added', async () => {
    const { baseUrl } = await startServer({ projectPolicy: 'STRICT' });
    await seedUser();
    const worker = await obtainToken(baseUrl, 'worker');
    const connected = await connectWithToken(`${baseUrl}/worker/mcp`, worker.accessToken);
    try {
      const result = await connected.client.callTool({
        name: 'dolphin_register',
        arguments: registration,
      });
      expect(result.isError).toBe(true);
      expect(parseToolPayload(result).code).toBe('PROJECT_NOT_ALLOWED');

      const db = createPrismaClient(temp.url);
      try {
        expect(await db.project.count()).toBe(0);
      } finally {
        await db.$disconnect();
      }
    } finally {
      await connected.client.close();
      await connected.transport.close();
    }
  });

  it('rejects an agentId that belongs to another grant with UNKNOWN_AGENT', async () => {
    const { baseUrl, app } = await startServer();
    await seedUser();
    const worker = await obtainToken(baseUrl, 'worker');
    const reviewer = await obtainToken(baseUrl, 'reviewer');
    const connected = await connectWithToken(`${baseUrl}/worker/mcp`, worker.accessToken);
    let agentId: string;
    try {
      const result = await connected.client.callTool({
        name: 'dolphin_register',
        arguments: registration,
      });
      expect(result.isError).not.toBe(true);
      agentId = stringField(parseToolPayload(result), 'agentId');
    } finally {
      await connected.client.close();
      await connected.transport.close();
    }

    const agentContext = app.get(AgentContextService);
    const own = await agentContext.requireAgent(agentId, worker.grantId);
    expect(own.ok).toBe(true);

    const foreign = await agentContext.requireAgent(agentId, reviewer.grantId);
    expect(foreign.ok).toBe(false);
    if (!foreign.ok) {
      expect(parseToolPayload(foreign.error).code).toBe('UNKNOWN_AGENT');
    }
  });
});
