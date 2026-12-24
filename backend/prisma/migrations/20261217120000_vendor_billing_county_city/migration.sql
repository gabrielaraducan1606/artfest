-- Județul și localitatea în „Date facturare” (VendorBilling): sursa unică a datelor de facturare.
--
-- Aditivă și compatibilă cu codul aflat deja în producție:
--   * două coloane opționale, fără valori implicite (furnizorii existenți rămân cu NULL);
--   * nicio altă coloană, niciun index, nicio constrângere nouă;
--   * județul și localitatea NU se deduc din adresa existentă.

ALTER TABLE "VendorBilling" ADD COLUMN "county" VARCHAR(64),
ADD COLUMN "city" VARCHAR(120);

-- Preluare unică a valorilor completate deja în formularul de abonament (VendorBillingLocality),
-- doar acolo unde câmpurile noi sunt necompletate. Tabela veche rămâne neatinsă (se elimină ulterior);
-- updatedAt nu se schimbă (e gestionat doar de Prisma).
UPDATE "VendorBilling" AS b
SET "county" = l."county", "city" = l."city"
FROM "VendorBillingLocality" AS l
WHERE l."vendorId" = b."vendorId"
  AND b."county" IS NULL
  AND b."city" IS NULL;
