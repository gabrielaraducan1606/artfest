-- Portofelul de credite AI, etapa 2 (docs/credite-ai-analiza.md §15). Fără FK, fără lock pe tabele existente
-- (doar AiCreditWallet / AiCreditLedger, tabele noi și mici, din 20261211120000).

-- Credite bonus acordate din Admin: găleată separată (nu expiră lunar, nu compensează deficitul).
-- monthlyAllowance = alocarea lunară deja acordată în perioada curentă (upgrade -> se acordă doar diferența).
ALTER TABLE "AiCreditWallet"
    ADD COLUMN "bonusCredits" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "monthlyAllowance" INTEGER NOT NULL DEFAULT 0;

-- portofelele existente: alocarea acordată în perioada lor curentă (fără ea, un upgrade ar re-acorda tot)
UPDATE "AiCreditWallet" w
SET "monthlyAllowance" = COALESCE(
    (SELECT l."credits" FROM "AiCreditLedger" l
     WHERE l."vendorId" = w."vendorId" AND l."kind" = 'monthly_grant' AND l."reference" = w."monthlyPeriod"
     LIMIT 1),
    w."monthlyCredits")
WHERE w."monthlyPeriod" IS NOT NULL;

ALTER TABLE "AiCreditWallet" DROP CONSTRAINT "AiCreditWallet_nonnegative";
ALTER TABLE "AiCreditWallet" ADD CONSTRAINT "AiCreditWallet_nonnegative"
    CHECK ("monthlyCredits" >= 0 AND "purchasedCredits" >= 0 AND "deficitCredits" >= 0
       AND "bonusCredits" >= 0 AND "monthlyAllowance" >= 0);

-- Istoricul: soldul bonus după fiecare mișcare + motivul (obligatoriu la bonusurile din Admin).
ALTER TABLE "AiCreditLedger"
    ADD COLUMN "bonusAfter" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "note" VARCHAR(300);

-- Pachetele de credite (administrate din Admin; create INACTIVE implicit, plata neconectată).
CREATE TABLE "AiCreditPack" (
    "id" VARCHAR(40) NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "credits" INTEGER NOT NULL,
    "priceCents" INTEGER NOT NULL,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'RON',
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT false,
    "createdByUserId" VARCHAR(64),
    "updatedByUserId" VARCHAR(64),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AiCreditPack_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "AiCreditPack_values" CHECK ("credits" > 0 AND "priceCents" >= 0)
);

CREATE INDEX "AiCreditPack_isActive_sortOrder_idx" ON "AiCreditPack"("isActive", "sortOrder");
