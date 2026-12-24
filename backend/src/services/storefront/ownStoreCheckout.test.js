// Arhitectura checkout-ului de pe domeniul propriu (pregătită, nelegată de rute): singurul loc care poate
// stabili salesChannel = OWN_STORE. Fără bază de date și fără rețea (domeniul e rezolvat printr-un fals).
//
//   npm run -s test:backend:file -- src/services/storefront/ownStoreCheckout.test.js

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

process.env.DATABASE_URL ||= "postgresql://test:test@127.0.0.1:5/x";

const { resolveOwnStoreCheckout, OwnStoreCheckoutError, MAX_OWN_STORE_CART_LINES } = await import("./ownStoreCheckout.js");

// magazinul s1 (furnizor v1) pe atelier-test.ro; v1 mai are magazinul s2; v2 are s3
const PRODUCTS = [
  { id: "a1", serviceId: "s1", isActive: true, isHidden: false, moderationStatus: "APPROVED" },
  { id: "a2", serviceId: "s1", isActive: true, isHidden: false, moderationStatus: "APPROVED" },
  { id: "ascuns", serviceId: "s1", isActive: true, isHidden: true, moderationStatus: "APPROVED" },
  { id: "b1", serviceId: "s2", isActive: true, isHidden: false, moderationStatus: "APPROVED" },
  { id: "c1", serviceId: "s3", isActive: true, isHidden: false, moderationStatus: "APPROVED" },
];
const db = {
  vendorService: { findUnique: async ({ where }) => ({ s1: { id: "s1", vendorId: "v1" } })[where.id] || null },
  product: {
    findMany: async ({ where }) =>
      PRODUCTS.filter(
        (p) =>
          p.serviceId === where.serviceId &&
          p.isActive === where.isActive &&
          p.isHidden === where.isHidden &&
          p.moderationStatus === where.moderationStatus &&
          where.id.in.includes(p.id)
      ),
  },
};
const live = async ({ host }) =>
  host === "atelier-test.ro" ? { state: "live", canonicalHost: "atelier-test.ro", store: { serviceId: "s1" } } : { state: "unknown" };
const run = (over) => resolveOwnStoreCheckout({ db, host: "atelier-test.ro", productIds: ["a1"], resolve: live, ...over });
const rejects = (promise, status, code) =>
  assert.rejects(promise, (e) => e instanceof OwnStoreCheckoutError && e.status === status && e.code === code);

test("coș valid pe domeniul magazinului -> OWN_STORE, magazinul și furnizorul din domeniu (nu din cerere)", async () => {
  const r = await run({ productIds: ["a1", "a2", "a1"] });
  assert.deepEqual(r, { salesChannel: "OWN_STORE", serviceId: "s1", vendorId: "v1", canonicalHost: "atelier-test.ro", productIds: ["a1", "a2"] });
});

test("coșul conține DOAR produsele acestui magazin: nu alți furnizori, nu alt magazin al aceluiași furnizor, nu ascunse", async () => {
  for (const id of ["c1", "b1", "ascuns", "inexistent"]) {
    await assert.rejects(run({ productIds: ["a1", id] }), (e) => e.code === "cart_foreign_products" && e.status === 409 && e.details.productIds[0] === id);
  }
});

test("domeniu necunoscut / magazin suspendat (abonament, drept de publicare) / coș gol sau prea mare -> refuz", async () => {
  await rejects(run({ host: "alt-domeniu.ro" }), 404, "store_unknown");
  await rejects(run({ resolve: async () => ({ state: "suspended" }) }), 410, "store_suspended");
  await rejects(run({ productIds: [] }), 400, "cart_empty");
  const many = Array.from({ length: MAX_OWN_STORE_CART_LINES + 1 }, (_, i) => `x${i}`);
  await rejects(run({ productIds: many }), 400, "cart_too_large");
});

test("canalul OWN_STORE e scris DOAR de checkout-ul domeniului propriu (storefrontCheckout.js), după poarta de aici", () => {
  // atribuirea canalului pe comandă / snapshot (nu declararea canalelor promoțiilor din storefrontPricing.js)
  const assigns = /orderSalesChannelData\(\s*SALES_CHANNELS\.OWN_STORE|salesChannel:\s*SALES_CHANNELS\.OWN_STORE|salesChannel:\s*"OWN_STORE"|orderSalesChannelData\(\s*"OWN_STORE"/;
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const users = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".js") && !p.endsWith(".test.js") && !p.endsWith("ownStoreCheckout.js") && assigns.test(readFileSync(p, "utf8"))) users.push(p.replace(/\\/g, "/").slice(p.replace(/\\/g, "/").indexOf("src/")));
    }
  };
  walk(root);
  assert.deepEqual(users, ["src/services/storefront/storefrontCheckout.js"], "doar checkout-ul domeniului propriu creează comenzi OWN_STORE");
  const checkout = readFileSync(new URL("./storefrontCheckout.js", import.meta.url), "utf8");
  // poarta (domeniu aprobat + magazin live + abonament + produsele magazinului) e apelată înainte de comandă
  assert.match(checkout, /resolveOwn: resolveOwnStoreCheckout/);
  assert.match(checkout, /await d\.resolveOwn\(/);
  assert.match(readFileSync(new URL("./ownStoreCheckout.js", import.meta.url), "utf8"), /salesChannel: SALES_CHANNELS\.OWN_STORE/);
});
