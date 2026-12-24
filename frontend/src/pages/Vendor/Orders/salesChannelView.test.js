import test from "node:test";
import assert from "node:assert/strict";
import { SALES_CHANNEL_FILTER_OPTIONS, salesChannelLabel, storeFilterOptions } from "./salesChannelView.js";

test("etichetele canalului: fără canal salvat -> fără etichetă presupusă", () => {
  assert.equal(salesChannelLabel("OWN_STORE"), "Site propriu");
  assert.equal(salesChannelLabel("MARKETPLACE"), "Marketplace");
  assert.equal(salesChannelLabel("VENDOR_MANUAL"), "Comandă manuală");
  assert.equal(salesChannelLabel(null), null);
  assert.equal(salesChannelLabel("ALTCEVA"), null);
  assert.deepEqual(SALES_CHANNEL_FILTER_OPTIONS.map((o) => o.value), ["", "MARKETPLACE", "OWN_STORE", "VENDOR_MANUAL", "UNKNOWN"]);
});

test("filtrul pe magazin apare doar cu cel puțin două magazine", () => {
  assert.deepEqual(storeFilterOptions([{ id: "a", title: "A" }]), []);
  assert.deepEqual(storeFilterOptions([{ id: "a", title: "A" }, { id: "b", title: "B", profile: { displayName: "Atelier B" } }]).map((o) => o.label), ["Toate magazinele", "A", "Atelier B"]);
});
