import { createHash, randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { SignJWT } from 'jose';
import { ENV, type Env } from '../config/env.js';
import type { AgentRole, OAuthGrant } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

export const ACCESS_TOKEN_TTL_SECONDS = 24 * 60 * 60;
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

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

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

@Injectable()
export class TokenService {
  private readonly secret: Uint8Array;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(ENV) private readonly env: Env,
  ) {
    this.secret = new TextEncoder().encode(env.JWT_SECRET);
  }

  async issueTokens(grant: OAuthGrant, username: string): Promise<TokenResponse> {
    const scope = roleScope(grant.role);
    const nowSeconds = Math.floor(Date.now() / 1000);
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

    const refreshToken = randomBytes(32).toString('base64url');
    await this.prisma.refreshToken.create({
      data: {
        grantId: grant.id,
        hash: sha256(refreshToken),
        expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
      },
    });

    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: refreshToken,
      scope,
    };
  }
}
