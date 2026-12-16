import type { PrismaClient } from '../generated/prisma/client.js';
import type { ChangeChanged } from '../coordinator/change-event-bus.js';
import { HOLDING_STATES } from '../coordinator/session-claims.js';
import { releaseChangeSession } from '../coordinator/release.js';

export interface ReleasedSession {
  id: string;
  changeName: string;
}

export interface GrantRevocationHooks {
  onChange?: (event: ChangeChanged) => void;
  onError?: (message: string, error: unknown) => void;
}

export interface GrantRevocationResult {
  grantId: string;
  revokedAt: Date;
  releasedSessions: ReleasedSession[];
  alreadyRevoked: boolean;
}

function reportError(hooks: GrantRevocationHooks, message: string, error: unknown): void {
  if (hooks.onError) {
    hooks.onError(message, error);
    return;
  }
  console.error(message, error instanceof Error ? error.stack : String(error));
}

async function clearWaitTickets(
  db: PrismaClient,
  grantId: string,
  hooks: GrantRevocationHooks,
): Promise<void> {
  try {
    await db.agentInstance.updateMany({
      where: { grantId },
      data: { waitTicketHash: null, waitTicketExpiresAt: null },
    });
  } catch (error) {
    reportError(hooks, `Failed to clear wait tickets for grant ${grantId}`, error);
  }
}

/**
 * Releases every lease still held by a window of the grant. The exact holder read from the database
 * is passed as the actor, so a different window that acquired the change in the meantime is skipped.
 */
export async function releaseGrantLeases(
  db: PrismaClient,
  grantId: string,
  hooks: GrantRevocationHooks = {},
): Promise<ReleasedSession[]> {
  const released = new Map<string, ReleasedSession>();
  for (let pass = 0; pass < 20; pass++) {
    let sessions: { id: string; changeName: string; holderId: string | null }[];
    try {
      sessions = await db.changeSession.findMany({
        where: { state: { in: HOLDING_STATES }, holder: { grantId } },
        select: { id: true, changeName: true, holderId: true },
        orderBy: { id: 'asc' },
      });
    } catch (error) {
      reportError(hooks, `Failed to list leases for revoked grant ${grantId}`, error);
      break;
    }
    if (sessions.length === 0) break;

    let hardError = false;
    for (const session of sessions) {
      if (session.holderId === null) continue;
      try {
        const outcome = await releaseChangeSession(
          db,
          session.id,
          session.holderId,
          'Grant revoked',
          hooks.onChange,
          null,
        );
        if (outcome.ok) {
          released.set(outcome.session.id, {
            id: outcome.session.id,
            changeName: outcome.session.changeName,
          });
        }
      } catch (error) {
        hardError = true;
        reportError(
          hooks,
          `Failed to release session ${session.id} for revoked grant ${grantId}`,
          error,
        );
      }
    }
    if (hardError) break;
  }
  return [...released.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Clears wait tickets and releases leftover leases after the grant's revocation has committed. */
export async function finishGrantRevocation(
  db: PrismaClient,
  grantId: string,
  hooks: GrantRevocationHooks = {},
): Promise<ReleasedSession[]> {
  await clearWaitTickets(db, grantId, hooks);
  return releaseGrantLeases(db, grantId, hooks);
}

export async function revokeGrantWithEffects(
  db: PrismaClient,
  grantId: string,
  hooks: GrantRevocationHooks = {},
): Promise<GrantRevocationResult | null> {
  const existing = await db.oAuthGrant.findUnique({
    where: { id: grantId },
    select: { id: true, revokedAt: true },
  });
  if (!existing) return null;

  let revokedAt = existing.revokedAt;
  if (revokedAt === null) {
    const now = new Date();
    revokedAt = await db.$transaction(async (tx) => {
      await tx.oAuthGrant.updateMany({
        where: { id: grantId, revokedAt: null },
        data: { revokedAt: now },
      });
      const fresh = await tx.oAuthGrant.findUniqueOrThrow({
        where: { id: grantId },
        select: { revokedAt: true },
      });
      return fresh.revokedAt ?? now;
    });
  }

  const releasedSessions = await finishGrantRevocation(db, grantId, hooks);
  return {
    grantId,
    revokedAt,
    releasedSessions,
    alreadyRevoked: existing.revokedAt !== null,
  };
}
