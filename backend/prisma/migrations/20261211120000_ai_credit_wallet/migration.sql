-- Portofelul de credite AI (docs/credite-ai-analiza.md §14). Doar tabele NOI, fără FK.
-- Credite, nu bani: deficitul e intern, fără plăți automate și fără datorii financiare.

-- Soldul pe furnizor. deficitCredits = credite consumate peste sold la o operațiune deja începută,
-- compensate doar dintr-un pachet cumpărat voluntar. Furnizorul vede doar monthly + purchased (>= 0).
CREATE TABLE "AiCreditWallet" (
    "vendorId" VARCHAR(64) NOT NULL,
    "monthlyCredits" INTEGER NOT NULL DEFAULT 0,
    "purchasedCredits" INTEGER NOT NULL DEFAULT 0,
    "deficitCredits" INTEGER NOT NULL DEFAULT 0,
    "monthlyPeriod" VARCHAR(7),
    "planCode" VARCHAR(32),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AiCreditWallet_pkey" PRIMARY KEY ("vendorId"),
    CONSTRAINT "AiCreditWallet_nonnegative" CHECK ("monthlyCredits" >= 0 AND "purchasedCredits" >= 0 AND "deficitCredits" >= 0)
);

CREATE INDEX "AiCreditWallet_deficitCredits_idx" ON "AiCreditWallet"("deficitCredits");

-- O operațiune taxabilă începută (rezervare cu expirare). status: active | committed | released.
CREATE TABLE "AiCreditReservation" (
    "id" VARCHAR(40) NOT NULL,
    "vendorId" VARCHAR(64) NOT NULL,
    "feature" VARCHAR(48) NOT NULL,
    "credits" INTEGER NOT NULL,
    "coveredCredits" INTEGER NOT NULL,
    "overdraft" BOOLEAN NOT NULL DEFAULT false,
    "status" VARCHAR(16) NOT NULL DEFAULT 'active',
    "idempotencyKey" VARCHAR(120) NOT NULL,
    "chargedCredits" INTEGER NOT NULL DEFAULT 0,
    "deficitCredits" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "settledAt" TIMESTAMP(3),

    CONSTRAINT "AiCreditReservation_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AiCreditReservation_idempotencyKey_key" ON "AiCreditReservation"("idempotencyKey");
CREATE INDEX "AiCreditReservation_vendorId_status_idx" ON "AiCreditReservation"("vendorId", "status");

-- Istoricul (append-only): monthly_grant, monthly_expired, debit, deficit, purchase, compensation, admin_adjust.
-- (vendorId, kind, reference) unic: o plată sau o alocare lunară nu se poate înregistra de două ori.
CREATE TABLE "AiCreditLedger" (
    "id" BIGSERIAL NOT NULL,
    "vendorId" VARCHAR(64) NOT NULL,
    "kind" VARCHAR(24) NOT NULL,
    "credits" INTEGER NOT NULL,
    "monthlyAfter" INTEGER NOT NULL,
    "purchasedAfter" INTEGER NOT NULL,
    "deficitAfter" INTEGER NOT NULL,
    "reservationId" VARCHAR(40),
    "reference" VARCHAR(120),
    "feature" VARCHAR(48),
    "createdByUserId" VARCHAR(64),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AiCreditLedger_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AiCreditLedger_vendorId_kind_reference_key" ON "AiCreditLedger"("vendorId", "kind", "reference");
CREATE INDEX "AiCreditLedger_kind_createdAt_idx" ON "AiCreditLedger"("kind", "createdAt");
CREATE INDEX "AiCreditLedger_vendorId_createdAt_idx" ON "AiCreditLedger"("vendorId", "createdAt");
