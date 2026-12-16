import { type DynamicModule, Module } from '@nestjs/common';
import { McpModule } from '@nestjs/mcp';
import { AuthModule } from './auth/auth.module.js';
import { DolphinTokenVerifier } from './auth/dolphin-token-verifier.js';
import { ENV, type Env } from './config/env.js';
import {
  ChangeEventBus,
  InMemoryChangeEventBus,
} from './coordinator/change-event-bus.js';
import { TurnController } from './coordinator/turn.controller.js';
import { TurnService } from './coordinator/turn.service.js';
import { HealthController } from './health/health.controller.js';
import { CommonToolsModule } from './mcp/common/common-tools.module.js';
import { NotificationsModule } from './notifications/notifications.module.js';
import { PrismaService } from './prisma/prisma.service.js';

export { ENV };

function mcpEndpoint(role: 'worker' | 'reviewer', env: Env): DynamicModule {
  const scope = `dolphin:${role}`;
  return McpModule.forRoot({
    name: `dolphin-${role}`,
    version: '0.1.0',
    path: `${role}/mcp`,
    include: [CommonToolsModule],
    imports: [AuthModule],
    auth: {
      verifier: DolphinTokenVerifier,
      resource: `${env.PUBLIC_BASE_URL}/${role}/mcp`,
      authorizationServers: [env.PUBLIC_BASE_URL],
      requiredScopes: [scope],
      scopesSupported: [scope],
    },
  });
}

@Module({})
export class AppModule {
  static forRoot(env: Env): DynamicModule {
    return {
      module: AppModule,
      global: true,
      imports: [AuthModule, CommonToolsModule, NotificationsModule, mcpEndpoint('worker', env), mcpEndpoint('reviewer', env)],
      controllers: [HealthController, TurnController],
      providers: [
        PrismaService,
        TurnService,
        { provide: ChangeEventBus, useClass: InMemoryChangeEventBus },
        { provide: ENV, useValue: env },
      ],
      exports: [ENV, PrismaService, ChangeEventBus],
    };
  }
}
