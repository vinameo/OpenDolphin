import type { PrismaClient } from '../generated/prisma/client.js';
import type { AgentInstance } from '../generated/prisma/client.js';
import { isHoldingState, leaseExpired } from './session-claims.js';

export type HeartbeatOutcome =
  | { ok: true; leaseExpiresAt: Date }
  | { ok: false; code: 'LEASE_LOST' }
  | { ok: false; code: 'INVALID_ARGUMENT'; message: string };

const PROGRESS_NOTE_MAX = 1000;
const PROGRESS_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

export function validateProgressNote(
  note: string | undefined,
): { ok: true; text: string | null } | { ok: false; message: string } {
  if (note === undefined) return { ok: true, text: null };
  if (note.length > PROGRESS_NOTE_MAX) {
    return { ok: false, message: `note must be at most ${PROGRESS_NOTE_MAX} characters` };
  }
  if (PROGRESS_CONTROL_CHARS.test(note)) {
    return { ok: false, message: 'note must not contain ASCII control characters' };
  }
  const trimmed = note.trim();
  return { ok: true, text: trimmed === '' ? null : trimmed };
}

export async function heartbeatChangeSession(
  db: PrismaClient,
  agent: AgentInstance,
  changeName: string,
  leaseMs: number,
  note?: string,
): Promise<HeartbeatOutcome> {
  const parsed = validateProgressNote(note);
  if (!parsed.ok) return { ok: false, code: 'INVALID_ARGUMENT', message: parsed.message };
  if (agent.projectId === null) return { ok: false, code: 'LEASE_LOST' };
  const projectId = agent.projectId;

  for (let attempt = 0; attempt < 20; attempt++) {
    const now = new Date();
    const session = await db.changeSession.findUnique({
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
    const leaseExpiresAt = new Date(now.getTime() + leaseMs);
    const noteText = parsed.text;
    const shouldLogEvent = noteText !== null && noteText !== session.progressNote;
    const applied = await db.$transaction(async (tx) => {
      const { count } = await tx.changeSession.updateMany({
        where: { id: session.id, version: session.version },
        data: {
          leaseExpiresAt,
          version: { increment: 1 },
          ...(noteText !== null
            ? { progressNote: noteText, progressUpdatedAt: now }
            : {}),
        },
      });
      if (count !== 1) return false;
      if (shouldLogEvent) {
        await tx.sessionEvent.create({
          data: {
            sessionId: session.id,
            event: 'PROGRESS_NOTE',
            fromState: session.state,
            toState: session.state,
            round: session.round,
            summary: noteText,
            agentId: agent.id,
          },
        });
      }
      return true;
    });
    if (applied) return { ok: true, leaseExpiresAt };
  }
  throw new Error(`Could not renew lease for ${changeName} after 20 attempts`);
}
