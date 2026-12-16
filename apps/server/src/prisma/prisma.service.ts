import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { ENV, type Env } from '../config/env.js';
import { PrismaClient } from '../generated/prisma/client.js';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  constructor(@Inject(ENV) env: Env) {
    super({
      adapter: new PrismaBetterSqlite3({ url: env.DATABASE_URL, timeout: 5000 }),
    });
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
    // Readers can read while another process writes. Every connection to the file gets WAL.
    await this.$queryRawUnsafe('PRAGMA journal_mode = WAL');
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
