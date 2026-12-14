-- Comutatorul clasificării AI a catalogului public /cadou (Admin). Aditiv, oprit implicit.
-- Nu modifică date existente, inventarul, POS-ul sau deconturile.
ALTER TABLE "ArtfestFairCatalogSettings" ADD COLUMN "aiClassificationEnabled" BOOLEAN NOT NULL DEFAULT false;
