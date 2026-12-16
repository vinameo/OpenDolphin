import Database from 'better-sqlite3';
import type { CodeExchangeStore } from '../../src/auth/code-exchange.js';

type CodeExchangeModule = typeof import('../../src/auth/code-exchange.js');
const codeExchange = await import(
  new URL('../../src/auth/code-exchange.ts', import.meta.url).href
) as CodeExchangeModule;
const { claimAuthorizationCode, CodeExchangeError } = codeExchange;

interface RawRequestRow {
  id: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  role: 'WORKER' | 'REVIEWER';
  resource: string;
  userId: string | null;
  username: string | null;
  expiresAt: unknown;
}

interface ExchangeInput {
  code: string;
  clientId: string;
  redirectUri: string;
  codeVerifier: string;
}

function parseDate(value: unknown): Date {
  if (value instanceof Date) return value;
  if (typeof value === 'number') return new Date(value);
  const text = String(value);
  if (/^\d+$/.test(text)) return new Date(Number(text));
  return new Date(text);
}

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
const input = JSON.parse(Buffer.concat(chunks).toString()) as ExchangeInput;
const file = process.env.DATABASE_URL?.replace(/^file:/, '');
if (!file) throw new Error('DATABASE_URL is required');

const db = new Database(file, { timeout: 5000 });
db.pragma('busy_timeout = 5000');

const store: CodeExchangeStore = {
  findRequest: async (codeHash) => {
    const row = db
      .prepare(
        `SELECT r.id, r.clientId, r.redirectUri, r.codeChallenge, r.role, r.resource,
                r.userId, r.expiresAt, u.username
         FROM OAuthRequest r LEFT JOIN User u ON u.id = r.userId
         WHERE r.codeHash = ?`,
      )
      .get(codeHash) as RawRequestRow | undefined;
    if (!row) return null;
    return { ...row, expiresAt: parseDate(row.expiresAt) };
  },
  deleteRequest: async (id, codeHash, now) => {
    const row = db
      .prepare('SELECT expiresAt FROM OAuthRequest WHERE id = ? AND codeHash = ?')
      .get(id, codeHash) as { expiresAt: unknown } | undefined;
    if (!row || parseDate(row.expiresAt).getTime() <= now.getTime()) return 0;
    return db
      .prepare('DELETE FROM OAuthRequest WHERE id = ? AND codeHash = ?')
      .run(id, codeHash).changes;
  },
};

let output: { ok: boolean; code?: string };
try {
  await claimAuthorizationCode(store, input);
  output = { ok: true };
} catch (error) {
  if (error instanceof CodeExchangeError) {
    output = { ok: false, code: 'invalid_grant' };
  } else {
    db.close();
    throw error;
  }
}
db.close();
process.stdout.write(JSON.stringify(output));
