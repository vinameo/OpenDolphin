import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.startsWith('.') &&
      specifier.endsWith('.js') &&
      context.parentURL?.startsWith('file:')
    ) {
      const candidate = new URL(`${specifier.slice(0, -3)}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) {
        return { url: candidate.href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});

const { createPrismaClient } = await import(
  new URL('../../src/prisma/client.ts', import.meta.url).href
);
const { heartbeatChangeSession } = await import(
  new URL('../../src/coordinator/heartbeat.ts', import.meta.url).href
);

interface HeartbeatFixtureInput {
  agentId: string;
  changeName: string;
  note?: string;
}

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
const input = JSON.parse(Buffer.concat(chunks).toString()) as HeartbeatFixtureInput;
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL is required');

const leaseMs = 120 * 60 * 1000;
const db = createPrismaClient(databaseUrl);
try {
  const agent = await db.agentInstance.findUniqueOrThrow({ where: { id: input.agentId } });
  const outcome = await heartbeatChangeSession(
    db,
    agent,
    input.changeName,
    leaseMs,
    input.note,
  );
  process.stdout.write(
    JSON.stringify({
      pid: process.pid,
      ok: outcome.ok,
      ...(outcome.ok
        ? { leaseExpiresAt: outcome.leaseExpiresAt.toISOString() }
        : { code: outcome.code }),
    }),
  );
} finally {
  await db.$disconnect();
}
