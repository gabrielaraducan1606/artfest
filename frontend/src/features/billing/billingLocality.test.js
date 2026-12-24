import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BUCHAREST_SECTORS,
  COUNTIES_RO,
  billingCompletionUrl,
  billingLocalityErrors,
  billingResumeFromSearch,
  cityAfterCountyChange,
  missingBillingText,
  offerChangeNotice,
  purchaseIntent,
  subscriptionResumeFromSearch,
  subscriptionResumeUrl,
} from "./billingLocality.js";
import * as backend from "../../../../backend/src/lib/billingLocality.js";
import { RO_COUNTIES } from "../../../../backend/src/constants/roCounties.js";

test("aceeași regulă ca serverul: lista de județe, sectoarele și erorile", () => {
  assert.deepEqual([...COUNTIES_RO].sort(), RO_COUNTIES.map((c) => c.name).sort());
  assert.deepEqual([...BUCHAREST_SECTORS], [...backend.BUCHAREST_SECTORS]);
  for (const input of [
    {},
    { county: "", city: "" },
    { county: "Cluj", city: "Cluj-Napoca" },
    { county: "București", city: "Sector 3" },
    { county: "București", city: "Ilfov" },
    { county: "Narnia", city: "Oraș" },
    { county: "Iași", city: "x" },
    { county: "", city: "Pașcani" },
  ]) {
    assert.deepEqual(Object.keys(billingLocalityErrors(input)), Object.keys(backend.normalizeBillingLocality(input).errors), JSON.stringify(input));
  }
});

test("la schimbarea județului, sectorul nu rămâne la alt județ (și invers)", () => {
  assert.equal(cityAfterCountyChange("București", "Cluj", "Sector 2"), "");
  assert.equal(cityAfterCountyChange("Cluj", "București", "Cluj-Napoca"), "");
  assert.equal(cityAfterCountyChange("Cluj", "Iași", "Pașcani"), "Pașcani");
  assert.equal(cityAfterCountyChange("", "Cluj", "Dej"), "Dej");
});

test("mesajul pentru datele lipsă numește exact câmpurile", () => {
  assert.equal(missingBillingText([]), "");
  assert.match(missingBillingText(["county", "city"]), /lipsesc din „Date facturare”: județul, localitatea\./);
});

test("intenția de achiziție (plan, perioadă, oferta văzută) trece prin Setări și revine neschimbată", () => {
  const intent = purchaseIntent({ plan: "pro", period: "month", offerPriceCents: 9900 });
  const toBilling = billingCompletionUrl(intent);
  assert.equal(toBilling, "/setari?tab=billing&plan=pro&period=month&offer=9900&resume=subscription");
  const back = billingResumeFromSearch(toBilling.split("?")[1]);
  assert.deepEqual(back, intent);
  const toPlans = subscriptionResumeUrl(back);
  assert.equal(toPlans, "/setari?tab=subscription&plan=pro&period=month&offer=9900&resume=1");
  assert.deepEqual(subscriptionResumeFromSearch(toPlans.split("?")[1]), intent);

  assert.deepEqual(purchaseIntent({ plan: "business", period: "year" }), { plan: "business", period: "year", offerPriceCents: null });
  // valori străine: ignorate (fără plan necunoscut, fără adrese externe)
  assert.equal(purchaseIntent({ plan: "basic", period: "month" }), null);
  assert.equal(billingResumeFromSearch("resume=subscription&plan=enterprise"), null);
  assert.equal(billingResumeFromSearch("plan=pro"), null);
  assert.equal(subscriptionResumeFromSearch("resume=subscription&plan=pro"), null);
  assert.equal(purchaseIntent({ plan: "pro", period: "x", offerPriceCents: "abc" }).offerPriceCents, null);
});

test("oferta dispărută între timp: prețul nou e afișat explicit și cere confirmare", () => {
  const intent = purchaseIntent({ plan: "pro", period: "month", offerPriceCents: 9900 });
  const base = { intent, planCode: "pro", period: "month", regularPriceCents: 14900 };
  assert.equal(offerChangeNotice({ ...base, offer: { priceCents: 9900 } }), null); // tot disponibilă
  const lost = offerChangeNotice({ ...base, offer: null });
  assert.match(lost.text, /Oferta de 99 lei\/lună nu mai este disponibilă.*Prețul actual este 149 lei\/lună\./);
  assert.equal(lost.confirmLabel, "Confirm noul preț: 149 lei/lună");
  // altă alegere sau fără ofertă la plecare: nimic de confirmat
  assert.equal(offerChangeNotice({ ...base, period: "year", offer: null }), null);
  assert.equal(offerChangeNotice({ ...base, intent: { ...intent, offerPriceCents: null }, offer: null }), null);
  assert.equal(offerChangeNotice({ ...base, intent: null, offer: null }), null);
});
