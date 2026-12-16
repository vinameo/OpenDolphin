import { Injectable } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client.js';
import type { ChangeSession, ChangeState } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { GitState } from './git-state.js';
import { stateFromGitEvent } from './git-state.js';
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

@Injectable()
export class SessionService {
  constructor(private readonly prisma: PrismaService) {}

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
          include: { holder: true, events: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } },
          orderBy: { id: 'asc' },
        });
        if (!session) return { session: null };
        return {
          session: serializeSession(session),
          history: session.events.map(serializeEvent),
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
        include: { holder: true, events: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } },
        orderBy: [{ readyAt: 'asc' }, { id: 'asc' }],
      });
      return {
        sessions: sessions.map((session) => ({
          ...serializeSession(session),
          history: session.events.map(serializeEvent),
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
