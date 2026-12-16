import { z } from 'zod';

const LOCAL_HOSTS = ['localhost', '127.0.0.1'];
const SAMPLE_SECRET = /change.?me|example|placeholder|your.?(jwt.?)?secret/i;

const publicBaseUrl = z.string().min(1, 'is required').transform((value, ctx) => {
  const url = URL.canParse(value) ? new URL(value) : null;
  if (!url || !['http:', 'https:'].includes(url.protocol)) {
    ctx.addIssue({ code: 'custom', message: 'must be an http(s) URL' });
    return z.NEVER;
  }
  if (url.protocol === 'http:' && !LOCAL_HOSTS.includes(url.hostname)) {
    ctx.addIssue({ code: 'custom', message: 'must use https unless the host is localhost or 127.0.0.1' });
    return z.NEVER;
  }
  // It is the token issuer and the prefix of every resource URL, so it has to be an origin and nothing more.
  if (url.href !== `${url.origin}/`) {
    ctx.addIssue({ code: 'custom', message: 'must not contain a path, query or credentials' });
    return z.NEVER;
  }
  return url.origin;
});

const jwtSecret = z.string()
  .min(32, 'must have at least 32 characters (openssl rand -hex 32)')
  .refine((s) => !SAMPLE_SECRET.test(s) && new Set(s).size >= 8, 'looks like a sample value (openssl rand -hex 32)');

const databaseUrl = z.string()
  .startsWith('file:', 'must be a SQLite URL such as file:/data/opendolphin.db');

/** Injection token of the validated environment. */
export const ENV = Symbol('ENV');

const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  PUBLIC_BASE_URL: publicBaseUrl,
  DATABASE_URL: databaseUrl,
  JWT_SECRET: jwtSecret,
  OAUTH_ALLOWED_REDIRECTS: z.string().default('https://antigravity.google/oauth-callback')
    .transform((s) => s.split(',').map((u) => u.trim()).filter(Boolean))
    .pipe(z.array(z.url('must be a comma-separated list of URLs'))),
  PROJECT_POLICY: z.enum(['AUTO_REGISTER', 'STRICT']).default('AUTO_REGISTER'),
  LEASE_MINUTES: z.coerce.number().int().min(1).default(120),
  STOP_RULE_ROUNDS: z.coerce.number().int().min(1).default(3),
});

export type Env = z.output<typeof envSchema>;

export class EnvError extends Error {}

/** Throws one EnvError naming every wrong variable. Never includes a value: some are secrets. */
export function parseEnv(source: NodeJS.ProcessEnv): Env {
  const result = envSchema.safeParse(source);
  if (result.success) return result.data;
  const lines = result.error.issues.map((issue) => {
    const name = String(issue.path[0]);
    return `  ${name}: ${source[name] ? issue.message : 'is required'}`;
  });
  throw new EnvError(`Invalid configuration:\n${[...new Set(lines)].join('\n')}`);
}

/** The CLI only needs the database URL, so it does not require server-only secrets. */
export function parseDatabaseUrl(source: NodeJS.ProcessEnv): string {
  const result = databaseUrl.safeParse(source.DATABASE_URL);
  if (result.success) return result.data;
  const reason = source.DATABASE_URL ? result.error.issues[0]?.message : 'is required';
  throw new EnvError(`Invalid configuration:\n  DATABASE_URL: ${reason}`);
}
