import { Module } from '@nestjs/common';
import { SessionService } from '../../coordinator/session.service.js';
import { NotificationsModule } from '../../notifications/notifications.module.js';
import { AgentContextService } from './agent-context.service.js';
import { CommonToolsService } from './common-tools.service.js';

@Module({
  imports: [NotificationsModule],
  providers: [AgentContextService, SessionService, CommonToolsService],
  exports: [AgentContextService, SessionService],
})
export class CommonToolsModule {}
