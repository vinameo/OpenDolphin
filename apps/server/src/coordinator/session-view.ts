import type { AgentInstance, ChangeSession, SessionEvent } from '../generated/prisma/client.js';

export type SessionWithHolder = ChangeSession & { holder: AgentInstance | null };
export type SessionWithHolderAndEvents = SessionWithHolder & { events: SessionEvent[] };

export function untrustedText(text: string): { untrusted: true; text: string } {
  return { untrusted: true, text };
}

export function serializeSession(session: SessionWithHolder) {
  return {
    id: session.id,
    changeName: session.changeName,
    branch: session.branch,
    state: session.state,
    round: session.round,
    expectedSha: session.expectedSha,
    reportFile: session.reportFile,
    summary: session.summary === null ? null : untrustedText(session.summary),
    progressNote: session.progressNote === null ? null : untrustedText(session.progressNote),
    progressUpdatedAt: session.progressUpdatedAt ? session.progressUpdatedAt.toISOString() : null,
    consecutiveRejects: session.consecutiveRejects,
    resumeState: session.resumeState,
    blockReason: session.blockReason === null ? null : untrustedText(session.blockReason),
    readyAt: session.readyAt.toISOString(),
    holder: session.holder
      ? {
          agentId: session.holder.id,
          hostname: session.holder.hostname,
          workspace: session.holder.workspace,
          lastSeenAt: session.holder.lastSeenAt.toISOString(),
        }
      : null,
    lastSeenAt: session.holder ? session.holder.lastSeenAt.toISOString() : null,
    leaseExpiresAt: session.leaseExpiresAt ? session.leaseExpiresAt.toISOString() : null,
    updatedAt: session.updatedAt.toISOString(),
  };
}

export function serializeEvent(event: SessionEvent) {
  return {
    id: event.id,
    event: event.event,
    fromState: event.fromState,
    toState: event.toState,
    round: event.round,
    commitSha: event.commitSha,
    reportFile: event.reportFile,
    summary: event.summary === null ? null : untrustedText(event.summary),
    agentId: event.agentId,
    createdAt: event.createdAt.toISOString(),
  };
}
