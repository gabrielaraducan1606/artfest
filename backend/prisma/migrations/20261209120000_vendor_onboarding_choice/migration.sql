-- Alegerile din înregistrarea furnizorului: domeniu, tip de site și planul dorit (doar intenție).
-- ADITIVĂ: un tabel nou, gol. Nu modifică vânzători, magazine sau abonamente.
-- Cheia străină blochează scurt scrierile în "Vendor".

-- CreateTable
CREATE TABLE "VendorOnboardingChoice" (
    "vendorId" TEXT NOT NULL,
    "businessDomain" VARCHAR(32) NOT NULL,
    "siteType" VARCHAR(32) NOT NULL,
    "planCode" VARCHAR(32) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VendorOnboardingChoice_pkey" PRIMARY KEY ("vendorId")
);

-- AddForeignKey
ALTER TABLE "VendorOnboardingChoice" ADD CONSTRAINT "VendorOnboardingChoice_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;
