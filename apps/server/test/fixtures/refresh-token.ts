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

type RefreshModule = typeof import('../../src/auth/refresh-token.js');
type PrismaClientModule = typeof import('../../src/prisma/client.js');

const refresh = await import(
  new URL('../../src/auth/refresh-token.ts', import.meta.url).href
) as RefreshModule;
const prismaClient = await import(
  new URL('../../src/prisma/client.ts', import.meta.url).href
) as PrismaClientModule;

interface RefreshInput {
  refreshToken: string;
  clientId?: string;
}

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
const input = JSON.parse(Buffer.concat(chunks).toString()) as RefreshInput;
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL is required');

const db = prismaClient.createPrismaClient(databaseUrl);
let output: { ok: true; refreshToken: string } | { ok: false; description: string };
try {
  const result = await refresh.redeemRefreshToken(db, input.refreshToken, input.clientId);
  output = result.ok
    ? { ok: true, refreshToken: result.refreshToken }
    : { ok: false, description: result.description };
} finally {
  await db.$disconnect();
}
process.stdout.write(JSON.stringify(output));
