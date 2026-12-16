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
const { handoffChange } = await import(
  new URL('../../src/coordinator/handoff.ts', import.meta.url).href
);
const { acquireChange } = await import(
  new URL('../../src/coordinator/session-claims.ts', import.meta.url).href
);

interface Input {
  workerAgentId: string;
  reviewerAgentId: string;
  handoff: {
    changeName: string;
    branch: string;
    commitSha: string;
    event: string;
    round: number;
    reportFile: string;
    summary: string;
  };
}

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
const input = JSON.parse(Buffer.concat(chunks).toString()) as Input;
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL is required');

const db = createPrismaClient(databaseUrl);
try {
  const worker = await db.agentInstance.findUniqueOrThrow({
    where: { id: input.workerAgentId },
  });
  const reviewer = await db.agentInstance.findUniqueOrThrow({
    where: { id: input.reviewerAgentId },
  });
  const handed = await handoffChange(db, worker, 'WORKER', input.handoff);
  const acquired = await acquireChange(
    db,
    reviewer,
    'REVIEWER',
    input.handoff.changeName,
    120 * 60 * 1000,
  );
  process.stdout.write(
    JSON.stringify({
      pid: process.pid,
      handoff: handed.ok
        ? { ok: true, state: handed.state }
        : { ok: false, code: handed.code },
      acquire: { claimed: acquired.claimed },
    }),
  );
} finally {
  await db.$disconnect();
}
