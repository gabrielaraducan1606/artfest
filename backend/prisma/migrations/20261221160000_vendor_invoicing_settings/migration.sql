-- Programul de facturare al furnizorului (Setări -> Facturare) + furnizorii de factură EXTERNAL / OBLIO.
-- DOAR adăugări: 2 valori noi în enum-ul InvoiceProvider + tabela VendorInvoicingSettings. Facturile existente
-- rămân neatinse. NEAPLICATĂ (2026-12-21): se aplică doar cu aprobarea utilizatorului.

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "InvoiceProvider" ADD VALUE 'EXTERNAL';
ALTER TYPE "InvoiceProvider" ADD VALUE 'OBLIO';

-- CreateTable
CREATE TABLE "VendorInvoicingSettings" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "provider" VARCHAR(32) NOT NULL DEFAULT 'EXTERNAL',
    "mode" VARCHAR(16) NOT NULL DEFAULT 'MANUAL',
    "status" VARCHAR(24) NOT NULL DEFAULT 'NOT_CONNECTED',
    "credentialsCipher" TEXT,
    "credentialsKeyVersion" INTEGER,
    "accountLabel" VARCHAR(160),
    "companyCif" VARCHAR(32),
    "companyName" VARCHAR(200),
    "seriesName" VARCHAR(32),
    "lastCheckedAt" TIMESTAMP(3),
    "lastError" VARCHAR(500),
    "connectedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VendorInvoicingSettings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "VendorInvoicingSettings_vendorId_key" ON "VendorInvoicingSettings"("vendorId");

-- AddForeignKey
ALTER TABLE "VendorInvoicingSettings" ADD CONSTRAINT "VendorInvoicingSettings_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

