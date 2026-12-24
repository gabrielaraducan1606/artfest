-- backend/scripts/productLimitsActivation.sql
--
-- Activarea limitelor de produse pe magazin (decizie 2026-12-24): Basic 50, Pro 150, Business nelimitat.
-- PREGĂTIT, NEEXECUTAT. Se rulează MANUAL, după deploy și după informarea furnizorilor, în ordinea de mai jos.
-- Mecanismul existent: SubscriptionPlan.maxProducts (null = nelimitat) + Vendor.productLimitOverride
-- (-1 = nelimitat, număr = derogare individuală). Regula din cod: backend/src/services/productLimits.js.
-- Efect: se restricționează DOAR crearea de produse noi; produsele existente peste limită rămân vizibile,
-- editabile și comandabile. Planurile vechi (pro_legacy_*, business_legacy_*, premium) NU se modifică aici.

-- ============ 1. RAPORT (doar citire) - rulează și păstrează rezultatul înainte de activare ============

-- 1a. Limitele actuale ale planurilor
SELECT "code", "isActive", "maxProducts" FROM "SubscriptionPlan" ORDER BY "code";

-- 1b. Magazinele (tip „products”) care ar depăși limita planului efectiv, cu derogările existente.
--     Planul efectiv se aproximează aici prin ultimul abonament activ; aplicația folosește effectivePlan.js.
WITH last_sub AS (
  SELECT DISTINCT ON (vs."vendorId") vs."vendorId", sp."code" AS plan_code
  FROM "VendorSubscription" vs JOIN "SubscriptionPlan" sp ON sp."id" = vs."planId"
  WHERE vs."status" IN ('active', 'trialing', 'past_due', 'canceled_at_period_end') AND (vs."endAt" IS NULL OR vs."endAt" > now())
  ORDER BY vs."vendorId", (sp."code" <> 'basic') DESC, vs."endAt" DESC NULLS FIRST
)
SELECT s."id" AS service_id, s."vendorId", COALESCE(ls.plan_code, 'basic') AS plan_code, v."productLimitOverride",
       COUNT(p."id")::int AS products
FROM "VendorService" s
JOIN "ServiceType" t ON t."id" = s."typeId" AND t."code" = 'products'
JOIN "Vendor" v ON v."id" = s."vendorId"
LEFT JOIN last_sub ls ON ls."vendorId" = s."vendorId"
LEFT JOIN "Product" p ON p."serviceId" = s."id"
GROUP BY s."id", s."vendorId", ls.plan_code, v."productLimitOverride"
HAVING COUNT(p."id") > CASE COALESCE(ls.plan_code, 'basic') WHEN 'basic' THEN 50 WHEN 'pro' THEN 150 ELSE 2147483647 END
ORDER BY products DESC;

-- ============ 2. ACTIVARE (scriere) - doar după aprobare ============
BEGIN;
UPDATE "SubscriptionPlan" SET "maxProducts" = 50  WHERE "code" = 'basic'    AND "maxProducts" IS NULL;
UPDATE "SubscriptionPlan" SET "maxProducts" = 150 WHERE "code" = 'pro'      AND "maxProducts" IS NULL;
-- Business rămâne nelimitat (null): nicio modificare.
SELECT "code", "maxProducts" FROM "SubscriptionPlan" WHERE "code" IN ('basic', 'pro', 'business');
COMMIT;

-- ============ 3. REVENIRE (scriere) - dacă activarea trebuie retrasă ============
-- BEGIN;
-- UPDATE "SubscriptionPlan" SET "maxProducts" = NULL WHERE "code" IN ('basic', 'pro');
-- COMMIT;
