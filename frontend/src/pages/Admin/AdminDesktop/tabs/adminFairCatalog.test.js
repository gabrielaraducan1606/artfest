// Rulare: node --test src/pages/Admin/AdminDesktop/tabs/adminFairCatalog.test.js
//
// Admin -> Catalog public / Rezervări online: conversii de bani, procente, date (ora României),
// link WhatsApp, mesajele către client și acțiunile permise pe status.

import { test } from "node:test";
import assert from "node:assert/strict";
import { ACTIONS_BY_STATUS, AVAILABILITY_FILTERS, ITEM_FILTERS, aiReasonText, availabilityTone, chunk, customerMessage, dateRo, fromLocalInput, lei, parseLeiToCents, percentToBps, tallyAi, toLocalInput, usd, whatsappLink } from "./adminFairCatalog.js";

test("bani: text -> bani întregi, refuză valorile invalide", () => {
  assert.equal(parseLeiToCents("5"), 500);
  assert.equal(parseLeiToCents("12,50"), 1250);
  assert.equal(parseLeiToCents(" 7.5 "), 750);
  for (const bad of ["", "abc", "-3", "1,234", "12.345", "1e3"]) assert.equal(parseLeiToCents(bad), null, bad);
  assert.equal(lei(null), "—");
  assert.match(lei(28450), /284,50\slei/);
});

test("procent campanie: 1% - 90%", () => {
  assert.equal(percentToBps("10"), 1000);
  assert.equal(percentToBps("12,5"), 1250);
  assert.equal(percentToBps("0.5"), null);
  assert.equal(percentToBps("95"), null);
  assert.equal(percentToBps("x"), null);
});

test("data și ora în ora României (iarnă și vară), dus-întors", () => {
  assert.equal(toLocalInput("2026-12-20T16:00:00.000Z"), "2026-12-20T18:00");
  assert.equal(fromLocalInput("2026-12-20T18:00"), "2026-12-20T16:00:00.000Z");
  assert.equal(fromLocalInput("2026-07-01T12:00"), "2026-07-01T09:00:00.000Z");
  assert.equal(fromLocalInput("nu"), null);
  assert.equal(toLocalInput(null), "");
  assert.equal(dateRo("2026-12-24"), "24.12.2026");
});

test("WhatsApp + mesaj fără date despre alți clienți", () => {
  assert.equal(whatsappLink("+40712345678"), "https://wa.me/40712345678");
  assert.equal(whatsappLink(""), null);
  const r = { reference: "CAD-0007", totals: { totalCents: 23000 }, pickupDeadlineAt: null };
  assert.match(customerMessage(r, "confirmed"), /CAD-0007.*confirmată.*230\slei/);
  assert.match(customerMessage(r, "changed"), /actualizată/);
  assert.ok(!customerMessage(r, "contact").includes("undefined"));
});

test("acțiuni pe status: finalizare doar după confirmare; stările închise fără acțiuni", () => {
  assert.ok(!ACTIONS_BY_STATUS.PENDING.includes("checkout"));
  assert.ok(ACTIONS_BY_STATUS.CONFIRMED.includes("checkout"));
  assert.ok(ACTIONS_BY_STATUS.READY_FOR_PICKUP.includes("checkout"));
  for (const s of ["COMPLETED", "CANCELED", "REJECTED", "EXPIRED"]) assert.deepEqual(ACTIONS_BY_STATUS[s], []);
});

test("sugestii AI: loturi mici, sumar, texte", () => {
  assert.deepEqual(chunk(["a", "b", "c", "d", "e"], 4), [["a", "b", "c", "d"], ["e"]]);
  assert.deepEqual(chunk([], 4), []);
  const t = tallyAi([{ status: "done" }, { status: "cached" }, { status: "done" }, { status: "necunoscut" }]);
  assert.deepEqual(t, { done: 2, cached: 1, skipped: 0, failed: 0, limit: 0 });
  assert.equal(tallyAi([{ status: "failed" }], t).failed, 1);
  assert.match(aiReasonText("monthly_budget"), /bugetul lunar/);
  assert.match(aiReasonText("migration_pending"), /Migrarea/);
  assert.equal(usd(0.0016), "$0.0016");
  assert.equal(usd(3), "$3.00");
  const ids = ITEM_FILTERS.map((f) => f.id);
  assert.ok(ids.includes("no_recipient") && ids.includes("ai_pending") && ids.includes("hidden"));
  const av = AVAILABILITY_FILTERS.map((f) => f.id);
  for (const id of ["available", "sold_out", "returned", "withdrawn", "not_received", "not_at_booth", "in_custody"]) assert.ok(av.includes(id), id);
  assert.match(aiReasonText("disabled"), /oprită din Admin/);
  assert.match(aiReasonText("kill_switch"), /urgență/);
  assert.match(aiReasonText("switch_migration_pending"), /20261214120000/);
  assert.equal(availabilityTone("available"), "on");
  assert.equal(availabilityTone("sold_out"), "off");
});


test("istoric rezervare: eliberarea la casă afișează produsul, cantitatea și motivul", async () => {
  const { resEventText } = await import("./adminFairCatalog.js");
  assert.equal(
    resEventText({ type: "RELEASED_AT_POS", data: { title: "Cană", quantity: 1, reason: "vândut altui client", canceled: true } }),
    "Produs eliberat la casă: „Cană” (1 buc.) - motiv: vândut altui client - rezervarea a fost anulată"
  );
  assert.equal(resEventText({ type: "DEADLINE_CHANGED", data: { reactivated: true } }), "Termen schimbat (rezervare reactivată)");
  assert.equal(resEventText({ type: "CANCELED", data: { reason: "x y" } }), "Anulată - motiv: x y");
  assert.equal(resEventText({ type: "NECUNOSCUT" }), "NECUNOSCUT");
});
