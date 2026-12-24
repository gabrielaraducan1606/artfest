// Reguli pure ale rambursurilor Sameday (services/codSettlement.js) - fără bază de date.
import test from "node:test";
import assert from "node:assert/strict";
import { codBreakdown, codSettlementConfig, codSummary, parseCodCsv, parseReportAmount } from "./codSettlement.js";

test("oprit implicit; pornirea cere și data de început validă", () => {
  assert.equal(codSettlementConfig({}).enabled, false);
  assert.equal(codSettlementConfig({ COD_SETTLEMENT_ENABLED: "true" }).enabled, false);
  assert.equal(codSettlementConfig({ COD_SETTLEMENT_ENABLED: "true", COD_SETTLEMENT_START_AT: "nu-e-dată" }).enabled, false);
  assert.equal(codSettlementConfig({ COD_SETTLEMENT_ENABLED: "true", COD_SETTLEMENT_START_AT: "2027-01-01" }).enabled, true);
});

test("defalcarea: produse, transport client reținut de Artfest, avans, comision doar informativ", () => {
  const b = codBreakdown({ codAmount: 100, items: [{ price: 40, qty: 2 }], shippingPrice: 20, depositPaid: 0, commission: 4, carrierCost: { awbReported: "17.50" } });
  assert.deepEqual(b, {
    expectedCents: 10000, productsCents: 8000, customerShippingCents: 2000, depositPaidCents: 0, commissionCents: 400,
    carrierCostCents: 1750, carrierCostSource: "AWB_REPORTED", shippingRetainedCents: 2000, vendorPayableCents: 8000,
  });
  // costul din factură are prioritate față de cel raportat la AWB
  assert.equal(codBreakdown({ codAmount: 1, carrierCost: { final: 16, awbReported: 17.5 } }).carrierCostSource, "SAMEDAY_INVOICE");
  // reținerea nu depășește rambursul (ex. transportul plătit în avans)
  assert.equal(codBreakdown({ codAmount: 10, shippingPrice: 20 }).vendorPayableCents, 0);
  // AWB fără contul Artfest: nimic reținut
  assert.equal(codBreakdown({ codAmount: 120, shippingPrice: 20, artfestPaysCourier: false }).vendorPayableCents, 12000);
});

test("sumele din raport și CSV-ul: doar coloanele indicate de Admin, fără presupuneri", () => {
  assert.deepEqual(["120,50", "120.5", "1.234,50", "7", "12,3456", "abc", ""].map(parseReportAmount), [12050, 12050, 123450, 700, null, null, null]);
  assert.throws(() => parseCodCsv("a;b\n1;2", null), { code: "csv_mapping_required" });
  assert.throws(() => parseCodCsv("a;b\n1;2", { awb: "AWB", amount: "Suma" }), { code: "csv_columns_not_found" });
  assert.deepEqual(parseCodCsv('\uFEFFAWB;Suma\n"1ONB1";"120,00"\n1ONB2;5\n', { awb: "AWB", amount: "Suma" }), [
    { awbNumber: "1ONB1", amountCents: 12000 },
    { awbNumber: "1ONB2", amountCents: 500 },
  ]);
  assert.throws(() => parseCodCsv("AWB,Suma\n1ONB1,x", { awb: "AWB", amount: "Suma" }), { code: "csv_invalid_row" });
});

test("situația separă estimat / încasat / disponibil / decontat", () => {
  const s = codSummary([
    { status: "EXPECTED", expectedCents: 100 },
    { status: "REPORTED", expectedCents: 200, reportedCents: 200 },
    { status: "AVAILABLE", reportedCents: 300, vendorPayableCents: 250 },
    { status: "SETTLED", reportedCents: 400, vendorPayableCents: 350 },
    { status: "MISMATCH", expectedCents: 50, reportedCents: 40 },
    { status: "CANCELLED", expectedCents: 999 },
  ]);
  assert.deepEqual(s, { estimatedCents: 350, collectedCents: 700, availablePayableCents: 250, settledPayableCents: 350, mismatchCount: 1 });
});
