import { createHash, randomBytes } from 'node:crypto';
import type { AgentRole, PrismaClient } from '../generated/prisma/client.js';
import type { Prisma } from '../generated/prisma/client.js';
import {
  finishGrantRevocation,
  type GrantRevocationHooks,
} from './grant-revocation.js';

export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const REFRESH_REUSE_WINDOW_MS = 30 * 1000;
export const MAX_REFRESH_REUSE_CHILDREN = 8;

export type RefreshTokenWriter = Pick<Prisma.TransactionClient, 'refreshToken'>;

export interface RefreshGrant {
  id: string;
  clientId: string;
  role: AgentRole;
  resource: string;
  user: { username: string };
}

export type RedeemRefreshTokenResult =
  | { ok: true; grant: RefreshGrant; refreshToken: string; expiresAt: Date }
  | { ok: false; description: string };

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export async function createRefreshToken(
  db: RefreshTokenWriter,
  grantId: string,
  now = new Date(),
): Promise<{ refreshToken: string; expiresAt: Date }> {
  const refreshToken = randomBytes(32).toString('base64url');
  const expiresAt = new Date(now.getTime() + REFRESH_TOKEN_TTL_MS);
  await db.refreshToken.create({
    data: { grantId, hash: sha256(refreshToken), expiresAt },
  });
  return { refreshToken, expiresAt };
}

type TransactionOutcome =
  | { kind: 'ok'; grant: RefreshGrant; refreshToken: string; expiresAt: Date }
  | { kind: 'rejected'; description: string }
  | { kind: 'reused'; grantId: string };

function rejected(description: string): { kind: 'rejected'; description: string } {
  return { kind: 'rejected', description };
}

/**
 * Rotates a refresh token per spec 04 section 4 and OAuth 2.1 public-client binding (client_id
 * required). The rotation update is the first statement of the transaction, so concurrent refreshes
 * serialize on the SQLite write lock instead of failing with SQLITE_BUSY. A token reused more than
 * 30 seconds after its rotation revokes the whole grant; within 30 seconds at most
 * MAX_REFRESH_REUSE_CHILDREN child tokens may be minted.
 */
export async function redeemRefreshToken(
  prisma: PrismaClient,
  token: string,
  clientId: string | undefined,
  now = new Date(),
  hooks: GrantRevocationHooks = {},
): Promise<RedeemRefreshTokenResult> {
  if (!clientId) {
    return { ok: false, description: 'client_id is required' };
  }
  const existing = await prisma.refreshToken.findUnique({
    where: { hash: sha256(token) },
    include: { grant: { include: { user: true } } },
  });
  if (!existing) return { ok: false, description: 'Invalid refresh token' };
  if (existing.grant.revokedAt !== null) return { ok: false, description: 'Grant was revoked' };
  if (clientId !== existing.grant.clientId) {
    return { ok: false, description: 'Invalid client' };
  }
  const nowMs = now.getTime();
  if (existing.rotatedAt === null && existing.expiresAt.getTime() <= nowMs) {
    return { ok: false, description: 'Expired refresh token' };
  }

  const outcome = await prisma.$transaction<TransactionOutcome>(async (tx) => {
    const { count } = await tx.refreshToken.updateMany({
      where: { id: existing.id, rotatedAt: null },
      data: { rotatedAt: now },
    });
    if (count === 1) {
      const freshGrant = await tx.oAuthGrant.findUnique({
        where: { id: existing.grantId },
        include: { user: true },
      });
      if (!freshGrant || freshGrant.revokedAt !== null) {
        return rejected('Grant was revoked');
      }
      if (freshGrant.clientId !== clientId) {
        return rejected('Invalid client');
      }
      const child = await createRefreshToken(tx, freshGrant.id, now);
      const grant: RefreshGrant = {
        id: freshGrant.id,
        clientId: freshGrant.clientId,
        role: freshGrant.role,
        resource: freshGrant.resource,
        user: { username: freshGrant.user.username },
      };
      return { kind: 'ok', grant, ...child };
    }

    const current = await tx.refreshToken.findUnique({
      where: { id: existing.id },
      include: { grant: { include: { user: true } } },
    });
    if (!current) return rejected('Invalid refresh token');
    if (current.grant.revokedAt !== null) return rejected('Grant was revoked');
    if (current.grant.clientId !== clientId) return rejected('Invalid client');
    if (current.rotatedAt === null) return rejected('Invalid refresh token');
    if (nowMs - current.rotatedAt.getTime() > REFRESH_REUSE_WINDOW_MS) {
      await tx.oAuthGrant.updateMany({
        where: { id: current.grantId, revokedAt: null },
        data: { revokedAt: now },
      });
      return { kind: 'reused', grantId: current.grantId };
    }
    if (current.expiresAt.getTime() <= nowMs) return rejected('Expired refresh token');

    const siblingsInWindow = await tx.refreshToken.count({
      where: {
        grantId: current.grantId,
        id: { not: current.id },
        createdAt: { gte: current.rotatedAt },
      },
    });
    if (siblingsInWindow >= MAX_REFRESH_REUSE_CHILDREN) {
      return rejected('Refresh token reuse limit exceeded');
    }

    const child = await createRefreshToken(tx, current.grantId, now);
    const grant: RefreshGrant = {
      id: current.grant.id,
      clientId: current.grant.clientId,
      role: current.grant.role,
      resource: current.grant.resource,
      user: { username: current.grant.user.username },
    };
    return { kind: 'ok', grant, ...child };
  });

  if (outcome.kind === 'ok') {
    return {
      ok: true,
      grant: outcome.grant,
      refreshToken: outcome.refreshToken,
      expiresAt: outcome.expiresAt,
    };
  }
  if (outcome.kind === 'reused') {
    await finishGrantRevocation(prisma, outcome.grantId, hooks);
    return { ok: false, description: 'Refresh token was already used' };
  }
  return { ok: false, description: outcome.description };
}
