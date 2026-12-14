-- Târg Artfest: catalogul public (artfest.ro/cadou) + rezervări online.
-- STRICT ADITIVĂ: doar tipuri, tabele, indexuri și chei străine NOI. Nicio coloană / tabelă existentă
-- nu este modificată sau ștearsă; nicio dată existentă nu este atinsă.
-- Cheile străine către "ArtfestFair", "ArtfestFairInventoryItem" și "ArtfestFairSale" iau pentru un
-- moment un lock SHARE ROW EXCLUSIVE pe aceste tabele (tabelele noi sunt goale => validare instantanee).
-- Recomandare: aplicare în afara orelor de vânzare la târg.

-- CreateEnum
CREATE TYPE "ArtfestCatalogCategoryKind" AS ENUM ('CATEGORY', 'RECIPIENT');

-- CreateEnum
CREATE TYPE "ArtfestCatalogPackagingKind" AS ENUM ('BAG', 'WRAP');

-- CreateEnum
CREATE TYPE "ArtfestCatalogPromoScope" AS ENUM ('ALL', 'VENDOR', 'CATEGORY', 'ITEMS', 'ARTFEST_OWN');

-- CreateEnum
CREATE TYPE "ArtfestCatalogPromoFunding" AS ENUM ('ARTFEST', 'VENDOR');

-- CreateEnum
CREATE TYPE "ArtfestCatalogPromoStatus" AS ENUM ('DRAFT', 'ACTIVE', 'PAUSED');

-- CreateEnum
CREATE TYPE "ArtfestReservationStatus" AS ENUM ('PENDING', 'CONFIRMED', 'READY_FOR_PICKUP', 'COMPLETED', 'CANCELED', 'REJECTED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "ArtfestReservationPaymentMethod" AS ENUM ('CASH_ON_PICKUP', 'CARD_ON_PICKUP', 'ONLINE_CARD');

-- CreateEnum
CREATE TYPE "ArtfestReservationPaymentStatus" AS ENUM ('UNPAID', 'PAID_CASH', 'PAID_CARD', 'ONLINE_PENDING', 'PAID_ONLINE', 'PAYMENT_FAILED', 'REFUNDED', 'PARTIALLY_REFUNDED');

-- CreateEnum
CREATE TYPE "ArtfestReservationLineKind" AS ENUM ('PRODUCT', 'PACKAGING');

-- CreateTable
CREATE TABLE "ArtfestFairCatalogSettings" (
    "id" TEXT NOT NULL,
    "fairId" TEXT NOT NULL,
    "catalogEnabled" BOOLEAN NOT NULL DEFAULT false,
    "reservationsEnabled" BOOLEAN NOT NULL DEFAULT false,
    "heroTitle" VARCHAR(160),
    "heroMessage" VARCHAR(300),
    "bannerImageUrl" TEXT,
    "locationText" VARCHAR(200),
    "periodText" VARCHAR(160),
    "directionsUrl" TEXT,
    "pickupHours" INTEGER NOT NULL DEFAULT 48,
    "reservationsCloseAt" TIMESTAMP(3),
    "pickupSlots" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ArtfestFairCatalogSettings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ArtfestFairCatalogCategory" (
    "id" TEXT NOT NULL,
    "fairId" TEXT NOT NULL,
    "kind" "ArtfestCatalogCategoryKind" NOT NULL DEFAULT 'CATEGORY',
    "slug" VARCHAR(80) NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "imageUrl" TEXT,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ArtfestFairCatalogCategory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ArtfestFairCatalogItemCategory" (
    "categoryId" TEXT NOT NULL,
    "inventoryItemId" TEXT NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ArtfestFairCatalogItemCategory_pkey" PRIMARY KEY ("categoryId","inventoryItemId")
);

-- CreateTable
CREATE TABLE "ArtfestFairCatalogItem" (
    "inventoryItemId" TEXT NOT NULL,
    "fairId" TEXT NOT NULL,
    "featured" BOOLEAN NOT NULL DEFAULT false,
    "hidden" BOOLEAN NOT NULL DEFAULT false,
    "imageUrl" TEXT,
    "updatedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ArtfestFairCatalogItem_pkey" PRIMARY KEY ("inventoryItemId")
);

-- CreateTable
CREATE TABLE "ArtfestFairCatalogPackaging" (
    "id" TEXT NOT NULL,
    "fairId" TEXT NOT NULL,
    "kind" "ArtfestCatalogPackagingKind" NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "description" VARCHAR(300),
    "imageUrl" TEXT,
    "displayPriceCents" INTEGER NOT NULL,
    "inventoryItemId" TEXT,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT false,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ArtfestFairCatalogPackaging_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ArtfestFairCatalogPromo" (
    "id" TEXT NOT NULL,
    "fairId" TEXT NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "percentBps" INTEGER NOT NULL,
    "scope" "ArtfestCatalogPromoScope" NOT NULL,
    "vendorId" TEXT,
    "categoryId" TEXT,
    "itemIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "funding" "ArtfestCatalogPromoFunding" NOT NULL DEFAULT 'ARTFEST',
    "status" "ArtfestCatalogPromoStatus" NOT NULL DEFAULT 'DRAFT',
    "startsAt" TIMESTAMP(3),
    "endsAt" TIMESTAMP(3),
    "vendorConsents" JSONB NOT NULL DEFAULT '[]',
    "createdById" TEXT,
    "activatedAt" TIMESTAMP(3),
    "activatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ArtfestFairCatalogPromo_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ArtfestFairReservation" (
    "id" TEXT NOT NULL,
    "fairId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "reference" VARCHAR(20) NOT NULL,
    "status" "ArtfestReservationStatus" NOT NULL DEFAULT 'PENDING',
    "paymentMethod" "ArtfestReservationPaymentMethod" NOT NULL,
    "paymentStatus" "ArtfestReservationPaymentStatus" NOT NULL DEFAULT 'UNPAID',
    "customerName" VARCHAR(120),
    "customerPhone" VARCHAR(20),
    "phoneHash" VARCHAR(64),
    "pickupDate" DATE NOT NULL,
    "pickupSlot" VARCHAR(40),
    "customerNotes" TEXT,
    "wrapNotes" TEXT,
    "adminNotes" TEXT,
    "pickupDeadlineAt" TIMESTAMP(3),
    "productsListCents" INTEGER NOT NULL,
    "productsDiscountCents" INTEGER NOT NULL DEFAULT 0,
    "bagsCents" INTEGER NOT NULL DEFAULT 0,
    "wrapCents" INTEGER NOT NULL DEFAULT 0,
    "totalCents" INTEGER NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "changeNoticePending" BOOLEAN NOT NULL DEFAULT false,
    "setAsideConfirmed" BOOLEAN NOT NULL DEFAULT false,
    "viewedAt" TIMESTAMP(3),
    "idempotencyKey" VARCHAR(100) NOT NULL,
    "requestHash" VARCHAR(64) NOT NULL,
    "contentHash" VARCHAR(64) NOT NULL,
    "saleId" TEXT,
    "completedPartially" BOOLEAN NOT NULL DEFAULT false,
    "confirmedAt" TIMESTAMP(3),
    "confirmedById" TEXT,
    "readyAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "completedById" TEXT,
    "canceledAt" TIMESTAMP(3),
    "rejectedAt" TIMESTAMP(3),
    "expiredAt" TIMESTAMP(3),
    "closedReason" VARCHAR(300),
    "anonymizedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ArtfestFairReservation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ArtfestFairReservationLine" (
    "id" TEXT NOT NULL,
    "reservationId" TEXT NOT NULL,
    "kind" "ArtfestReservationLineKind" NOT NULL DEFAULT 'PRODUCT',
    "inventoryItemId" TEXT,
    "packagingId" TEXT,
    "titleSnapshot" VARCHAR(200) NOT NULL,
    "creatorSnapshot" VARCHAR(160),
    "imageUrlSnapshot" TEXT,
    "quantity" INTEGER NOT NULL,
    "unitListCents" INTEGER NOT NULL,
    "lineListCents" INTEGER NOT NULL,
    "lineDiscountCents" INTEGER NOT NULL DEFAULT 0,
    "lineTotalCents" INTEGER NOT NULL,
    "promoId" TEXT,
    "promoBps" INTEGER,
    "promoFunding" "ArtfestCatalogPromoFunding",
    "completedQty" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ArtfestFairReservationLine_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ArtfestFairReservationEvent" (
    "id" TEXT NOT NULL,
    "reservationId" TEXT NOT NULL,
    "type" VARCHAR(40) NOT NULL,
    "fromStatus" VARCHAR(30),
    "toStatus" VARCHAR(30),
    "actorUserId" TEXT,
    "data" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ArtfestFairReservationEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ArtfestFairCatalogSettings_fairId_key" ON "ArtfestFairCatalogSettings"("fairId");

-- CreateIndex
CREATE INDEX "ArtfestFairCatalogCategory_fairId_kind_isActive_sortOrder_idx" ON "ArtfestFairCatalogCategory"("fairId", "kind", "isActive", "sortOrder");

-- CreateIndex
CREATE UNIQUE INDEX "ArtfestFairCatalogCategory_fairId_slug_key" ON "ArtfestFairCatalogCategory"("fairId", "slug");

-- CreateIndex
CREATE INDEX "ArtfestFairCatalogItemCategory_inventoryItemId_idx" ON "ArtfestFairCatalogItemCategory"("inventoryItemId");

-- CreateIndex
CREATE INDEX "ArtfestFairCatalogItem_fairId_featured_idx" ON "ArtfestFairCatalogItem"("fairId", "featured");

-- CreateIndex
CREATE UNIQUE INDEX "ArtfestFairCatalogPackaging_inventoryItemId_key" ON "ArtfestFairCatalogPackaging"("inventoryItemId");

-- CreateIndex
CREATE INDEX "ArtfestFairCatalogPackaging_fairId_isActive_sortOrder_idx" ON "ArtfestFairCatalogPackaging"("fairId", "isActive", "sortOrder");

-- CreateIndex
CREATE INDEX "ArtfestFairCatalogPromo_fairId_status_idx" ON "ArtfestFairCatalogPromo"("fairId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "ArtfestFairReservation_reference_key" ON "ArtfestFairReservation"("reference");

-- CreateIndex
CREATE UNIQUE INDEX "ArtfestFairReservation_idempotencyKey_key" ON "ArtfestFairReservation"("idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "ArtfestFairReservation_saleId_key" ON "ArtfestFairReservation"("saleId");

-- CreateIndex
CREATE INDEX "ArtfestFairReservation_fairId_status_createdAt_idx" ON "ArtfestFairReservation"("fairId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "ArtfestFairReservation_phoneHash_createdAt_idx" ON "ArtfestFairReservation"("phoneHash", "createdAt");

-- CreateIndex
CREATE INDEX "ArtfestFairReservation_status_pickupDeadlineAt_idx" ON "ArtfestFairReservation"("status", "pickupDeadlineAt");

-- CreateIndex
CREATE UNIQUE INDEX "ArtfestFairReservation_fairId_number_key" ON "ArtfestFairReservation"("fairId", "number");

-- CreateIndex
CREATE INDEX "ArtfestFairReservationLine_inventoryItemId_idx" ON "ArtfestFairReservationLine"("inventoryItemId");

-- CreateIndex
CREATE INDEX "ArtfestFairReservationLine_packagingId_idx" ON "ArtfestFairReservationLine"("packagingId");

-- CreateIndex
CREATE UNIQUE INDEX "ArtfestFairReservationLine_reservationId_inventoryItemId_key" ON "ArtfestFairReservationLine"("reservationId", "inventoryItemId");

-- CreateIndex
CREATE INDEX "ArtfestFairReservationEvent_reservationId_createdAt_idx" ON "ArtfestFairReservationEvent"("reservationId", "createdAt");

-- AddForeignKey
ALTER TABLE "ArtfestFairCatalogSettings" ADD CONSTRAINT "ArtfestFairCatalogSettings_fairId_fkey" FOREIGN KEY ("fairId") REFERENCES "ArtfestFair"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ArtfestFairCatalogCategory" ADD CONSTRAINT "ArtfestFairCatalogCategory_fairId_fkey" FOREIGN KEY ("fairId") REFERENCES "ArtfestFair"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ArtfestFairCatalogItemCategory" ADD CONSTRAINT "ArtfestFairCatalogItemCategory_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "ArtfestFairCatalogCategory"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ArtfestFairCatalogItemCategory" ADD CONSTRAINT "ArtfestFairCatalogItemCategory_inventoryItemId_fkey" FOREIGN KEY ("inventoryItemId") REFERENCES "ArtfestFairInventoryItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ArtfestFairCatalogItem" ADD CONSTRAINT "ArtfestFairCatalogItem_inventoryItemId_fkey" FOREIGN KEY ("inventoryItemId") REFERENCES "ArtfestFairInventoryItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ArtfestFairCatalogItem" ADD CONSTRAINT "ArtfestFairCatalogItem_fairId_fkey" FOREIGN KEY ("fairId") REFERENCES "ArtfestFair"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ArtfestFairCatalogPackaging" ADD CONSTRAINT "ArtfestFairCatalogPackaging_fairId_fkey" FOREIGN KEY ("fairId") REFERENCES "ArtfestFair"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ArtfestFairCatalogPackaging" ADD CONSTRAINT "ArtfestFairCatalogPackaging_inventoryItemId_fkey" FOREIGN KEY ("inventoryItemId") REFERENCES "ArtfestFairInventoryItem"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ArtfestFairCatalogPromo" ADD CONSTRAINT "ArtfestFairCatalogPromo_fairId_fkey" FOREIGN KEY ("fairId") REFERENCES "ArtfestFair"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ArtfestFairReservation" ADD CONSTRAINT "ArtfestFairReservation_fairId_fkey" FOREIGN KEY ("fairId") REFERENCES "ArtfestFair"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ArtfestFairReservation" ADD CONSTRAINT "ArtfestFairReservation_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "ArtfestFairSale"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ArtfestFairReservationLine" ADD CONSTRAINT "ArtfestFairReservationLine_reservationId_fkey" FOREIGN KEY ("reservationId") REFERENCES "ArtfestFairReservation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ArtfestFairReservationLine" ADD CONSTRAINT "ArtfestFairReservationLine_inventoryItemId_fkey" FOREIGN KEY ("inventoryItemId") REFERENCES "ArtfestFairInventoryItem"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ArtfestFairReservationLine" ADD CONSTRAINT "ArtfestFairReservationLine_packagingId_fkey" FOREIGN KEY ("packagingId") REFERENCES "ArtfestFairCatalogPackaging"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ArtfestFairReservationEvent" ADD CONSTRAINT "ArtfestFairReservationEvent_reservationId_fkey" FOREIGN KEY ("reservationId") REFERENCES "ArtfestFairReservation"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- ===================== constrângeri de integritate (CHECK) =====================
ALTER TABLE "ArtfestFairCatalogSettings"
  ADD CONSTRAINT "AFCS_pickupHours_chk" CHECK ("pickupHours" BETWEEN 1 AND 336);

ALTER TABLE "ArtfestFairCatalogPackaging"
  ADD CONSTRAINT "AFCP_price_chk" CHECK ("displayPriceCents" > 0);

ALTER TABLE "ArtfestFairCatalogPromo"
  ADD CONSTRAINT "AFCPR_percent_chk" CHECK ("percentBps" BETWEEN 100 AND 9000),
  ADD CONSTRAINT "AFCPR_period_chk" CHECK ("startsAt" IS NULL OR "endsAt" IS NULL OR "endsAt" > "startsAt"),
  ADD CONSTRAINT "AFCPR_artfest_own_chk" CHECK (NOT ("scope" = 'ARTFEST_OWN' AND "funding" = 'VENDOR'));

ALTER TABLE "ArtfestFairReservation"
  ADD CONSTRAINT "AFR_number_chk" CHECK ("number" > 0),
  ADD CONSTRAINT "AFR_amounts_chk" CHECK (
    "productsListCents" >= 0 AND "productsDiscountCents" >= 0 AND "productsDiscountCents" <= "productsListCents"
    AND "bagsCents" >= 0 AND "wrapCents" >= 0
    AND "totalCents" = "productsListCents" - "productsDiscountCents" + "bagsCents" + "wrapCents"
  ),
  ADD CONSTRAINT "AFR_revision_chk" CHECK ("revision" >= 1),
  -- o rezervare finalizată are exact o vânzare POS; doar cele finalizate au vânzare
  ADD CONSTRAINT "AFR_completed_sale_chk" CHECK (("status" = 'COMPLETED') = ("saleId" IS NOT NULL)),
  -- „achitat” doar cu vânzare (sau, în viitor, plată online confirmată de procesator)
  ADD CONSTRAINT "AFR_paid_chk" CHECK ("paymentStatus" NOT IN ('PAID_CASH', 'PAID_CARD') OR "saleId" IS NOT NULL);

ALTER TABLE "ArtfestFairReservationLine"
  ADD CONSTRAINT "AFRL_qty_chk" CHECK ("quantity" > 0 AND "completedQty" >= 0 AND "completedQty" <= "quantity"),
  ADD CONSTRAINT "AFRL_amounts_chk" CHECK (
    "unitListCents" > 0 AND "lineListCents" = "unitListCents" * "quantity"
    AND "lineDiscountCents" >= 0 AND "lineDiscountCents" <= "lineListCents"
    AND "lineTotalCents" = "lineListCents" - "lineDiscountCents"
  ),
  ADD CONSTRAINT "AFRL_kind_chk" CHECK ("kind" = 'PRODUCT' OR "packagingId" IS NOT NULL OR "inventoryItemId" IS NULL),
  ADD CONSTRAINT "AFRL_promo_chk" CHECK (("promoBps" IS NULL) = ("promoFunding" IS NULL));
