import type { PrismaClient } from '../generated/prisma/client.js';
import type { ClaimableCodeRequest, CodeExchangeStore } from './code-exchange.js';

type CodeStoreDb = Pick<PrismaClient, 'oAuthRequest'>;

/** The real Prisma-backed store used by the token endpoint and the multi-process race fixture. */
export function createPrismaCodeExchangeStore(prisma: CodeStoreDb): CodeExchangeStore {
  return {
    findRequest: async (codeHash) => {
      const row = await prisma.oAuthRequest.findUnique({
        where: { codeHash },
        include: { user: true },
      });
      if (!row) return null;
      const request: ClaimableCodeRequest = {
        id: row.id,
        clientId: row.clientId,
        redirectUri: row.redirectUri,
        codeChallenge: row.codeChallenge,
        role: row.role,
        resource: row.resource,
        userId: row.userId,
        username: row.user?.username ?? null,
        expiresAt: row.expiresAt,
      };
      return request;
    },
    deleteRequest: async (id, codeHash, now) => {
      const { count } = await prisma.oAuthRequest.deleteMany({
        where: { id, codeHash, expiresAt: { gt: now } },
      });
      return count;
    },
  };
}
