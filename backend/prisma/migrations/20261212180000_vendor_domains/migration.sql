-- Administrare domenii (Admin): domeniile proprii ale furnizorilor, costurile, documentele private, auditul.
-- Doar tabele noi + o coloană nullable pe VendorDomainRequest. Nu modifică date existente.

-- AlterTable
ALTER TABLE "VendorDomainRequest" ADD COLUMN "confirmedAt" TIMESTAMP(3);

-- CreateEnum
CREATE TYPE "VendorDomainTechStatus" AS ENUM ('PURCHASED', 'CONNECTING', 'NEEDS_VERIFICATION', 'AWAITING_NAMESERVERS', 'AWAITING_DNS', 'AWAITING_SSL', 'CONNECTED', 'ERROR', 'DISCONNECTED');

-- CreateTable
CREATE TABLE "VendorDomain" (
    "id" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "serviceId" TEXT,
    "domainRequestId" TEXT,
    "hostname" VARCHAR(253) NOT NULL,
    "wwwEnabled" BOOLEAN NOT NULL DEFAULT true,
    "registrar" VARCHAR(64) NOT NULL DEFAULT 'RoTLD',
    "registrantType" VARCHAR(16) NOT NULL,
    "registrantName" VARCHAR(200) NOT NULL,
    "registrantTaxId" VARCHAR(32),
    "registrantVerified" BOOLEAN NOT NULL DEFAULT false,
    "purchasedAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "notes" TEXT,
    "techStatus" "VendorDomainTechStatus" NOT NULL DEFAULT 'PURCHASED',
    "dnsMode" VARCHAR(32) NOT NULL DEFAULT 'vercel_nameservers',
    "provider" VARCHAR(32) NOT NULL DEFAULT 'simulated',
    "providerProjectRef" VARCHAR(128),
    "providerState" JSONB,
    "sslStatus" VARCHAR(32),
    "wwwStatus" VARCHAR(32),
    "httpsStatus" VARCHAR(32),
    "siteStatus" VARCHAR(32),
    "existingRecords" JSONB,
    "existingRecordsAckAt" TIMESTAMP(3),
    "existingRecordsAckById" TEXT,
    "nameserversConfirmedAt" TIMESTAMP(3),
    "nameserversConfirmedBy" TEXT,
    "lastCheckedAt" TIMESTAMP(3),
    "lastErrorCode" VARCHAR(64),
    "lastError" VARCHAR(500),
    "operationLockId" VARCHAR(64),
    "operationLockedAt" TIMESTAMP(3),
    "connectedAt" TIMESTAMP(3),
    "publicationApprovedAt" TIMESTAMP(3),
    "publicationApprovedBy" TEXT,
    "disconnectedAt" TIMESTAMP(3),
    "disconnectedById" TEXT,
    "disconnectReason" VARCHAR(500),
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VendorDomain_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VendorDomainCost" (
    "id" TEXT NOT NULL,
    "domainId" TEXT NOT NULL,
    "kind" VARCHAR(16) NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'RON',
    "artfestCostCents" INTEGER NOT NULL,
    "paidAt" TIMESTAMP(3),
    "serviceProvider" VARCHAR(64) NOT NULL DEFAULT 'RoTLD',
    "invoiceNumber" VARCHAR(64),
    "invoiceDate" TIMESTAMP(3),
    "invoiceBeneficiary" VARCHAR(200),
    "paymentMethod" VARCHAR(32),
    "docsStatus" VARCHAR(16) NOT NULL DEFAULT 'MISSING',
    "docsVerifiedAt" TIMESTAMP(3),
    "docsVerifiedById" TEXT,
    "periodFrom" TIMESTAMP(3),
    "expiresAtAfter" TIMESTAMP(3),
    "vendorSubscriptionId" TEXT,
    "planCode" VARCHAR(32),
    "notes" TEXT,
    "supersedesId" TEXT,
    "idempotencyKey" VARCHAR(64) NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VendorDomainCost_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VendorDomainDocument" (
    "id" TEXT NOT NULL,
    "domainId" TEXT NOT NULL,
    "costId" TEXT NOT NULL,
    "kind" VARCHAR(16) NOT NULL,
    "fileName" VARCHAR(200) NOT NULL,
    "mimeType" VARCHAR(64) NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "sha256" VARCHAR(64) NOT NULL,
    "content" BYTEA NOT NULL,
    "uploadedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VendorDomainDocument_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VendorDomainEvent" (
    "id" TEXT NOT NULL,
    "domainId" TEXT NOT NULL,
    "action" VARCHAR(48) NOT NULL,
    "actorUserId" TEXT,
    "fromStatus" VARCHAR(32),
    "toStatus" VARCHAR(32),
    "message" VARCHAR(500),
    "details" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VendorDomainEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "VendorDomain_domainRequestId_key" ON "VendorDomain"("domainRequestId");
CREATE UNIQUE INDEX "VendorDomain_hostname_key" ON "VendorDomain"("hostname");
CREATE INDEX "VendorDomain_vendorId_idx" ON "VendorDomain"("vendorId");
CREATE INDEX "VendorDomain_serviceId_idx" ON "VendorDomain"("serviceId");
CREATE INDEX "VendorDomain_techStatus_updatedAt_idx" ON "VendorDomain"("techStatus", "updatedAt");
CREATE INDEX "VendorDomain_expiresAt_idx" ON "VendorDomain"("expiresAt");
CREATE UNIQUE INDEX "VendorDomainCost_supersedesId_key" ON "VendorDomainCost"("supersedesId");
CREATE INDEX "VendorDomainCost_paidAt_idx" ON "VendorDomainCost"("paidAt");
CREATE INDEX "VendorDomainCost_docsStatus_idx" ON "VendorDomainCost"("docsStatus");
CREATE UNIQUE INDEX "VendorDomainCost_domainId_idempotencyKey_key" ON "VendorDomainCost"("domainId", "idempotencyKey");
CREATE INDEX "VendorDomainDocument_domainId_idx" ON "VendorDomainDocument"("domainId");
CREATE UNIQUE INDEX "VendorDomainDocument_costId_sha256_key" ON "VendorDomainDocument"("costId", "sha256");
CREATE INDEX "VendorDomainEvent_domainId_createdAt_idx" ON "VendorDomainEvent"("domainId", "createdAt");

-- Un magazin are cel mult UN domeniu independent nedeconectat (www nu e domeniu separat).
-- Index parțial: Prisma nu îl poate exprima; serviciul verifică și el regula (mesaj clar).
CREATE UNIQUE INDEX "VendorDomain_one_active_per_service" ON "VendorDomain"("serviceId")
    WHERE "serviceId" IS NOT NULL AND "techStatus" <> 'DISCONNECTED';

-- Formatul domeniului principal: litere mici, fără www., fără port (validat și în aplicație).
ALTER TABLE "VendorDomain" ADD CONSTRAINT "VendorDomain_hostname_format"
    CHECK ("hostname" = lower("hostname") AND "hostname" NOT LIKE 'www.%' AND "hostname" ~ '^[a-z0-9.-]+\.[a-z]{2,24}$');

ALTER TABLE "VendorDomainCost" ADD CONSTRAINT "VendorDomainCost_amounts_nonnegative"
    CHECK ("amountCents" >= 0 AND "artfestCostCents" >= 0 AND "artfestCostCents" <= "amountCents");

-- AddForeignKey
ALTER TABLE "VendorDomain" ADD CONSTRAINT "VendorDomain_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "VendorDomain" ADD CONSTRAINT "VendorDomain_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "VendorService"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "VendorDomain" ADD CONSTRAINT "VendorDomain_domainRequestId_fkey" FOREIGN KEY ("domainRequestId") REFERENCES "VendorDomainRequest"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "VendorDomainCost" ADD CONSTRAINT "VendorDomainCost_domainId_fkey" FOREIGN KEY ("domainId") REFERENCES "VendorDomain"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "VendorDomainCost" ADD CONSTRAINT "VendorDomainCost_supersedesId_fkey" FOREIGN KEY ("supersedesId") REFERENCES "VendorDomainCost"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "VendorDomainDocument" ADD CONSTRAINT "VendorDomainDocument_domainId_fkey" FOREIGN KEY ("domainId") REFERENCES "VendorDomain"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "VendorDomainDocument" ADD CONSTRAINT "VendorDomainDocument_costId_fkey" FOREIGN KEY ("costId") REFERENCES "VendorDomainCost"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "VendorDomainEvent" ADD CONSTRAINT "VendorDomainEvent_domainId_fkey" FOREIGN KEY ("domainId") REFERENCES "VendorDomain"("id") ON DELETE CASCADE ON UPDATE CASCADE;
