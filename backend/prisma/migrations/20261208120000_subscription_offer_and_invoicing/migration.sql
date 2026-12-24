-- Oferta de lansare Pro, cererile de factură fiscală pentru abonamente și localitatea de facturare.
-- ADITIVĂ: patru tabele noi, goale, și două enum-uri. Nu modifică abonamente, facturi, vânzători sau date de
-- facturare existente. Cheile străine blochează scurt scrierile în "Vendor" și "Invoice".

-- CreateEnum
CREATE TYPE "SubscriptionOfferClaimStatus" AS ENUM ('RESERVED', 'USED', 'RELEASED');

-- CreateEnum
CREATE TYPE "SubscriptionInvoiceRequestStatus" AS ENUM ('PENDING', 'ISSUING', 'ISSUED', 'FAILED', 'NEEDS_REVIEW');

-- CreateTable
CREATE TABLE "SubscriptionOffer" (
    "code" VARCHAR(40) NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "maxClaims" INTEGER NOT NULL,
    "endsAt" TIMESTAMP(3),
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SubscriptionOffer_pkey" PRIMARY KEY ("code")
);

-- CreateTable
CREATE TABLE "SubscriptionOfferClaim" (
    "offerCode" VARCHAR(40) NOT NULL,
    "vendorId" TEXT NOT NULL,
    "status" "SubscriptionOfferClaimStatus" NOT NULL DEFAULT 'RESERVED',
    "taxId" VARCHAR(32),
    "vendorSubscriptionId" TEXT,
    "stripeSubscriptionId" VARCHAR(255),
    "reservedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "usedAt" TIMESTAMP(3),
    "releasedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SubscriptionOfferClaim_pkey" PRIMARY KEY ("offerCode","vendorId")
);

-- CreateTable
CREATE TABLE "VendorBillingLocality" (
    "vendorId" TEXT NOT NULL,
    "county" VARCHAR(64) NOT NULL,
    "city" VARCHAR(120) NOT NULL,
    "country" VARCHAR(64) NOT NULL DEFAULT 'Romania',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VendorBillingLocality_pkey" PRIMARY KEY ("vendorId")
);

-- CreateTable
CREATE TABLE "SubscriptionInvoiceRequest" (
    "id" TEXT NOT NULL,
    "stripeInvoiceId" VARCHAR(255) NOT NULL,
    "vendorId" TEXT NOT NULL,
    "vendorSubscriptionId" TEXT NOT NULL,
    "stripeSubscriptionId" VARCHAR(255) NOT NULL,
    "stripePaymentId" VARCHAR(255),
    "livemode" BOOLEAN NOT NULL,
    "kind" VARCHAR(40) NOT NULL,
    "planName" VARCHAR(64) NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "currency" VARCHAR(8) NOT NULL,
    "periodFrom" TIMESTAMP(3),
    "periodTo" TIMESTAMP(3),
    "paidAt" TIMESTAMP(3) NOT NULL,
    "status" "SubscriptionInvoiceRequestStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "clientSnapshot" JSONB,
    "providerResult" JSONB,
    "history" JSONB NOT NULL DEFAULT '[]',
    "invoiceId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SubscriptionInvoiceRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SubscriptionOfferClaim_offerCode_status_idx" ON "SubscriptionOfferClaim"("offerCode", "status");

-- CreateIndex
CREATE UNIQUE INDEX "SubscriptionInvoiceRequest_stripeInvoiceId_key" ON "SubscriptionInvoiceRequest"("stripeInvoiceId");

-- CreateIndex
CREATE UNIQUE INDEX "SubscriptionInvoiceRequest_invoiceId_key" ON "SubscriptionInvoiceRequest"("invoiceId");

-- CreateIndex
CREATE INDEX "SubscriptionInvoiceRequest_status_nextAttemptAt_idx" ON "SubscriptionInvoiceRequest"("status", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "SubscriptionInvoiceRequest_vendorId_paidAt_idx" ON "SubscriptionInvoiceRequest"("vendorId", "paidAt");

-- AddForeignKey
ALTER TABLE "VendorBillingLocality" ADD CONSTRAINT "VendorBillingLocality_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SubscriptionInvoiceRequest" ADD CONSTRAINT "SubscriptionInvoiceRequest_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SubscriptionInvoiceRequest" ADD CONSTRAINT "SubscriptionInvoiceRequest_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

