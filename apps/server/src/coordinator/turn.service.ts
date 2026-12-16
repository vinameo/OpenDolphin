import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import { ENV, type Env } from '../config/env.js';
import type { AgentRole } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ChangeEventBus } from './change-event-bus.js';
import {
  findTurn,
  toTurnResponse,
  type TurnResponse,
  type TurnSnapshot,
} from './turn.js';
import {
  hashWaitTicket,
  parseBearerToken,
  WAIT_TICKET_PREFIX,
} from './wait-ticket.js';

export const TURN_RECHECK_MS = 30_000;
export const TURN_MAX_HOLD_SEC = 50;
const TOUCH_MIN_INTERVAL_MS = 4_000;

interface TicketIdentity {
  agentId: string;
  grantId: string;
  projectId: string | null;
  role: AgentRole;
  waitChangeName: string | null;
  lastSeenAt: Date;
}

type ActiveRequest = { promise: Promise<void>; finish: () => void };

export type TurnWaitOutcome =
  | { kind: 'unauthorized' }
  | { kind: 'aborted' }
  | { kind: 'ok'; body: TurnResponse };

@Injectable()
export class TurnService implements OnModuleDestroy {
  private shuttingDown = false;
  private readonly shutdownWaiters = new Set<() => void>();
  private readonly activeRequests = new Set<ActiveRequest>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly changes: ChangeEventBus,
    @Inject(ENV) private readonly env: Env,
  ) {}

  trackRequest(): () => void {
    let finish!: () => void;
    const promise = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const entry: ActiveRequest = { promise, finish };
    this.activeRequests.add(entry);
    return () => {
      if (this.activeRequests.delete(entry)) finish();
    };
  }

  async onModuleDestroy(): Promise<void> {
    this.shuttingDown = true;
    for (const wake of [...this.shutdownWaiters]) wake();
    await Promise.all([...this.activeRequests].map((entry) => entry.promise));
  }

  private async loadTicket(hash: string, now: Date): Promise<TicketIdentity | null> {
    const agent = await this.prisma.agentInstance.findUnique({
      where: { waitTicketHash: hash },
      include: { grant: { select: { id: true, role: true, revokedAt: true } } },
    });
    if (!agent) return null;
    if (!agent.waitTicketExpiresAt || agent.waitTicketExpiresAt.getTime() <= now.getTime()) {
      return null;
    }
    if (agent.grant.revokedAt !== null) return null;
    return {
      agentId: agent.id,
      grantId: agent.grant.id,
      projectId: agent.projectId,
      role: agent.grant.role,
      waitChangeName: agent.waitChangeName,
      lastSeenAt: agent.lastSeenAt,
    };
  }

  private async touch(identity: TicketIdentity, now: Date): Promise<void> {
    if (now.getTime() - identity.lastSeenAt.getTime() < TOUCH_MIN_INTERVAL_MS) return;
    await Promise.all([
      this.prisma.agentInstance.update({
        where: { id: identity.agentId },
        data: { lastSeenAt: now },
      }),
      this.prisma.oAuthGrant.update({
        where: { id: identity.grantId },
        data: { lastSeenAt: now },
      }),
    ]);
  }

  private response(snapshot: TurnSnapshot): TurnResponse {
    return toTurnResponse(snapshot, `${this.env.PUBLIC_BASE_URL}/api/turn`);
  }

  async waitForTurn(
    authorization: string | undefined,
    holdMs: number,
    signal: AbortSignal,
  ): Promise<TurnWaitOutcome> {
    const ticket = parseBearerToken(authorization);
    if (!ticket || !ticket.startsWith(WAIT_TICKET_PREFIX)) {
      return { kind: 'unauthorized' };
    }
    const hash = hashWaitTicket(ticket);
    const initial = await this.loadTicket(hash, new Date());
    if (!initial) return { kind: 'unauthorized' };
    await this.touch(initial, new Date());

    let disposed = false;
    let pendingEvent = false;
    let aborted = signal.aborted;
    let shutdownSeen = this.shuttingDown;
    let currentWake: (() => void) | null = null;

    const wake = () => {
      const resolve = currentWake;
      currentWake = null;
      if (resolve) resolve();
    };
    const onEvent = () => {
      if (disposed) return;
      if (currentWake) wake();
      else pendingEvent = true;
    };
    const onAbort = () => {
      aborted = true;
      wake();
    };
    const onShutdown = () => {
      shutdownSeen = true;
      wake();
    };

    const unsubscribe =
      initial.projectId === null
        ? () => undefined
        : this.changes.subscribe(initial.projectId, onEvent);
    signal.addEventListener('abort', onAbort, { once: true });
    this.shutdownWaiters.add(onShutdown);

    const deadline = Date.now() + holdMs;
    let lastWait: TurnSnapshot = { status: 'WAIT', checkAfterSec: 300 };

    try {
      while (true) {
        if (aborted || signal.aborted) return { kind: 'aborted' };
        if (shutdownSeen || this.shuttingDown) {
          return { kind: 'ok', body: this.response(lastWait) };
        }

        const current = await this.loadTicket(hash, new Date());
        if (!current || current.agentId !== initial.agentId) {
          return { kind: 'unauthorized' };
        }

        const snapshot = await findTurn(
          this.prisma,
          { id: current.agentId, projectId: current.projectId },
          current.role,
          current.waitChangeName,
          new Date(),
        );
        if (snapshot.status !== 'WAIT') {
          return { kind: 'ok', body: this.response(snapshot) };
        }
        lastWait = snapshot;

        if (shutdownSeen || this.shuttingDown) {
          return { kind: 'ok', body: this.response(snapshot) };
        }
        const now = Date.now();
        if (now >= deadline) {
          return { kind: 'ok', body: this.response(snapshot) };
        }
        if (pendingEvent) {
          pendingEvent = false;
          continue;
        }

        const waitMs = Math.min(TURN_RECHECK_MS, deadline - now);
        await new Promise<void>((resolve) => {
          if (
            pendingEvent ||
            aborted ||
            signal.aborted ||
            shutdownSeen ||
            this.shuttingDown ||
            waitMs <= 0
          ) {
            resolve();
            return;
          }
          let timer: ReturnType<typeof setTimeout> | undefined;
          const done = () => {
            if (timer !== undefined) clearTimeout(timer);
            if (currentWake === done) currentWake = null;
            resolve();
          };
          currentWake = done;
          timer = setTimeout(done, waitMs);
        });
      }
    } finally {
      disposed = true;
      unsubscribe();
      signal.removeEventListener('abort', onAbort);
      this.shutdownWaiters.delete(onShutdown);
    }
  }
}
