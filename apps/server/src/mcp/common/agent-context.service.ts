import { Injectable } from '@nestjs/common';
import type { AgentInstance } from '../../generated/prisma/client.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { toolError } from './tool-result.js';

export type AgentLookup =
  | { ok: true; agent: AgentInstance }
  | { ok: false; error: ReturnType<typeof toolError> };

@Injectable()
export class AgentContextService {
  constructor(private readonly prisma: PrismaService) {}

  async requireAgent(agentId: string, grantId: string): Promise<AgentLookup> {
    const agent = await this.prisma.agentInstance.findUnique({ where: { id: agentId } });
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
    return { ok: true, agent };
  }
}
