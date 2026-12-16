import { Module } from '@nestjs/common';
import { AgentContextService } from './agent-context.service.js';
import { CommonToolsService } from './common-tools.service.js';

@Module({
  providers: [AgentContextService, CommonToolsService],
  exports: [AgentContextService],
})
export class CommonToolsModule {}
