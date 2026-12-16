import type {
  AgentInstance,
  AgentRole,
  ChangeSession,
  ChangeState,
  PrismaClient,
} from '../generated/prisma/client.js';
import { ownerActionFor } from '../notifications/message.js';
import { isOwnerNotifyState } from '../notifications/types.js';
import { leaseExpired } from './session-claims.js';

export type TurnStatus = 'ACTION_REQUIRED' | 'WAIT' | 'OWNER_TURN' | 'TERMINAL';

export interface TurnSnapshot {
  status: TurnStatus;
  changeName?: string;
  state?: ChangeState;
  round?: number;
  ownerAction?: string;
  checkAfterSec?: number;
}

export interface TurnResponse extends TurnSnapshot {
  ticket?: string;
  turnUrl?: string;
}

const WORKER_TURN_STATES: ChangeState[] = [
  'READY_TO_BUILD',
  'CHANGES_REQUESTED',
  'OWNER_FEEDBACK',
];

const HOLDING_TURN_STATES: ChangeState[] = ['BUILDING', 'FIXING', 'REVIEWING'];

function isTerminal(state: ChangeState): boolean {
  return state === 'DONE' || state === 'DROPPED';
}

export function checkAfterSecFor(readyAt: Date, now: Date): number {
  const age = now.getTime() - readyAt.getTime();
  if (age < 5 * 60 * 1000) return 300;
  if (age < 15 * 60 * 1000) return 600;
  return 1200;
}

function withSession(session: ChangeSession): {
  changeName: string;
  state: ChangeState;
  round: number;
} {
  return {
    changeName: session.changeName,
    state: session.state,
    round: session.round,
  };
}

function waitFor(
  session: ChangeSession | null,
  now: Date,
  changeName?: string,
  ownerAction?: string,
): TurnSnapshot {
  return {
    status: 'WAIT',
    ...(session ? withSession(session) : changeName ? { changeName } : {}),
    ...(ownerAction ? { ownerAction } : {}),
    checkAfterSec: session ? checkAfterSecFor(session.readyAt, now) : 300,
  };
}

function ownerTurn(session: ChangeSession): TurnSnapshot {
  return {
    status: 'OWNER_TURN',
    ...withSession(session),
    ownerAction: ownerActionFor(session.state as Parameters<typeof ownerActionFor>[0]),
  };
}

function isWorkerTurn(session: ChangeSession, agentId: string, now: Date): boolean {
  return (
    WORKER_TURN_STATES.includes(session.state) ||
    (HOLDING_TURN_STATES.includes(session.state) &&
      (session.state === 'BUILDING' || session.state === 'FIXING') &&
      (session.holderId === agentId || leaseExpired(session, now)))
  );
}

function isReviewerTurn(session: ChangeSession, agentId: string, now: Date): boolean {
  if (session.state === 'READY_FOR_REVIEW') return true;
  return (
    session.state === 'REVIEWING' &&
    (session.holderId === agentId || leaseExpired(session, now))
  );
}

async function findWorkerTurn(
  db: PrismaClient,
  agent: Pick<AgentInstance, 'id' | 'projectId'>,
  waitChangeName: string | null,
  now: Date,
): Promise<TurnSnapshot> {
  if (agent.projectId === null || waitChangeName === null) {
    return waitFor(null, now, waitChangeName ?? undefined);
  }
  const session = await db.changeSession.findUnique({
    where: { projectId_changeName: { projectId: agent.projectId, changeName: waitChangeName } },
  });
  if (!session) return waitFor(null, now, waitChangeName);

  if (isWorkerTurn(session, agent.id, now)) {
    return { status: 'ACTION_REQUIRED', ...withSession(session) };
  }
  // Once the release PR is open the Worker is finished. If the owner reopens the change, they
  // start the Worker again and it gets its turn from OWNER_FEEDBACK.
  if (isTerminal(session.state) || session.state === 'RELEASE_PR') {
    return { status: 'TERMINAL', ...withSession(session) };
  }
  if (isOwnerNotifyState(session.state)) {
    return waitFor(session, now, undefined, ownerActionFor(session.state));
  }
  return waitFor(session, now);
}

async function findPinnedReviewerTurn(
  db: PrismaClient,
  agent: Pick<AgentInstance, 'id' | 'projectId'>,
  waitChangeName: string,
  now: Date,
): Promise<TurnSnapshot> {
  if (agent.projectId === null) return waitFor(null, now, waitChangeName);
  const session = await db.changeSession.findUnique({
    where: { projectId_changeName: { projectId: agent.projectId, changeName: waitChangeName } },
  });
  if (!session) return waitFor(null, now, waitChangeName);

  if (isReviewerTurn(session, agent.id, now)) {
    return { status: 'ACTION_REQUIRED', ...withSession(session) };
  }
  if (isOwnerNotifyState(session.state)) {
    return ownerTurn(session);
  }
  if (isTerminal(session.state)) {
    return { status: 'TERMINAL', ...withSession(session) };
  }
  return waitFor(session, now);
}

async function findPoolReviewerTurn(
  db: PrismaClient,
  agent: Pick<AgentInstance, 'id' | 'projectId'>,
  now: Date,
): Promise<TurnSnapshot> {
  if (agent.projectId === null) return waitFor(null, now);
  const sessions = await db.changeSession.findMany({
    where: { projectId: agent.projectId },
    orderBy: [{ readyAt: 'asc' }, { id: 'asc' }],
  });
  if (sessions.length === 0) return waitFor(null, now);

  const actionable = sessions.find((session) => isReviewerTurn(session, agent.id, now));
  if (actionable) return { status: 'ACTION_REQUIRED', ...withSession(actionable) };

  const unfinished = sessions.find((session) => !isTerminal(session.state));
  return waitFor(unfinished ?? null, now);
}

export function toTurnResponse(
  snapshot: TurnSnapshot,
  turnUrl: string,
  ticket?: string,
): TurnResponse {
  const body: TurnResponse = { status: snapshot.status };
  if (snapshot.changeName !== undefined) body.changeName = snapshot.changeName;
  if (snapshot.state !== undefined) body.state = snapshot.state;
  if (snapshot.round !== undefined) body.round = snapshot.round;
  if (snapshot.ownerAction !== undefined) body.ownerAction = snapshot.ownerAction;
  if (snapshot.status === 'WAIT') {
    body.checkAfterSec = snapshot.checkAfterSec ?? 300;
    body.turnUrl = turnUrl;
    if (ticket !== undefined) body.ticket = ticket;
  }
  return body;
}

export async function findTurn(
  db: PrismaClient,
  agent: Pick<AgentInstance, 'id' | 'projectId'>,
  role: AgentRole,
  waitChangeName: string | null,
  now: Date = new Date(),
): Promise<TurnSnapshot> {
  if (role === 'WORKER') {
    return findWorkerTurn(db, agent, waitChangeName, now);
  }
  if (waitChangeName === null) {
    return findPoolReviewerTurn(db, agent, now);
  }
  return findPinnedReviewerTurn(db, agent, waitChangeName, now);
}
