-- Catalogul public al târgului (artfest.ro/cadou): sugestiile AI de categorii / destinatari.
-- STRICT ADITIVĂ: un tabel nou, fără modificări ale tabelelor existente și fără date.
-- Sugestiile NU se publică: se aplică în "ArtfestFairCatalogItemCategory" doar după acceptarea din Admin.

-- CreateTable
CREATE TABLE "ArtfestFairCatalogAiSuggestion" (
    "inventoryItemId" TEXT NOT NULL,
    "fairId" TEXT NOT NULL,
    "inputHash" VARCHAR(64) NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'PENDING',
    "categoryIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "details" JSONB NOT NULL DEFAULT '[]',
    "note" VARCHAR(300),
    "model" VARCHAR(40),
    "usedImage" BOOLEAN NOT NULL DEFAULT false,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "costMicroUsd" INTEGER NOT NULL DEFAULT 0,
    "error" VARCHAR(120),
    "createdById" TEXT,
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ArtfestFairCatalogAiSuggestion_pkey" PRIMARY KEY ("inventoryItemId")
);

-- CreateIndex
CREATE INDEX "ArtfestFairCatalogAiSuggestion_fairId_status_idx" ON "ArtfestFairCatalogAiSuggestion"("fairId", "status");

-- AddForeignKey
ALTER TABLE "ArtfestFairCatalogAiSuggestion" ADD CONSTRAINT "ArtfestFairCatalogAiSuggestion_inventoryItemId_fkey" FOREIGN KEY ("inventoryItemId") REFERENCES "ArtfestFairInventoryItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ArtfestFairCatalogAiSuggestion" ADD CONSTRAINT "ArtfestFairCatalogAiSuggestion_fairId_fkey" FOREIGN KEY ("fairId") REFERENCES "ArtfestFair"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
