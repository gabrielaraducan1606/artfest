import { test } from "node:test";
import assert from "node:assert/strict";
import { storeRows } from "./storesOverviewView.js";
import { storeDomainSettingsUrl } from "../../config/vendorNavigation.js";

const builder = { stores: [{ serviceId: "s1", name: "Ana", site: { status: "PUBLISHED", hasUnpublishedChanges: false } }, { serviceId: "s2", name: "Bia", site: null }] };
const channels = { stores: [{ id: "s1", name: "Ana", eligible: true, optedOut: false, inMarketplace: true }, { id: "s2", name: "Bia", eligible: true, optedOut: true }] };

test("Pro: fiecare magazin are starea lui; domeniu live => site public; fără domeniu => Conectează", () => {
  const planServices = {
    plan: { isPaidPlan: true },
    storeBuilder: { enabled: true },
    domains: [{ id: "d1", hostname: "ana.ro", store: { id: "s1" }, state: "live", connection: { status: "CONNECTED", label: "Conectat" } }],
    domainRequests: [{ id: "r1", status: "COMPLETED", store: { id: "s1" } }],
  };
  const [a, b] = storeRows({ channels, planServices, builder });
  assert.equal(a.domain.publicUrl, "https://ana.ro");
  assert.equal(a.actions.domain, "manage");
  assert.equal(a.marketplace.label, "Vizibil în marketplace");
  assert.match(a.publication.label, /public pe domeniu/);
  assert.equal(b.actions.domain, "connect");
  assert.equal(b.actions.preview, false, "fără site: nimic de previzualizat");
  assert.equal(b.marketplace.label, "Nu participă în marketplace (alegerea ta)");
});

test("Business: domeniile sunt pe magazin, nu se amestecă; suspendat la limita planului", () => {
  const planServices = {
    plan: { isPaidPlan: true },
    storeBuilder: { enabled: true },
    domains: [
      { id: "d1", hostname: "ana.ro", store: { id: "s1" }, state: "suspended", suspendedReason: "plan_store_limit", connection: { status: "CONNECTED" } },
      { id: "d2", hostname: "bia.ro", store: { id: "s2" }, state: "not_live", connection: { status: "AWAITING_DNS", label: "Așteaptă DNS" } },
    ],
  };
  const [a, b] = storeRows({ channels, planServices, builder });
  assert.deepEqual([a.domain.hostname, b.domain.hostname], ["ana.ro", "bia.ro"]);
  assert.match(a.publication.label, /limita planului/);
  assert.equal(b.domain.connection, "Așteaptă DNS");
  assert.equal(a.domain.publicUrl, null);
});

test("Basic: fără butoane de domeniu; solicitarea deschisă apare ca în configurare", () => {
  const rows = storeRows({ channels, planServices: { plan: { isPaidPlan: false }, storeBuilder: { enabled: true } }, builder });
  assert.ok(rows.every((r) => r.actions.domain === null));
  const pro = storeRows({ channels, builder, planServices: { plan: { isPaidPlan: true }, domainRequests: [{ status: "OPEN", ownedByVendor: true, preferredDomain: "bia.com", store: { id: "s2" } }] } });
  assert.match(pro[1].domain.connection, /în verificare/);
  assert.equal(pro[1].actions.domain, "manage");
  assert.equal(storeDomainSettingsUrl("s2"), "/setari?tab=channels&magazin=s2#domeniu");
});
