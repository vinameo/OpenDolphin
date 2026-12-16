import type {
  AgentInstance,
  AgentRole,
  ChangeSession,
  ChangeState,
  PrismaClient,
} from '../generated/prisma/client.js';
import { fallbackReleaseState, isHoldingState } from './session-claims.js';
import {
  isOwnerNotifyState,
  type CoordinatorHooks,
} from '../notifications/types.js';

export type ControlAction = 'BLOCK' | 'RESUME' | 'DROP';

export type ControlOutcome =
  | { ok: true; state: ChangeState }
  | {
      ok: false;
      code: 'INVALID_TRANSITION' | 'INVALID_ARGUMENT';
      currentState?: ChangeState;
      message?: string;
    };

function isUnfinished(state: ChangeState): boolean {
  return state !== 'DONE' && state !== 'DROPPED';
}

/** The state before the current acquire, same rule as RELEASE. */
async function resumeStateFor(
  db: PrismaClient,
  session: ChangeSession,
): Promise<ChangeState> {
  if (!isHoldingState(session.state)) return session.state;

  const lastAcquire = await db.sessionEvent.findFirst({
    where: { sessionId: session.id, event: 'ACQUIRED', fromState: { not: null } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
  const fromAcquire = lastAcquire?.fromState ?? null;
  if (fromAcquire !== null && fromAcquire !== 'BLOCKED') return fromAcquire;

  const fallback = fallbackReleaseState(session.state);
  if (fallback !== null) return fallback;
  return 'CHANGES_REQUESTED';
}

export async function controlChange(
  db: PrismaClient,
  agent: AgentInstance,
  role: AgentRole,
  changeName: string,
  action: ControlAction,
  reason: string,
  hooks: CoordinatorHooks = {},
): Promise<ControlOutcome> {
  if (agent.projectId === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'Agent has no project' };
  }
  const projectId = agent.projectId;

  for (let attempt = 0; attempt < 20; attempt++) {
    const now = new Date();
    const session = await db.changeSession.findUnique({
      where: { projectId_changeName: { projectId, changeName } },
    });
    if (!session) {
      return {
        ok: false,
        code: 'INVALID_ARGUMENT',
        message: `Change ${changeName} does not exist`,
      };
    }

    if ((action === 'RESUME' || action === 'DROP') && role !== 'REVIEWER') {
      return {
        ok: false,
        code: 'INVALID_TRANSITION',
        currentState: session.state,
        message: `Action ${action} requires Reviewer role`,
      };
    }

    if (action === 'BLOCK') {
      if (session.state === 'BLOCKED') {
        return { ok: true, state: session.state };
      }
      if (!isUnfinished(session.state)) {
        return {
          ok: false,
          code: 'INVALID_TRANSITION',
          currentState: session.state,
        };
      }

      const resumeState = await resumeStateFor(db, session);
      const applied = await db.$transaction(async (tx) => {
        const { count } = await tx.changeSession.updateMany({
          where: { id: session.id, version: session.version },
          data: {
            state: 'BLOCKED',
            resumeState,
            blockReason: reason,
            progressNote: null,
            progressUpdatedAt: null,
            holderId: null,
            leaseExpiresAt: null,
            readyAt: now,
            version: { increment: 1 },
          },
        });
        if (count !== 1) return false;
        await tx.sessionEvent.create({
          data: {
            sessionId: session.id,
            event: 'BLOCKED',
            fromState: session.state,
            toState: 'BLOCKED',
            round: session.round,
            commitSha: session.expectedSha,
            reportFile: session.reportFile,
            summary: reason,
            agentId: agent.id,
          },
        });
        return true;
      });
      if (applied) {
        hooks.onChange?.({
          projectId,
          changeName,
          state: 'BLOCKED',
          version: session.version + 1,
        });
        hooks.onOwnerNotify?.({
          projectId,
          changeName,
          round: session.round,
          state: 'BLOCKED',
          reason,
        });
        return { ok: true, state: 'BLOCKED' };
      }
      continue;
    }

    if (action === 'RESUME') {
      if (session.state !== 'BLOCKED') {
        return {
          ok: false,
          code: 'INVALID_TRANSITION',
          currentState: session.state,
        };
      }
      const target = session.resumeState;
      if (
        target === null ||
        target === 'BLOCKED' ||
        target === 'DONE' ||
        target === 'DROPPED'
      ) {
        return {
          ok: false,
          code: 'INVALID_TRANSITION',
          currentState: session.state,
        };
      }

      const applied = await db.$transaction(async (tx) => {
        const { count } = await tx.changeSession.updateMany({
          where: { id: session.id, version: session.version },
          data: {
            state: target,
            consecutiveRejects: 0,
            blockReason: null,
            resumeState: null,
            progressNote: null,
            progressUpdatedAt: null,
            holderId: null,
            leaseExpiresAt: null,
            readyAt: now,
            version: { increment: 1 },
          },
        });
        if (count !== 1) return false;
        await tx.sessionEvent.create({
          data: {
            sessionId: session.id,
            event: 'RESUMED',
            fromState: session.state,
            toState: target,
            round: session.round,
            commitSha: session.expectedSha,
            reportFile: session.reportFile,
            summary: reason,
            agentId: agent.id,
          },
        });
        return true;
      });
      if (applied) {
        hooks.onChange?.({
          projectId,
          changeName,
          state: target,
          version: session.version + 1,
        });
        if (isOwnerNotifyState(target)) {
          hooks.onOwnerNotify?.({
            projectId,
            changeName,
            round: session.round,
            state: target,
          });
        }
        return { ok: true, state: target };
      }
      continue;
    }

    // DROP
    if (!isUnfinished(session.state)) {
      return {
        ok: false,
        code: 'INVALID_TRANSITION',
        currentState: session.state,
      };
    }
    const applied = await db.$transaction(async (tx) => {
      const { count } = await tx.changeSession.updateMany({
        where: { id: session.id, version: session.version },
        data: {
          state: 'DROPPED',
          resumeState: null,
          progressNote: null,
          progressUpdatedAt: null,
          holderId: null,
          leaseExpiresAt: null,
          readyAt: now,
          version: { increment: 1 },
        },
      });
      if (count !== 1) return false;
      await tx.sessionEvent.create({
        data: {
          sessionId: session.id,
          event: 'DROPPED',
          fromState: session.state,
          toState: 'DROPPED',
          round: session.round,
          commitSha: session.expectedSha,
          reportFile: session.reportFile,
          summary: reason,
          agentId: agent.id,
        },
      });
      return true;
    });
    if (applied) {
      hooks.onChange?.({
        projectId,
        changeName,
        state: 'DROPPED',
        version: session.version + 1,
      });
      return { ok: true, state: 'DROPPED' };
    }
  }

  throw new Error(`Could not ${action} ${changeName} after 20 attempts`);
}
