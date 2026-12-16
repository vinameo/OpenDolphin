import { Prisma, type PrismaClient } from '../generated/prisma/client.js';
import type {
  AgentInstance,
  AgentRole,
  ChangeSession,
  ChangeState,
} from '../generated/prisma/client.js';
import type { GitEvent } from './git-state.js';
import { stateFromGitEvent } from './git-state.js';
import { isHoldingState } from './session-claims.js';
import {
  isOwnerNotifyState,
  type CoordinatorHooks,
} from '../notifications/types.js';

export type NextTurn = 'WORKER' | 'REVIEWER' | 'OWNER' | 'NONE';

const NEXT_TURN: Record<ChangeState, NextTurn> = {
  READY_TO_BUILD: 'WORKER',
  BUILDING: 'WORKER',
  READY_FOR_REVIEW: 'REVIEWER',
  REVIEWING: 'REVIEWER',
  CHANGES_REQUESTED: 'WORKER',
  OWNER_FEEDBACK: 'WORKER',
  FIXING: 'WORKER',
  APPROVED: 'OWNER',
  IN_UAT: 'OWNER',
  RELEASE_PR: 'OWNER',
  BLOCKED: 'OWNER',
  DONE: 'NONE',
  DROPPED: 'NONE',
};

export function nextTurnFor(state: ChangeState): NextTurn {
  return NEXT_TURN[state];
}

const REVIEWER_EVENTS = new Set<GitEvent>([
  'CHANGES_REQUESTED',
  'APPROVED',
  'MERGED_FOR_UAT',
  'OWNER_FEEDBACK',
  'RELEASE_PR',
  'DONE',
]);

const RESUBMITTABLE_STATES: ChangeState[] = [
  'READY_FOR_REVIEW',
  'CHANGES_REQUESTED',
  'OWNER_FEEDBACK',
];

/** Target of a normal hand-off transition, or null when (state, event, role) is outside the table. */
export function handoffTarget(
  state: ChangeState,
  event: GitEvent,
  role: AgentRole,
): ChangeState | null {
  if (role === 'WORKER') {
    if (event !== 'READY_FOR_REVIEW') return null;
    return state === 'BUILDING' || state === 'FIXING' ? 'READY_FOR_REVIEW' : null;
  }
  if (!REVIEWER_EVENTS.has(event)) return null;
  switch (event) {
    case 'CHANGES_REQUESTED':
      return state === 'REVIEWING' ? 'CHANGES_REQUESTED' : null;
    case 'APPROVED':
      return state === 'REVIEWING' ? 'APPROVED' : null;
    case 'MERGED_FOR_UAT':
      return state === 'APPROVED' ? 'IN_UAT' : null;
    case 'OWNER_FEEDBACK':
      return state === 'APPROVED' || state === 'IN_UAT' || state === 'RELEASE_PR'
        ? 'OWNER_FEEDBACK'
        : null;
    case 'RELEASE_PR':
      return state === 'IN_UAT' ? 'RELEASE_PR' : null;
    case 'DONE':
      return state === 'RELEASE_PR' ? 'DONE' : null;
    default:
      return null;
  }
}

/** Same event and round, while the other side has not acquired yet: only expectedSha changes. */
function isResubmission(state: ChangeState, event: GitEvent, role: AgentRole): boolean {
  if (role === 'WORKER' && event !== 'READY_FOR_REVIEW') return false;
  if (role === 'REVIEWER' && !REVIEWER_EVENTS.has(event)) return false;
  if (!RESUBMITTABLE_STATES.includes(state)) return false;
  return stateFromGitEvent(event) === state;
}

export interface HandoffInput {
  changeName: string;
  branch: string;
  commitSha: string;
  event: GitEvent;
  round: number;
  reportFile: string;
  summary: string;
}

export type HandoffOutcome =
  | { ok: true; state: ChangeState; round: number; nextTurn: NextTurn }
  | {
      ok: false;
      code: 'INVALID_TRANSITION' | 'LEASE_LOST' | 'STALE_ROUND' | 'INVALID_ARGUMENT';
      currentState?: ChangeState;
      message?: string;
    };

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

function reportFileValue(reportFile: string): string | null {
  return reportFile === '' ? null : reportFile;
}

function currentResult(session: ChangeSession): HandoffOutcome {
  return {
    ok: true,
    state: session.state,
    round: session.round,
    nextTurn: nextTurnFor(session.state),
  };
}

async function rejectRoundAlreadyCounted(
  db: PrismaClient,
  sessionId: string,
  round: number,
): Promise<boolean> {
  const last = await db.sessionEvent.findFirst({
    where: {
      sessionId,
      event: { in: ['CHANGES_REQUESTED', 'APPROVED', 'OWNER_FEEDBACK', 'RESUMED'] },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
  return last?.event === 'CHANGES_REQUESTED' && last.round === round;
}

export async function handoffChange(
  db: PrismaClient,
  agent: AgentInstance,
  role: AgentRole,
  input: HandoffInput,
  stopRuleRounds = 3,
  hooks: CoordinatorHooks = {},
): Promise<HandoffOutcome> {
  if (agent.projectId === null) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'Agent has no project' };
  }
  const projectId = agent.projectId;

  for (let attempt = 0; attempt < 20; attempt++) {
    const now = new Date();
    const session = await db.changeSession.findUnique({
      where: { projectId_changeName: { projectId, changeName: input.changeName } },
    });
    if (!session) {
      return {
        ok: false,
        code: 'INVALID_ARGUMENT',
        message: `Change ${input.changeName} does not exist`,
      };
    }

    const dedupeKey = `${session.id}:${input.event}:${input.round}:${input.commitSha}`;
    const duplicate = await db.sessionEvent.findUnique({
      where: { dedupeKey },
      select: { id: true },
    });
    if (duplicate) {
      const current = await db.changeSession.findUniqueOrThrow({ where: { id: session.id } });
      return currentResult(current);
    }

    const target = handoffTarget(session.state, input.event, role);
    const resubmit = target === null && isResubmission(session.state, input.event, role);
    if (target === null && !resubmit) {
      return { ok: false, code: 'INVALID_TRANSITION', currentState: session.state };
    }
    if (isHoldingState(session.state) && session.holderId !== agent.id) {
      return { ok: false, code: 'LEASE_LOST' };
    }
    if (input.round < session.round) {
      return { ok: false, code: 'STALE_ROUND' };
    }
    if (resubmit && input.round !== session.round) {
      return { ok: false, code: 'INVALID_TRANSITION', currentState: session.state };
    }

    let nextState = target ?? session.state;
    let consecutiveRejects = session.consecutiveRejects;
    const resetRejects = input.event === 'APPROVED' || input.event === 'OWNER_FEEDBACK';
    if (resetRejects) consecutiveRejects = 0;
    let stopRuleBlocked = false;
    if (target !== null && input.event === 'CHANGES_REQUESTED') {
      if (!(await rejectRoundAlreadyCounted(db, session.id, input.round))) {
        consecutiveRejects = session.consecutiveRejects + 1;
      }
      if (consecutiveRejects >= stopRuleRounds) {
        nextState = 'BLOCKED';
        stopRuleBlocked = true;
      }
    }

    const stateChanged = nextState !== session.state;
    const data: Prisma.ChangeSessionUncheckedUpdateManyInput =
      target === null
        ? {
            expectedSha: input.commitSha,
            version: { increment: 1 },
            ...(resetRejects ? { consecutiveRejects: 0 } : {}),
          }
        : {
            state: nextState,
            round: input.round,
            expectedSha: input.commitSha,
            reportFile: reportFileValue(input.reportFile),
            summary: input.summary,
            consecutiveRejects,
            progressNote: null,
            progressUpdatedAt: null,
            holderId: null,
            leaseExpiresAt: null,
            version: { increment: 1 },
            ...(stopRuleBlocked ? { resumeState: 'CHANGES_REQUESTED' as ChangeState } : {}),
            ...(stateChanged ? { readyAt: now } : {}),
          };

    let applied = false;
    try {
      applied = await db.$transaction(async (tx) => {
        const { count } = await tx.changeSession.updateMany({
          where: { id: session.id, version: session.version },
          data,
        });
        if (count !== 1) return false;
        await tx.sessionEvent.create({
          data: {
            sessionId: session.id,
            event: input.event,
            fromState: session.state,
            toState: nextState,
            round: input.round,
            commitSha: input.commitSha,
            reportFile: reportFileValue(input.reportFile),
            summary: input.summary,
            agentId: agent.id,
            dedupeKey,
          },
        });
        return true;
      });
    } catch (error) {
      if (isUniqueViolation(error)) continue;
      throw error;
    }
    if (!applied) continue;

    hooks.onChange?.({
      projectId,
      changeName: input.changeName,
      state: nextState,
      version: session.version + 1,
    });

    if (stateChanged && isOwnerNotifyState(nextState)) {
      hooks.onOwnerNotify?.({
        projectId,
        changeName: input.changeName,
        round: input.round,
        state: nextState,
        reason: nextState === 'BLOCKED' ? input.summary : null,
      });
    }

    return {
      ok: true,
      state: nextState,
      round: input.round,
      nextTurn: nextTurnFor(nextState),
    };
  }

  throw new Error(`Could not hand off ${input.changeName} after 20 attempts`);
}
