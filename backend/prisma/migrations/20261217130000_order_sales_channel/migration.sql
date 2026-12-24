-- Canalul comercial în care e FINALIZATĂ comanda (Order) și copia lui în comisionul fixat la plasare
-- (ShipmentCommissionSnapshot): baza politicii de comision pe canal (marketplace / domeniul propriu).
-- ADITIVĂ:
--  - două coloane NULLABLE, FĂRĂ valoare implicită și FĂRĂ completare: comenzile și snapshot-urile existente
--    rămân NULL = „anterioare câmpului, neclasificate” (nu se presupune niciun canal); comisioanele,
--    câștigurile, deconturile și facturile existente NU sunt citite și NU sunt modificate;
--  - ADD COLUMN fără DEFAULT = doar catalogul (fără rescrierea tabelelor), blocare scurtă;
--  - CHECK cu valorile permise, adăugat NOT VALID + VALIDATE (rândurile existente sunt NULL, deci valide;
--    VALIDATE ia doar SHARE UPDATE EXCLUSIVE, fără să blocheze scrierile).
--  - compatibilă cu versiunea din producție: codul actual nu citește și nu scrie coloanele.

-- AlterTable
ALTER TABLE "Order" ADD COLUMN "salesChannel" VARCHAR(20);

-- AlterTable
ALTER TABLE "ShipmentCommissionSnapshot" ADD COLUMN "salesChannel" VARCHAR(20);

ALTER TABLE "Order" ADD CONSTRAINT "Order_salesChannel_chk"
  CHECK ("salesChannel" IS NULL OR "salesChannel" IN ('MARKETPLACE', 'OWN_STORE', 'VENDOR_MANUAL')) NOT VALID;
ALTER TABLE "Order" VALIDATE CONSTRAINT "Order_salesChannel_chk";

ALTER TABLE "ShipmentCommissionSnapshot" ADD CONSTRAINT "ShipmentCommissionSnapshot_salesChannel_chk"
  CHECK ("salesChannel" IS NULL OR "salesChannel" IN ('MARKETPLACE', 'OWN_STORE', 'VENDOR_MANUAL')) NOT VALID;
ALTER TABLE "ShipmentCommissionSnapshot" VALIDATE CONSTRAINT "ShipmentCommissionSnapshot_salesChannel_chk";
