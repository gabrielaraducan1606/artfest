// „Marketplace și magazine” (Admin): funcțiile pure ale paginii.
// Rulare: node --test src/pages/Admin/AdminMarketplace/adminMarketplaceView.test.js

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  STATUS_LABELS,
  buildQuery,
  changeConsequences,
  mixedVendorIds,
  publicationLabel,
  subscriptionLabel,
  validateStatusChange,
  valueLabel,
} from "./adminMarketplaceView.js";

test("statusurile au etichete în română", () => {
  assert.deepEqual(Object.keys(STATUS_LABELS), ["ELIGIBLE", "INDEPENDENT_ONLY", "PENDING_REVIEW"]);
  assert.equal(valueLabel("INDEPENDENT_ONLY"), "Exclusiv independent");
  assert.equal(valueLabel("OTHER"), "Alt domeniu de activitate");
  assert.equal(valueLabel(null), "—");
});

test("schimbarea cere status diferit și motiv de minimum 10 caractere", () => {
  assert.deepEqual(validateStatusChange({ current: "ELIGIBLE", next: "INDEPENDENT_ONLY", reason: "Produse de serie, doar pe site propriu." }), {});
  assert.ok(validateStatusChange({ current: "ELIGIBLE", next: "", reason: "motiv suficient" }).status);
  assert.ok(validateStatusChange({ current: "ELIGIBLE", next: "ELIGIBLE", reason: "motiv suficient" }).status);
  assert.ok(validateStatusChange({ current: "ELIGIBLE", next: "PENDING_REVIEW", reason: "  scurt   " }).reason);
});

test("consecințele sunt explicate înainte de salvare", () => {
  assert.deepEqual(changeConsequences("ELIGIBLE", "ELIGIBLE"), []);
  const into = changeConsequences("INDEPENDENT_ONLY", "ELIGIBLE").join(" ");
  assert.match(into, /revin în verificare/);
  const out = changeConsequences("ELIGIBLE", "INDEPENDENT_ONLY").join(" ");
  assert.match(out, /dispar imediat din marketplace/);
  assert.match(out, /Comenzile deja plasate/);
});

test("furnizorii cu magazine mixte sunt marcați", () => {
  const items = [
    { vendor: { id: "a" }, marketplaceStatus: "ELIGIBLE" },
    { vendor: { id: "c" }, marketplaceStatus: "ELIGIBLE" },
    { vendor: { id: "c" }, marketplaceStatus: "INDEPENDENT_ONLY" },
    { vendor: { id: "b" }, marketplaceStatus: "INDEPENDENT_ONLY" },
  ];
  assert.deepEqual([...mixedVendorIds(items)], ["c"]);
});

test("abonament, publicare și filtre", () => {
  assert.match(subscriptionLabel(null), /Basic/);
  assert.equal(subscriptionLabel({ status: "active", planName: "Business" }), "Business");
  assert.match(subscriptionLabel({ status: "canceled_at_period_end", planCode: "pro" }), /Pro \(se oprește/);
  assert.equal(publicationLabel(null), "Fără magazin independent");
  assert.equal(publicationLabel({ status: "PUBLISHED" }), "Magazin independent publicat");
  assert.equal(buildQuery({ q: "", status: "ELIGIBLE", page: 1, mixed: undefined }), "?status=ELIGIBLE&page=1");
});
