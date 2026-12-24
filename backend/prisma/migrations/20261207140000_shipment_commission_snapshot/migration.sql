-- Comisionul fixat la plasarea comenzii (services/commissionSnapshot.js).
-- ADITIVĂ: un singur tabel nou, gol, 1:1 cu "Shipment". Nu modifică și nu completează comenzi,
-- ledger, facturi, deconturi sau abonamente existente. Cheia străină blochează scurt scrierile
-- în "Shipment" (tabelul nou e gol, deci nu se validează rânduri).

-- CreateTable
CREATE TABLE "ShipmentCommissionSnapshot" (
    "id" TEXT NOT NULL,
    "shipmentId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "serviceId" TEXT,
    "planId" TEXT,
    "planCode" VARCHAR(80) NOT NULL,
    "planName" VARCHAR(120) NOT NULL,
    "planTermsVersion" VARCHAR(40),
    "subscriptionId" TEXT,
    "rulesVersion" VARCHAR(40) NOT NULL,
    "orderChannel" VARCHAR(20) NOT NULL,
    "attributionSource" VARCHAR(40) NOT NULL,
    "artfestOrdersBps" INTEGER NOT NULL,
    "ownOrdersBps" INTEGER NOT NULL,
    "commissionBps" INTEGER,
    "currency" VARCHAR(8) NOT NULL,
    "vatStatus" VARCHAR(40),
    "vatRate" DECIMAL(5,2) NOT NULL,
    "commissionBaseGross" DECIMAL(12,2) NOT NULL,
    "platformDiscountGross" DECIMAL(12,2) NOT NULL,
    "vendorDiscountGross" DECIMAL(12,2) NOT NULL,
    "commissionBase" DECIMAL(12,2) NOT NULL,
    "commissionAmount" DECIMAL(12,2) NOT NULL,
    "platformSubsidyAmount" DECIMAL(12,2) NOT NULL,
    "commissionNet" DECIMAL(12,2) NOT NULL,
    "vendorNet" DECIMAL(12,2) NOT NULL,
    "earning" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ShipmentCommissionSnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ShipmentCommissionSnapshot_shipmentId_key" ON "ShipmentCommissionSnapshot"("shipmentId");

-- CreateIndex
CREATE INDEX "ShipmentCommissionSnapshot_orderId_idx" ON "ShipmentCommissionSnapshot"("orderId");

-- CreateIndex
CREATE INDEX "ShipmentCommissionSnapshot_vendorId_createdAt_idx" ON "ShipmentCommissionSnapshot"("vendorId", "createdAt");

-- AddForeignKey
ALTER TABLE "ShipmentCommissionSnapshot" ADD CONSTRAINT "ShipmentCommissionSnapshot_shipmentId_fkey" FOREIGN KEY ("shipmentId") REFERENCES "Shipment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

