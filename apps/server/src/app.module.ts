import { type DynamicModule, Module } from '@nestjs/common';
import { LoginThrottleService } from './auth/login-throttle.service.js';
import { AuthorizationServerMetadataController, OAuthController } from './auth/oauth.controller.js';
import { OAuthService } from './auth/oauth.service.js';
import { ENV, type Env } from './config/env.js';
import { HealthController } from './health/health.controller.js';
import { PrismaService } from './prisma/prisma.service.js';

export { ENV };

@Module({})
export class AppModule {
  static forRoot(env: Env): DynamicModule {
    return {
      module: AppModule,
      global: true,
      controllers: [
        HealthController,
        AuthorizationServerMetadataController,
        OAuthController,
      ],
      providers: [
        PrismaService,
        LoginThrottleService,
        OAuthService,
        { provide: ENV, useValue: env },
      ],
      exports: [ENV, PrismaService],
    };
  }
}
