import type { PrismaClient } from '../generated/prisma/client.js';
import type { ChangeSession, ChangeState } from '../generated/prisma/client.js';
import type { ChangeChanged } from './change-event-bus.js';
import { fallbackReleaseState, isHoldingState } from './session-claims.js';

export type ReleaseOutcome =
  | { ok: true; session: ChangeSession }
  | { ok: false; code: 'LEASE_LOST' | 'INVALID_TRANSITION'; currentState?: ChangeState };

export async function releaseChangeSession(
  db: PrismaClient,
  sessionId: string,
  actorAgentId: string | null,
  reason?: string,
  onChange?: (event: ChangeChanged) => void,
  eventAgentId: string | null = actorAgentId,
): Promise<ReleaseOutcome> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const now = new Date();
    const session = await db.changeSession.findUnique({ where: { id: sessionId } });
    if (!session) {
      return { ok: false, code: 'LEASE_LOST' };
    }
    if (actorAgentId !== null && session.holderId !== actorAgentId) {
      return { ok: false, code: 'LEASE_LOST' };
    }
    if (!isHoldingState(session.state)) {
      return { ok: false, code: 'INVALID_TRANSITION', currentState: session.state };
    }

    const lastAcquire = await db.sessionEvent.findFirst({
      where: { sessionId, event: 'ACQUIRED', fromState: { not: null } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    const targetState = lastAcquire?.fromState ?? fallbackReleaseState(session.state);
    if (targetState === null) {
      return { ok: false, code: 'INVALID_TRANSITION', currentState: session.state };
    }

    const applied = await db.$transaction(async (tx) => {
      const { count } = await tx.changeSession.updateMany({
        where: { id: session.id, version: session.version },
        data: {
          state: targetState,
          holderId: null,
          leaseExpiresAt: null,
          progressNote: null,
          progressUpdatedAt: null,
          readyAt: now,
          version: { increment: 1 },
        },
      });
      if (count !== 1) return false;
      await tx.sessionEvent.create({
        data: {
          sessionId: session.id,
          event: 'LEASE_RELEASED',
          fromState: session.state,
          toState: targetState,
          round: session.round,
          commitSha: session.expectedSha,
          reportFile: session.reportFile,
          summary: reason ?? null,
          agentId: eventAgentId,
        },
      });
      return true;
    });
    if (applied) {
      onChange?.({
        projectId: session.projectId,
        changeName: session.changeName,
        state: targetState,
        version: session.version + 1,
      });
      return {
        ok: true,
        session: {
          ...session,
          state: targetState,
          holderId: null,
          leaseExpiresAt: null,
          progressNote: null,
          progressUpdatedAt: null,
          readyAt: now,
          version: session.version + 1,
        },
      };
    }
  }
  throw new Error(`Could not release session ${sessionId} after 20 attempts`);
}

