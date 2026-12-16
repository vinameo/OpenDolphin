import { Inject, Injectable } from '@nestjs/common';
import { jwtVerify } from 'jose';
import type { McpTokenVerifier } from '@nestjs/mcp';
import type { AuthInfo } from '@modelcontextprotocol/server';
import { ENV, type Env } from '../config/env.js';
import { PrismaService } from '../prisma/prisma.service.js';

@Injectable()
export class DolphinTokenVerifier implements McpTokenVerifier {
  private readonly secret: Uint8Array;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(ENV) private readonly env: Env,
  ) {
    this.secret = new TextEncoder().encode(env.JWT_SECRET);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo | null> {
    let payload: Record<string, unknown>;
    try {
      const verified = await jwtVerify(token, this.secret, {
        algorithms: ['HS256'],
        issuer: this.env.PUBLIC_BASE_URL,
      });
      payload = verified.payload;
    } catch {
      return null;
    }

    if (
      typeof payload.exp !== 'number' ||
      typeof payload.grant_id !== 'string' ||
      typeof payload.client_id !== 'string' ||
      typeof payload.scope !== 'string'
    ) {
      return null;
    }

    const grant = await this.prisma.oAuthGrant.findUnique({ where: { id: payload.grant_id } });
    if (!grant || grant.revokedAt !== null) return null;

    const aud = typeof payload.aud === 'string' || Array.isArray(payload.aud) ? payload.aud : undefined;
    const audience = Array.isArray(aud) ? aud[0] : aud;
    const resource = typeof audience === 'string' && URL.canParse(audience) ? new URL(audience) : undefined;

    return {
      token,
      clientId: payload.client_id,
      scopes: payload.scope.split(/\s+/).filter(Boolean),
      expiresAt: payload.exp,
      resource,
      extra: { grantId: grant.id, userId: grant.userId, role: grant.role },
    };
  }
}
