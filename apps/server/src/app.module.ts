import { type DynamicModule, Module } from '@nestjs/common';
import type { Env } from './config/env.js';
import { HealthController } from './health/health.controller.js';

/** Injection token of the validated environment. */
export const ENV = Symbol('ENV');

@Module({})
export class AppModule {
  static forRoot(env: Env): DynamicModule {
    return {
      module: AppModule,
      global: true,
      controllers: [HealthController],
      providers: [{ provide: ENV, useValue: env }],
      exports: [ENV],
    };
  }
}
