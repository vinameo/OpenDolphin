import { createHash, randomBytes } from 'node:crypto';

export const WAIT_TICKET_PREFIX = 'dt_';
export const WAIT_TICKET_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function hashWaitTicket(ticket: string): string {
  return createHash('sha256').update(ticket).digest('hex');
}

export function createWaitTicket(): { ticket: string; hash: string } {
  const ticket = `${WAIT_TICKET_PREFIX}${randomBytes(32).toString('base64url')}`;
  return { ticket, hash: hashWaitTicket(ticket) };
}

export function parseBearerToken(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1];
}
