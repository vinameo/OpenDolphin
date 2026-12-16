import { Inject, Injectable } from '@nestjs/common';
import { ENV, type Env } from '../config/env.js';
import { Prisma, type PrismaClient } from '../generated/prisma/client.js';
import type {
  AgentInstance,
  AgentRole,
  ChangeSession,
  ChangeState,
} from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { NotificationService } from '../notifications/notification.service.js';
import { isOwnerNotifyState } from '../notifications/types.js';
import {
  controlChange,
  type ControlAction,
  type ControlOutcome,
} from './control.js';
import { ChangeEventBus, type ChangeChanged } from './change-event-bus.js';
import type { GitState } from './git-state.js';
import { stateFromGitEvent } from './git-state.js';
import {
  handoffChange,
  type HandoffInput,
  type HandoffOutcome,
  type NextTurn,
} from './handoff.js';
import {
  acquireChange,
  fallbackReleaseState,
  HOLDING_STATES,
  isHoldingState,
  leaseExpired,
  type AcquireOutcome,
} from './session-claims.js';
import {
  serializeEvent,
  serializeSession,
  type SessionWithHolder,
} from './session-view.js';

export interface DriftInfo {
  changeName: string;
  state: ChangeState;
  round: number;
  holderId: string | null;
  gitEvent: GitState['event'];
  gitState: ChangeState;
  gitRound: number;
  gitCommitSha: string;
}

export interface SyncResult {
  session: SessionWithHolder;
  drift?: DriftInfo;
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

function reportFileValue(reportFile: string): string | null {
  return reportFile === '' ? null : reportFile;
}

function metadataMatches(session: ChangeSession, git: GitState): boolean {
  return (
    session.branch === git.branch &&
    session.expectedSha === git.commitSha &&
    (session.reportFile ?? '') === git.reportFile
  );
}

/**
 * True when git still shows the event before the current in-progress state,
 * or the same state and round. Used to avoid false drift while a round is in progress.
 */
function eventMatches(session: ChangeSession, git: GitState): boolean {
  if (session.round !== git.round) return false;
  const target = stateFromGitEvent(git.event);
  if (session.state === target) return true;
  if (session.state === 'BUILDING' && git.event === 'SPEC_APPROVED') return true;
  if (session.state === 'REVIEWING' && git.event === 'READY_FOR_REVIEW') return true;
  if (
    session.state === 'FIXING' &&
    (git.event === 'CHANGES_REQUESTED' || git.event === 'OWNER_FEEDBACK')
  ) {
    return true;
  }
  return false;
}

export function isUnfinishedState(state: ChangeState): boolean {
  return state !== 'DONE' && state !== 'DROPPED';
}

export type { AcquireOutcome, HandoffOutcome, NextTurn };
export type HeartbeatOutcome =
  | { ok: true; leaseExpiresAt: Date }
  | { ok: false; code: 'LEASE_LOST' };

export type ReleaseOutcome =
  | { ok: true; session: ChangeSession }
  | { ok: false; code: 'LEASE_LOST' | 'INVALID_TRANSITION'; currentState?: ChangeState };

export async function releaseChangeSession(
  db: PrismaClient,
  sessionId: string,
  actorAgentId: string | null,
  reason?: string,
  onChange?: (event: ChangeChanged) => void,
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
          agentId: actorAgentId,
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
          readyAt: now,
          version: session.version + 1,
        },
      };
    }
  }
  throw new Error(`Could not release session ${sessionId} after 20 attempts`);
}

@Injectable()
export class SessionService {
  private readonly leaseMs: number;
  private readonly stopRuleRounds: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationService,
    private readonly changeBus: ChangeEventBus,
    @Inject(ENV) env: Env,
  ) {
    this.leaseMs = env.LEASE_MINUTES * 60 * 1000;
    this.stopRuleRounds = env.STOP_RULE_ROUNDS;
  }

  private coordinatorHooks() {
    return {
      onOwnerNotify: (event: Parameters<NotificationService['notifyOwner']>[0]) =>
        this.notifications.notifyOwner(event),
      onChange: (event: ChangeChanged) => this.changeBus.publish(event),
    };
  }

  private leaseFrom(now: Date): Date {
    return new Date(now.getTime() + this.leaseMs);
  }

  /** Renews every lease this agent still actively holds in its current project. Expired leases are not revived. */
  async renewLeasesForAgent(agentId: string, projectId?: string | null): Promise<void> {
    if (projectId === null) return;
    const now = new Date();
    const held = await this.prisma.changeSession.findMany({
      where: {
        holderId: agentId,
        ...(projectId !== undefined ? { projectId } : {}),
        state: { in: HOLDING_STATES },
        leaseExpiresAt: { gt: now },
      },
      select: { id: true },
    });
    for (const { id } of held) {
      for (let attempt = 0; attempt < 20; attempt++) {
        const currentNow = new Date();
        const current = await this.prisma.changeSession.findUnique({ where: { id } });
        if (!current) break;
        if (
          current.holderId !== agentId ||
          (projectId !== undefined && current.projectId !== projectId) ||
          !isHoldingState(current.state) ||
          leaseExpired(current, currentNow)
        ) {
          break;
        }
        const { count } = await this.prisma.changeSession.updateMany({
          where: { id: current.id, version: current.version },
          data: { leaseExpiresAt: this.leaseFrom(currentNow), version: { increment: 1 } },
        });
        if (count === 1) break;
      }
    }
  }

  /** Releases every active lease held by this agent in `projectId` (used when switching projects). */
  async releaseAllForAgentInProject(agentId: string, projectId: string): Promise<void> {
    const held = await this.prisma.changeSession.findMany({
      where: {
        projectId,
        holderId: agentId,
        state: { in: HOLDING_STATES },
      },
      select: { id: true },
    });
    for (const { id } of held) {
      await this.release(id, agentId, 'Agent registered on another project');
    }
  }

  async acquire(
    agent: AgentInstance,
    role: AgentRole,
    changeName: string | undefined,
  ): Promise<AcquireOutcome> {
    return acquireChange(this.prisma, agent, role, changeName, this.leaseMs, {
      onChange: (event) => this.changeBus.publish(event),
    });
  }

  async heartbeat(agent: AgentInstance, changeName: string): Promise<HeartbeatOutcome> {
    if (agent.projectId === null) return { ok: false, code: 'LEASE_LOST' };
    const projectId = agent.projectId;

    for (let attempt = 0; attempt < 20; attempt++) {
      const now = new Date();
      const session = await this.prisma.changeSession.findUnique({
        where: { projectId_changeName: { projectId, changeName } },
      });
      if (
        !session ||
        session.holderId !== agent.id ||
        !isHoldingState(session.state) ||
        leaseExpired(session, now)
      ) {
        return { ok: false, code: 'LEASE_LOST' };
      }
      const leaseExpiresAt = this.leaseFrom(now);
      const { count } = await this.prisma.changeSession.updateMany({
        where: { id: session.id, version: session.version },
        data: { leaseExpiresAt, version: { increment: 1 } },
      });
      if (count === 1) return { ok: true, leaseExpiresAt };
    }
    throw new Error(`Could not renew lease for ${changeName} after 20 attempts`);
  }

  async release(
    sessionId: string,
    actorAgentId: string | null,
    reason?: string,
  ): Promise<ReleaseOutcome> {
    return releaseChangeSession(this.prisma, sessionId, actorAgentId, reason, (event) =>
      this.changeBus.publish(event),
    );
  }

  async handoff(
    agent: AgentInstance,
    role: AgentRole,
    input: HandoffInput,
  ): Promise<HandoffOutcome> {
    return handoffChange(
      this.prisma,
      agent,
      role,
      input,
      this.stopRuleRounds,
      this.coordinatorHooks(),
    );
  }

  async control(
    agent: AgentInstance,
    role: AgentRole,
    changeName: string,
    action: ControlAction,
    reason: string,
  ): Promise<ControlOutcome> {
    return controlChange(
      this.prisma,
      agent,
      role,
      changeName,
      action,
      reason,
      this.coordinatorHooks(),
    );
  }

  async syncFromGit(projectId: string, agentId: string, git: GitState): Promise<SyncResult> {
    const targetState = stateFromGitEvent(git.event);

    for (let attempt = 0; attempt < 20; attempt++) {
      const existing = await this.prisma.changeSession.findUnique({
        where: { projectId_changeName: { projectId, changeName: git.changeName } },
        include: { holder: true },
      });

      if (!existing) {
        try {
          const created = await this.prisma.$transaction(async (tx) => {
            const session = await tx.changeSession.create({
              data: {
                projectId,
                changeName: git.changeName,
                branch: git.branch,
                state: targetState,
                round: git.round,
                expectedSha: git.commitSha,
                reportFile: reportFileValue(git.reportFile),
              },
              include: { holder: true },
            });
            await tx.sessionEvent.create({
              data: {
                sessionId: session.id,
                event: git.event,
                fromState: null,
                toState: targetState,
                round: git.round,
                commitSha: git.commitSha,
                reportFile: reportFileValue(git.reportFile),
                agentId,
              },
            });
            return session;
          });
          this.changeBus.publish({
            projectId,
            changeName: created.changeName,
            state: created.state,
            version: created.version,
          });
          if (isOwnerNotifyState(targetState)) {
            this.notifications.notifyOwner({
              projectId,
              changeName: git.changeName,
              round: git.round,
              state: targetState,
            });
          }
          return { session: created };
        } catch (error) {
          if (isUniqueViolation(error)) continue;
          throw error;
        }
      }

      if (existing.state === 'BLOCKED' || existing.state === 'DROPPED') {
        return { session: existing };
      }

      if (eventMatches(existing, git)) {
        if (metadataMatches(existing, git)) {
          return { session: existing };
        }
        const { count } = await this.prisma.changeSession.updateMany({
          where: { id: existing.id, version: existing.version },
          data: {
            branch: git.branch,
            expectedSha: git.commitSha,
            reportFile: reportFileValue(git.reportFile),
            version: { increment: 1 },
          },
        });
        if (count !== 1) continue;
        this.changeBus.publish({
          projectId,
          changeName: existing.changeName,
          state: existing.state,
          version: existing.version + 1,
        });
        const updated = await this.prisma.changeSession.findUniqueOrThrow({
          where: { id: existing.id },
          include: { holder: true },
        });
        return { session: updated };
      }

      const now = new Date();
      const activeHolderId =
        existing.holderId !== null &&
        existing.leaseExpiresAt !== null &&
        existing.leaseExpiresAt.getTime() > now.getTime()
          ? existing.holderId
          : null;

      if (activeHolderId !== null && activeHolderId !== agentId) {
        return {
          session: existing,
          drift: {
            changeName: existing.changeName,
            state: existing.state,
            round: existing.round,
            holderId: existing.holderId,
            gitEvent: git.event,
            gitState: targetState,
            gitRound: git.round,
            gitCommitSha: git.commitSha,
          },
        };
      }

      const stateChanged = existing.state !== targetState;
      const keepHolder = !stateChanged && activeHolderId === agentId;
      const data: Prisma.ChangeSessionUpdateManyMutationInput = {
        state: targetState,
        branch: git.branch,
        round: git.round,
        expectedSha: git.commitSha,
        reportFile: reportFileValue(git.reportFile),
        version: { increment: 1 },
        ...(stateChanged
          ? {
              readyAt: now,
              summary: null,
              blockReason: null,
              resumeState: null,
              ...(targetState === 'APPROVED' || targetState === 'OWNER_FEEDBACK'
                ? { consecutiveRejects: 0 }
                : {}),
            }
          : {}),
        ...(keepHolder ? {} : { holderId: null, leaseExpiresAt: null }),
      };

      const applied = await this.prisma.$transaction(async (tx) => {
        const { count } = await tx.changeSession.updateMany({
          where: { id: existing.id, version: existing.version },
          data,
        });
        if (count !== 1) return false;
        await tx.sessionEvent.create({
          data: {
            sessionId: existing.id,
            event: 'SYNCED_FROM_GIT',
            fromState: existing.state,
            toState: targetState,
            round: git.round,
            commitSha: git.commitSha,
            reportFile: reportFileValue(git.reportFile),
            agentId,
          },
        });
        return true;
      });

      if (!applied) continue;

      this.changeBus.publish({
        projectId,
        changeName: existing.changeName,
        state: targetState,
        version: existing.version + 1,
      });

      if (stateChanged && isOwnerNotifyState(targetState)) {
        this.notifications.notifyOwner({
          projectId,
          changeName: git.changeName,
          round: git.round,
          state: targetState,
        });
      }

      const updated = await this.prisma.changeSession.findUniqueOrThrow({
        where: { id: existing.id },
        include: { holder: true },
      });
      return { session: updated };
    }

    throw new Error(`Could not sync session ${git.changeName} after 20 attempts`);
  }

  async status(agentId: string, changeName: string | undefined, history: boolean) {
    const agent = await this.prisma.agentInstance.findUnique({
      where: { id: agentId },
      select: { projectId: true },
    });
    const projectId = agent?.projectId ?? null;
    if (projectId === null) {
      return changeName !== undefined ? { session: null } : { sessions: [] };
    }
    const scoped: Prisma.ChangeSessionWhereInput = { projectId };

    if (changeName !== undefined) {
      if (history) {
        const session = await this.prisma.changeSession.findFirst({
          where: { ...scoped, changeName },
          include: {
            holder: true,
            events: {
              orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
              take: 500,
            },
          },
          orderBy: { id: 'asc' },
        });
        if (!session) return { session: null };
        return {
          session: serializeSession(session),
          history: [...session.events].reverse().map(serializeEvent),
        };
      }
      const session = await this.prisma.changeSession.findFirst({
        where: { ...scoped, changeName },
        include: { holder: true },
        orderBy: { id: 'asc' },
      });
      if (!session) return { session: null };
      return { session: serializeSession(session) };
    }

    if (history) {
      const sessions = await this.prisma.changeSession.findMany({
        where: { ...scoped, state: { notIn: ['DONE', 'DROPPED'] } },
        include: {
          holder: true,
          events: {
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: 500,
          },
        },
        orderBy: [{ readyAt: 'asc' }, { id: 'asc' }],
      });
      return {
        sessions: sessions.map((session) => ({
          ...serializeSession(session),
          history: [...session.events].reverse().map(serializeEvent),
        })),
      };
    }
    const sessions = await this.prisma.changeSession.findMany({
      where: { ...scoped, state: { notIn: ['DONE', 'DROPPED'] } },
      include: { holder: true },
      orderBy: [{ readyAt: 'asc' }, { id: 'asc' }],
    });
    return { sessions: sessions.map(serializeSession) };
  }
}
