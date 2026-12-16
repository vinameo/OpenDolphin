-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_AgentInstance" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "grantId" TEXT NOT NULL,
    "projectId" TEXT,
    "hostname" TEXT NOT NULL,
    "workspace" TEXT NOT NULL,
    "lastSeenAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "waitTicketHash" TEXT,
    "waitTicketExpiresAt" DATETIME,
    "waitChangeName" TEXT,
    CONSTRAINT "AgentInstance_grantId_fkey" FOREIGN KEY ("grantId") REFERENCES "OAuthGrant" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "AgentInstance_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_AgentInstance" ("id", "grantId", "hostname", "workspace", "lastSeenAt", "waitTicketHash", "waitTicketExpiresAt", "waitChangeName") SELECT "id", "grantId", "hostname", "workspace", "lastSeenAt", "waitTicketHash", "waitTicketExpiresAt", "waitChangeName" FROM "AgentInstance";
DROP TABLE "AgentInstance";
ALTER TABLE "new_AgentInstance" RENAME TO "AgentInstance";
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
CREATE UNIQUE INDEX "AgentInstance_waitTicketHash_key" ON "AgentInstance"("waitTicketHash");
CREATE UNIQUE INDEX "AgentInstance_grantId_hostname_workspace_key" ON "AgentInstance"("grantId", "hostname", "workspace");
CREATE INDEX "AgentInstance_projectId_idx" ON "AgentInstance"("projectId");
