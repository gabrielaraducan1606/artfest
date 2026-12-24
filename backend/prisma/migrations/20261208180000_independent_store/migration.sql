-- Store Builder: configurația magazinului independent și versiunile publicate.
-- ADITIVĂ: două tabele noi, goale, și un enum. Nu modifică magazine, produse, comenzi sau abonamente.
-- Cheia străină blochează scurt scrierile în "VendorService".

-- CreateEnum
CREATE TYPE "IndependentStoreStatus" AS ENUM ('UNPUBLISHED', 'PUBLISHED');

-- CreateTable
CREATE TABLE "IndependentStore" (
    "id" TEXT NOT NULL,
    "serviceId" TEXT NOT NULL,
    "draftConfig" JSONB NOT NULL,
    "draftRevision" INTEGER NOT NULL DEFAULT 1,
    "draftUpdatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "status" "IndependentStoreStatus" NOT NULL DEFAULT 'UNPUBLISHED',
    "publishedVersionId" TEXT,
    "publishedAt" TIMESTAMP(3),
    "unpublishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "IndependentStore_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "IndependentStoreVersion" (
    "id" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "config" JSONB NOT NULL,
    "draftRevision" INTEGER NOT NULL,
    "publishedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IndependentStoreVersion_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "IndependentStore_serviceId_key" ON "IndependentStore"("serviceId");

-- CreateIndex
CREATE UNIQUE INDEX "IndependentStore_publishedVersionId_key" ON "IndependentStore"("publishedVersionId");

-- CreateIndex
CREATE UNIQUE INDEX "IndependentStoreVersion_storeId_number_key" ON "IndependentStoreVersion"("storeId", "number");

-- AddForeignKey
ALTER TABLE "IndependentStore" ADD CONSTRAINT "IndependentStore_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "VendorService"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IndependentStore" ADD CONSTRAINT "IndependentStore_publishedVersionId_fkey" FOREIGN KEY ("publishedVersionId") REFERENCES "IndependentStoreVersion"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IndependentStoreVersion" ADD CONSTRAINT "IndependentStoreVersion_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "IndependentStore"("id") ON DELETE CASCADE ON UPDATE CASCADE;

