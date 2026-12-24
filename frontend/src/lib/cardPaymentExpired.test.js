import test from "node:test";
import assert from "node:assert/strict";
import { paymentDeadlineText } from "./cardPaymentExpired.js";

test("termenul de plată: afișat doar când există; ora României", () => {
  assert.equal(paymentDeadlineText(null), null);
  assert.equal(paymentDeadlineText("nu-e-data"), null);
  const t = paymentDeadlineText("2026-12-21T12:30:00.000Z");
  assert.match(t, /21 decembrie/);
  assert.match(t, /14:30/);
  assert.match(t, /se anulează automat/);
});
