-- Participarea OPȚIONALĂ în marketplace, per magazin: preferința furnizorului, separată de decizia
-- Admin (marketplaceStatus, neschimbată). Vizibil în marketplace = ELIGIBLE ȘI marketplaceOptOut = false.
-- ADITIVĂ:
--  - marketplaceOptOut NOT NULL DEFAULT false: toate magazinele existente își păstrează EXACT vizibilitatea
--    de azi (ADD COLUMN cu DEFAULT constant nu rescrie tabelul în PostgreSQL >= 11: blocare scurtă);
--  - două coloane de istoric nullable (când / cine);
--  - nu modifică marketplaceStatus, produse, categorii, comenzi, abonamente sau date financiare;
--  - istoricul schimbărilor folosește tabelul existent "MarketplaceEligibilityEvent" (fără tabel nou).
--  - compatibilă cu versiunea din producție: codul actual nu citește și nu scrie coloanele.

-- AlterTable
ALTER TABLE "VendorService" ADD COLUMN "marketplaceOptOut" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "marketplaceOptOutChangedAt" TIMESTAMP(3),
ADD COLUMN "marketplaceOptOutChangedById" TEXT;
