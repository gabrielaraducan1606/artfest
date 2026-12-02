-- Târg Artfest - POS: reducere procentuală introdusă la casă (pe tot bonul sau pe un produs),
-- suportată EXCLUSIV de Artfest. Vânzătorul rămâne neutru: primește exact suma din calculul fără
-- reducere (regula financiară salvată pe linie: DECLARED_PLUS_MARKUP / DISCOUNTED_COMMISSION /
-- COMMISSION_PERCENT / ARTFEST_OWN). Fără cumul: linia cu reducere manuală nu are altă reducere.
--
-- Pe linie (sumele în coloanele EXISTENTE, CHECK-urile existente rămân valabile):
--   manualDiscountCents  = reducerea liniei (= lineDiscountCents);   lineGrossCents = bază − reducere
--   vendorNetCents       = suma vânzătorului din calculul de bază (neschimbată)
--   partea Artfest       = comisionul de bază − reducere:
--                          ≥ 0 => commissionCents, artfestFundedDiscountCents = 0
--                          < 0 => commissionCents = 0, artfestFundedDiscountCents = costul Artfest
--   AFSL_vendorNet_chk: vendorNet = lineGross − commission − accessories + artfestFunded  ✓
--
-- Doar coloane noi cu valori implicite (0 / NULL / false) + AFSL_finance_rule_chk înlocuit: pentru
-- rândurile existente (manualDiscountCents = 0) condițiile sunt EXACT cele de până acum:
--   - "artfestFundedDiscountCents = 0" devine "≤ manualDiscountCents" (= 0 fără reducere manuală);
--   - DISCOUNTED_COMMISSION se verifică pe încasarea de bază (lineGross + manualDiscount); fără
--     reducere manuală, condiția pe vendorNetCents e echivalentă cu cea pe commissionCents
--     (AFSL_vendorNet_chk cu artfestFunded = 0).
-- Nicio dată existentă nu se modifică.

ALTER TABLE "ArtfestFairSale"
  ADD COLUMN "saleDiscountBps" INTEGER,
  ADD COLUMN "manualDiscountCents" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "artfestCostConfirmed" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "ArtfestFairSale"
  ADD CONSTRAINT "AFS_manual_discount_chk"
    CHECK (
      "manualDiscountCents" >= 0
      AND "manualDiscountCents" <= "discountCents"
      AND ("saleDiscountBps" IS NULL OR "saleDiscountBps" BETWEEN 1 AND 10000)
    );

ALTER TABLE "ArtfestFairSaleLine"
  ADD COLUMN "manualDiscountScope" VARCHAR(8),
  ADD COLUMN "manualDiscountBps" INTEGER,
  ADD COLUMN "manualDiscountCents" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "ArtfestFairSaleLine"
  ADD CONSTRAINT "AFSL_manual_discount_chk"
    CHECK (
      (
        "manualDiscountCents" = 0
        AND "manualDiscountScope" IS NULL
        AND "manualDiscountBps" IS NULL
      )
      OR (
        "manualDiscountCents" > 0
        AND "manualDiscountScope" IN ('SALE', 'LINE')
        AND "manualDiscountBps" BETWEEN 1 AND 10000
        -- fără cumul: reducerea manuală e singura reducere a liniei
        AND "lineDiscountCents" = "manualDiscountCents"
        -- costul Artfest nu depășește reducerea și nu coexistă cu un comision pozitiv
        AND "artfestFundedDiscountCents" <= "manualDiscountCents"
        AND ("commissionCents" = 0 OR "artfestFundedDiscountCents" = 0)
      )
    );

ALTER TABLE "ArtfestFairSaleLine"
  DROP CONSTRAINT "AFSL_finance_rule_chk",
  ADD CONSTRAINT "AFSL_finance_rule_chk"
    CHECK (
      "financeRule" IN ('COMMISSION_PERCENT', 'DECLARED_PLUS_MARKUP', 'DISCOUNTED_COMMISSION', 'ARTFEST_OWN')
      AND (
        (
          "financeRule" IN ('COMMISSION_PERCENT', 'ARTFEST_OWN')
          AND "declaredUnitPriceCents" IS NULL AND "markupBps" IS NULL
          AND "markupUnitCents" IS NULL AND "proposedUnitPriceCents" IS NULL
        )
        OR (
          "financeRule" IN ('DECLARED_PLUS_MARKUP', 'DISCOUNTED_COMMISSION')
          AND "vendorId" IS NOT NULL
          AND "declaredUnitPriceCents" > 0
          AND "markupBps" BETWEEN 0 AND 9999
          AND "markupUnitCents" >= 0
          AND "proposedUnitPriceCents" = "declaredUnitPriceCents" + "markupUnitCents" + "accessoriesUnitCents"
          -- costul Artfest doar pentru reducerea manuală (fără ea: 0, ca până acum)
          AND "artfestFundedDiscountCents" <= "manualDiscountCents"
          AND (
            -- vânzătorul primește exact prețul declarat
            (
              "financeRule" = 'DECLARED_PLUS_MARKUP'
              AND "vendorNetCents" = "declaredUnitPriceCents" * "quantity"
            )
            -- încasarea de bază sub propus: comision 10% (round_half_up) din bază − accesorii;
            -- vânzătorul restul (calculat pe încasarea de bază, înainte de reducerea manuală Artfest)
            OR (
              "financeRule" = 'DISCOUNTED_COMMISSION'
              AND "lineGrossCents" + "manualDiscountCents" < "proposedUnitPriceCents" * "quantity"
              AND "lineGrossCents" + "manualDiscountCents" >= "accessoriesCents"
              AND "vendorNetCents" =
                ("lineGrossCents" + "manualDiscountCents" - "accessoriesCents")
                - (2 * ("lineGrossCents" + "manualDiscountCents" - "accessoriesCents") * "markupBps" + 10000) / 20000
            )
          )
        )
      )
      AND ("financeRule" <> 'ARTFEST_OWN' OR "vendorId" IS NULL)
    );
