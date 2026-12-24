-- Evidența costurilor nerecuperabile per vânzător (services/vendorCosts.js). DOAR adăugări:
-- 3 tabele noi + 2 enum-uri; nicio coloană existentă modificată, nicio dată istorică atinsă.
-- NEAPLICATĂ (2026-12-21): se aplică doar cu aprobarea utilizatorului.

-- CreateEnum
CREATE TYPE "CostResponsibleParty" AS ENUM ('VENDOR', 'CUSTOMER', 'ARTFEST', 'PAYMENT_PROVIDER', 'UNDETERMINED');

-- CreateEnum
CREATE TYPE "VendorCostStatus" AS ENUM ('RECORDED', 'RECOVERABLE', 'PARTIALLY_RECOVERED', 'RECOVERED', 'ARTFEST_BORNE', 'WAIVED', 'DISPUTED');

-- CreateTable
CREATE TABLE "VendorCostCharge" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "orderRefundId" TEXT,
    "salesChannel" VARCHAR(20),
    "kind" VARCHAR(40) NOT NULL,
    "refundScope" VARCHAR(20),
    "reasonCode" VARCHAR(64),
    "reasonNote" VARCHAR(1000),
    "responsibleParty" "CostResponsibleParty" NOT NULL DEFAULT 'UNDETERMINED',
    "costBearer" VARCHAR(20),
    "amountCents" INTEGER NOT NULL,
    "recoveredCents" INTEGER NOT NULL DEFAULT 0,
    "currency" VARCHAR(8) NOT NULL DEFAULT 'RON',
    "ruleVersion" VARCHAR(40),
    "status" "VendorCostStatus" NOT NULL DEFAULT 'RECORDED',
    "idempotencyKey" VARCHAR(255) NOT NULL,
    "basis" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VendorCostCharge_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VendorCostRecovery" (
    "id" TEXT NOT NULL,
    "chargeId" TEXT NOT NULL,
    "orderTransferId" TEXT,
    "amountCents" INTEGER NOT NULL,
    "sourceKey" VARCHAR(255) NOT NULL,
    "note" VARCHAR(500),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VendorCostRecovery_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VendorCostEvent" (
    "id" TEXT NOT NULL,
    "chargeId" TEXT NOT NULL,
    "type" VARCHAR(40) NOT NULL,
    "actorUserId" TEXT,
    "data" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VendorCostEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "VendorCostCharge_idempotencyKey_key" ON "VendorCostCharge"("idempotencyKey");

-- CreateIndex
CREATE INDEX "VendorCostCharge_vendorId_status_idx" ON "VendorCostCharge"("vendorId", "status");

-- CreateIndex
CREATE INDEX "VendorCostCharge_orderId_idx" ON "VendorCostCharge"("orderId");

-- CreateIndex
CREATE INDEX "VendorCostCharge_orderRefundId_idx" ON "VendorCostCharge"("orderRefundId");

-- CreateIndex
CREATE UNIQUE INDEX "VendorCostRecovery_sourceKey_key" ON "VendorCostRecovery"("sourceKey");

-- CreateIndex
CREATE INDEX "VendorCostRecovery_chargeId_idx" ON "VendorCostRecovery"("chargeId");

-- CreateIndex
CREATE INDEX "VendorCostRecovery_orderTransferId_idx" ON "VendorCostRecovery"("orderTransferId");

-- CreateIndex
CREATE INDEX "VendorCostEvent_chargeId_createdAt_idx" ON "VendorCostEvent"("chargeId", "createdAt");

-- AddForeignKey
ALTER TABLE "VendorCostCharge" ADD CONSTRAINT "VendorCostCharge_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VendorCostCharge" ADD CONSTRAINT "VendorCostCharge_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VendorCostCharge" ADD CONSTRAINT "VendorCostCharge_orderRefundId_fkey" FOREIGN KEY ("orderRefundId") REFERENCES "OrderRefund"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VendorCostRecovery" ADD CONSTRAINT "VendorCostRecovery_chargeId_fkey" FOREIGN KEY ("chargeId") REFERENCES "VendorCostCharge"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VendorCostRecovery" ADD CONSTRAINT "VendorCostRecovery_orderTransferId_fkey" FOREIGN KEY ("orderTransferId") REFERENCES "OrderTransfer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VendorCostEvent" ADD CONSTRAINT "VendorCostEvent_chargeId_fkey" FOREIGN KEY ("chargeId") REFERENCES "VendorCostCharge"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Suma recuperată nu poate depăși costul real și nu poate fi negativă.
ALTER TABLE "VendorCostCharge" ADD CONSTRAINT "VendorCostCharge_amounts_check"
  CHECK ("amountCents" >= 0 AND "recoveredCents" >= 0 AND "recoveredCents" <= "amountCents");
