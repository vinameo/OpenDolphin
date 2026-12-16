import { Inject, Injectable } from '@nestjs/common';
import { Tool, type McpContext } from '@nestjs/mcp';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { ENV, type Env } from '../../config/env.js';
import { CHANGE_NAME_PATTERN, gitStateSchema } from '../../coordinator/git-state.js';
import { validateProgressNote } from '../../coordinator/heartbeat.js';
import { SessionService, type AcquireOutcome } from '../../coordinator/session.service.js';
import { serializeSession, untrustedText } from '../../coordinator/session-view.js';
import { findTurn, toTurnResponse } from '../../coordinator/turn.js';
import { createWaitTicket, WAIT_TICKET_TTL_MS } from '../../coordinator/wait-ticket.js';
import { Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import {
  normalizeRepoUrl,
  projectIdentity,
  RepoUrlError,
} from '../../projects/normalize-repo-url.js';
import { AgentContextService } from './agent-context.service.js';
import { grantIdFromContext, toolError } from './tool-result.js';

const SINGLE_LINE_SAFE = /^[^\u0000-\u001f\u007f]+$/;
const agentIdSchema = z.string().min(1).max(64);

const registerSchema = z.object({
  repoUrl: z.string().min(1).max(500).regex(SINGLE_LINE_SAFE),
  hostname: z.string().min(1).max(200).regex(SINGLE_LINE_SAFE),
  workspace: z.string().min(1).max(500).regex(SINGLE_LINE_SAFE),
  baseBranch: z.string().min(1).max(200).regex(SINGLE_LINE_SAFE),
  mergeBranch: z.string().min(1).max(200).regex(SINGLE_LINE_SAFE),
  gitState: gitStateSchema.optional(),
});

const statusSchema = z.object({
  agentId: agentIdSchema,
  changeName: z.string().regex(CHANGE_NAME_PATTERN).max(100).optional(),
  history: z.boolean().optional(),
});

const changeNameSchema = z.string().regex(CHANGE_NAME_PATTERN).max(100);

const waitSchema = z.object({
  agentId: agentIdSchema,
  changeName: changeNameSchema.optional(),
});

const acquireSchema = z.object({
  agentId: agentIdSchema,
  changeName: changeNameSchema.optional(),
});

const heartbeatSchema = z.object({
  agentId: agentIdSchema,
  changeName: changeNameSchema,
  note: z.string().optional(),
});

const controlSchema = z.object({
  agentId: agentIdSchema,
  changeName: changeNameSchema,
  action: z.enum(['RELEASE', 'BLOCK', 'RESUME', 'DROP']),
  reason: z.string().min(1).max(1000),
});

const handoffSchema = gitStateSchema.extend({
  agentId: agentIdSchema,
  summary: z.string().min(5).max(1000),
});

function acquirePayload(outcome: AcquireOutcome): Record<string, unknown> {
  if (!outcome.session) return { claimed: false };
  const session = outcome.session;
  const leaseExpiresAt = outcome.claimed
    ? outcome.leaseExpiresAt
    : session.leaseExpiresAt;
  return {
    claimed: outcome.claimed,
    changeName: session.changeName,
    branch: session.branch,
    state: session.state,
    round: session.round,
    expectedSha: session.expectedSha,
    reportFile: session.reportFile,
    summary: session.summary === null ? null : untrustedText(session.summary),
    leaseExpiresAt: leaseExpiresAt ? leaseExpiresAt.toISOString() : null,
  };
}

@Injectable()
export class CommonToolsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: SessionService,
    private readonly agentContext: AgentContextService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  @Tool({
    name: 'dolphin_register',
    description: 'Register this agent window and return its agentId',
    inputSchema: registerSchema,
  })
  async register(
    input: z.infer<typeof registerSchema>,
    ctx: McpContext,
  ): Promise<Record<string, unknown> | CallToolResult> {
    const grantId = grantIdFromContext(ctx);

    let normalizedRepo: string;
    try {
      normalizedRepo = normalizeRepoUrl(input.repoUrl);
    } catch (error) {
      if (error instanceof RepoUrlError) {
        return toolError('INVALID_ARGUMENT', error.message);
      }
      throw error;
    }

    let project = await this.prisma.project.findUnique({ where: { normalizedRepo } });
    if (!project) {
      if (this.env.PROJECT_POLICY === 'STRICT') {
        return toolError('PROJECT_NOT_ALLOWED', `Repository ${normalizedRepo} is not registered`);
      }
      const { slug, name } = projectIdentity(normalizedRepo);
      try {
        project = await this.prisma.project.create({
          data: {
            slug,
            name,
            normalizedRepo,
            baseBranch: input.baseBranch,
            mergeBranch: input.mergeBranch,
          },
        });
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          project = await this.prisma.project.findUnique({ where: { normalizedRepo } });
          if (!project) throw error;
        } else {
          throw error;
        }
      }
    }

    const now = new Date();
    const key = {
      grantId_hostname_workspace: {
        grantId,
        hostname: input.hostname,
        workspace: input.workspace,
      },
    };
    let agent = await this.prisma.agentInstance.findUnique({ where: key });
    if (!agent) {
      try {
        agent = await this.prisma.agentInstance.create({
          data: {
            grantId,
            projectId: project.id,
            hostname: input.hostname,
            workspace: input.workspace,
          },
        });
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          agent = await this.prisma.agentInstance.findUnique({ where: key });
          if (!agent) throw error;
        } else {
          throw error;
        }
      }
    }
    if (agent.projectId !== null && agent.projectId !== project.id) {
      await this.sessions.releaseAllForAgentInProject(agent.id, agent.projectId);
    }
    if (agent.lastSeenAt.getTime() !== now.getTime() || agent.projectId !== project.id) {
      agent = await this.prisma.agentInstance.update({
        where: { id: agent.id },
        data: { lastSeenAt: now, projectId: project.id },
      });
    }
    await this.prisma.oAuthGrant.update({
      where: { id: grantId },
      data: { lastSeenAt: now },
    });

    if (!input.gitState) {
      return { agentId: agent.id, projectId: project.id, projectSlug: project.slug };
    }

    const synced = await this.sessions.syncFromGit(project.id, agent.id, input.gitState);
    return {
      agentId: agent.id,
      projectId: project.id,
      projectSlug: project.slug,
      session: serializeSession(synced.session),
      ...(synced.drift ? { drift: synced.drift } : {}),
    };
  }

  @Tool({
    name: 'dolphin_status',
    description: 'List unfinished changes or show one change and its history',
    inputSchema: statusSchema,
  })
  async status(
    input: z.infer<typeof statusSchema>,
    ctx: McpContext,
  ): Promise<Record<string, unknown> | CallToolResult> {
    const grantId = grantIdFromContext(ctx);
    const lookup = await this.agentContext.requireAgent(input.agentId, grantId);
    if (!lookup.ok) return lookup.error;

    return this.sessions.status(lookup.agent.id, input.changeName, input.history ?? false);
  }

  @Tool({
    name: 'dolphin_wait',
    description: 'Return immediately what this agent should do next; issues a wait ticket when waiting',
    inputSchema: waitSchema,
  })
  async wait(
    input: z.infer<typeof waitSchema>,
    ctx: McpContext,
  ): Promise<Record<string, unknown> | CallToolResult> {
    const grantId = grantIdFromContext(ctx);
    const lookup = await this.agentContext.requireAgent(input.agentId, grantId);
    if (!lookup.ok) return lookup.error;
    if (lookup.role === 'WORKER' && input.changeName === undefined) {
      return toolError('INVALID_ARGUMENT', 'changeName is required for Worker');
    }

    const waitChangeName = input.changeName ?? null;
    const snapshot = await findTurn(
      this.prisma,
      { id: lookup.agent.id, projectId: lookup.agent.projectId },
      lookup.role,
      waitChangeName,
      new Date(),
    );
    const turnUrl = `${this.env.PUBLIC_BASE_URL}/api/turn`;
    if (snapshot.status !== 'WAIT') {
      return { ...toTurnResponse(snapshot, turnUrl) };
    }

    const { ticket, hash } = createWaitTicket();
    await this.prisma.agentInstance.update({
      where: { id: lookup.agent.id },
      data: {
        waitTicketHash: hash,
        waitTicketExpiresAt: new Date(Date.now() + WAIT_TICKET_TTL_MS),
        waitChangeName,
      },
    });
    return { ...toTurnResponse(snapshot, turnUrl, ticket) };
  }

  @Tool({
    name: 'dolphin_acquire',
    description: 'Claim the next change that is ready for this agent',
    inputSchema: acquireSchema,
  })
  async acquire(
    input: z.infer<typeof acquireSchema>,
    ctx: McpContext,
  ): Promise<Record<string, unknown> | CallToolResult> {
    const grantId = grantIdFromContext(ctx);
    const lookup = await this.agentContext.requireAgent(input.agentId, grantId);
    if (!lookup.ok) return lookup.error;
    if (lookup.role === 'WORKER' && input.changeName === undefined) {
      return toolError('INVALID_ARGUMENT', 'changeName is required for Worker');
    }

    const outcome = await this.sessions.acquire(lookup.agent, lookup.role, input.changeName);
    return acquirePayload(outcome);
  }

  @Tool({
    name: 'dolphin_heartbeat',
    description: 'Renew the lease on the change this agent is holding',
    inputSchema: heartbeatSchema,
  })
  async heartbeat(
    input: z.infer<typeof heartbeatSchema>,
    ctx: McpContext,
  ): Promise<Record<string, unknown> | CallToolResult> {
    const validNote = validateProgressNote(input.note);
    if (!validNote.ok) {
      return toolError('INVALID_ARGUMENT', validNote.message);
    }
    const grantId = grantIdFromContext(ctx);
    const lookup = await this.agentContext.requireAgent(input.agentId, grantId);
    if (!lookup.ok) return lookup.error;

    const outcome = await this.sessions.heartbeat(lookup.agent, input.changeName, input.note);
    if (!outcome.ok) {
      if (outcome.code === 'INVALID_ARGUMENT') {
        return toolError('INVALID_ARGUMENT', outcome.message);
      }
      return toolError('LEASE_LOST', 'This agent no longer holds the change');
    }
    return { leaseExpiresAt: outcome.leaseExpiresAt.toISOString() };
  }

  @Tool({
    name: 'dolphin_handoff',
    description: 'Hand over the current change to the next role or the owner',
    inputSchema: handoffSchema,
  })
  async handoff(
    input: z.infer<typeof handoffSchema>,
    ctx: McpContext,
  ): Promise<Record<string, unknown> | CallToolResult> {
    const grantId = grantIdFromContext(ctx);
    const lookup = await this.agentContext.requireAgent(input.agentId, grantId);
    if (!lookup.ok) return lookup.error;

    const outcome = await this.sessions.handoff(lookup.agent, lookup.role, input);
    if (!outcome.ok) {
      if (outcome.code === 'INVALID_TRANSITION') {
        return toolError(
          'INVALID_TRANSITION',
          `Event ${input.event} is not allowed from ${outcome.currentState ?? 'this state'}`,
          outcome.currentState,
        );
      }
      if (outcome.code === 'LEASE_LOST') {
        return toolError('LEASE_LOST', 'This agent no longer holds the change');
      }
      if (outcome.code === 'STALE_ROUND') {
        return toolError('STALE_ROUND', `Round ${input.round} is older than the current round`);
      }
      return toolError(
        'INVALID_ARGUMENT',
        outcome.message ?? `Change ${input.changeName} does not exist`,
      );
    }
    return {
      state: outcome.state,
      round: outcome.round,
      nextTurn: outcome.nextTurn,
    };
  }

  @Tool({
    name: 'dolphin_control',
    description: 'Release or otherwise control the change this agent is holding',
    inputSchema: controlSchema,
  })
  async control(
    input: z.infer<typeof controlSchema>,
    ctx: McpContext,
  ): Promise<Record<string, unknown> | CallToolResult> {
    const grantId = grantIdFromContext(ctx);
    const lookup = await this.agentContext.requireAgent(input.agentId, grantId);
    if (!lookup.ok) return lookup.error;

    if (input.action !== 'RELEASE') {
      const outcome = await this.sessions.control(
        lookup.agent,
        lookup.role,
        input.changeName,
        input.action,
        input.reason,
      );
      if (!outcome.ok) {
        if (outcome.code === 'INVALID_ARGUMENT') {
          return toolError(
            'INVALID_ARGUMENT',
            outcome.message ?? `Change ${input.changeName} does not exist`,
          );
        }
        return toolError(
          'INVALID_TRANSITION',
          outcome.message ?? `Action ${input.action} is not allowed`,
          outcome.currentState,
        );
      }
      return { changeName: input.changeName, state: outcome.state };
    }

    const projectId = lookup.agent.projectId;
    if (projectId === null) {
      return toolError('INVALID_ARGUMENT', 'Agent has no project');
    }
    const session = await this.prisma.changeSession.findUnique({
      where: { projectId_changeName: { projectId, changeName: input.changeName } },
      select: { id: true },
    });
    if (!session) {
      return toolError('INVALID_ARGUMENT', `Change ${input.changeName} does not exist`);
    }

    const outcome = await this.sessions.release(session.id, lookup.agent.id, input.reason);
    if (!outcome.ok) {
      if (outcome.code === 'LEASE_LOST') {
        return toolError('LEASE_LOST', 'This agent no longer holds the change');
      }
      return toolError(
        'INVALID_TRANSITION',
        'This change is not held by anyone',
        outcome.currentState,
      );
    }
    return { changeName: outcome.session.changeName, state: outcome.session.state };
  }
}
