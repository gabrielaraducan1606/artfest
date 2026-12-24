-- Artfest Creators 2a: cereri de colaborare în schimbul produselor.
-- ADITIVĂ: 2 enum-uri noi + 3 tabele noi (+ indexuri și chei străine către tabelele noi /
-- CreatorProfile). Nu modifică și nu șterge nimic existent; nu atinge produse, comenzi,
-- plăți, Târg, POS sau afiliere. Tabelele pornesc goale (fără backfill).

-- CreateEnum
CREATE TYPE "CreatorCollabStatus" AS ENUM ('PENDING', 'ACCEPTED', 'REJECTED', 'IN_PROGRESS', 'CONTENT_SUBMITTED', 'COMPLETED', 'CANCELED');

-- CreateEnum
CREATE TYPE "CreatorCollabEventType" AS ENUM ('CREATED', 'CLARIFICATION', 'ACCEPTED', 'REJECTED', 'STARTED', 'CONTENT_SUBMITTED', 'REVISION_REQUESTED', 'COMPLETED', 'CANCELED');

-- CreateTable
CREATE TABLE "CreatorCollaboration" (
    "id" TEXT NOT NULL,
    "profileId" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "createdByUserId" TEXT NOT NULL,
    "requestKey" VARCHAR(64) NOT NULL,
    "status" "CreatorCollabStatus" NOT NULL DEFAULT 'PENDING',
    "compensation" VARCHAR(20) NOT NULL DEFAULT 'PRODUCTS',
    "formats" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "otherFormat" VARCHAR(120),
    "brief" TEXT NOT NULL,
    "notes" TEXT,
    "publishBy" TIMESTAMP(3),
    "awaitingReplyFrom" VARCHAR(20),
    "contentUrl" VARCHAR(500),
    "contentPlatform" VARCHAR(20),
    "contentNote" TEXT,
    "contentSubmittedAt" TIMESTAMP(3),
    "respondedAt" TIMESTAMP(3),
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "canceledAt" TIMESTAMP(3),
    "canceledByRole" VARCHAR(20),
    "closeReason" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CreatorCollaboration_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CreatorCollaborationProduct" (
    "id" TEXT NOT NULL,
    "collaborationId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "title" VARCHAR(300) NOT NULL,
    "imageUrl" VARCHAR(1000),
    "priceCents" INTEGER,
    "currency" VARCHAR(8) NOT NULL DEFAULT 'RON',
    "sort" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "CreatorCollaborationProduct_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CreatorCollaborationEvent" (
    "id" TEXT NOT NULL,
    "collaborationId" TEXT NOT NULL,
    "type" "CreatorCollabEventType" NOT NULL,
    "actorUserId" TEXT,
    "actorRole" VARCHAR(20) NOT NULL,
    "fromStatus" "CreatorCollabStatus",
    "toStatus" "CreatorCollabStatus",
    "message" TEXT,
    "meta" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CreatorCollaborationEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CreatorCollaboration_vendorId_status_createdAt_idx" ON "CreatorCollaboration"("vendorId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "CreatorCollaboration_profileId_status_createdAt_idx" ON "CreatorCollaboration"("profileId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "CreatorCollaboration_status_createdAt_idx" ON "CreatorCollaboration"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "CreatorCollaboration_vendorId_requestKey_key" ON "CreatorCollaboration"("vendorId", "requestKey");

-- CreateIndex
CREATE INDEX "CreatorCollaborationProduct_productId_idx" ON "CreatorCollaborationProduct"("productId");

-- CreateIndex
CREATE UNIQUE INDEX "CreatorCollaborationProduct_collaborationId_productId_key" ON "CreatorCollaborationProduct"("collaborationId", "productId");

-- CreateIndex
CREATE INDEX "CreatorCollaborationEvent_collaborationId_createdAt_idx" ON "CreatorCollaborationEvent"("collaborationId", "createdAt");

-- AddForeignKey
ALTER TABLE "CreatorCollaboration" ADD CONSTRAINT "CreatorCollaboration_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "CreatorProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CreatorCollaborationProduct" ADD CONSTRAINT "CreatorCollaborationProduct_collaborationId_fkey" FOREIGN KEY ("collaborationId") REFERENCES "CreatorCollaboration"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CreatorCollaborationEvent" ADD CONSTRAINT "CreatorCollaborationEvent_collaborationId_fkey" FOREIGN KEY ("collaborationId") REFERENCES "CreatorCollaboration"("id") ON DELETE CASCADE ON UPDATE CASCADE;
