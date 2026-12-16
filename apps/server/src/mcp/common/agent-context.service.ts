import { Injectable } from '@nestjs/common';
import type { AgentInstance, AgentRole } from '../../generated/prisma/client.js';
import { SessionService } from '../../coordinator/session.service.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { toolError } from './tool-result.js';

export type AgentLookup =
  | { ok: true; agent: AgentInstance; role: AgentRole }
  | { ok: false; error: ReturnType<typeof toolError> };

@Injectable()
export class AgentContextService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: SessionService,
  ) {}

  async requireAgent(agentId: string, grantId: string): Promise<AgentLookup> {
    const agent = await this.prisma.agentInstance.findUnique({
      where: { id: agentId },
      include: { grant: { select: { role: true } } },
    });
    if (!agent || agent.grantId !== grantId) {
      return {
        ok: false,
        error: toolError('UNKNOWN_AGENT', 'Unknown agent; call dolphin_register again'),
      };
    }
    const now = new Date();
    await this.prisma.agentInstance.update({
      where: { id: agent.id },
      data: { lastSeenAt: now },
    });
    await this.prisma.oAuthGrant.update({
      where: { id: grantId },
      data: { lastSeenAt: now },
    });
    await this.sessions.renewLeasesForAgent(agent.id, agent.projectId);
    return { ok: true, agent, role: agent.grant.role };
  }
}
