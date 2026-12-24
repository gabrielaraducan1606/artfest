-- Rambursuri încasate prin contul Sameday al Artfest + decontări către furnizori (services/codSettlement.js).
-- DOAR adăugări: 5 tabele + 3 enum-uri; nicio coloană existentă modificată, nicio dată istorică atinsă.
-- NEAPLICATĂ (2026-12-21): se aplică doar cu aprobarea utilizatorului.

-- CreateEnum
CREATE TYPE "CodCollectionStatus" AS ENUM ('EXPECTED', 'CANCELLED', 'NOT_COLLECTED', 'REPORTED', 'AVAILABLE', 'MISMATCH', 'SETTLED');

-- CreateEnum
CREATE TYPE "CodRemittanceStatus" AS ENUM ('IMPORTED', 'BANK_CONFIRMED', 'MISMATCH');

-- CreateEnum
CREATE TYPE "VendorSettlementStatus" AS ENUM ('DRAFT', 'APPROVED', 'PAID', 'CANCELLED');

-- CreateTable
CREATE TABLE "CodCollection" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "shipmentId" TEXT NOT NULL,
    "courierAwbId" TEXT NOT NULL,
    "awbNumber" VARCHAR(120),
    "clientReference" VARCHAR(160) NOT NULL,
    "salesChannel" VARCHAR(20),
    "currency" VARCHAR(8) NOT NULL DEFAULT 'RON',
    "status" "CodCollectionStatus" NOT NULL DEFAULT 'EXPECTED',
    "expectedCents" INTEGER NOT NULL,
    "productsCents" INTEGER NOT NULL,
    "customerShippingCents" INTEGER NOT NULL,
    "depositPaidCents" INTEGER NOT NULL DEFAULT 0,
    "commissionCents" INTEGER,
    "carrierCostCents" INTEGER,
    "carrierCostSource" VARCHAR(32),
    "shippingRetainedCents" INTEGER NOT NULL DEFAULT 0,
    "vendorPayableCents" INTEGER NOT NULL DEFAULT 0,
    "reportedCents" INTEGER,
    "remittanceLineId" TEXT,
    "availableAt" TIMESTAMP(3),
    "ruleVersion" VARCHAR(40) NOT NULL,
    "note" VARCHAR(500),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CodCollection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CodRemittance" (
    "id" TEXT NOT NULL,
    "provider" VARCHAR(32) NOT NULL DEFAULT 'SAMEDAY',
    "reference" VARCHAR(120) NOT NULL,
    "transferredAt" TIMESTAMP(3),
    "reportedTotalCents" INTEGER NOT NULL,
    "lineCount" INTEGER NOT NULL,
    "status" "CodRemittanceStatus" NOT NULL DEFAULT 'IMPORTED',
    "bankReceivedCents" INTEGER,
    "bankReference" VARCHAR(120),
    "bankReceivedAt" TIMESTAMP(3),
    "bankConfirmedAt" TIMESTAMP(3),
    "bankConfirmedById" TEXT,
    "importedById" TEXT,
    "source" VARCHAR(40) NOT NULL,
    "sourceDigest" VARCHAR(64) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CodRemittance_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CodRemittanceLine" (
    "id" TEXT NOT NULL,
    "remittanceId" TEXT NOT NULL,
    "awbNumber" VARCHAR(120) NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "matchStatus" VARCHAR(24) NOT NULL DEFAULT 'UNMATCHED',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CodRemittanceLine_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VendorSettlement" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "status" "VendorSettlementStatus" NOT NULL DEFAULT 'DRAFT',
    "currency" VARCHAR(8) NOT NULL DEFAULT 'RON',
    "collectedCents" INTEGER NOT NULL,
    "shippingRetainedCents" INTEGER NOT NULL,
    "payableCents" INTEGER NOT NULL,
    "commissionInfoCents" INTEGER NOT NULL DEFAULT 0,
    "itemCount" INTEGER NOT NULL,
    "ruleVersion" VARCHAR(40) NOT NULL,
    "createdById" TEXT,
    "approvedById" TEXT,
    "approvedAt" TIMESTAMP(3),
    "paidById" TEXT,
    "paidAt" TIMESTAMP(3),
    "paidReference" VARCHAR(120),
    "cancelledAt" TIMESTAMP(3),
    "history" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VendorSettlement_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VendorSettlementItem" (
    "id" TEXT NOT NULL,
    "settlementId" TEXT NOT NULL,
    "codCollectionId" TEXT NOT NULL,
    "collectedCents" INTEGER NOT NULL,
    "shippingRetainedCents" INTEGER NOT NULL,
    "payableCents" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VendorSettlementItem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CodCollection_courierAwbId_key" ON "CodCollection"("courierAwbId");

-- CreateIndex
CREATE UNIQUE INDEX "CodCollection_remittanceLineId_key" ON "CodCollection"("remittanceLineId");

-- CreateIndex
CREATE INDEX "CodCollection_vendorId_status_idx" ON "CodCollection"("vendorId", "status");

-- CreateIndex
CREATE INDEX "CodCollection_orderId_idx" ON "CodCollection"("orderId");

-- CreateIndex
CREATE INDEX "CodCollection_shipmentId_idx" ON "CodCollection"("shipmentId");

-- CreateIndex
CREATE INDEX "CodCollection_awbNumber_idx" ON "CodCollection"("awbNumber");

-- CreateIndex
CREATE UNIQUE INDEX "CodRemittance_provider_reference_key" ON "CodRemittance"("provider", "reference");

-- CreateIndex
CREATE INDEX "CodRemittanceLine_awbNumber_idx" ON "CodRemittanceLine"("awbNumber");

-- CreateIndex
CREATE UNIQUE INDEX "CodRemittanceLine_remittanceId_awbNumber_key" ON "CodRemittanceLine"("remittanceId", "awbNumber");

-- CreateIndex
CREATE INDEX "VendorSettlement_vendorId_status_idx" ON "VendorSettlement"("vendorId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "VendorSettlementItem_codCollectionId_key" ON "VendorSettlementItem"("codCollectionId");

-- CreateIndex
CREATE INDEX "VendorSettlementItem_settlementId_idx" ON "VendorSettlementItem"("settlementId");

-- AddForeignKey
ALTER TABLE "CodCollection" ADD CONSTRAINT "CodCollection_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CodCollection" ADD CONSTRAINT "CodCollection_courierAwbId_fkey" FOREIGN KEY ("courierAwbId") REFERENCES "CourierAwb"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CodCollection" ADD CONSTRAINT "CodCollection_remittanceLineId_fkey" FOREIGN KEY ("remittanceLineId") REFERENCES "CodRemittanceLine"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CodRemittanceLine" ADD CONSTRAINT "CodRemittanceLine_remittanceId_fkey" FOREIGN KEY ("remittanceId") REFERENCES "CodRemittance"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VendorSettlement" ADD CONSTRAINT "VendorSettlement_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VendorSettlementItem" ADD CONSTRAINT "VendorSettlementItem_settlementId_fkey" FOREIGN KEY ("settlementId") REFERENCES "VendorSettlement"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VendorSettlementItem" ADD CONSTRAINT "VendorSettlementItem_codCollectionId_fkey" FOREIGN KEY ("codCollectionId") REFERENCES "CodCollection"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Sume nenegative; un decont nu poate plăti mai mult decât s-a încasat.
ALTER TABLE "CodCollection" ADD CONSTRAINT "CodCollection_amounts_check"
  CHECK ("expectedCents" >= 0 AND "productsCents" >= 0 AND "customerShippingCents" >= 0 AND "shippingRetainedCents" >= 0 AND "vendorPayableCents" >= 0);
ALTER TABLE "VendorSettlementItem" ADD CONSTRAINT "VendorSettlementItem_amounts_check"
  CHECK ("payableCents" >= 0 AND "shippingRetainedCents" >= 0 AND "payableCents" + "shippingRetainedCents" <= "collectedCents");
