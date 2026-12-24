-- Conturile clienților magazinelor independente (doar Business; comutator STOREFRONT_CUSTOMER_ACCOUNTS_ENABLED).
-- ADITIVĂ:
--  - trei tabele noi, goale (clienți per magazin, tokenuri de verificare / resetare / documente, adrese);
--  - "Order"."storefrontCustomerId": coloană OPȚIONALĂ, NULL pentru toate comenzile existente (ADD COLUMN fără
--    valoare implicită = doar catalog, fără rescrierea tabelului). Comenzile istorice NU se asociază automat.
--  - indexul pe "Order"."storefrontCustomerId": CREATE INDEX ține un SHARE lock pe "Order" (blochează scrierile,
--    nu citirile) cât se construiește indexul; pe un tabel mic durează sub o secundă.
-- Fără FK spre "Order" (fără blocare suplimentară pe comenzi); FK doar între tabelele noi și "VendorService".

-- CreateTable
CREATE TABLE "StorefrontCustomer" (
    "id" TEXT NOT NULL,
    "serviceId" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "email" VARCHAR(254) NOT NULL,
    "emailNormalized" VARCHAR(254) NOT NULL,
    "passwordHash" TEXT,
    "name" VARCHAR(120) NOT NULL,
    "phone" VARCHAR(40),
    "emailVerifiedAt" TIMESTAMP(3),
    "tokenVersion" INTEGER NOT NULL DEFAULT 0,
    -- ACTIVE | DELETED (ștergere la cererea clientului: date personale anonimizate, comenzile păstrate)
    "status" VARCHAR(16) NOT NULL DEFAULT 'ACTIVE',
    "termsAcceptedAt" TIMESTAMP(3),
    "lastLoginAt" TIMESTAMP(3),
    "deletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StorefrontCustomer_pkey" PRIMARY KEY ("id")
);

-- același email = conturi DISTINCTE în magazine diferite; unic doar în interiorul magazinului
CREATE UNIQUE INDEX "StorefrontCustomer_serviceId_emailNormalized_key" ON "StorefrontCustomer"("serviceId", "emailNormalized");
CREATE INDEX "StorefrontCustomer_vendorId_createdAt_idx" ON "StorefrontCustomer"("vendorId", "createdAt");
CREATE INDEX "StorefrontCustomer_emailNormalized_idx" ON "StorefrontCustomer"("emailNormalized");

-- CreateTable
CREATE TABLE "StorefrontCustomerToken" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    -- VERIFY_EMAIL | RESET_PASSWORD | DOCUMENTS
    "purpose" VARCHAR(24) NOT NULL,
    "tokenHash" VARCHAR(64) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StorefrontCustomerToken_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "StorefrontCustomerToken_tokenHash_key" ON "StorefrontCustomerToken"("tokenHash");
CREATE INDEX "StorefrontCustomerToken_customerId_purpose_idx" ON "StorefrontCustomerToken"("customerId", "purpose");

-- CreateTable
CREATE TABLE "StorefrontCustomerAddress" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "firstName" VARCHAR(80) NOT NULL,
    "lastName" VARCHAR(80) NOT NULL,
    "phone" VARCHAR(40) NOT NULL,
    "county" VARCHAR(120) NOT NULL,
    "city" VARCHAR(160) NOT NULL,
    "street" VARCHAR(500) NOT NULL,
    "postalCode" VARCHAR(16),
    "notes" VARCHAR(500),
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StorefrontCustomerAddress_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "StorefrontCustomerAddress_customerId_idx" ON "StorefrontCustomerAddress"("customerId");

-- AlterTable: asocierea OPȚIONALĂ a comenzilor noi cu contul clientului
ALTER TABLE "Order" ADD COLUMN "storefrontCustomerId" TEXT;
CREATE INDEX "Order_storefrontCustomerId_createdAt_idx" ON "Order"("storefrontCustomerId", "createdAt");

-- AddForeignKey (doar tabele noi)
ALTER TABLE "StorefrontCustomer" ADD CONSTRAINT "StorefrontCustomer_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "VendorService"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "StorefrontCustomerToken" ADD CONSTRAINT "StorefrontCustomerToken_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "StorefrontCustomer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "StorefrontCustomerAddress" ADD CONSTRAINT "StorefrontCustomerAddress_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "StorefrontCustomer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
