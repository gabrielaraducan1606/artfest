// node --test src/features/aiCredits/aiCreditsView.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { formatCredits, formatPrice, historyItem, nextGrantText, packSummary, unavailableText, walletRows } from "./aiCreditsView.js";

test("soldul nu e niciodată negativ; rândurile lunare / cumpărate / bonus", () => {
  assert.equal(formatCredits(-4), "0 credite");
  assert.equal(formatCredits(1), "1 credit");
  assert.equal(formatCredits(1200), "1.200 credite");
  const rows = walletRows({ monthly: 12, purchased: 0, bonus: 5, monthlyAllowance: 20 });
  assert.deepEqual(rows.map((r) => [r.label, r.value]), [["Credite lunare rămase", 12], ["Credite cumpărate", 0], ["Credite bonus", 5]]);
  assert.equal(rows[0].hint, "din 20 credite pe lună");
});

test("următoarea alocare în ora României și istoricul", () => {
  assert.equal(
    nextGrantText({ nextGrantAt: "2026-12-31T22:00:00.000Z", monthlyAllowance: 100, planCode: "pro" }),
    "1 ianuarie 2027: primești 100 credite (abonament Pro). Creditele lunare nefolosite nu se reportează."
  );
  assert.deepEqual(historyItem({ kind: "usage", credits: 2, feature: "product_analyze" }), { title: "Analiză produs din fotografii", amount: "2 credite folosite", sign: "minus" });
  assert.equal(historyItem({ kind: "bonus", credits: 5 }).amount, "+5 credite");
});

test("pachet: numărul efectiv de credite disponibile după cumpărare, inclusiv la compensare", () => {
  const s = packSummary({
    pack: { id: "p1", name: "Pachet 50", credits: 50, priceCents: 4990, currency: "RON" },
    quote: { packCredits: 50, compensated: 3, willBecomeAvailable: 47, availableAfter: 52 },
    text: "Pachetul are 50 credite AI. 3 credite AI acoperă creditele folosite peste sold la ultima operațiune, deci vor deveni disponibile 47 credite AI.",
  });
  assert.deepEqual([s.price, s.willBecomeAvailable, s.availableAfter, s.compensates], ["49,90 lei", "47 credite", "52 credite", true]);
  assert.equal(formatPrice(4900), "49 lei");
  assert.equal(unavailableText({ available: false, reason: "wallet_not_ready" }), "Creditele AI vor apărea aici în curând.");
  assert.equal(unavailableText({ available: true }), "");
});

test("panoul din asistent: rezumat, tarife, revenirea din Stripe, evenimentul „fără credite”", async () => {
  const { assistantSummary, priceText, purchaseReturn, cleanReturnPath, historyItem } = await import("./aiCreditsView.js");
  const { aiCreditsNeededDetail } = await import("./aiCreditsEvents.js");
  const s = assistantSummary({ available: 130, monthly: 30, monthlyAllowance: 100, purchased: 90, bonus: 10, nextGrantAt: "2027-01-01T00:00:00+02:00" });
  assert.deepEqual([s.total, s.included, s.monthlyLeft, s.monthlyUsed, s.extra], [130, 100, 30, 70, 100]);
  assert.match(s.expiry, /30 credite lunare expiră/);
  assert.equal(assistantSummary({ available: -5, monthly: 0, monthlyAllowance: 0 }).total, 0);
  const prices = [{ feature: "product_analyze", credits: 2 }, { feature: "product_batch_group", credits: 1, perPhotos: 4 }];
  assert.equal(priceText(prices, "product_analyze"), "2 credite");
  assert.equal(priceText(prices, "product_batch_group"), "1 credit la fiecare 4 fotografii");
  assert.deepEqual(purchaseReturn("?aiCredits=success&purchase=p1"), { state: "success", purchaseId: "p1" });
  assert.equal(purchaseReturn("?aiCredits=hack&purchase=p1"), null);
  assert.equal(cleanReturnPath("/vendor/catalog", "?tab=products&aiCredits=success&purchase=p1"), "/vendor/catalog?tab=products");
  assert.match(historyItem({ kind: "released", feature: "product_analyze", credits: 2 }).amount, /restituite/);
  assert.equal(historyItem({ kind: "purchase_refund", credits: 5 }).sign, "minus");
  assert.equal(aiCreditsNeededDetail(409, { error: "ai_credits_unavailable", available: 0 }).temporary, false);
  assert.equal(aiCreditsNeededDetail(503, { error: "ai_credits_temporarily_unavailable" }).temporary, true);
  assert.equal(aiCreditsNeededDetail(409, { error: "checkout_in_progress" }), null);
});

test("tarifele celor 9 acțiuni: de la server sau implicite; secțiunea nu e niciodată goală", async () => {
  const { priceRows, DEFAULT_FEATURE_PRICES } = await import("./aiCreditsView.js");
  const def = priceRows([]);
  assert.equal(def.source, "default");
  assert.equal(def.rows.length, 9);
  assert.deepEqual(DEFAULT_FEATURE_PRICES.map((p) => p.credits), [1, 1, 2, 1, 1, 5, 1, 2, 1]);
  assert.equal(def.rows.find((r) => r.feature === "product_batch_group").text, "1 credit la fiecare 4 fotografii");
  assert.equal(def.rows.find((r) => r.feature === "product_image_enhance").text, "5 credite");
  const srv = priceRows([{ feature: "product_analyze", credits: 3 }]);
  assert.deepEqual([srv.source, srv.rows[0].text], ["server", "3 credite"]);
});

test("cumpărare: un singur mesaj; cardul pachetului cu preț pe credit", async () => {
  const { purchaseBlockedText, packCard } = await import("./aiCreditsView.js");
  assert.equal(purchaseBlockedText([]), "");
  assert.match(purchaseBlockedText(["no_active_packs"]), /Nu există încă pachete/);
  assert.match(purchaseBlockedText(["switch_off", "no_active_packs"]), /nu este disponibilă momentan/);
  assert.match(purchaseBlockedText(["deployed_server", "switch_off"]), /nu este încă disponibilă/);
  const card = packCard({ pack: { id: "p", name: "Start", credits: 100, priceCents: 1900, currency: "RON" }, quote: { packCredits: 100, availableAfter: 120 } });
  assert.deepEqual([card.packCredits, card.price, card.unitText, card.availableAfter], ["100 credite", "19 lei", "0,19 lei / credit", "120 credite"]);
});
