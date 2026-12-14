-- Editorul de prezentare al catalogului public /cadou (Admin). Strict aditiv, toate câmpurile opționale:
-- produsele existente rămân neschimbate (NULL / listă goală = datele originale din inventar / marketplace).
-- Nu modifică inventarul, POS-ul, prețurile, vânzările, deconturile sau produsele din marketplace.
ALTER TABLE "ArtfestFairCatalogItem" ADD COLUMN     "descriptionOverride" TEXT,
ADD COLUMN     "extraImageUrls" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "titleOverride" VARCHAR(200);
