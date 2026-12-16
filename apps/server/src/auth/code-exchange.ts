import { createHash, timingSafeEqual } from 'node:crypto';

export interface ClaimableCodeRequest {
  id: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  role: 'WORKER' | 'REVIEWER';
  resource: string;
  userId: string | null;
  username: string | null;
  expiresAt: Date;
}

export interface CodeExchangeStore {
  findRequest(codeHash: string): Promise<ClaimableCodeRequest | null>;
  deleteRequest(id: string, codeHash: string, now: Date): Promise<number>;
}

export interface ExchangeInput {
  code: string;
  clientId: string;
  redirectUri: string;
  codeVerifier: string;
}

export class CodeExchangeError extends Error {}

const PKCE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * Claims an authorization code atomically by deleting its request row first, so the code is single-use
 * even when PKCE, client or redirect validation fails afterwards.
 */
export async function claimAuthorizationCode(
  store: CodeExchangeStore,
  input: ExchangeInput,
  now = new Date(),
): Promise<ClaimableCodeRequest> {
  const codeHash = sha256(input.code);
  const request = await store.findRequest(codeHash);
  if (!request) throw new CodeExchangeError('Invalid or expired authorization code');

  const deleted = await store.deleteRequest(request.id, codeHash, now);
  if (deleted !== 1) throw new CodeExchangeError('Invalid or expired authorization code');
  if (!request.userId || !request.username) {
    throw new CodeExchangeError('Invalid or expired authorization code');
  }
  if (input.clientId !== request.clientId || input.redirectUri !== request.redirectUri) {
    throw new CodeExchangeError('Invalid or expired authorization code');
  }
  if (!PKCE_VERIFIER_PATTERN.test(input.codeVerifier)) {
    throw new CodeExchangeError('PKCE verification failed');
  }

  const computedChallenge = createHash('sha256').update(input.codeVerifier).digest('base64url');
  const expected = Buffer.from(request.codeChallenge);
  const actual = Buffer.from(computedChallenge);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    throw new CodeExchangeError('PKCE verification failed');
  }
  return request;
}
