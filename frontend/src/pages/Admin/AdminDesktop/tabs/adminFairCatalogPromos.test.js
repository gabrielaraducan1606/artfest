import { test } from "node:test";
import assert from "node:assert/strict";
import { PREVIOUS_PRICE_CHECKLIST, promoPeriodText } from "./adminFairCatalogPromos.js";

test("perioada campaniei: fără limită / interval / doar start / doar sfârșit", () => {
  const fmt = (d) => String(d).slice(0, 10);
  assert.equal(promoPeriodText({}, fmt), "fără limită");
  assert.equal(promoPeriodText({ startsAt: "2026-12-16T10:00:00Z", endsAt: "2026-12-20T10:00:00Z" }, fmt), "2026-12-16 - 2026-12-20");
  assert.equal(promoPeriodText({ startsAt: "2026-12-16T10:00:00Z" }, fmt), "de la 2026-12-16");
  assert.equal(promoPeriodText({ endsAt: "2026-12-20T10:00:00Z" }, fmt), "până la 2026-12-20");
});

test("lista pentru prețul anterior: prezentă, fără afirmații juridice definitive", () => {
  assert.ok(PREVIOUS_PRICE_CHECKLIST.length >= 5);
  assert.ok(PREVIOUS_PRICE_CHECKLIST.some((x) => /de confirmat juridic/.test(x)));
  assert.ok(PREVIOUS_PRICE_CHECKLIST.some((x) => /NU există încă un calcul automat/.test(x)), "spune clar că prețul de referință nu e calculat automat");
});
