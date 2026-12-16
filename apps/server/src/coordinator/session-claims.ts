import { Prisma, type PrismaClient } from '../generated/prisma/client.js';
import type {
  AgentInstance,
  AgentRole,
  ChangeSession,
  ChangeState,
} from '../generated/prisma/client.js';
import type { ChangeChanged } from './change-event-bus.js';

export interface ChangeHooks {
  onChange?: (event: ChangeChanged) => void;
}

export const HOLDING_STATES: ChangeState[] = ['BUILDING', 'FIXING', 'REVIEWING'];

export function isHoldingState(state: ChangeState): boolean {
  return HOLDING_STATES.includes(state);
}

/** A holding state with no holder counts as an expired lease, same as a past leaseExpiresAt. */
export function leaseExpired(session: ChangeSession, now: Date): boolean {
  return (
    session.holderId === null ||
    session.leaseExpiresAt === null ||
    session.leaseExpiresAt.getTime() <= now.getTime()
  );
}

export function fallbackReleaseState(state: ChangeState): ChangeState | null {
  if (state === 'BUILDING') return 'READY_TO_BUILD';
  if (state === 'FIXING') return 'CHANGES_REQUESTED';
  if (state === 'REVIEWING') return 'READY_FOR_REVIEW';
  return null;
}

export type AcquireOutcome =
  | { claimed: true; session: ChangeSession; leaseExpiresAt: Date }
  | { claimed: false; session: ChangeSession | null };

class DuplicateLeaseError extends Error {}

function leaseFrom(now: Date, leaseMs: number): Date {
  return new Date(now.getTime() + leaseMs);
}

async function holdsAnotherActiveSession(
  db: Pick<PrismaClient, 'changeSession'>,
  agentId: string,
  excludeSessionId: string | undefined,
  now: Date,
): Promise<boolean> {
  const count = await db.changeSession.count({
    where: {
      holderId: agentId,
      state: { in: HOLDING_STATES },
      leaseExpiresAt: { gt: now },
      ...(excludeSessionId ? { id: { not: excludeSessionId } } : {}),
    },
  });
  return count > 0;
}

export async function acquireChange(
  db: PrismaClient,
  agent: AgentInstance,
  role: AgentRole,
  changeName: string | undefined,
  leaseMs: number,
  hooks: ChangeHooks = {},
): Promise<AcquireOutcome> {
  if (role === 'WORKER') {
    if (changeName === undefined) {
      throw new Error('Worker acquire requires changeName');
    }
    return acquireWorker(db, agent, changeName, leaseMs, hooks);
  }
  return acquireReviewer(db, agent, changeName, leaseMs, hooks);
}

async function acquireWorker(
  db: PrismaClient,
  agent: AgentInstance,
  changeName: string,
  leaseMs: number,
  hooks: ChangeHooks,
): Promise<AcquireOutcome> {
  if (agent.projectId === null) return { claimed: false, session: null };
  const projectId = agent.projectId;

  for (let attempt = 0; attempt < 20; attempt++) {
    const now = new Date();
    const session = await db.changeSession.findUnique({
      where: { projectId_changeName: { projectId, changeName } },
    });
    if (!session) return { claimed: false, session: null };

    // Spec 01 section 3: one agent window (one checkout) may hold at most one change at a time.
    if (await holdsAnotherActiveSession(db, agent.id, session.id, now)) {
      return { claimed: false, session };
    }

    let targetState: ChangeState;
    let stateChanged = false;
    if (session.state === 'READY_TO_BUILD') {
      targetState = 'BUILDING';
      stateChanged = true;
    } else if (session.state === 'CHANGES_REQUESTED' || session.state === 'OWNER_FEEDBACK') {
      targetState = 'FIXING';
      stateChanged = true;
    } else if (session.state === 'BUILDING' || session.state === 'FIXING') {
      const heldByMe = session.holderId === agent.id;
      if (!heldByMe && !leaseExpired(session, now)) {
        return { claimed: false, session };
      }
      targetState = session.state;
    } else {
      return { claimed: false, session };
    }

    const leaseExpiresAt = leaseFrom(now, leaseMs);
    const clearProgress = stateChanged || session.holderId !== agent.id;
    const data: Prisma.ChangeSessionUncheckedUpdateManyInput = {
      state: targetState,
      holderId: agent.id,
      leaseExpiresAt,
      version: { increment: 1 },
      ...(stateChanged ? { readyAt: now } : {}),
      ...(clearProgress ? { progressNote: null, progressUpdatedAt: null } : {}),
    };
    let applied: 'ok' | 'conflict' | 'held_other' = 'conflict';
    try {
      applied = await db.$transaction(async (tx) => {
        // Optimistic lock write MUST be the first statement in the transaction on SQLite.
        const { count } = await tx.changeSession.updateMany({
          where: { id: session.id, version: session.version },
          data,
        });
        if (count !== 1) return 'conflict';
        const activeCount = await tx.changeSession.count({
          where: {
            holderId: agent.id,
            state: { in: HOLDING_STATES },
            leaseExpiresAt: { gt: now },
          },
        });
        if (activeCount > 1) throw new DuplicateLeaseError();
        if (stateChanged) {
          await tx.sessionEvent.create({
            data: {
              sessionId: session.id,
              event: 'ACQUIRED',
              fromState: session.state,
              toState: targetState,
              round: session.round,
              commitSha: session.expectedSha,
              reportFile: session.reportFile,
              agentId: agent.id,
            },
          });
        }
        return 'ok';
      });
    } catch (error) {
      if (error instanceof DuplicateLeaseError) applied = 'held_other';
      else throw error;
    }
    if (applied === 'held_other') {
      return { claimed: false, session };
    }
    if (applied === 'ok') {
      const version = session.version + 1;
      hooks.onChange?.({
        projectId,
        changeName: session.changeName,
        state: targetState,
        version,
      });
      return {
        claimed: true,
        session: {
          ...session,
          state: targetState,
          holderId: agent.id,
          leaseExpiresAt,
          readyAt: stateChanged ? now : session.readyAt,
          progressNote: clearProgress ? null : session.progressNote,
          progressUpdatedAt: clearProgress ? null : session.progressUpdatedAt,
          version,
        },
        leaseExpiresAt,
      };
    }
  }
  throw new Error(`Could not acquire ${changeName} after 20 attempts`);
}

async function acquireReviewer(
  db: PrismaClient,
  agent: AgentInstance,
  changeName: string | undefined,
  leaseMs: number,
  hooks: ChangeHooks,
): Promise<AcquireOutcome> {
  if (agent.projectId === null) return { claimed: false, session: null };
  const projectId = agent.projectId;
  const byName = changeName === undefined ? {} : { changeName };
  const orderBy: Prisma.ChangeSessionOrderByWithRelationInput[] = [
    { readyAt: 'asc' },
    { id: 'asc' },
  ];

  for (let attempt = 0; attempt < 20; attempt++) {
    const now = new Date();
    const mine = await db.changeSession.findFirst({
      where: { projectId, ...byName, state: 'REVIEWING', holderId: agent.id },
      orderBy,
    });
    let candidate = mine;
    let stateChanged = false;

    if (!candidate) {
      if (await holdsAnotherActiveSession(db, agent.id, undefined, now)) {
        const existing =
          changeName === undefined
            ? null
            : await db.changeSession.findUnique({
                where: { projectId_changeName: { projectId, changeName } },
              });
        return { claimed: false, session: existing };
      }

      candidate = await db.changeSession.findFirst({
        where: {
          projectId,
          ...byName,
          OR: [
            { state: 'READY_FOR_REVIEW' },
            {
              state: 'REVIEWING',
              OR: [
                { holderId: null },
                { leaseExpiresAt: null },
                { leaseExpiresAt: { lt: now } },
              ],
            },
          ],
        },
        orderBy,
      });
      if (!candidate) {
        const existing =
          changeName === undefined
            ? null
            : await db.changeSession.findUnique({
                where: { projectId_changeName: { projectId, changeName } },
              });
        return { claimed: false, session: existing };
      }
      stateChanged = candidate.state === 'READY_FOR_REVIEW';
    } else if (await holdsAnotherActiveSession(db, agent.id, candidate.id, now)) {
      return { claimed: false, session: candidate };
    }

    const targetState: ChangeState = 'REVIEWING';
    const leaseExpiresAt = leaseFrom(now, leaseMs);
    const clearProgress = stateChanged || candidate.holderId !== agent.id;
    let applied: 'ok' | 'conflict' | 'held_other' = 'conflict';
    try {
      applied = await db.$transaction(async (tx) => {
        // Optimistic lock write MUST be the first statement in the transaction on SQLite.
        const { count } = await tx.changeSession.updateMany({
          where: { id: candidate.id, version: candidate.version },
          data: {
            state: targetState,
            holderId: agent.id,
            leaseExpiresAt,
            version: { increment: 1 },
            ...(stateChanged ? { readyAt: now } : {}),
            ...(clearProgress ? { progressNote: null, progressUpdatedAt: null } : {}),
          },
        });
        if (count !== 1) return 'conflict';
        const activeCount = await tx.changeSession.count({
          where: {
            holderId: agent.id,
            state: { in: HOLDING_STATES },
            leaseExpiresAt: { gt: now },
          },
        });
        if (activeCount > 1) throw new DuplicateLeaseError();
        if (stateChanged) {
          await tx.sessionEvent.create({
            data: {
              sessionId: candidate.id,
              event: 'ACQUIRED',
              fromState: candidate.state,
              toState: targetState,
              round: candidate.round,
              commitSha: candidate.expectedSha,
              reportFile: candidate.reportFile,
              agentId: agent.id,
            },
          });
        }
        return 'ok';
      });
    } catch (error) {
      if (error instanceof DuplicateLeaseError) applied = 'held_other';
      else throw error;
    }
    if (applied === 'held_other') {
      return { claimed: false, session: changeName === undefined ? null : candidate };
    }
    if (applied === 'ok') {
      const version = candidate.version + 1;
      hooks.onChange?.({
        projectId,
        changeName: candidate.changeName,
        state: targetState,
        version,
      });
      return {
        claimed: true,
        session: {
          ...candidate,
          state: targetState,
          holderId: agent.id,
          leaseExpiresAt,
          readyAt: stateChanged ? now : candidate.readyAt,
          progressNote: clearProgress ? null : candidate.progressNote,
          progressUpdatedAt: clearProgress ? null : candidate.progressUpdatedAt,
          version,
        },
        leaseExpiresAt,
      };
    }
  }
  throw new Error(`Could not acquire ${changeName ?? 'a change'} after 20 attempts`);
}
