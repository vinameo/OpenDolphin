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

type CodeExchangeModule = typeof import('../../src/auth/code-exchange.js');
type CodeStoreModule = typeof import('../../src/auth/prisma-code-store.js');
type PrismaClientModule = typeof import('../../src/prisma/client.js');

const codeExchange = await import(
  new URL('../../src/auth/code-exchange.ts', import.meta.url).href
) as CodeExchangeModule;
const codeStore = await import(
  new URL('../../src/auth/prisma-code-store.ts', import.meta.url).href
) as CodeStoreModule;
const prismaClient = await import(
  new URL('../../src/prisma/client.ts', import.meta.url).href
) as PrismaClientModule;

const { claimAuthorizationCode, CodeExchangeError } = codeExchange;

interface ExchangeInput {
  code: string;
  clientId: string;
  redirectUri: string;
  codeVerifier: string;
}

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
const input = JSON.parse(Buffer.concat(chunks).toString()) as ExchangeInput;
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL is required');

const db = prismaClient.createPrismaClient(databaseUrl);
let output: { ok: boolean; code?: string };
try {
  await claimAuthorizationCode(codeStore.createPrismaCodeExchangeStore(db), input);
  output = { ok: true };
} catch (error) {
  if (error instanceof CodeExchangeError) {
    output = { ok: false, code: 'invalid_grant' };
  } else {
    throw error;
  }
} finally {
  await db.$disconnect();
}
process.stdout.write(JSON.stringify(output));
