import { type DynamicModule, Module } from '@nestjs/common';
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
      controllers: [HealthController],
      providers: [PrismaService, { provide: ENV, useValue: env }],
      exports: [ENV, PrismaService],
    };
  }
}
