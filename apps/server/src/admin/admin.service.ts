import { createHash, randomBytes } from 'node:crypto';
import {
  HttpException,
  Inject,
  Injectable,
  Logger,
  type OnModuleInit,
} from '@nestjs/common';
import argon2 from 'argon2';
import { z } from 'zod';
import { LoginThrottleService } from '../auth/login-throttle.service.js';
import { ENV, type Env } from '../config/env.js';
import { revokeGrantWithEffects } from '../auth/grant-revocation.js';
import { ChangeEventBus } from '../coordinator/change-event-bus.js';
import { serializeEvent, untrustedText } from '../coordinator/session-view.js';
import { fallbackReleaseState, isHoldingState } from '../coordinator/session-claims.js';
import { isOwnerNotifyState } from '../notifications/types.js';
import { NotificationService } from '../notifications/notification.service.js';
import {
  ChangeState,
  Prisma,
  type AdminSession,
  type AgentInstance,
  type AgentRole,
  type ChangeSession,
  type OAuthGrant,
  type Project,
  type SessionEvent,
} from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

export const ADMIN_SESSION_TTL_SECONDS = 12 * 60 * 60;
const ADMIN_SESSION_TTL_MS = ADMIN_SESSION_TTL_SECONDS * 1000;
const ADMIN_MAX_SESSIONS = 10;
const ADMIN_COOKIE_NAME = 'dolphin_admin';
const WORKING_SILENCE_MS = 30 * 60 * 1000;
const WAITING_FRESH_MS = 90 * 1000;
const QUEUE_UNATTENDED_MS = 5 * 60 * 1000;
const LIST_LIMIT = 100;
const FINISHED_SESSION_LIMIT = 20;
const REVOKED_GRANT_LIMIT = 20;
const EVENT_LIMIT = 200;

const NO_CONTROL_CHARS = /^[^\u0000-\u001f\u007f]*$/;
const USERNAME_PATTERN = /^[^\s\u0000-\u001f\u007f]{1,100}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

const changeStateSchema = z.enum([
  'READY_TO_BUILD',
  'BUILDING',
  'READY_FOR_REVIEW',
  'REVIEWING',
  'CHANGES_REQUESTED',
  'OWNER_FEEDBACK',
  'FIXING',
  'APPROVED',
  'IN_UAT',
  'RELEASE_PR',
  'BLOCKED',
  'DONE',
  'DROPPED',
]);

const expectedSchema = z.object({
  state: changeStateSchema,
  round: z.number().int().min(0),
  holderId: z.string().min(1).max(64).nullable(),
});

const releaseReasonSchema = z
  .string()
  .max(500)
  .refine((value) => !CONTROL_CHARS.test(value), 'reason must not contain control characters')
  .optional();

const requiredReasonSchema = z
  .string()
  .refine((value) => !CONTROL_CHARS.test(value), 'reason must not contain control characters')
  .transform((value) => value.trim())
  .pipe(z.string().min(1).max(500));

const releaseBodySchema = z.object({
  expected: expectedSchema,
  reason: releaseReasonSchema,
});

const resumeBodySchema = z.object({
  expected: expectedSchema,
  reason: requiredReasonSchema,
});

const dropBodySchema = z.object({
  expected: expectedSchema,
  reason: requiredReasonSchema,
});

const grantRevokeBodySchema = z.object({}).optional();

const grantIdSchema = z.string().min(1).max(64).regex(NO_CONTROL_CHARS);

const adminLoginSchema = z.object({
  username: z.string().trim().regex(USERNAME_PATTERN),
  password: z.string().min(1).max(256),
});

const overviewQuerySchema = z.object({
  project: z.string().min(1).max(200).regex(NO_CONTROL_CHARS).optional(),
  includeFinished: z.enum(['0', '1']).optional(),
});

const sessionIdSchema = z.string().min(1).max(64).regex(NO_CONTROL_CHARS);

const HOLDING_OR_ACTIVE: ChangeState[] = ['BUILDING', 'FIXING', 'REVIEWING'];
const OWNER_PENDING_STATES: ChangeState[] = ['APPROVED', 'IN_UAT', 'RELEASE_PR', 'BLOCKED'];
const WORKER_QUEUE_STATES: ChangeState[] = ['READY_TO_BUILD', 'CHANGES_REQUESTED', 'OWNER_FEEDBACK'];

export type Activity = 'WORKING' | 'STALE' | 'WAITING' | 'IDLE';
export type AlertKind =
  | 'CHANGE_BLOCKED'
  | 'LEASE_EXPIRED'
  | 'OWNER_ACTION_REQUIRED'
  | 'HOLDER_STALE'
  | 'HIGH_REJECT_STREAK'
  | 'QUEUE_UNATTENDED';
export type AlertReason = 'SILENT' | 'GRANT_REVOKED' | 'NO_AGENT' | 'AGENTS_BUSY' | null;
export type AlertSeverity = 'critical' | 'warning';

export interface ProjectRef {
  id: string;
  slug: string;
  name: string;
}

export interface SessionView {
  id: string;
  project: ProjectRef;
  changeName: string;
  branch: string;
  state: ChangeState;
  round: number;
  expectedSha: string;
  reportFile: string | null;
  summary: { untrusted: true; text: string } | null;
  consecutiveRejects: number;
  resumeState: ChangeState | null;
  blockReason: { untrusted: true; text: string } | null;
  progressNote: { untrusted: true; text: string } | null;
  progressUpdatedAt: string | null;
  readyAt: string;
  updatedAt: string;
  leaseExpiresAt: string | null;
  holder: {
    agentId: string;
    role: AgentRole;
    hostname: string;
    workspace: string;
    lastSeenAt: string;
    grantRevoked: boolean;
  } | null;
}

export interface AgentView {
  id: string;
  grantId: string;
  role: AgentRole;
  hostname: string;
  workspace: string;
  project: ProjectRef | null;
  lastSeenAt: string;
  activity: Activity;
  session: SessionView | null;
  waitChangeName: string | null;
}

export interface AlertView {
  kind: AlertKind;
  severity: AlertSeverity;
  since: string;
  reason: AlertReason;
  session: SessionView;
}

export interface GrantView {
  id: string;
  clientName: string;
  username: string;
  role: AgentRole;
  agentCount: number;
  createdAt: string;
  lastSeenAt: string;
  revokedAt: string | null;
}

export interface EventView {
  id: string;
  event: SessionEvent['event'];
  fromState: ChangeState | null;
  toState: ChangeState;
  round: number;
  commitSha: string | null;
  reportFile: string | null;
  summary: { untrusted: true; text: string } | null;
  agentId: string | null;
  createdAt: string;
}

export interface Overview {
  serverTime: string;
  stopRuleRounds: number;
  counts: {
    activeSessions: number;
    workingAgents: number;
    waitingAgents: number;
    ownerPending: number;
    criticalAlerts: number;
    warningAlerts: number;
  };
  truncated: {
    projects: boolean;
    agents: boolean;
    sessions: boolean;
    alerts: boolean;
    grants: boolean;
  };
  projects: ProjectRef[];
  agents: AgentView[];
  sessions: SessionView[];
  alerts: AlertView[];
  grants: GrantView[];
}

export interface SessionDetail {
  serverTime: string;
  stopRuleRounds: number;
  session: SessionView;
  alerts: AlertView[];
  events: EventView[];
}

export interface GrantRevokeResponse {
  grantId: string;
  revokedAt: string;
  releasedSessions: { id: string; changeName: string }[];
}

type ProjectRefRow = Pick<Project, 'id' | 'slug' | 'name'>;
type HolderWithGrant = AgentInstance & { grant: Pick<OAuthGrant, 'role' | 'revokedAt'> };
type SessionRow = ChangeSession & { project: ProjectRefRow; holder: HolderWithGrant | null };
type AgentRow = AgentInstance & {
  grant: Pick<OAuthGrant, 'role' | 'revokedAt'>;
  project: ProjectRefRow | null;
};

interface ClassifiedAgent {
  agent: AgentRow;
  activity: Activity;
  sessionId: string | null;
  waitChangeName: string | null;
}

interface InternalAlert {
  kind: AlertKind;
  severity: AlertSeverity;
  since: Date;
  reason: AlertReason;
  session: SessionRow;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function headerValue(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const raw = headers[name.toLowerCase()];
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) return raw[0];
  return undefined;
}

function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!name) continue;
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      cookies[name] = value;
    }
  }
  return cookies;
}

function adminError(
  status: number,
  error: string,
  description: string,
  extra?: Record<string, unknown>,
): HttpException {
  return new HttpException(
    { error, error_description: description, ...extra },
    status,
  );
}

function rateLimitedError(retryAfterSeconds: number, description: string): HttpException {
  const retryAfterMinutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
  return new HttpException(
    {
      error: 'rate_limited',
      error_description: description,
      retryAfterSeconds,
      retryAfterMinutes,
    },
    429,
  );
}

function unauthorized(): HttpException {
  return adminError(401, 'unauthorized', 'Admin sign-in is required');
}

function toProjectRef(project: Pick<Project, 'id' | 'slug' | 'name'>): ProjectRef {
  return { id: project.id, slug: project.slug, name: project.name };
}

function toSessionView(session: SessionRow): SessionView {
  return {
    id: session.id,
    project: toProjectRef(session.project),
    changeName: session.changeName,
    branch: session.branch,
    state: session.state,
    round: session.round,
    expectedSha: session.expectedSha,
    reportFile: session.reportFile,
    summary: session.summary === null ? null : untrustedText(session.summary),
    consecutiveRejects: session.consecutiveRejects,
    resumeState: session.resumeState,
    blockReason: session.blockReason === null ? null : untrustedText(session.blockReason),
    progressNote: session.progressNote === null ? null : untrustedText(session.progressNote),
    progressUpdatedAt: session.progressUpdatedAt ? session.progressUpdatedAt.toISOString() : null,
    readyAt: session.readyAt.toISOString(),
    updatedAt: session.updatedAt.toISOString(),
    leaseExpiresAt: session.leaseExpiresAt ? session.leaseExpiresAt.toISOString() : null,
    holder: session.holder
      ? {
          agentId: session.holder.id,
          role: session.holder.grant.role,
          hostname: session.holder.hostname,
          workspace: session.holder.workspace,
          lastSeenAt: session.holder.lastSeenAt.toISOString(),
          grantRevoked: session.holder.grant.revokedAt !== null,
        }
      : null,
  };
}

function toAlertView(alert: InternalAlert): AlertView {
  return {
    kind: alert.kind,
    severity: alert.severity,
    since: alert.since.toISOString(),
    reason: alert.reason,
    session: toSessionView(alert.session),
  };
}

function compareIds(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function selectHeldSession(sessions: ChangeSession[], now: Date): ChangeSession | null {
  if (sessions.length === 0) return null;
  const ordered = [...sessions].sort(
    (a, b) => a.readyAt.getTime() - b.readyAt.getTime() || compareIds(a.id, b.id),
  );
  return (
    ordered.find(
      (session) =>
        session.leaseExpiresAt !== null && session.leaseExpiresAt.getTime() > now.getTime(),
    ) ?? ordered[0]!
  );
}

function classifyAgent(
  agent: AgentRow,
  heldByAgent: ChangeSession[],
  now: Date,
): ClassifiedAgent {
  const held = selectHeldSession(heldByAgent, now);
  if (held) {
    const leaseActive =
      held.leaseExpiresAt !== null && held.leaseExpiresAt.getTime() > now.getTime();
    const fresh =
      now.getTime() - agent.lastSeenAt.getTime() < WORKING_SILENCE_MS;
    if (leaseActive && fresh) {
      return { agent, activity: 'WORKING', sessionId: held.id, waitChangeName: null };
    }
    return { agent, activity: 'STALE', sessionId: held.id, waitChangeName: null };
  }
  if (
    agent.waitTicketHash !== null &&
    agent.waitTicketExpiresAt !== null &&
    agent.waitTicketExpiresAt.getTime() > now.getTime() &&
    now.getTime() - agent.lastSeenAt.getTime() < WAITING_FRESH_MS
  ) {
    return {
      agent,
      activity: 'WAITING',
      sessionId: null,
      waitChangeName: agent.waitChangeName,
    };
  }
  return { agent, activity: 'IDLE', sessionId: null, waitChangeName: null };
}

function classifyAgents(
  agents: AgentRow[],
  unfinishedSessions: ChangeSession[],
  now: Date,
): ClassifiedAgent[] {
  const heldByAgent = new Map<string, ChangeSession[]>();
  for (const session of unfinishedSessions) {
    if (session.holderId === null || !isHoldingState(session.state)) continue;
    const list = heldByAgent.get(session.holderId);
    if (list) list.push(session);
    else heldByAgent.set(session.holderId, [session]);
  }
  return agents.map((agent) => classifyAgent(agent, heldByAgent.get(agent.id) ?? [], now));
}

function queueRoleFor(state: ChangeState): AgentRole | null {
  if (WORKER_QUEUE_STATES.includes(state)) return 'WORKER';
  if (state === 'READY_FOR_REVIEW') return 'REVIEWER';
  return null;
}

function computeAlerts(
  sessions: SessionRow[],
  classifiedAgents: ClassifiedAgent[],
  stopRuleRounds: number,
  now: Date,
): InternalAlert[] {
  const agentsByProject = new Map<string, ClassifiedAgent[]>();
  for (const classified of classifiedAgents) {
    const projectId = classified.agent.projectId;
    if (projectId === null) continue;
    const list = agentsByProject.get(projectId);
    if (list) list.push(classified);
    else agentsByProject.set(projectId, [classified]);
  }

  const alerts: InternalAlert[] = [];
  const push = (
    session: SessionRow,
    kind: AlertKind,
    severity: AlertSeverity,
    since: Date,
    reason: AlertReason = null,
  ) => {
    alerts.push({ kind, severity, since, reason, session });
  };

  for (const session of sessions) {
    if (session.state === 'DONE' || session.state === 'DROPPED') continue;

    if (session.state === 'BLOCKED') {
      push(session, 'CHANGE_BLOCKED', 'critical', session.readyAt);
    }

    if (
      isHoldingState(session.state) &&
      (session.holderId === null ||
        session.leaseExpiresAt === null ||
        session.leaseExpiresAt.getTime() <= now.getTime())
    ) {
      push(
        session,
        'LEASE_EXPIRED',
        'critical',
        session.leaseExpiresAt ?? session.readyAt,
      );
    }

    if (OWNER_PENDING_STATES.includes(session.state) && session.state !== 'BLOCKED') {
      push(session, 'OWNER_ACTION_REQUIRED', 'warning', session.readyAt);
    }

    if (
      isHoldingState(session.state) &&
      session.leaseExpiresAt !== null &&
      session.leaseExpiresAt.getTime() > now.getTime() &&
      session.holder
    ) {
      const revokedAt = session.holder.grant.revokedAt;
      if (revokedAt !== null) {
        push(session, 'HOLDER_STALE', 'warning', revokedAt, 'GRANT_REVOKED');
      } else if (
        now.getTime() - session.holder.lastSeenAt.getTime() >= WORKING_SILENCE_MS
      ) {
        push(session, 'HOLDER_STALE', 'warning', session.holder.lastSeenAt, 'SILENT');
      }
    }

    if (
      session.state !== 'BLOCKED' &&
      stopRuleRounds >= 2 &&
      session.consecutiveRejects >= stopRuleRounds - 1
    ) {
      push(session, 'HIGH_REJECT_STREAK', 'warning', session.readyAt);
    }

    const queueRole = queueRoleFor(session.state);
    if (queueRole !== null && now.getTime() - session.readyAt.getTime() >= QUEUE_UNATTENDED_MS) {
      const projectAgents = agentsByProject.get(session.projectId) ?? [];
      const attended = projectAgents.some((classified) => {
        if (
          classified.activity !== 'WAITING' ||
          classified.agent.grant.role !== queueRole
        ) {
          return false;
        }
        if (queueRole === 'WORKER') {
          return classified.waitChangeName === session.changeName;
        }
        return (
          classified.waitChangeName === session.changeName ||
          classified.waitChangeName === null
        );
      });
      if (!attended) {
        const busy = projectAgents.some(
          (classified) =>
            classified.activity === 'WORKING' &&
            classified.agent.grant.role === queueRole &&
            classified.sessionId !== session.id,
        );
        push(
          session,
          'QUEUE_UNATTENDED',
          'warning',
          session.readyAt,
          busy ? 'AGENTS_BUSY' : 'NO_AGENT',
        );
      }
    }
  }

  const severityRank: Record<AlertSeverity, number> = { critical: 0, warning: 1 };
  return alerts.sort(
    (a, b) =>
      severityRank[a.severity] - severityRank[b.severity] ||
      a.since.getTime() - b.since.getTime() ||
      compareIds(a.session.id, b.session.id),
  );
}

const ACTIVITY_RANK: Record<Activity, number> = {
  STALE: 0,
  WORKING: 1,
  WAITING: 2,
  IDLE: 3,
};

@Injectable()
export class AdminService implements OnModuleInit {
  private readonly logger = new Logger(AdminService.name);
  private readonly dummyHash: Promise<string>;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(ENV) private readonly env: Env,
    private readonly throttle: LoginThrottleService,
    private readonly changeBus: ChangeEventBus,
    private readonly notifications: NotificationService,
  ) {
    this.dummyHash = argon2.hash(randomBytes(32).toString('hex'), { type: argon2.argon2id });
  }

  async onModuleInit(): Promise<void> {
    await this.dummyHash;
  }

  /** Admin POSTs require matching Origin and JSON; missing Origin is rejected too. */
  assertAdminPost(headers: Record<string, string | string[] | undefined>): void {
    const fetchSite = headerValue(headers, 'sec-fetch-site')?.trim().toLowerCase();
    const origin = headerValue(headers, 'origin')?.trim();
    if (
      fetchSite === 'cross-site' ||
      origin === undefined ||
      origin === '' ||
      origin !== this.env.PUBLIC_BASE_URL
    ) {
      throw adminError(
        403,
        'origin_not_allowed',
        'Request origin is not allowed',
        { expectedOrigin: this.env.PUBLIC_BASE_URL },
      );
    }
    const contentType = headerValue(headers, 'content-type')?.trim() ?? '';
    if (!/^application\/json\b/i.test(contentType)) {
      throw adminError(415, 'invalid_request', 'Content-Type must be application/json');
    }
  }

  async login(body: unknown, ip: string | undefined) {
    const parsed = adminLoginSchema.safeParse(body);
    if (!parsed.success) {
      throw adminError(400, 'invalid_request', 'username and password are required');
    }
    const { username, password } = parsed.data;
    const keys = [`user:${username}`, `ip:${ip ?? 'unknown'}`];
    const attempt = this.throttle.acquireAttempt(keys);
    if (!attempt.allowed) {
      throw rateLimitedError(attempt.retryAfterSeconds, 'Too many failed sign-in attempts');
    }

    const user = await this.prisma.user.findUnique({ where: { username } });
    let passwordValid = false;
    if (user) {
      try {
        passwordValid = await argon2.verify(user.passwordHash, password);
      } catch (error) {
        this.logger.error(
          `Failed to verify password hash for user ${username}`,
          error instanceof Error ? error.stack : String(error),
        );
      }
    } else {
      await argon2.verify(await this.dummyHash, password);
    }

    if (!user || !passwordValid) {
      throw adminError(401, 'invalid_credentials', 'Invalid username or password');
    }
    this.throttle.releaseAttempt(keys, attempt.attemptAt);

    const token = randomBytes(32).toString('base64url');
    const tokenHash = sha256(token);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ADMIN_SESSION_TTL_MS);
    await this.prisma.$transaction(async (tx) => {
      await tx.adminSession.create({
        data: { userId: user.id, tokenHash, expiresAt },
      });
      const active = await tx.adminSession.findMany({
        where: { userId: user.id, expiresAt: { gt: now } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true },
      });
      if (active.length > ADMIN_MAX_SESSIONS) {
        const excess = active.slice(0, active.length - ADMIN_MAX_SESSIONS);
        await tx.adminSession.deleteMany({
          where: { id: { in: excess.map((session) => session.id) } },
        });
      }
    });

    return {
      user: { id: user.id, username: user.username },
      expiresAt: expiresAt.toISOString(),
      setCookie: this.buildCookie(token, ADMIN_SESSION_TTL_SECONDS),
    };
  }

  async logout(headers: Record<string, string | string[] | undefined>) {
    const session = await this.authenticate(headers);
    await this.prisma.adminSession.deleteMany({ where: { id: session.id } });
    return { clearCookie: this.buildCookie('', 0) };
  }

  async currentSession(headers: Record<string, string | string[] | undefined>) {
    const session = await this.authenticate(headers);
    return {
      user: { id: session.user.id, username: session.user.username },
      expiresAt: session.expiresAt.toISOString(),
    };
  }

  async overview(rawQuery: Record<string, unknown>): Promise<Overview> {
    const parsedQuery = overviewQuerySchema.safeParse(rawQuery);
    if (!parsedQuery.success) {
      throw adminError(
        400,
        'invalid_request',
        'project must be 1..200 characters and includeFinished must be 0 or 1',
      );
    }
    const projectSlug = parsedQuery.data.project;
    const includeFinished = parsedQuery.data.includeFinished === '1';
    const now = new Date();

    const [
      projectLookup,
      projectRows,
      allAgents,
      allUnfinished,
      finishedRows,
      activeGrants,
      revokedGrants,
    ] = await Promise.all([
      projectSlug
        ? this.prisma.project.findUnique({
            where: { slug: projectSlug },
            select: { id: true },
          })
        : Promise.resolve(null),
      this.prisma.project.findMany({
        orderBy: { slug: 'asc' },
        take: LIST_LIMIT + 1,
        select: { id: true, slug: true, name: true },
      }),
      this.prisma.agentInstance.findMany({
        where: { grant: { revokedAt: null } },
        include: {
          grant: { select: { role: true, revokedAt: true } },
          project: { select: { id: true, slug: true, name: true } },
        },
      }),
      this.prisma.changeSession.findMany({
        where: { state: { notIn: ['DONE', 'DROPPED'] } },
        include: {
          project: { select: { id: true, slug: true, name: true } },
          holder: {
            include: { grant: { select: { role: true, revokedAt: true } } },
          },
        },
      }),
      includeFinished
        ? this.prisma.changeSession.findMany({
            where: {
              state: { in: ['DONE', 'DROPPED'] },
              ...(projectSlug ? { project: { slug: projectSlug } } : {}),
            },
            include: {
              project: { select: { id: true, slug: true, name: true } },
              holder: {
                include: { grant: { select: { role: true, revokedAt: true } } },
              },
            },
            orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
            take: FINISHED_SESSION_LIMIT,
          })
        : Promise.resolve([]),
      this.prisma.oAuthGrant.findMany({
        where: { revokedAt: null },
        orderBy: [{ lastSeenAt: 'desc' }, { id: 'asc' }],
        take: LIST_LIMIT + 1,
        include: {
          client: { select: { name: true } },
          user: { select: { username: true } },
          _count: { select: { agents: true } },
        },
      }),
      this.prisma.oAuthGrant.findMany({
        where: { revokedAt: { not: null } },
        orderBy: [{ revokedAt: 'desc' }, { id: 'desc' }],
        take: REVOKED_GRANT_LIMIT,
        include: {
          client: { select: { name: true } },
          user: { select: { username: true } },
          _count: { select: { agents: true } },
        },
      }),
    ]);

    if (projectSlug && !projectLookup) {
      throw adminError(404, 'not_found', 'Project not found');
    }
    const projectId = projectLookup?.id ?? null;

    const classifiedAll = classifyAgents(allAgents, allUnfinished, now);
    const classified = projectId
      ? classifiedAll.filter((entry) => entry.agent.projectId === projectId)
      : classifiedAll;
    const sessions = projectId
      ? allUnfinished.filter((session) => session.projectId === projectId)
      : allUnfinished;

    const allSessionViews = new Map<string, SessionView>();
    for (const session of allUnfinished) {
      allSessionViews.set(session.id, toSessionView(session));
    }

    const internalAlerts = computeAlerts(
      sessions,
      classifiedAll,
      this.env.STOP_RULE_ROUNDS,
      now,
    );

    const sortedAgents = [...classified].sort(
      (a, b) =>
        ACTIVITY_RANK[a.activity] - ACTIVITY_RANK[b.activity] ||
        b.agent.lastSeenAt.getTime() - a.agent.lastSeenAt.getTime() ||
        compareIds(a.agent.id, b.agent.id),
    );
    const agentViews: AgentView[] = sortedAgents.slice(0, LIST_LIMIT).map((entry) => ({
      id: entry.agent.id,
      grantId: entry.agent.grantId,
      role: entry.agent.grant.role,
      hostname: entry.agent.hostname,
      workspace: entry.agent.workspace,
      project: entry.agent.project ? toProjectRef(entry.agent.project) : null,
      lastSeenAt: entry.agent.lastSeenAt.toISOString(),
      activity: entry.activity,
      session:
        entry.activity === 'WORKING' || entry.activity === 'STALE'
          ? (allSessionViews.get(entry.sessionId ?? '') ?? null)
          : null,
      waitChangeName: entry.activity === 'WAITING' ? entry.waitChangeName : null,
    }));

    const sortedUnfinished = [...sessions].sort(
      (a, b) => a.readyAt.getTime() - b.readyAt.getTime() || compareIds(a.id, b.id),
    );
    let sessionList: SessionView[];
    let sessionsTruncated: boolean;
    if (sortedUnfinished.length > LIST_LIMIT) {
      sessionList = sortedUnfinished.slice(0, LIST_LIMIT).map((session) => toSessionView(session));
      sessionsTruncated = true;
    } else {
      sessionList = sortedUnfinished.map((session) => toSessionView(session));
      if (includeFinished) {
        const finishedViews = finishedRows.map((session) => toSessionView(session));
        const combined = [...sessionList, ...finishedViews];
        if (combined.length > LIST_LIMIT) {
          sessionList = combined.slice(0, LIST_LIMIT);
          sessionsTruncated = true;
        } else {
          sessionList = combined;
          sessionsTruncated = false;
        }
      } else {
        sessionsTruncated = false;
      }
    }

    const alertViews = internalAlerts.slice(0, LIST_LIMIT).map(toAlertView);

    const activeGrantViews = activeGrants
      .slice(0, LIST_LIMIT)
      .map((grant) => this.toGrantView(grant));
    let grantList = activeGrantViews;
    let grantsTruncated = activeGrants.length > LIST_LIMIT;
    if (!grantsTruncated) {
      const combined = [
        ...activeGrantViews,
        ...revokedGrants.map((grant) => this.toGrantView(grant)),
      ];
      if (combined.length > LIST_LIMIT) {
        grantList = combined.slice(0, LIST_LIMIT);
        grantsTruncated = true;
      } else {
        grantList = combined;
      }
    }

    const criticalAlerts = internalAlerts.filter((alert) => alert.severity === 'critical').length;
    const warningAlerts = internalAlerts.filter((alert) => alert.severity === 'warning').length;

    return {
      serverTime: now.toISOString(),
      stopRuleRounds: this.env.STOP_RULE_ROUNDS,
      counts: {
        activeSessions: sessions.length,
        workingAgents: classified.filter((entry) => entry.activity === 'WORKING').length,
        waitingAgents: classified.filter((entry) => entry.activity === 'WAITING').length,
        ownerPending: sessions.filter((session) =>
          OWNER_PENDING_STATES.includes(session.state),
        ).length,
        criticalAlerts,
        warningAlerts,
      },
      truncated: {
        projects: projectRows.length > LIST_LIMIT,
        agents: classified.length > LIST_LIMIT,
        sessions: sessionsTruncated,
        alerts: internalAlerts.length > LIST_LIMIT,
        grants: grantsTruncated,
      },
      projects: projectRows.slice(0, LIST_LIMIT).map(toProjectRef),
      agents: agentViews,
      sessions: sessionList,
      alerts: alertViews,
      grants: grantList,
    };
  }

  async sessionDetail(rawSessionId: string): Promise<SessionDetail> {
    const parsedId = sessionIdSchema.safeParse(rawSessionId);
    if (!parsedId.success) {
      throw adminError(400, 'invalid_request', 'sessionId must be 1..64 characters');
    }
    const now = new Date();
    const session = await this.prisma.changeSession.findUnique({
      where: { id: parsedId.data },
      include: {
        project: { select: { id: true, slug: true, name: true } },
        holder: {
          include: { grant: { select: { role: true, revokedAt: true } } },
        },
        events: {
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: EVENT_LIMIT,
        },
      },
    });
    if (!session) {
      throw adminError(404, 'not_found', 'Session not found');
    }

    const stopRuleRounds = this.env.STOP_RULE_ROUNDS;
    let alertViews: AlertView[] = [];
    if (session.state !== 'DONE' && session.state !== 'DROPPED') {
      const [projectSessions, projectAgents] = await Promise.all([
        this.prisma.changeSession.findMany({
          where: { projectId: session.projectId, state: { notIn: ['DONE', 'DROPPED'] } },
          include: {
            project: { select: { id: true, slug: true, name: true } },
            holder: {
              include: { grant: { select: { role: true, revokedAt: true } } },
            },
          },
        }),
        this.prisma.agentInstance.findMany({
          where: { projectId: session.projectId, grant: { revokedAt: null } },
          include: {
            grant: { select: { role: true, revokedAt: true } },
            project: { select: { id: true, slug: true, name: true } },
          },
        }),
      ]);
      const classified = classifyAgents(projectAgents, projectSessions, now);
      alertViews = computeAlerts([session], classified, stopRuleRounds, now).map(toAlertView);
    }

    return {
      serverTime: now.toISOString(),
      stopRuleRounds,
      session: toSessionView(session),
      alerts: alertViews,
      events: session.events.map(serializeEvent),
    };
  }

  async releaseSession(rawSessionId: string, body: unknown): Promise<{ session: SessionView }> {
    return this.applySessionAction(rawSessionId, body, 'release');
  }

  async resumeSession(rawSessionId: string, body: unknown): Promise<{ session: SessionView }> {
    return this.applySessionAction(rawSessionId, body, 'resume');
  }

  async dropSession(rawSessionId: string, body: unknown): Promise<{ session: SessionView }> {
    return this.applySessionAction(rawSessionId, body, 'drop');
  }

  async revokeGrant(rawGrantId: string, body: unknown): Promise<GrantRevokeResponse> {
    const parsedId = grantIdSchema.safeParse(rawGrantId);
    if (!parsedId.success) {
      throw adminError(400, 'invalid_request', 'grantId must be 1..64 characters');
    }
    const parsedBody = grantRevokeBodySchema.safeParse(body);
    if (!parsedBody.success) {
      throw adminError(400, 'invalid_request', 'Request body must be a JSON object');
    }

    const result = await revokeGrantWithEffects(this.prisma, parsedId.data, {
      onChange: (event) => this.changeBus.publish(event),
      onError: (message, error) =>
        this.logger.error(message, error instanceof Error ? error.stack : String(error)),
    });
    if (!result) {
      throw adminError(404, 'not_found', 'Grant not found');
    }
    return {
      grantId: result.grantId,
      revokedAt: result.revokedAt.toISOString(),
      releasedSessions: result.releasedSessions,
    };
  }

  private async applySessionAction(
    rawSessionId: string,
    body: unknown,
    action: 'release' | 'resume' | 'drop',
  ): Promise<{ session: SessionView }> {
    const parsedId = sessionIdSchema.safeParse(rawSessionId);
    if (!parsedId.success) {
      throw adminError(400, 'invalid_request', 'sessionId must be 1..64 characters');
    }
    const schema =
      action === 'release'
        ? releaseBodySchema
        : action === 'resume'
          ? resumeBodySchema
          : dropBodySchema;
    const parsedBody = schema.safeParse(body);
    if (!parsedBody.success) {
      throw adminError(
        400,
        'invalid_request',
        action === 'release'
          ? 'expected is required; reason must be at most 500 characters without control characters'
          : 'expected and a 1..500 character reason without control characters are required',
      );
    }
    const { expected } = parsedBody.data;
    const reason = parsedBody.data.reason;
    const sessionId = parsedId.data;

    for (let attempt = 0; attempt < 20; attempt++) {
      const now = new Date();
      const session = await this.prisma.changeSession.findUnique({ where: { id: sessionId } });
      if (!session) {
        throw adminError(404, 'not_found', 'Session not found');
      }
      if (
        session.state !== expected.state ||
        session.round !== expected.round ||
        (session.holderId ?? null) !== expected.holderId
      ) {
        throw adminError(
          409,
          'session_changed',
          'Session has changed since it was loaded',
          { currentState: session.state },
        );
      }

      let targetState: ChangeState;
      let event: 'LEASE_RELEASED' | 'RESUMED' | 'DROPPED';
      let data: Prisma.ChangeSessionUncheckedUpdateManyInput;

      if (action === 'release') {
        if (!isHoldingState(session.state)) {
          throw adminError(409, 'invalid_state', 'Change is not held by an agent', {
            currentState: session.state,
          });
        }
        const lastAcquire = await this.prisma.sessionEvent.findFirst({
          where: { sessionId, event: 'ACQUIRED', fromState: { not: null } },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        });
        const resolved = lastAcquire?.fromState ?? fallbackReleaseState(session.state);
        if (resolved === null) {
          throw adminError(409, 'invalid_state', 'Cannot determine the previous state', {
            currentState: session.state,
          });
        }
        targetState = resolved;
        event = 'LEASE_RELEASED';
        data = {
          state: targetState,
          holderId: null,
          leaseExpiresAt: null,
          progressNote: null,
          progressUpdatedAt: null,
          readyAt: now,
          version: { increment: 1 },
        };
      } else if (action === 'resume') {
        const resumeState = session.resumeState;
        if (
          session.state !== 'BLOCKED' ||
          resumeState === null ||
          resumeState === 'BLOCKED' ||
          resumeState === 'DONE' ||
          resumeState === 'DROPPED'
        ) {
          throw adminError(409, 'invalid_state', 'Change cannot be resumed from this state', {
            currentState: session.state,
          });
        }
        targetState = resumeState;
        event = 'RESUMED';
        data = {
          state: targetState,
          consecutiveRejects: 0,
          blockReason: null,
          resumeState: null,
          holderId: null,
          leaseExpiresAt: null,
          progressNote: null,
          progressUpdatedAt: null,
          readyAt: now,
          version: { increment: 1 },
        };
      } else {
        if (session.state === 'DONE' || session.state === 'DROPPED') {
          throw adminError(409, 'invalid_state', 'Change is already finished', {
            currentState: session.state,
          });
        }
        targetState = 'DROPPED';
        event = 'DROPPED';
        data = {
          state: targetState,
          resumeState: null,
          holderId: null,
          leaseExpiresAt: null,
          progressNote: null,
          progressUpdatedAt: null,
          readyAt: now,
          version: { increment: 1 },
        };
      }

      const applied = await this.prisma.$transaction(async (tx) => {
        const { count } = await tx.changeSession.updateMany({
          where: { id: session.id, version: session.version },
          data,
        });
        if (count !== 1) return false;
        await tx.sessionEvent.create({
          data: {
            sessionId: session.id,
            event,
            fromState: session.state,
            toState: targetState,
            round: session.round,
            commitSha: session.expectedSha,
            reportFile: session.reportFile,
            summary: reason ?? null,
            agentId: null,
          },
        });
        return true;
      });
      if (!applied) continue;

      this.changeBus.publish({
        projectId: session.projectId,
        changeName: session.changeName,
        state: targetState,
        version: session.version + 1,
      });
      if (action === 'resume' && isOwnerNotifyState(targetState)) {
        this.notifications.notifyOwner({
          projectId: session.projectId,
          changeName: session.changeName,
          round: session.round,
          state: targetState,
        });
      }

      const updated = await this.prisma.changeSession.findUniqueOrThrow({
        where: { id: session.id },
        include: {
          project: { select: { id: true, slug: true, name: true } },
          holder: { include: { grant: { select: { role: true, revokedAt: true } } } },
        },
      });
      return { session: toSessionView(updated) };
    }

    throw new Error(`Could not ${action} session ${sessionId} after 20 attempts`);
  }

  private async authenticate(
    headers: Record<string, string | string[] | undefined>,
  ): Promise<AdminSession & { user: { id: string; username: string } }> {
    const token = parseCookies(headerValue(headers, 'cookie'))[ADMIN_COOKIE_NAME];
    if (!token) throw unauthorized();
    const session = await this.prisma.adminSession.findUnique({
      where: { tokenHash: sha256(token) },
      include: { user: { select: { id: true, username: true } } },
    });
    if (!session || session.expiresAt.getTime() <= Date.now()) {
      throw unauthorized();
    }
    return session;
  }

  private buildCookie(token: string, maxAgeSeconds: number): string {
    const secure = this.env.PUBLIC_BASE_URL.startsWith('https://') ? '; Secure' : '';
    return `${ADMIN_COOKIE_NAME}=${token}; Path=/api/admin; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${secure}`;
  }

  private toGrantView(grant: {
    id: string;
    role: AgentRole;
    createdAt: Date;
    lastSeenAt: Date;
    revokedAt: Date | null;
    client: { name: string };
    user: { username: string };
    _count: { agents: number };
  }): GrantView {
    return {
      id: grant.id,
      clientName: grant.client.name,
      username: grant.user.username,
      role: grant.role,
      agentCount: grant._count.agents,
      createdAt: grant.createdAt.toISOString(),
      lastSeenAt: grant.lastSeenAt.toISOString(),
      revokedAt: grant.revokedAt ? grant.revokedAt.toISOString() : null,
    };
  }
}
