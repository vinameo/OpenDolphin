import { Inject, Injectable } from '@nestjs/common';
import { Tool, type McpContext } from '@nestjs/mcp';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { ENV, type Env } from '../../config/env.js';
import { CHANGE_NAME_PATTERN, gitStateSchema } from '../../coordinator/git-state.js';
import { SessionService } from '../../coordinator/session.service.js';
import { serializeSession } from '../../coordinator/session-view.js';
import { Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import {
  normalizeRepoUrl,
  projectIdentity,
  RepoUrlError,
} from '../../projects/normalize-repo-url.js';
import { AgentContextService } from './agent-context.service.js';
import { grantIdFromContext, toolError } from './tool-result.js';

const registerSchema = z.object({
  repoUrl: z.string().min(1).max(500),
  hostname: z.string().min(1).max(200),
  workspace: z.string().min(1).max(500),
  baseBranch: z.string().min(1).max(200),
  mergeBranch: z.string().min(1).max(200),
  gitState: gitStateSchema.optional(),
});

const statusSchema = z.object({
  agentId: z.string().min(1),
  changeName: z.string().regex(CHANGE_NAME_PATTERN).max(100).optional(),
  history: z.boolean().optional(),
});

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
}
