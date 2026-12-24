-- Achiziția pachetelor de credite AI (plată unică Stripe) + cererile de factură ale acestor achiziții.
-- ADITIVĂ: două tabele noi, goale, și o valoare nouă în enumul InvoiceType. Nu atinge portofelele, pachetele,
-- abonamentele, comisioanele sau facturile existente. Fără FK (la fel ca tabelele AiCredit*): fără blocări
-- pe tabelele existente.

-- AlterEnum (ADD VALUE nu rescrie tabelul și nu blochează citirile)
ALTER TYPE "InvoiceType" ADD VALUE IF NOT EXISTS 'AI_CREDITS';

-- CreateTable
CREATE TABLE "AiCreditPurchase" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "packId" VARCHAR(40) NOT NULL,
    "packName" VARCHAR(80) NOT NULL,
    "credits" INTEGER NOT NULL,
    "priceCents" INTEGER NOT NULL,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'RON',
    -- PENDING | PAID | FAILED | EXPIRED | REFUNDED | PARTIALLY_REFUNDED
    "status" VARCHAR(24) NOT NULL DEFAULT 'PENDING',
    "stripeCheckoutSessionId" VARCHAR(255),
    "stripePaymentIntentId" VARCHAR(255),
    "livemode" BOOLEAN NOT NULL DEFAULT false,
    "idempotencyKey" VARCHAR(120),
    "returnPath" VARCHAR(300),
    "paidAt" TIMESTAMP(3),
    "creditedAt" TIMESTAMP(3),
    "refundedCents" INTEGER NOT NULL DEFAULT 0,
    "refundedCredits" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "createdByUserId" VARCHAR(64),
    "history" JSONB NOT NULL DEFAULT '[]',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AiCreditPurchase_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "AiCreditPurchase_amounts_check" CHECK ("credits" > 0 AND "priceCents" >= 0 AND "refundedCents" >= 0 AND "refundedCredits" >= 0 AND "refundedCredits" <= "credits")
);

CREATE UNIQUE INDEX "AiCreditPurchase_stripeCheckoutSessionId_key" ON "AiCreditPurchase"("stripeCheckoutSessionId");
CREATE UNIQUE INDEX "AiCreditPurchase_stripePaymentIntentId_key" ON "AiCreditPurchase"("stripePaymentIntentId");
CREATE UNIQUE INDEX "AiCreditPurchase_vendorId_idempotencyKey_key" ON "AiCreditPurchase"("vendorId", "idempotencyKey");
CREATE INDEX "AiCreditPurchase_vendorId_createdAt_idx" ON "AiCreditPurchase"("vendorId", "createdAt");
CREATE INDEX "AiCreditPurchase_status_createdAt_idx" ON "AiCreditPurchase"("status", "createdAt");

-- CreateTable: o cerere de document fiscal per achiziție (PURCHASE) și per rambursare (REFUND -> storno)
CREATE TABLE "AiCreditInvoiceRequest" (
    "id" TEXT NOT NULL,
    "purchaseId" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    -- PURCHASE | REFUND
    "kind" VARCHAR(16) NOT NULL,
    -- PURCHASE: id-ul plății; REFUND: id-ul rambursării Stripe (o rambursare = un singur document)
    "sourceRef" VARCHAR(255) NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "credits" INTEGER NOT NULL,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'RON',
    "livemode" BOOLEAN NOT NULL DEFAULT false,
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
    -- la REFUND: factura inițială a achiziției (pentru documentul storno)
    "originalInvoiceId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AiCreditInvoiceRequest_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AiCreditInvoiceRequest_purchaseId_kind_sourceRef_key" ON "AiCreditInvoiceRequest"("purchaseId", "kind", "sourceRef");
CREATE UNIQUE INDEX "AiCreditInvoiceRequest_invoiceId_key" ON "AiCreditInvoiceRequest"("invoiceId");
CREATE INDEX "AiCreditInvoiceRequest_status_nextAttemptAt_idx" ON "AiCreditInvoiceRequest"("status", "nextAttemptAt");
CREATE INDEX "AiCreditInvoiceRequest_vendorId_paidAt_idx" ON "AiCreditInvoiceRequest"("vendorId", "paidAt");
