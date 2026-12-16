import { Inject, Injectable } from '@nestjs/common';
import { Tool, type McpContext } from '@nestjs/mcp';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { ENV, type Env } from '../../config/env.js';
import { Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import {
  normalizeRepoUrl,
  projectIdentity,
  RepoUrlError,
} from '../../projects/normalize-repo-url.js';
import { grantIdFromContext, toolError } from './tool-result.js';

const registerSchema = z.object({
  repoUrl: z.string().min(1).max(500),
  hostname: z.string().min(1).max(200),
  workspace: z.string().min(1).max(500),
  baseBranch: z.string().min(1).max(200),
  mergeBranch: z.string().min(1).max(200),
});

@Injectable()
export class CommonToolsService {
  constructor(
    private readonly prisma: PrismaService,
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
  ): Promise<Record<string, string> | CallToolResult> {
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
          data: { grantId, hostname: input.hostname, workspace: input.workspace },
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
    if (agent.lastSeenAt.getTime() !== now.getTime()) {
      agent = await this.prisma.agentInstance.update({
        where: { id: agent.id },
        data: { lastSeenAt: now },
      });
    }
    await this.prisma.oAuthGrant.update({
      where: { id: grantId },
      data: { lastSeenAt: now },
    });

    return { agentId: agent.id, projectId: project.id, projectSlug: project.slug };
  }
}
