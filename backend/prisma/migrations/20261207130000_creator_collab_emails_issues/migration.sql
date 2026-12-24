-- Artfest Creators 2a (a doua parte): emailuri pe evenimentele colaborărilor + probleme
-- raportate Adminului. Separată de 20261207120000 (deja aplicată pe DEV).
-- ADITIVĂ: 1 enum nou ("CreatorCollabIssueStatus"), 5 coloane noi cu valori implicite pe
-- "CreatorCollaborationEvent" (fără rescriere de date: tabelul e nou în 2a), 1 tabel nou
-- ("CreatorCollaborationIssue") + indexuri / cheie străină. Refolosește enum-ul existent
-- "CreatorEmailStatus" fără să-l modifice. Nu atinge produse, comenzi, plăți, Târg, POS
-- sau afiliere.

-- CreateEnum
CREATE TYPE "CreatorCollabIssueStatus" AS ENUM ('OPEN', 'RESOLVED');

-- AlterTable
ALTER TABLE "CreatorCollaborationEvent" ADD COLUMN     "emailAttempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "emailError" VARCHAR(200),
ADD COLUMN     "emailSentAt" TIMESTAMP(3),
ADD COLUMN     "emailSentTo" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "emailStatus" "CreatorEmailStatus" NOT NULL DEFAULT 'NONE';

-- CreateTable
CREATE TABLE "CreatorCollaborationIssue" (
    "id" TEXT NOT NULL,
    "collaborationId" TEXT NOT NULL,
    "reporterUserId" TEXT NOT NULL,
    "reporterRole" VARCHAR(20) NOT NULL,
    "requestKey" VARCHAR(64) NOT NULL,
    "category" VARCHAR(40) NOT NULL,
    "description" TEXT NOT NULL,
    "status" "CreatorCollabIssueStatus" NOT NULL DEFAULT 'OPEN',
    "openKey" VARCHAR(120),
    "resolution" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "resolvedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CreatorCollaborationIssue_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CreatorCollaborationIssue_openKey_key" ON "CreatorCollaborationIssue"("openKey");

-- CreateIndex
CREATE INDEX "CreatorCollaborationIssue_status_createdAt_idx" ON "CreatorCollaborationIssue"("status", "createdAt");

-- CreateIndex
CREATE INDEX "CreatorCollaborationIssue_collaborationId_createdAt_idx" ON "CreatorCollaborationIssue"("collaborationId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "CreatorCollaborationIssue_reporterUserId_requestKey_key" ON "CreatorCollaborationIssue"("reporterUserId", "requestKey");

-- CreateIndex
CREATE INDEX "CreatorCollaborationEvent_emailStatus_createdAt_idx" ON "CreatorCollaborationEvent"("emailStatus", "createdAt");

-- AddForeignKey
ALTER TABLE "CreatorCollaborationIssue" ADD CONSTRAINT "CreatorCollaborationIssue_collaborationId_fkey" FOREIGN KEY ("collaborationId") REFERENCES "CreatorCollaboration"("id") ON DELETE CASCADE ON UPDATE CASCADE;

