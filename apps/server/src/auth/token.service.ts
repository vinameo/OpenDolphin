import { Inject, Injectable } from '@nestjs/common';
import { jwtVerify, SignJWT } from 'jose';
import { ENV, type Env } from '../config/env.js';
import type { AgentRole, OAuthGrant } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { createRefreshToken, type RefreshTokenWriter } from './refresh-token.js';

export const ACCESS_TOKEN_TTL_SECONDS = 24 * 60 * 60;

export interface TokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

export function roleScope(role: AgentRole): string {
  return `dolphin:${role === 'WORKER' ? 'worker' : 'reviewer'}`;
}

export type TokenGrant = Pick<OAuthGrant, 'id' | 'clientId' | 'role' | 'resource'>;

@Injectable()
export class TokenService {
  private readonly secret: Uint8Array;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(ENV) private readonly env: Env,
  ) {
    this.secret = new TextEncoder().encode(env.JWT_SECRET);
  }

  async issueTokens(
    grant: TokenGrant,
    username: string,
    db: RefreshTokenWriter = this.prisma,
    now = new Date(),
  ): Promise<TokenResponse> {
    const { refreshToken } = await createRefreshToken(db, grant.id, now);
    return this.tokenResponse(grant, username, refreshToken, now);
  }

  async tokenResponse(
    grant: TokenGrant,
    username: string,
    refreshToken: string,
    now = new Date(),
  ): Promise<TokenResponse> {
    const scope = roleScope(grant.role);
    const nowSeconds = Math.floor(now.getTime() / 1000);
    const accessToken = await new SignJWT({
      client_id: grant.clientId,
      grant_id: grant.id,
      scope,
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer(this.env.PUBLIC_BASE_URL)
      .setAudience(grant.resource)
      .setSubject(username)
      .setIssuedAt(nowSeconds)
      .setExpirationTime(nowSeconds + ACCESS_TOKEN_TTL_SECONDS)
      .sign(this.secret);

    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: refreshToken,
      scope,
    };
  }

  async grantIdFromAccessToken(token: string): Promise<string | null> {
    try {
      const { payload } = await jwtVerify(token, this.secret, {
        algorithms: ['HS256'],
        issuer: this.env.PUBLIC_BASE_URL,
      });
      return typeof payload.grant_id === 'string' ? payload.grant_id : null;
    } catch {
      return null;
    }
  }
}
