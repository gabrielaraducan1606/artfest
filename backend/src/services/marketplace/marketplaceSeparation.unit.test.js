// Separarea marketplace / magazine independente - teste fără bază de date și fără rețea:
// sursa unică (lib/marketplaceVisibility.js), politica de moderare per magazin, garda checkoutului,
// regulile de re-verificare și un control static că rutele publice folosesc sursa unică.
//
//   node --test --test-concurrency=1 src/services/marketplace/marketplaceSeparation.unit.test.js

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

process.env.DATABASE_URL ||= "postgresql://test:test@127.0.0.1:5/x";

const V = await import("../../lib/marketplaceVisibility.js");
const M = await import("../productAiModeration.js");
const { findNonMarketplaceProductIds, marketplaceCheckoutGuard } = await import("./marketplaceCheckoutGuard.js");
const { needsMarketplaceRecheck, cleanReason } = await import("./marketplaceEligibility.js");

after(() => V.setMarketplaceFieldsSupportedForTests(null));

/* ---------------- sursa unică ---------------- */

test("înainte de migrație: filtrele sunt identice cu cele de azi (fără condiția nouă)", () => {
  V.setMarketplaceFieldsSupportedForTests(false);
  assert.deepEqual(V.marketplaceEligibleClause(), {});
  assert.deepEqual(V.marketplaceStatusSelect(), {});
  assert.equal(V.isMarketplaceEligibleStatus({}), true);
  assert.equal(V.marketplaceCategoryRequired({ marketplaceStatus: "INDEPENDENT_ONLY" }), true);
  assert.equal(M.moderationPolicyForService({}), "marketplace");
});

test("după migrație: doar ELIGIBLE e marketplace; câmp neselectat = închis (fail-closed)", () => {
  V.setMarketplaceFieldsSupportedForTests(true);
  // + retragerea per magazin din marketplace (etapa canalelor de vânzare): retras = nu apare
  assert.deepEqual(V.marketplaceEligibleClause(), { marketplaceStatus: "ELIGIBLE", marketplaceOptOut: false });
  assert.equal(V.isMarketplaceEligibleStatus({ marketplaceStatus: "ELIGIBLE", marketplaceOptOut: false }), true);
  // retras din marketplace sau preferința neselectată = închis
  assert.equal(V.isMarketplaceEligibleStatus({ marketplaceStatus: "ELIGIBLE", marketplaceOptOut: true }), false);
  assert.equal(V.isMarketplaceEligibleStatus({ marketplaceStatus: "ELIGIBLE" }), false);
  assert.equal(V.isMarketplaceEligibleStatus({ marketplaceStatus: "INDEPENDENT_ONLY" }), false);
  assert.equal(V.isMarketplaceEligibleStatus({ marketplaceStatus: "PENDING_REVIEW" }), false);
  assert.equal(V.isMarketplaceEligibleStatus({}), false);

  const where = V.marketplaceServiceWhere();
  assert.equal(where.status, "ACTIVE");
  assert.equal(where.isActive, true);
  assert.equal(where.marketplaceStatus, "ELIGIBLE");
  assert.equal(where.marketplaceOptOut, false);
  assert.deepEqual(V.marketplaceVendorWhere().services.some.marketplaceStatus, "ELIGIBLE");

  const service = { isActive: true, status: "ACTIVE", vendor: { isActive: true }, type: { code: "products" } };
  assert.equal(V.isMarketplaceService({ ...service, marketplaceStatus: "ELIGIBLE", marketplaceOptOut: false }), true);
  assert.equal(V.isMarketplaceService({ ...service, marketplaceStatus: "INDEPENDENT_ONLY" }), false);
  assert.equal(V.isMarketplaceService({ ...service, status: "INACTIVE", marketplaceStatus: "ELIGIBLE", marketplaceOptOut: false }), false);

  assert.equal(V.marketplaceCategoryRequired({ marketplaceStatus: "INDEPENDENT_ONLY" }), false);
  assert.equal(V.marketplaceCategoryRequired({ marketplaceStatus: "PENDING_REVIEW" }), true);
  assert.equal(V.marketplaceCategoryRequired({ marketplaceStatus: "ELIGIBLE" }), true);
});

test("schimbarea eligibilității anunță cache-urile publice", () => {
  let got = null;
  const off = V.onMarketplaceVisibilityChange((d) => {
    got = d;
  });
  V.notifyMarketplaceVisibilityChange({ serviceId: "s1" });
  assert.equal(got?.serviceId, "s1");
  off?.();
});

/* ---------------- moderare per magazin ---------------- */

const CLASS = (over = {}) => ({
  analyzed: true,
  type: "INDUSTRIAL",
  handmadeConfidence: 0.1,
  possibleResell: true,
  textHasContactInfo: false,
  confidence: 0.95,
  ...over,
});
const COMPLIANT = { prohibitedItem: false, counterfeitRisk: false, safetyRisk: false, ipRisk: false, misleadingClaims: false, missingMandatoryInfo: false, reasons: [] };
const IMAGE = (checks = {}) => ({
  analyzed: true,
  confidence: 0.95,
  checks: {
    hasPhoneNumber: false,
    hasEmail: false,
    hasUrl: false,
    hasSocialHandle: false,
    hasQrCode: false,
    hasLogo: false,
    hasWatermark: false,
    hasPromotionalText: false,
    isPromotionalMaterial: false,
    productVisible: true,
    looksLikeStockPhoto: false,
    ...checks,
  },
});

test("marketplace: regulile rămân neschimbate (produs de serie / revândut -> verificare Admin)", () => {
  const v = M.decideClassification(CLASS());
  assert.equal(v.ok, false);
  assert.ok(v.reviewIssues.includes("POSSIBLE_RESELL"));
  assert.ok(v.reviewIssues.includes("POSSIBLE_INDUSTRIAL"));
  assert.ok(M.decideImage(IMAGE({ looksLikeStockPhoto: true })).reviewIssues.includes("POSSIBLE_STOCK_PHOTO"));
  assert.equal(M.decideProductModeration({ images: [IMAGE()], classification: CLASS() }).decision, "NEEDS_ADMIN_REVIEW");
});

test("independent: produsul de serie / revândut NU e respins pentru asta; conformitatea e verificată", () => {
  const opts = { policy: "independent" };
  assert.deepEqual(M.decideClassification(CLASS({ compliance: COMPLIANT }), opts), { ok: true, reviewIssues: [] });
  assert.equal(M.decideImage(IMAGE({ looksLikeStockPhoto: true }), opts).decision, "AUTO_APPROVE");
  assert.equal(
    M.decideProductModeration({ images: [IMAGE()], classification: CLASS({ compliance: COMPLIANT }), policy: "independent" }).decision,
    "AUTO_APPROVE"
  );

  for (const [field, code] of Object.entries(M.COMPLIANCE_ISSUES)) {
    const v = M.decideClassification(CLASS({ compliance: { ...COMPLIANT, [field]: true } }), opts);
    assert.equal(v.ok, false);
    assert.deepEqual(v.reviewIssues, [code]);
  }
  // fără verificarea de conformitate -> nu se aprobă automat
  assert.deepEqual(M.decideClassification(CLASS(), opts).reviewIssues, ["COMPLIANCE_UNAVAILABLE"]);
  // conținutul imaginilor rămâne verificat (contact extern -> blocare)
  assert.equal(M.decideImage(IMAGE({ hasPhoneNumber: true }), opts).decision, "BLOCK_PUBLICATION");
  assert.ok(M.decideClassification(CLASS({ compliance: COMPLIANT, textHasContactInfo: true }), opts).reviewIssues.includes("TEXT_CONTACT_INFO"));
  // analiză indisponibilă -> Admin, ca la marketplace
  assert.equal(M.decideClassification({ analyzed: false }, opts).ok, false);
});

test("schema și validarea: varianta independentă cere conformitatea, cea marketplace e neschimbată", () => {
  assert.equal(M.moderationSchemaFor("marketplace"), M.MODERATION_JSON_SCHEMA);
  assert.ok(M.moderationSchemaFor("independent").properties.classification.required.includes("compliance"));
  assert.equal(M.MODERATION_JSON_SCHEMA.properties.classification.properties.compliance, undefined);

  const parsed = {
    images: [{ imageIndex: 1, ...IMAGE().checks, confidence: 0.9, reasons: [] }],
    classification: { type: "INDUSTRIAL", handmadeConfidence: 0.1, possibleResell: false, textHasContactInfo: false, confidence: 0.9, reasons: [], signals: [] },
  };
  assert.ok(M.validateModerationResponse(parsed, [1]));
  assert.equal(M.validateModerationResponse(parsed, [1], { policy: "independent" }), null);
  const withCompliance = { ...parsed, classification: { ...parsed.classification, compliance: COMPLIANT } };
  assert.deepEqual(M.validateModerationResponse(withCompliance, [1], { policy: "independent" }).classification.compliance, COMPLIANT);
});

test("clasificarea salvată nu se refolosește pe altă politică", () => {
  const previous = {
    version: M.MODERATION_VERSION,
    textHash: "h",
    policy: "independent",
    images: [],
    classification: { analyzed: true, coverUrl: "https://x.test/a.jpg" },
  };
  const images = ["https://x.test/a.jpg"];
  assert.equal(M.planModerationRun({ images, textHash: "h", previous, policy: "independent" }).needsClassification, false);
  assert.equal(M.planModerationRun({ images, textHash: "h", previous, policy: "marketplace" }).needsClassification, true);
  // analize vechi (fără politică) = marketplace
  assert.equal(M.planModerationRun({ images, textHash: "h", previous: { ...previous, policy: undefined } }).needsClassification, false);
});

test("politica se decide în backend după magazin, nu din cerere", async () => {
  V.setMarketplaceFieldsSupportedForTests(true);
  assert.equal(M.moderationPolicyForService({ marketplaceStatus: "INDEPENDENT_ONLY" }), "independent");
  assert.equal(M.moderationPolicyForService({ marketplaceStatus: "PENDING_REVIEW" }), "independent");
  assert.equal(M.moderationPolicyForService({ marketplaceStatus: "ELIGIBLE" }), "marketplace");
  const db = {
    vendorService: { findUnique: async () => ({ marketplaceStatus: "INDEPENDENT_ONLY" }) },
    product: { findUnique: async () => ({ service: { marketplaceStatus: "ELIGIBLE" } }) },
  };
  // un câmp „policy” venit din formular e ignorat
  assert.equal(await M.resolveModerationPolicy(db, { serviceId: "s", policy: "independent" }), "independent");
  assert.equal(await M.resolveModerationPolicy(db, { id: "p", policy: "independent" }), "marketplace");
  const broken = { vendorService: { findUnique: async () => Promise.reject(new Error("db")) } };
  assert.equal(await M.resolveModerationPolicy(broken, { serviceId: "s" }), "marketplace");
});

/* ---------------- re-verificare + motiv ---------------- */

test("re-verificarea la intrarea în marketplace atinge doar produsele moderate în afara marketplace-ului", () => {
  const since = new Date("2026-12-01T00:00:00Z");
  const at = (d) => new Date(`2026-12-${d}T10:00:00Z`);
  assert.equal(needsMarketplaceRecheck({ moderationStatus: "APPROVED", aiModeration: { policy: "independent" }, createdAt: at("01") }, since), true);
  assert.equal(needsMarketplaceRecheck({ moderationStatus: "APPROVED", aiModeration: { policy: "marketplace" }, createdAt: at("05") }, since), false);
  assert.equal(needsMarketplaceRecheck({ moderationStatus: "APPROVED", aiModeration: null, createdAt: at("05") }, since), true);
  assert.equal(needsMarketplaceRecheck({ moderationStatus: "APPROVED", aiModeration: null, createdAt: new Date("2026-11-01") }, since), false);
  assert.equal(needsMarketplaceRecheck({ moderationStatus: "REJECTED", aiModeration: { policy: "independent" }, createdAt: at("05") }, since), false);
});

test("motivul e obligatoriu (minimum 10 caractere, spații normalizate)", () => {
  assert.throws(() => cleanReason("   scurt  "), (e) => e.code === "reason_required" && e.status === 400);
  assert.equal(cleanReason("  motiv   suficient de lung  "), "motiv suficient de lung");
});

/* ---------------- garda checkoutului ---------------- */

function fakeDb({ blocked = [], cart = [] } = {}) {
  return {
    product: { findMany: async ({ where }) => where.id.in.filter((id) => blocked.includes(id)).map((id) => ({ id })) },
    cartItem: { findMany: async () => cart.map((productId) => ({ productId })) },
  };
}

function run(mw, req) {
  return new Promise((resolve) => {
    const res = {
      status(code) {
        this.code = code;
        return this;
      },
      json(body) {
        resolve({ code: this.code, body });
      },
    };
    mw(req, res, (err) => resolve({ next: true, err }));
  });
}

test("checkout marketplace: refuză coșul cu produse independente, lasă restul neatins", async () => {
  V.setMarketplaceFieldsSupportedForTests(true);
  const db = fakeDb({ blocked: ["p2"], cart: ["p1", "p2"] });
  assert.deepEqual(await findNonMarketplaceProductIds(db, ["p1", "p2", "p2", ""]), ["p2"]);

  const guest = await run(marketplaceCheckoutGuard({ source: "guest", db }), { body: { items: [{ productId: "p1" }, { productId: "p2" }] } });
  assert.equal(guest.code, 409);
  assert.equal(guest.body.error, "product_not_in_marketplace");
  assert.deepEqual(guest.body.productIds, ["p2"]);

  const user = await run(marketplaceCheckoutGuard({ source: "user", db }), { user: { sub: "u1" }, body: {} });
  assert.equal(user.code, 409);

  const ok = await run(marketplaceCheckoutGuard({ source: "guest", db }), { body: { items: [{ productId: "p1" }] } });
  assert.equal(ok.next, true);

  V.setMarketplaceFieldsSupportedForTests(false);
  const before = await run(marketplaceCheckoutGuard({ source: "user", db }), { user: { sub: "u1" } });
  assert.equal(before.next, true, "înainte de migrație garda nu schimbă nimic");
});

/* ---------------- control static ---------------- */

test("rutele publice folosesc sursa unică marketplaceVisibility", () => {
  const files = [
    "routes/publicProductRoutes.js",
    "routes/publicStoreRoutes.js",
    "routes/sitemap.js",
    "routes/googleShoppingFeed.js",
    "routes/metaCatalogFeedRoutes.js",
    "routes/vendorCollectionsRoutes.js",
    "routes/publicCampaignRoutes.js",
    "routes/shareRoutes.js",
    "routes/commentProductRoutes.js",
    "routes/reviewsProductRoutes.js",
    "routes/reviewsStoreRoutes.js",
    "routes/storeFollowRoutes.js",
    "routes/cartRoutes.js",
    "routes/imageSearchRoutes.js",
    "routes/customizationQuantityRoutes.js",
    "routes/publicVendorReferralRoutes.js",
    "routes/assistantRoutes/assistant/assitantRoutes.service.js",
    "routes/assistantRoutes/assistant/assistantQuotesRoutes.js",
    "services/collectionProducts.js",
    "services/homepageFeatureScheduler.js",
    "services/customerRequestVendorNotifications.js",
    "services/artfestFairEligibility.js",
    "services/secretSantaService.js",
    "lib/productContact.js",
  ];
  for (const f of files) {
    const src = readFileSync(new URL(`../../${f}`, import.meta.url), "utf8");
    assert.match(src, /marketplaceVisibility\.js/, `${f} nu folosește lib/marketplaceVisibility.js`);
  }
  const checkout = readFileSync(new URL("../../routes/chekoutRoutes.js", import.meta.url), "utf8");
  for (const route of ['"/checkout/quote"', '"/checkout/guest/quote"', '"/checkout/place"', '"/checkout/guest/place"']) {
    assert.match(checkout, new RegExp(`${route.replace(/\//g, "\\/")}[^\\n]*marketplaceCheckoutGuard`), `${route} fără garda marketplace`);
  }
});
