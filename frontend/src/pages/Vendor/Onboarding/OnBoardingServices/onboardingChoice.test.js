// Rulare: node --test src/pages/Vendor/Onboarding/OnBoardingServices/onboardingChoice.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { BUSINESS_DOMAINS, ONBOARDING_PLAN_CODES, SITE_TYPES } from "../../../../../../backend/src/config/vendorOnboarding.js";
import { SUBSCRIPTION_PLANS } from "../../Subscription/subscriptionPlansContent.js";
import {
  DOMAIN_OPTIONS,
  PLAN_CODES,
  SITE_TYPE_OPTIONS,
  cleanChoice,
  hasOnlyOtherServices,
  hasStore,
  readStoredChoice,
  resolveStep,
  storeChoice,
} from "./onboardingChoice.js";

const FULL = { businessDomain: "handmade_events", siteType: "online_store", planCode: "pro" };

test("opțiunile și disponibilitatea lor = configurația din backend", () => {
  const availability = (options) => Object.fromEntries(options.map((o) => [o.code, { available: o.available }]));
  assert.deepEqual(availability(DOMAIN_OPTIONS), BUSINESS_DOMAINS);
  assert.deepEqual(availability(SITE_TYPE_OPTIONS), SITE_TYPES);
  assert.deepEqual(PLAN_CODES, ONBOARDING_PLAN_CODES);
  assert.deepEqual(PLAN_CODES, SUBSCRIPTION_PLANS.map((p) => p.code));
});

test("o opțiune dezactivată nu se poate restaura din date modificate", () => {
  assert.deepEqual(cleanChoice({ businessDomain: "studio", siteType: "presentation", planCode: "premium" }), {
    businessDomain: "",
    siteType: "",
    planCode: "basic",
  });
  assert.deepEqual(cleanChoice(FULL), FULL);
});

test("alt domeniu: doar Pro și Business; Basic revine la Pro", async () => {
  const { plansForChoice, needsDomainConfirmation } = await import("./onboardingChoice.js");
  const other = { businessDomain: "other", siteType: "online_store" };
  assert.deepEqual(plansForChoice(other), ["pro", "business"]);
  assert.deepEqual(plansForChoice(FULL), ["basic", "pro", "business"]);
  // „Alt domeniu” e oprit temporar (available: false): o preferință salvată nu mai e preluată ca aleasă
  assert.equal(DOMAIN_OPTIONS.find((o) => o.code === "other").available, false);
  assert.equal(cleanChoice({ ...other, planCode: "pro" }).businessDomain, "");
  assert.equal(cleanChoice({ businessDomain: "other", siteType: "presentation", planCode: "pro" }).siteType, "");
  assert.equal(needsDomainConfirmation(other), true);
  assert.equal(needsDomainConfirmation(FULL), false);
  // textul vechi („În curând — Artfest Studio”) nu mai apare la magazinele online
  assert.ok(!JSON.stringify(DOMAIN_OPTIONS).includes("Artfest Studio"));
});

test("adresa nu poate sări peste un pas necompletat", () => {
  const onlyDomain = { ...FULL, siteType: "" };
  assert.equal(resolveStep("3", cleanChoice(null)), 1);
  assert.equal(resolveStep("3", onlyDomain), 2);
  assert.equal(resolveStep("1", FULL), 1);
  assert.equal(resolveStep("3", FULL), 3);
  for (const [param, step] of [[null, 1], ["x", 1], ["-4", 1], ["99", 3]]) assert.equal(resolveStep(param, FULL), step);
});

test("magazin existent vs. profil doar de servicii", () => {
  const photo = { type: { code: "photo_video" } };
  const store = { typeCode: "products" };
  assert.deepEqual([[], [photo], [photo, store]].map(hasStore), [false, false, true]);
  assert.deepEqual([[], [photo], [photo, store]].map(hasOnlyOtherServices), [false, true, false]);
});

test("selecțiile se păstrează pe cont; stocarea blocată sau coruptă nu oprește pagina", (t) => {
  const items = new Map();
  t.after(() => delete globalThis.sessionStorage);
  globalThis.sessionStorage = { getItem: (k) => items.get(k) ?? null, setItem: (k, v) => items.set(k, v) };
  storeChoice("u1", FULL);
  assert.deepEqual(readStoredChoice("u1"), FULL);
  assert.equal(readStoredChoice("u2"), null);
  items.set("onboarding.choice.u2", "{stricat");
  assert.equal(readStoredChoice("u2"), null);

  const blocked = () => {
    throw new Error("blocat");
  };
  globalThis.sessionStorage = { getItem: blocked, setItem: blocked };
  storeChoice("u1", FULL);
  assert.equal(readStoredChoice("u1"), null);
});

test("explorare: acțiunile din ultimul pas depind de magazin și de accesul la abonament", async () => {
  const { exploreLinks } = await import("./onboardingChoice.js");
  const store = [{ type: { code: "products" } }];
  assert.deepEqual(exploreLinks({ services: store, canManageSubscription: true }).map((l) => l.to), ["/desktop", "/onboarding/details", "/setari?tab=subscription"]);
  assert.deepEqual(exploreLinks({ services: [], canManageSubscription: false }).map((l) => l.label), ["Înapoi în dashboard", "Creează magazinul"]);
});

test("explorare: interesul se poate înregistra doar pentru un plan plătit nou", async () => {
  const { interestAction } = await import("./onboardingChoice.js");
  assert.equal(interestAction({ planCode: "pro", savedPlanCode: null, currentPlanCode: "basic" }).enabled, true);
  assert.equal(interestAction({ planCode: "business", savedPlanCode: "pro", currentPlanCode: "basic" }).enabled, true);
  for (const args of [
    { planCode: "basic", savedPlanCode: null, currentPlanCode: "basic" },
    { planCode: "pro", savedPlanCode: "pro", currentPlanCode: "basic" },
    { planCode: "pro", savedPlanCode: null, currentPlanCode: "pro" },
  ]) {
    const r = interestAction(args);
    assert.equal(r.enabled, false);
    assert.ok(r.reason);
  }
});

test("site de prezentare (pregătit): planuri proprii; opțiunea rămâne indisponibilă", async () => {
  const { plansForChoice, PRESENTATION_PLAN_CODES } = await import("./onboardingChoice.js");
  assert.deepEqual(plansForChoice({ businessDomain: "other", siteType: "presentation" }), PRESENTATION_PLAN_CODES);
  assert.deepEqual(plansForChoice({ businessDomain: "handmade_events", siteType: "presentation" }), PRESENTATION_PLAN_CODES);
  assert.equal(SITE_TYPE_OPTIONS.find((o) => o.code === "presentation").available, false);
  // o alegere salvată/modificată spre prezentare nu se poate restaura cât timp e indisponibilă
  assert.equal(cleanChoice({ businessDomain: "other", siteType: "presentation", planCode: "site_pro" }).siteType, "");
});
