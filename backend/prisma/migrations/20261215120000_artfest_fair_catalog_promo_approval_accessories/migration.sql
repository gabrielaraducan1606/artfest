-- Catalogul public /cadou: aprobarea campaniilor din Admin + accesorii înainte de rezervare. ADITIV.
-- Nu modifică date existente: campaniile rămân blocate (promosApprovedAt NULL), nicio campanie nu se activează,
-- inventarul / POS-ul / rezervările / deconturile nu sunt atinse.

-- 1) aprobarea explicită a campaniilor (înlocuiește FAIR_CATALOG_PROMOS_ACTIVATION=approved)
ALTER TABLE "ArtfestFairCatalogSettings" ADD COLUMN "promosApprovedAt" TIMESTAMP(3);
ALTER TABLE "ArtfestFairCatalogSettings" ADD COLUMN "promosApprovedById" TEXT;
ALTER TABLE "ArtfestFairCatalogSettings" ADD COLUMN "promosApprovalNote" VARCHAR(300);

-- 2) termenul implicit de ridicare pentru setări NOI: 24 h (rândul existent își păstrează valoarea; se schimbă din Admin)
ALTER TABLE "ArtfestFairCatalogSettings" ALTER COLUMN "pickupHours" SET DEFAULT 24;

-- 3) tip nou de opțiune: accesoriu (scrisoare, felicitare, set) - legat de un produs propriu Artfest din inventar
ALTER TYPE "ArtfestCatalogPackagingKind" ADD VALUE IF NOT EXISTS 'ACCESSORY';
