-- Clienții proprii ai vânzătorilor (services/ownAttribution.js), câte un rând per client și vânzător.
-- ADITIVĂ: un singur tabel nou, gol. Nu modifică și nu completează comenzi, comisioane, facturi,
-- deconturi sau conturi existente. Cheile străine blochează scurt scrierile în "User" și "Vendor".

-- CreateTable
CREATE TABLE "CustomerVendorAttribution" (
    "id" TEXT NOT NULL,
    "ownerKey" VARCHAR(80) NOT NULL,
    "userId" TEXT,
    "vendorId" TEXT NOT NULL,
    "storeKey" VARCHAR(64) NOT NULL DEFAULT '',
    "source" VARCHAR(40) NOT NULL,
    "firstTouchAt" TIMESTAMP(3) NOT NULL,
    "lastTouchAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CustomerVendorAttribution_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CustomerVendorAttribution_userId_idx" ON "CustomerVendorAttribution"("userId");

-- CreateIndex
CREATE INDEX "CustomerVendorAttribution_vendorId_idx" ON "CustomerVendorAttribution"("vendorId");

-- CreateIndex
CREATE INDEX "CustomerVendorAttribution_expiresAt_idx" ON "CustomerVendorAttribution"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "CustomerVendorAttribution_ownerKey_vendorId_storeKey_key" ON "CustomerVendorAttribution"("ownerKey", "vendorId", "storeKey");

-- AddForeignKey
ALTER TABLE "CustomerVendorAttribution" ADD CONSTRAINT "CustomerVendorAttribution_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustomerVendorAttribution" ADD CONSTRAINT "CustomerVendorAttribution_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;
