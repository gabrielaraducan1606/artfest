// node --test src/components/AIAssistant/VendorAIAssistant/creditConfirmationView.test.js
// Confirmarea costului în credite AI în asistentul furnizorului.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  creditConfirmationContext,
  creditConfirmationFromResult,
  creditsLabel,
  isCreditConfirmationExpired,
} from "./creditConfirmationView.js";

const offer = {
  handled: true,
  resultType: "credit_confirmation",
  message: "Această acțiune folosește 1 credit AI. Confirmi executarea?",
  creditConfirmation: { feature: "assistant_platform_action", credits: 1, token: "abc.def", expiresAt: "2026-12-10T10:10:00Z" },
  pendingMessage: "schimbă prețul la lumânare în 80 lei",
};

test("oferta se citește doar din răspunsul de confirmare al serverului", () => {
  assert.deepEqual(creditConfirmationFromResult(offer), {
    credits: 1,
    token: "abc.def",
    expiresAt: "2026-12-10T10:10:00Z",
    pendingMessage: "schimbă prețul la lumânare în 80 lei",
  });
  assert.equal(creditConfirmationFromResult({ resultType: "answer", message: "x" }), null);
  assert.equal(creditConfirmationFromResult({ ...offer, creditConfirmation: { credits: 1 } }), null); // fără jeton
  assert.equal(creditConfirmationFromResult({ ...offer, pendingMessage: "" }), null);
  assert.equal(creditConfirmationFromResult(null), null);
});

test("la confirmare se trimite contextul obișnuit + jetonul serverului (nu un „confirmat” declarat de client)", () => {
  const parsed = creditConfirmationFromResult(offer);
  assert.deepEqual(creditConfirmationContext({ lastCategory: "PLATFORM_ACTION" }, parsed), {
    lastCategory: "PLATFORM_ACTION",
    creditConfirmation: "abc.def",
  });
  assert.deepEqual(creditConfirmationContext(null, parsed), { creditConfirmation: "abc.def" });
});

test("expirare și etichete", () => {
  const parsed = creditConfirmationFromResult(offer);
  assert.equal(isCreditConfirmationExpired(parsed, Date.parse("2026-12-10T10:00:00Z")), false);
  assert.equal(isCreditConfirmationExpired(parsed, Date.parse("2026-12-10T10:10:00Z")), true);
  assert.equal(isCreditConfirmationExpired({ expiresAt: null }), false);
  assert.equal(creditsLabel(1), "1 credit AI");
  assert.equal(creditsLabel(5), "5 credite AI");
});
