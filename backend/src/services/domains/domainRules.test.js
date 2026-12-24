// Administrare domenii: regulile pure (validare, etape, publicare, reînnoire, expirare, CSV).
// Rulare: node --test src/services/domains/domainRules.test.js

process.env.DATABASE_URL ||= "postgresql://test:test@127.0.0.1:5/x";

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  csvCell,
  domainStage,
  expiryMilestone,
  hostnameFromRequestHost,
  normalizeDomainHostname,
  parseAmountToCents,
  publicationChecks,
  renewalEligibility,
  toCsv,
} from "./domainRules.js";

const DAY = 86400000;
const NOW = new Date("2027-03-01T10:00:00Z");

test("domeniul: normalizat (fără www, protocol, cale, port), doar .ro, fără subdomenii și fără domenii rezervate", () => {
  for (const [input, expected] of [
    ["AtelierMaria.ro", "ateliermaria.ro"],
    ["https://www.velora.ro/produse?x=1", "velora.ro"],
    ["decorstudio.ro.", "decorstudio.ro"],
    ["decorstudio.ro:443", "decorstudio.ro"],
    ["  www.Velora.RO  ", "velora.ro"],
  ]) {
    const r = normalizeDomainHostname(input);
    assert.equal(r.ok, true, input);
    assert.equal(r.hostname, expected, input);
  }
  // diacritice (IDN) -> forma ASCII xn-- (aceeași conversie ca node:url)
  const idn = normalizeDomainHostname("ţesături.ro");
  assert.equal(idn.ok, true);
  assert.match(idn.hostname, /^xn--[a-z0-9-]+.ro$/);
  for (const [input, code] of [
    ["", "domain_required"],
    ["atelier maria.ro", "invalid_domain"],
    ["-atelier.ro", "invalid_domain"],
    ["atelier.com", "unsupported_tld"],
    ["shop.atelier.ro", "subdomain_not_allowed"],
    ["artfest.ro", "reserved_domain"],
    ["www.artfest.ro", "reserved_domain"],
    ["rotld.ro", "reserved_domain"],
  ]) {
    assert.equal(normalizeDomainHostname(input).code, code, input);
  }
});

test("hostul cererii publice: www acceptat, IP / liste / rezervate / alte TLD respinse", () => {
  assert.deepEqual(hostnameFromRequestHost("velora.ro"), { hostname: "velora.ro", www: false });
  assert.deepEqual(hostnameFromRequestHost("www.velora.ro:443"), { hostname: "velora.ro", www: true });
  for (const bad of ["", "127.0.0.1", "artfest.ro", "evil.com", "a.ro, b.ro", "x".repeat(300) + ".ro"]) {
    assert.equal(hostnameFromRequestHost(bad), null, bad);
  }
});

test("etapa: solicitare -> discuție -> confirmat; apoi statusul tehnic; activ / suspendat / expirat calculate", () => {
  assert.equal(domainStage({ request: { status: "OPEN" } }), "NEW");
  assert.equal(domainStage({ request: { status: "IN_PROGRESS" } }), "IN_DISCUSSION");
  assert.equal(domainStage({ request: { status: "IN_PROGRESS", confirmedAt: NOW } }), "CONFIRMED");
  const d = { techStatus: "AWAITING_DNS", expiresAt: new Date(NOW.getTime() + 100 * DAY) };
  assert.equal(domainStage({ domain: d, now: NOW }), "AWAITING_DNS");
  const c = { ...d, techStatus: "CONNECTED" };
  assert.equal(domainStage({ domain: c, publication: { ready: false }, now: NOW }), "CONNECTED");
  assert.equal(domainStage({ domain: c, publication: { ready: true }, now: NOW }), "READY_TO_PUBLISH");
  assert.equal(domainStage({ domain: c, publication: { ready: true, live: true }, now: NOW }), "ACTIVE");
  assert.equal(domainStage({ domain: c, publication: { suspended: true }, now: NOW }), "SUSPENDED");
  assert.equal(domainStage({ domain: { ...c, expiresAt: new Date(NOW.getTime() - DAY) }, now: NOW }), "EXPIRED");
  assert.equal(domainStage({ domain: { ...c, techStatus: "DISCONNECTED" }, now: NOW }), "DISCONNECTED");
});

test("publicarea: cere TOATE condițiile; aprobarea vine ultima; pierderea abonamentului = suspendat", () => {
  const domain = {
    vendorId: "v1",
    serviceId: "s1",
    techStatus: "CONNECTED",
    registrantVerified: true,
    providerState: { verified: true },
    sslStatus: "issued",
    httpsStatus: "ok",
    expiresAt: new Date(NOW.getTime() + 300 * DAY),
    publicationApprovedAt: null,
  };
  const store = { serviceId: "s1", vendorId: "v1", live: true, published: true };
  const access = { canPublish: true, isPaidPlan: true };

  let p = publicationChecks({ domain, store, access, now: NOW });
  assert.equal(p.ready, true);
  assert.equal(p.live, false, "fără aprobare nu e public");

  p = publicationChecks({ domain: { ...domain, publicationApprovedAt: NOW }, store, access, now: NOW });
  assert.deepEqual([p.ready, p.live, p.suspended], [true, true, false]);

  for (const [why, args] of [
    ["magazinul altui furnizor", { store: { ...store, vendorId: "v2" } }],
    ["fără versiune publicată", { store: { ...store, published: false } }],
    ["magazin inactiv", { store: { ...store, live: false } }],
    ["DNS neterminat", { domain: { ...domain, techStatus: "AWAITING_DNS" } }],
    ["fără SSL", { domain: { ...domain, sslStatus: "pending" } }],
    ["titular neverificat", { domain: { ...domain, registrantVerified: false } }],
    ["expirat", { domain: { ...domain, expiresAt: new Date(NOW.getTime() - DAY) } }],
    ["fără plan", { access: { canPublish: false, isPaidPlan: false } }],
  ]) {
    const r = publicationChecks({ domain, store, access, now: NOW, ...args });
    assert.equal(r.ready, false, why);
  }

  // pe producție (realOnly), un domeniu verificat doar în simulare nu îndeplinește proprietatea / DNS / SSL
  const simulated = { ...domain, provider: "simulated", publicationApprovedAt: NOW };
  assert.equal(publicationChecks({ domain: simulated, store, access, now: NOW }).live, true, "local: simularea contează");
  const prod = publicationChecks({ domain: simulated, store, access, now: NOW, realOnly: true });
  assert.equal(prod.live, false);
  assert.deepEqual(prod.checks.filter((c) => !c.ok).map((c) => c.key), ["ownership", "dns", "ssl"]);
  assert.equal(publicationChecks({ domain: { ...simulated, provider: "vercel" }, store, access, now: NOW, realOnly: true }).live, true);

  const suspended = publicationChecks({ domain: { ...domain, publicationApprovedAt: NOW }, store, access: { canPublish: false, isPaidPlan: false }, now: NOW });
  assert.deepEqual([suspended.live, suspended.suspended], [false, true]);
});

const sub = (start, end, { status = "active", period = "month", plan = "pro", paid = true } = {}) => ({
  status,
  startAt: new Date(start),
  endAt: new Date(end),
  stripeSubscriptionId: `sub_${start}`,
  meta: { period, lastPaidInvoiceId: paid ? "in_1" : null },
  plan: { code: plan },
});

test("reînnoire: lunar >= 6 luni consecutive la scadență; anual activ la scadență; grația nu întrerupe", () => {
  const due = new Date("2027-03-15T00:00:00Z");
  // lunar, 12 luni continue -> eligibil
  let r = renewalEligibility({ subscriptions: [sub("2026-03-01", "2027-04-01")], dueAt: due, now: NOW });
  assert.equal(r.status, "eligible");
  // lunar, doar 2 luni (reactivat în ianuarie) -> neeligibil, cu motiv
  r = renewalEligibility({ subscriptions: [sub("2026-03-01", "2026-06-01", { status: "canceled" }), sub("2027-01-10", "2027-04-10")], dueAt: due, now: NOW });
  assert.equal(r.status, "not_eligible");
  assert.match(r.reason, /consecutive/);
  // gol de 2 zile (plată recuperată în grație) -> continuitate păstrată
  r = renewalEligibility({ subscriptions: [sub("2026-06-01", "2026-12-01", { status: "canceled" }), sub("2026-12-03", "2027-04-03")], dueAt: due, now: NOW });
  assert.equal(r.status, "eligible");
  // anual, început cu o lună înainte -> eligibil
  r = renewalEligibility({ subscriptions: [sub("2027-02-01", "2028-02-01", { period: "year" })], dueAt: due, now: NOW });
  assert.equal(r.status, "eligible");
  // scadență viitoare, abonament lunar care se reînnoiește -> estimat eligibil
  r = renewalEligibility({ subscriptions: [sub("2026-01-01", "2027-03-31")], dueAt: new Date("2027-11-01"), now: NOW });
  assert.equal(r.status, "projected_eligible");
  // anulat la sfârșitul perioadei -> nu se mai proiectează
  r = renewalEligibility({ subscriptions: [sub("2026-01-01", "2027-03-31", { status: "canceled_at_period_end" })], dueAt: new Date("2027-11-01"), now: NOW });
  assert.equal(r.status, "not_eligible");
  // fără plată confirmată / Basic / domeniu suplimentar
  assert.equal(renewalEligibility({ subscriptions: [sub("2026-01-01", "2028-01-01", { paid: false })], dueAt: due, now: NOW }).status, "not_eligible");
  assert.equal(renewalEligibility({ subscriptions: [sub("2026-01-01", "2028-01-01", { plan: "basic" })], dueAt: due, now: NOW }).status, "not_eligible");
  assert.match(renewalEligibility({ subscriptions: [sub("2026-01-01", "2028-01-01")], dueAt: due, included: false, now: NOW }).reason, /suplimentar/);
});

test("expirare: pragul cel mai urgent (30 / 15 / 7 / expirat), nimic înainte de 30 de zile", () => {
  const at = (days) => new Date(NOW.getTime() + days * DAY);
  assert.equal(expiryMilestone(at(45), NOW), null);
  assert.equal(expiryMilestone(at(30), NOW), 30);
  assert.equal(expiryMilestone(at(20), NOW), 30);
  assert.equal(expiryMilestone(at(15), NOW), 15);
  assert.equal(expiryMilestone(at(5), NOW), 7);
  assert.equal(expiryMilestone(at(-1), NOW), 0);
  assert.equal(expiryMilestone(at(-40), NOW), null);
});

test("sume și CSV: virgulă românească, fără negative; CSV cu „;”, BOM și formule neutralizate", () => {
  assert.equal(parseAmountToCents("72,50"), 7250);
  assert.equal(parseAmountToCents("12"), 1200);
  assert.equal(parseAmountToCents(" 1 000,5 "), 100050);
  for (const bad of ["-5", "abc", "1,234", ""]) assert.equal(parseAmountToCents(bad), null, bad);

  assert.equal(csvCell("=HYPERLINK(\"x\")"), `"'=HYPERLINK(""x"")"`);
  assert.equal(csvCell("+40 700"), "'+40 700");
  assert.equal(csvCell("a;b"), '"a;b"');
  const csv = toCsv(["Domeniu", "Sumă"], [["velora.ro", "72.50"]]);
  assert.ok(csv.startsWith("﻿Domeniu;Sumă\r\n"));
});

test("domeniu existent al furnizorului: orice extensie validă, fără subdomenii; inclus în abonament: doar .ro", async () => {
  const { normalizeDomainHostname: n } = await import("./domainRules.js");
  assert.equal(n("https://www.Atelier.com/", { anyTld: true }).hostname, "atelier.com");
  assert.equal(n("atelier.com.ro", { anyTld: true }).hostname, "atelier.com.ro");
  assert.equal(n("shop.atelier.com", { anyTld: true }).code, "subdomain_not_allowed");
  assert.equal(n("atelier.c0m", { anyTld: true }).code, "invalid_domain");
  assert.equal(n("atelier.com").code, "unsupported_tld");
});

/* ---------- domenii incluse: o achiziție pe drept, pe toată durata contului (decizie 2026-12-24) ---------- */
import { includedPurchaseDecision } from "./domainRules.js";

test("domenii incluse: Pro 1 / Business 3 achiziții plătite de Artfest în tot istoricul; costul furnizorului nu consumă dreptul", () => {
  assert.deepEqual(includedPurchaseDecision({ max: 1, includedPurchases: 0, artfestCostCents: 5000 }), { allowed: true, included: true, remaining: 0 });
  // deconectare, anulare / reactivare, magazin șters: achiziția rămâne în istoric -> fără drept nou
  const used = includedPurchaseDecision({ max: 1, includedPurchases: 1, artfestCostCents: 5000 });
  assert.equal(used.allowed, false);
  assert.equal(used.code, "included_domain_used");
  // schimbare de domeniu cerută de furnizor: înregistrată pe costul lui (Artfest 0) -> permisă, neinclusă
  assert.deepEqual(includedPurchaseDecision({ max: 1, includedPurchases: 1, artfestCostCents: 0 }), { allowed: true, included: false });
  // Business: 3 în total, indiferent de magazinele create / șterse
  assert.equal(includedPurchaseDecision({ max: 3, includedPurchases: 2, artfestCostCents: 5000 }).allowed, true);
  assert.equal(includedPurchaseDecision({ max: 3, includedPurchases: 3, artfestCostCents: 5000 }).allowed, false);
  // Business -> Pro -> Business: istoricul de 3 nu se resetează; Pro după 3 achiziții Business nu primește încă unul
  assert.equal(includedPurchaseDecision({ max: 1, includedPurchases: 3, artfestCostCents: 5000 }).allowed, false);
  // fără plan eligibil (max 0): nimic inclus
  assert.equal(includedPurchaseDecision({ max: 0, includedPurchases: 0, artfestCostCents: 5000 }).allowed, false);
});

import { isIncludedDomain } from "./domainRules.js";

test("domeniu inclus (reînnoire Artfest): doar din solicitare, nedeținut de furnizor și achiziție plătită de Artfest", () => {
  assert.equal(isIncludedDomain({ domainRequestId: "r1", requestSource: "first_payment", purchaseArtfestCostCents: 5000 }), true);
  assert.equal(isIncludedDomain({ domainRequestId: "r1", requestSource: "admin", purchaseArtfestCostCents: 5000 }), true);
  assert.equal(isIncludedDomain({ domainRequestId: "r1", requestSource: "vendor_existing", purchaseArtfestCostCents: 0 }), false, "deținut deja");
  assert.equal(isIncludedDomain({ domainRequestId: "r1", requestSource: "vendor_existing", purchaseArtfestCostCents: 5000 }), false);
  assert.equal(isIncludedDomain({ domainRequestId: "r1", requestSource: "first_payment", purchaseArtfestCostCents: 0 }), false, "achitat de furnizor");
  assert.equal(isIncludedDomain({ domainRequestId: "r1", requestSource: "first_payment", purchaseArtfestCostCents: undefined }), false, "cost necunoscut: decide Adminul");
  assert.equal(isIncludedDomain({ domainRequestId: null, requestSource: undefined, purchaseArtfestCostCents: 5000 }), false, "fără solicitare");
});

/* ---------- reînnoire: plată în reîncercare + anulare programată (reguli aprobate 2026-12-24) ---------- */
import { renewalEligibility as renewal } from "./domainRules.js";

const at = (s) => new Date(`${s}T00:00:00Z`);
const subRow = (o) => ({ plan: { code: "pro", interval: "month" }, stripeSubscriptionId: "sub_x", meta: { lastPaidInvoiceId: "in_1", period: "month" }, ...o });

test("reînnoire: plata în reîncercare -> „În așteptarea plății”; recuperată -> continuitatea celor 6 luni rămâne", () => {
  const now = at("2027-07-01");
  const waiting = renewal({ subscriptions: [subRow({ status: "past_due", startAt: at("2026-12-01"), endAt: at("2027-07-01") })], dueAt: at("2027-07-10"), now });
  assert.equal(waiting.status, "awaiting_payment");
  assert.equal(waiting.eligible, false);
  assert.match(waiting.reason, /doar după confirmarea încasării/);
  // aceeași linie Stripe, plătită după reîncercări: perioada continuă de la start
  const recovered = renewal({ subscriptions: [subRow({ status: "active", startAt: at("2026-12-01"), endAt: at("2027-08-01") })], dueAt: at("2027-07-10"), now });
  assert.equal(recovered.status, "eligible");
  // sub 6 luni: motivul real rămâne vizibil, chiar și cu plata în reîncercare
  assert.equal(renewal({ subscriptions: [subRow({ status: "past_due", startAt: at("2027-04-01"), endAt: at("2027-07-01") })], dueAt: at("2027-07-10"), now }).status, "not_eligible");
});

test("reînnoire: abonament programat pentru anulare -> neeligibil; anularea retrasă -> eligibil din nou", () => {
  const now = at("2027-07-01");
  const rows = (status) => [subRow({ status, startAt: at("2026-12-01"), endAt: at("2027-08-01") })];
  for (const dueAt of [at("2027-07-20"), at("2027-08-03")]) {
    const r = renewal({ subscriptions: rows("canceled_at_period_end"), dueAt, now });
    assert.deepEqual([r.status, r.eligible], ["cancel_scheduled", false]);
    assert.match(r.reason, /programat pentru anulare/);
  }
  assert.equal(renewal({ subscriptions: rows("active"), dueAt: at("2027-07-20"), now }).status, "eligible");
  // anual programat pentru anulare: aceeași regulă
  const yearly = [subRow({ status: "canceled_at_period_end", meta: { lastPaidInvoiceId: "in_1", period: "year" }, startAt: at("2027-01-01"), endAt: at("2028-01-01") })];
  assert.equal(renewal({ subscriptions: yearly, dueAt: at("2027-09-01"), now }).status, "cancel_scheduled");
  // rezultatul nu expune câmpuri interne
  assert.equal("latestStatus" in renewal({ subscriptions: rows("active"), dueAt: at("2027-07-20"), now }), false);
});
