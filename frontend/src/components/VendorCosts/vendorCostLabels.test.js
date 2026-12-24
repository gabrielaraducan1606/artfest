import test from "node:test";
import assert from "node:assert/strict";
import { costLabels } from "./vendorCostLabels.js";

test("etichetele costurilor: responsabil nestabilit = fără deducere; canalele de vânzare", () => {
  const l = costLabels({ kind: "STRIPE_FEE_LOST", responsibleParty: "UNDETERMINED", status: "RECORDED", salesChannel: "OWN_STORE", refundScope: "PARTIAL" });
  assert.equal(l.party, "Nestabilit - fără deducere");
  assert.equal(l.status, "Înregistrat (nimic reținut)");
  assert.equal(l.channel, "Magazinul propriu");
  assert.equal(l.scope, "Rambursare parțială");
  assert.equal(costLabels({ salesChannel: "VENDOR_MANUAL" }).channel, "Comandă manuală");
  assert.equal(costLabels({ kind: "NOU" }).kind, "NOU");
});
