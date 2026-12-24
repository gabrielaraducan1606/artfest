-- Artfest Creators 1c: moderarea ofertelor influencerilor.
-- EXCLUSIV aditivă: un enum nou, valori noi într-un enum existent, coloane noi pe
-- "CreatorOffer" (toate nullable, în afară de reviewStatus cu valoare implicită) și un index.
-- NU modifică conținutul ofertelor, versiunile, tarifele (creatorFeeCents) sau profilurile.
--
-- Regula de compatibilitate pentru ofertele existente: primesc reviewStatus = 'PENDING'
-- (valoarea implicită a coloanei) și submittedAt = updatedAt, iar approvedVersion rămâne
-- NULL. Până acum ofertele nu erau afișate nicăieri vânzătorilor, deci nu dispare nimic
-- din ce era vizibil; ele apar în coada Adminului și devin vizibile doar după aprobare.

-- AlterEnum (PostgreSQL >= 12: ADD VALUE e permis în tranzacție; valorile nu sunt folosite aici)
ALTER TYPE "CreatorProfileEventType" ADD VALUE IF NOT EXISTS 'OFFER_SUBMITTED';
ALTER TYPE "CreatorProfileEventType" ADD VALUE IF NOT EXISTS 'OFFER_APPROVED';
ALTER TYPE "CreatorProfileEventType" ADD VALUE IF NOT EXISTS 'OFFER_CHANGES_REQUESTED';
ALTER TYPE "CreatorProfileEventType" ADD VALUE IF NOT EXISTS 'OFFER_REJECTED';

-- CreateEnum
CREATE TYPE "CreatorOfferReviewStatus" AS ENUM ('PENDING', 'APPROVED', 'CHANGES_REQUESTED', 'REJECTED');

-- AlterTable
ALTER TABLE "CreatorOffer"
  ADD COLUMN "reviewStatus" "CreatorOfferReviewStatus" NOT NULL DEFAULT 'PENDING',
  ADD COLUMN "approvedVersion" INTEGER,
  ADD COLUMN "approvedAt" TIMESTAMP(3),
  ADD COLUMN "submittedAt" TIMESTAMP(3),
  ADD COLUMN "reviewedAt" TIMESTAMP(3),
  ADD COLUMN "reviewedById" TEXT,
  ADD COLUMN "reviewMessage" TEXT;

-- ofertele existente: data trimiterii = ultima modificare (doar pentru ordinea din coada Adminului)
UPDATE "CreatorOffer" SET "submittedAt" = "updatedAt" WHERE "submittedAt" IS NULL;

-- CreateIndex
CREATE INDEX "CreatorOffer_reviewStatus_submittedAt_idx" ON "CreatorOffer"("reviewStatus", "submittedAt");
