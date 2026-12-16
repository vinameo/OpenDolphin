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
const { controlChange } = await import(
  new URL('../../src/coordinator/control.ts', import.meta.url).href
);

interface ControlFixtureInput {
  agentId: string;
  role: 'WORKER' | 'REVIEWER';
  changeName: string;
  action: 'BLOCK' | 'RESUME' | 'DROP';
  reason: string;
}

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
const input = JSON.parse(Buffer.concat(chunks).toString()) as ControlFixtureInput;
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL is required');

const db = createPrismaClient(databaseUrl);
try {
  const agent = await db.agentInstance.findUniqueOrThrow({ where: { id: input.agentId } });
  const outcome = await controlChange(
    db,
    agent,
    input.role,
    input.changeName,
    input.action,
    input.reason,
  );
  process.stdout.write(JSON.stringify({ pid: process.pid, ...outcome }));
} finally {
  await db.$disconnect();
}
