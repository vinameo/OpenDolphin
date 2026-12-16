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
const { acquireChange } = await import(
  new URL('../../src/coordinator/session-claims.ts', import.meta.url).href
);

interface AcquireInput {
  agentId: string;
  role: 'WORKER' | 'REVIEWER';
  changeName?: string;
}

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
const input = JSON.parse(Buffer.concat(chunks).toString()) as AcquireInput;
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL is required');

const leaseMs = 120 * 60 * 1000;
const db = createPrismaClient(databaseUrl);
try {
  const agent = await db.agentInstance.findUniqueOrThrow({ where: { id: input.agentId } });
  const outcome = await acquireChange(db, agent, input.role, input.changeName, leaseMs);
  process.stdout.write(
    JSON.stringify({
      pid: process.pid,
      claimed: outcome.claimed,
      changeName: outcome.session?.changeName ?? null,
      state: outcome.session?.state ?? null,
    }),
  );
} finally {
  await db.$disconnect();
}
