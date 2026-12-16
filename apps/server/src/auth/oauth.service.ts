import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  type OnModuleDestroy,
  type OnModuleInit,
  HttpException,
  Inject,
  Injectable,
  Logger,
} from '@nestjs/common';
import argon2 from 'argon2';
import { z } from 'zod';
import { ENV, type Env } from '../config/env.js';
import type { AgentRole } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  claimAuthorizationCode,
  CodeExchangeError,
  type ClaimableCodeRequest,
} from './code-exchange.js';
import { LoginThrottleService } from './login-throttle.service.js';
import { createPrismaCodeExchangeStore } from './prisma-code-store.js';
import { isAllowedRedirectUri } from './redirect-uris.js';
import { redeemRefreshToken } from './refresh-token.js';
import { TokenService } from './token.service.js';

const SIGN_IN_TTL_MS = 10 * 60 * 1000;
const CODE_TTL_MS = 5 * 60 * 1000;
const COOKIE_MAX_AGE_SECONDS = 15 * 60;
const CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;

const registerSchema = z.object({
  client_name: z.string().trim().optional(),
  redirect_uris: z.array(z.string().min(1)).min(1).max(10),
});

const loginSchema = z.object({
  reqId: z.string().min(1),
  username: z.string().min(1),
  password: z.string().min(1),
});

const consentSchema = z.object({
  reqId: z.string().min(1),
  allow: z.boolean(),
});

export interface LoginResult {
  redirectUrl: string;
  setCookie: string;
}

export interface ConsentResult {
  redirectUrl: string;
}

export interface RequestInfo {
  clientName: string;
  redirectHost: string;
  role: AgentRole;
  expiresAt: string;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function hashesMatch(value: string, expectedHash: string): boolean {
  const actual = Buffer.from(sha256(value), 'hex');
  const expected = Buffer.from(expectedHash, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function loginCookieName(reqId: string): string {
  return `dolphin_login_${reqId}`;
}

function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!name) continue;
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      cookies[name] = value;
    }
  }
  return cookies;
}

function oauthError(status: number, error: string, description?: string): HttpException {
  return new HttpException({ error, ...(description ? { error_description: description } : {}) }, status);
}

function requestExpired(): HttpException {
  return oauthError(410, 'request_expired', 'The sign-in request has expired');
}

function bodyString(body: unknown, name: string): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const value = (body as Record<string, unknown>)[name];
  return typeof value === 'string' ? value : undefined;
}

function invalidGrant(description = 'Invalid or expired authorization code'): HttpException {
  return oauthError(400, 'invalid_grant', description);
}

function queryString(query: Record<string, unknown>, name: string): string | undefined {
  const value = query[name];
  if (value === undefined) return undefined;
  if (typeof value === 'string') return value;
  throw oauthError(400, 'invalid_request', `Invalid or repeated parameter: ${name}`);
}

@Injectable()
export class OAuthService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OAuthService.name);
  private readonly dummyHash: Promise<string>;
  private cleanupTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(ENV) private readonly env: Env,
    private readonly throttle: LoginThrottleService,
    private readonly tokens: TokenService,
  ) {
    // Verifying a password against this keeps the response time the same for unknown usernames.
    this.dummyHash = argon2.hash(randomBytes(32).toString('hex'), { type: argon2.argon2id });
  }

  async onModuleInit(): Promise<void> {
    await this.dummyHash;
    this.cleanupTimer = setInterval(() => { void this.deleteExpired(); }, CLEANUP_INTERVAL_MS);
    this.cleanupTimer.unref();
  }

  onModuleDestroy(): void {
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
  }

  async deleteExpired(): Promise<void> {
    try {
      const now = new Date();
      await this.prisma.$transaction([
        this.prisma.oAuthRequest.deleteMany({ where: { expiresAt: { lt: now } } }),
        this.prisma.refreshToken.deleteMany({ where: { expiresAt: { lt: now } } }),
      ]);
    } catch (error) {
      this.logger.error(
        'Failed to delete expired OAuth requests and refresh tokens',
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  authorizationServerMetadata() {
    const base = this.env.PUBLIC_BASE_URL;
    return {
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      revocation_endpoint: `${base}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none'],
      code_challenge_methods_supported: ['S256'],
      authorization_response_iss_parameter_supported: true,
      scopes_supported: ['dolphin:worker', 'dolphin:reviewer'],
    };
  }

  async registerClient(body: unknown) {
    const parsed = registerSchema.safeParse(body);
    if (!parsed.success) {
      throw oauthError(400, 'invalid_request', 'redirect_uris must be a non-empty array of URLs');
    }
    const redirectUris = parsed.data.redirect_uris;
    if (!redirectUris.every((uri) => isAllowedRedirectUri(uri, this.env.OAUTH_ALLOWED_REDIRECTS))) {
      throw oauthError(400, 'invalid_redirect_uri', 'redirect_uris contains a value that is not allowed');
    }
    const name = parsed.data.client_name || 'MCP client';
    const client = await this.prisma.oAuthClient.create({
      data: { name, redirectUris },
    });
    return {
      client_id: client.id,
      client_name: client.name,
      redirect_uris: redirectUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }

  async authorize(query: Record<string, unknown>): Promise<string> {
    const clientId = queryString(query, 'client_id');
    if (!clientId) throw oauthError(400, 'invalid_request', 'client_id is required');
    const client = await this.prisma.oAuthClient.findUnique({ where: { id: clientId } });
    if (!client) throw oauthError(400, 'invalid_request', 'Unknown client_id');

    const registered = Array.isArray(client.redirectUris)
      ? client.redirectUris.filter((uri): uri is string => typeof uri === 'string')
      : [];
    const redirectUri = queryString(query, 'redirect_uri');
    if (!redirectUri || !registered.includes(redirectUri)) {
      throw oauthError(400, 'invalid_request', 'redirect_uri does not match a registered value');
    }

    const state = queryString(query, 'state');
    const responseType = queryString(query, 'response_type');
    if (responseType === undefined) {
      return this.errorRedirect(redirectUri, state, 'invalid_request', 'response_type is required');
    }
    if (responseType !== 'code') {
      return this.errorRedirect(redirectUri, state, 'unsupported_response_type', 'response_type must be code');
    }

    const codeChallenge = queryString(query, 'code_challenge');
    const codeChallengeMethod = queryString(query, 'code_challenge_method');
    if (!codeChallenge || codeChallengeMethod !== 'S256') {
      return this.errorRedirect(redirectUri, state, 'invalid_request', 'PKCE with S256 is required');
    }

    const role = this.inferRole(query);
    if (!role) {
      return this.errorRedirect(
        redirectUri,
        state,
        'invalid_target',
        'resource or scope must identify the worker or reviewer role',
      );
    }
    const base = this.env.PUBLIC_BASE_URL;
    const resource = `${base}/${role === 'WORKER' ? 'worker' : 'reviewer'}/mcp`;
    const request = await this.prisma.oAuthRequest.create({
      data: {
        clientId: client.id,
        redirectUri,
        codeChallenge,
        state: state ?? null,
        role,
        resource,
        expiresAt: new Date(Date.now() + SIGN_IN_TTL_MS),
      },
    });
    return `/connect/login?req_id=${encodeURIComponent(request.id)}`;
  }

  async login(body: unknown, ip: string | undefined): Promise<LoginResult> {
    const parsed = loginSchema.safeParse(body);
    if (!parsed.success) throw oauthError(400, 'invalid_request', 'reqId, username and password are required');
    const { reqId, username, password } = parsed.data;
    const keys = [`user:${username}`, `ip:${ip ?? 'unknown'}`];

    const attempt = this.throttle.acquireAttempt(keys);
    if (!attempt.allowed) {
      const retryAfterMinutes = Math.max(1, Math.ceil(attempt.retryAfterSeconds / 60));
      throw new HttpException(
        {
          error: 'rate_limited',
          error_description: 'Too many failed sign-in attempts',
          retryAfterSeconds: attempt.retryAfterSeconds,
          retryAfterMinutes,
        },
        429,
      );
    }
    const attemptAt = attempt.attemptAt;

    const request = await this.prisma.oAuthRequest.findUnique({ where: { id: reqId } });
    if (!request || request.expiresAt.getTime() <= Date.now() || request.codeHash !== null) {
      this.throttle.releaseAttempt(keys, attemptAt);
      throw requestExpired();
    }

    const user = await this.prisma.user.findUnique({ where: { username } });
    let passwordValid = false;
    if (user) {
      try {
        passwordValid = await argon2.verify(user.passwordHash, password);
      } catch (error) {
        this.logger.error(
          `Failed to verify password hash for user ${username}`,
          error instanceof Error ? error.stack : String(error),
        );
      }
    } else {
      await argon2.verify(await this.dummyHash, password);
    }

    if (!user || !passwordValid) {
      throw oauthError(401, 'invalid_credentials', 'Invalid username or password');
    }

    const cookieToken = randomBytes(32).toString('base64url');
    const cookieHash = sha256(cookieToken);
    const now = new Date();
    const { count } = await this.prisma.oAuthRequest.updateMany({
      where: { id: reqId, expiresAt: { gt: now }, codeHash: null },
      data: { userId: user.id, cookieHash },
    });
    if (count !== 1) {
      this.throttle.releaseAttempt(keys, attemptAt);
      throw requestExpired();
    }
    this.throttle.releaseAttempt(keys, attemptAt);

    const secure = this.env.PUBLIC_BASE_URL.startsWith('https://') ? '; Secure' : '';
    const setCookie = `${loginCookieName(reqId)}=${cookieToken}; Path=/oauth; HttpOnly; SameSite=Lax; Max-Age=${COOKIE_MAX_AGE_SECONDS}${secure}`;
    return {
      redirectUrl: `/connect/consent?req_id=${encodeURIComponent(reqId)}`,
      setCookie,
    };
  }

  async getRequest(reqId: string): Promise<RequestInfo> {
    const request = await this.prisma.oAuthRequest.findUnique({
      where: { id: reqId },
      include: { client: true },
    });
    if (!request || request.expiresAt.getTime() <= Date.now() || request.codeHash !== null) {
      throw requestExpired();
    }
    return {
      clientName: request.client.name,
      redirectHost: new URL(request.redirectUri).host,
      role: request.role,
      expiresAt: request.expiresAt.toISOString(),
    };
  }

  async consent(body: unknown, cookieHeader: string | undefined): Promise<ConsentResult> {
    const parsed = consentSchema.safeParse(body);
    if (!parsed.success) throw oauthError(400, 'invalid_request', 'reqId and allow are required');
    const { reqId, allow } = parsed.data;

    const cookieValue = parseCookies(cookieHeader)[loginCookieName(reqId)];
    if (!cookieValue) {
      throw oauthError(401, 'invalid_session', 'Sign in before granting consent');
    }

    const request = await this.prisma.oAuthRequest.findUnique({ where: { id: reqId } });
    const now = new Date();
    if (!request || request.expiresAt.getTime() <= now.getTime()) {
      throw requestExpired();
    }
    if (
      !request.userId ||
      !request.cookieHash ||
      !hashesMatch(cookieValue, request.cookieHash)
    ) {
      throw oauthError(401, 'invalid_session', 'Sign in before granting consent');
    }

    const base = this.env.PUBLIC_BASE_URL;
    const state = request.state ?? undefined;
    if (!allow) {
      const { count } = await this.prisma.oAuthRequest.deleteMany({
        where: { id: reqId, codeHash: null },
      });
      if (count !== 1) {
        throw oauthError(410, 'request_expired', 'Consent was already granted or the request expired');
      }
      return {
        redirectUrl: this.buildRedirect(request.redirectUri, {
          error: 'access_denied',
          state,
          iss: base,
        }),
      };
    }

    const code = randomBytes(32).toString('base64url');
    const codeHash = sha256(code);
    const { count } = await this.prisma.oAuthRequest.updateMany({
      where: {
        id: reqId,
        codeHash: null,
        userId: request.userId,
        cookieHash: request.cookieHash,
        expiresAt: { gt: now },
      },
      data: { codeHash, expiresAt: new Date(now.getTime() + CODE_TTL_MS) },
    });
    if (count !== 1) {
      throw oauthError(410, 'request_expired', 'Consent was already granted or the request expired');
    }
    return {
      redirectUrl: this.buildRedirect(request.redirectUri, { code, state, iss: base }),
    };
  }

  async token(body: unknown) {
    const grantType = bodyString(body, 'grant_type');
    if (grantType === 'authorization_code') return this.exchangeAuthorizationCode(body);
    if (grantType === 'refresh_token') return this.refreshTokenGrant(body);
    throw oauthError(
      400,
      grantType ? 'unsupported_grant_type' : 'invalid_request',
      'grant_type must be authorization_code or refresh_token',
    );
  }

  async revoke(body: unknown): Promise<void> {
    const token = bodyString(body, 'token');
    if (!token) throw oauthError(400, 'invalid_request', 'token is required');

    let grantId: string | null = null;
    const refresh = await this.prisma.refreshToken.findUnique({
      where: { hash: sha256(token) },
    });
    if (refresh) {
      grantId = refresh.grantId;
    } else {
      grantId = await this.tokens.grantIdFromAccessToken(token);
    }
    if (!grantId) return;

    await this.prisma.oAuthGrant.updateMany({
      where: { id: grantId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  private async exchangeAuthorizationCode(body: unknown) {
    const code = bodyString(body, 'code');
    const clientId = bodyString(body, 'client_id');
    const redirectUri = bodyString(body, 'redirect_uri');
    const codeVerifier = bodyString(body, 'code_verifier');
    if (!code || !clientId || !redirectUri || !codeVerifier) {
      throw oauthError(
        400,
        'invalid_request',
        'code, client_id, redirect_uri and code_verifier are required',
      );
    }

    let request: ClaimableCodeRequest;
    try {
      request = await claimAuthorizationCode(
        createPrismaCodeExchangeStore(this.prisma),
        { code, clientId, redirectUri, codeVerifier },
      );
    } catch (error) {
      if (error instanceof CodeExchangeError) throw invalidGrant(error.message);
      throw error;
    }

    const now = new Date();
    return this.prisma.$transaction(async (tx) => {
      const grant = await tx.oAuthGrant.create({
        data: {
          userId: request.userId!,
          clientId: request.clientId,
          role: request.role,
          resource: request.resource,
        },
      });
      return this.tokens.issueTokens(grant, request.username!, tx, now);
    });
  }

  private async refreshTokenGrant(body: unknown) {
    const refreshToken = bodyString(body, 'refresh_token');
    if (!refreshToken) throw invalidGrant('A refresh token is required');
    const clientId = bodyString(body, 'client_id');
    const now = new Date();
    const result = await redeemRefreshToken(this.prisma, refreshToken, clientId, now);
    if (!result.ok) throw invalidGrant(result.description);
    return this.tokens.tokenResponse(
      result.grant,
      result.grant.user.username,
      result.refreshToken,
      now,
    );
  }

  private inferRole(query: Record<string, unknown>): AgentRole | null {
    const base = this.env.PUBLIC_BASE_URL;
    const resource = queryString(query, 'resource');
    if (resource !== undefined) {
      if (resource === `${base}/worker/mcp`) return 'WORKER';
      if (resource === `${base}/reviewer/mcp`) return 'REVIEWER';
      return null;
    }
    const scopes = (queryString(query, 'scope') ?? '').split(/\s+/).filter(Boolean);
    const dolphinScopes = scopes.filter((scope) => scope.startsWith('dolphin:'));
    if (dolphinScopes.length !== 1) return null;
    if (dolphinScopes[0] === 'dolphin:worker') return 'WORKER';
    if (dolphinScopes[0] === 'dolphin:reviewer') return 'REVIEWER';
    return null;
  }

  private errorRedirect(
    redirectUri: string,
    state: string | undefined,
    error: string,
    description: string,
  ): string {
    return this.buildRedirect(redirectUri, {
      error,
      error_description: description,
      state,
      iss: this.env.PUBLIC_BASE_URL,
    });
  }

  private buildRedirect(redirectUri: string, params: Record<string, string | undefined>): string {
    const url = new URL(redirectUri);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) url.searchParams.set(key, value);
    }
    return url.href;
  }
}
