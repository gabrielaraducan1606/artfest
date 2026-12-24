-- Separarea marketplace-ului Artfest de magazinele independente.
-- ADITIVĂ: două enumuri, coloane noi cu valoare implicită constantă și un tabel de istoric gol.
--  - toate magazinele existente devin ELIGIBLE (= vizibilitatea de azi), toți furnizorii HANDMADE_EVENTS;
--  - nu modifică produse, stocuri, comenzi, facturi, deconturi, recenzii, colecții, abonamente sau domenii;
--  - ADD COLUMN cu DEFAULT constant nu rescrie tabelele (PostgreSQL >= 11): blocare scurtă pe "Vendor"
--    și "VendorService" (ACCESS EXCLUSIVE, doar actualizarea catalogului), apoi FK-urile tabelului nou
--    (SHARE ROW EXCLUSIVE scurt pe "Vendor" / "VendorService").

-- CreateEnum
CREATE TYPE "MarketplaceStatus" AS ENUM ('ELIGIBLE', 'INDEPENDENT_ONLY', 'PENDING_REVIEW');

-- CreateEnum
CREATE TYPE "VendorActivityDomain" AS ENUM ('HANDMADE_EVENTS', 'OTHER');

-- AlterTable
ALTER TABLE "Vendor" ADD COLUMN     "activityDomain" "VendorActivityDomain" NOT NULL DEFAULT 'HANDMADE_EVENTS',
ADD COLUMN     "activityDomainConfirmedAt" TIMESTAMP(3),
ADD COLUMN     "activityDomainConfirmedById" TEXT;

-- AlterTable
ALTER TABLE "VendorService" ADD COLUMN     "marketplaceStatus" "MarketplaceStatus" NOT NULL DEFAULT 'ELIGIBLE',
ADD COLUMN     "marketplaceStatusChangedAt" TIMESTAMP(3),
ADD COLUMN     "marketplaceStatusChangedById" TEXT;

-- CreateTable
CREATE TABLE "MarketplaceEligibilityEvent" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "serviceId" TEXT,
    "action" VARCHAR(48) NOT NULL,
    "fromValue" VARCHAR(32),
    "toValue" VARCHAR(32),
    "reason" VARCHAR(1000),
    "actorUserId" TEXT,
    "actorRole" VARCHAR(16),
    "details" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MarketplaceEligibilityEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MarketplaceEligibilityEvent_vendorId_createdAt_idx" ON "MarketplaceEligibilityEvent"("vendorId", "createdAt");

-- CreateIndex
CREATE INDEX "MarketplaceEligibilityEvent_serviceId_createdAt_idx" ON "MarketplaceEligibilityEvent"("serviceId", "createdAt");

-- AddForeignKey
ALTER TABLE "MarketplaceEligibilityEvent" ADD CONSTRAINT "MarketplaceEligibilityEvent_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MarketplaceEligibilityEvent" ADD CONSTRAINT "MarketplaceEligibilityEvent_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "VendorService"("id") ON DELETE SET NULL ON UPDATE CASCADE;
