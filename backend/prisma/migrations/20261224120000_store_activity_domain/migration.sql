-- Clasificarea per magazin („Alt domeniu de activitate” la nivel de magazin).
-- Doar adaugă o coloană OPȚIONALĂ, fără valori: toate magazinele existente păstrează comportamentul
-- determinat de domeniul contului (Vendor.activityDomain). Fără completări de date, fără indexuri noi.
ALTER TABLE "VendorService" ADD COLUMN "activityDomain" "VendorActivityDomain";
