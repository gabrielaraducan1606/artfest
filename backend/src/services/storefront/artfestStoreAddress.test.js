// Adresa individuală Artfest a magazinelor independente - fără bază de date, fără rețea (totul simulat).
//
//   npm run test:backend:file -- src/services/storefront/artfestStoreAddress.test.js

import { test } from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL ||= "postgresql://test:test@127.0.0.1:5/x";

const A = await import("./artfestStoreAddress.js");
const { storefrontPageSeo, storefrontSitemap } = await import("./storefrontSeo.js");

const ENV = { STOREFRONT_ARTFEST_HOST_SUFFIX: "magazine.artfest.ro" };
const NOW = new Date("2027-01-10T10:00:00Z");

test("oprită implicit: fără sufix nicio adresă nu e tratată ca adresă Artfest", async () => {
  assert.equal(A.artfestAddressSuffix({}), null);
  assert.equal(A.parseArtfestAddress("atelier.magazine.artfest.ro", {}), null);
  assert.equal(await A.resolveArtfestAddress({ db: {}, host: "atelier.magazine.artfest.ro", env: {} }), null);
});

test("parsare strictă: o singură etichetă validă, fără www / rezervate / subdomenii imbricate", () => {
  assert.deepEqual(A.parseArtfestAddress("Atelier-Ana.magazine.artfest.ro:443", ENV), { slug: "atelier-ana", hostname: "atelier-ana.magazine.artfest.ro" });
  for (const host of ["magazine.artfest.ro", "a.b.magazine.artfest.ro", "www.magazine.artfest.ro", "admin.magazine.artfest.ro", "-x.magazine.artfest.ro", "atelier.artfest.ro", "atelier.magazine.artfest.ro.evil.com"]) {
    assert.equal(A.parseArtfestAddress(host, ENV), null, host);
  }
  assert.equal(A.artfestAddressFor("atelier-ana", ENV), "atelier-ana.magazine.artfest.ro");
  assert.equal(A.artfestAddressFor("slug_invalid", ENV), null);
});

function fakeDb({ profile = { serviceId: "s1", service: { vendorId: "v1", type: { code: "products" } } }, domains = [], published = [] } = {}) {
  return {
    serviceProfile: { findUnique: async ({ where }) => (where.slug === "atelier" ? profile : null) },
    vendorDomain: {
      findMany: async ({ where }) => (where.serviceId ? domains.filter((d) => d.serviceId === where.serviceId) : domains),
    },
    independentStore: { findMany: async () => published.map((serviceId) => ({ serviceId })) },
  };
}
const live = (planCode = "pro") => async (serviceId) => ({ state: "live", planCode, store: { serviceId }, config: { templateKey: "t" }, version: 3, publishedAt: NOW, canCustomizeMenu: true, platformCredit: false });

test("magazin publicat, fără domeniu propriu: adresa Artfest e canonică (independent de marketplace)", async () => {
  const r = await A.resolveArtfestAddress({ db: fakeDb({ published: ["s1"] }), host: "atelier.magazine.artfest.ro", env: ENV, now: NOW, resolveStore: live(), resolveHost: async () => ({ state: "unknown" }) });
  assert.equal(r.state, "live");
  assert.equal(r.canonicalHost, "atelier.magazine.artfest.ro");
  assert.equal(r.redirectTo, null);
  assert.equal(r.store.serviceId, "s1");
});

test("domeniu propriu live: adresa Artfest trimite (301) spre domeniu; sitemap doar pe domeniu", async () => {
  const db = fakeDb({ domains: [{ serviceId: "s1", hostname: "atelier-ana.ro" }] });
  const resolveHost = async ({ host }) => (host === "atelier-ana.ro" ? { state: "live", canonicalHost: "atelier-ana.ro", store: { serviceId: "s1" } } : { state: "unknown" });
  const r = await A.resolveArtfestAddress({ db, host: "atelier.magazine.artfest.ro", env: ENV, now: NOW, resolveStore: live(), resolveHost });
  assert.equal(r.canonicalHost, "atelier-ana.ro");
  assert.equal(r.redirectTo, "atelier-ana.ro");

  const site = { state: "live", ...r, store: { name: "Atelier" }, config: {} };
  const seo = await storefrontPageSeo({ host: "x", path: "/produse?pagina=2", deps: { publicStorefront: async () => site } });
  assert.deepEqual([seo.status, seo.location], [301, "https://atelier-ana.ro/produse?pagina=2"]);
  assert.equal((await storefrontSitemap({ host: "x", deps: { publicStorefront: async () => site } })).status, 404);
});

test("nepublicat / abonament expirat / alt tip de serviciu / slug necunoscut: niciodată ciorna", async () => {
  const base = { host: "atelier.magazine.artfest.ro", env: ENV, now: NOW, resolveHost: async () => ({ state: "unknown" }) };
  assert.deepEqual(await A.resolveArtfestAddress({ ...base, db: fakeDb(), resolveStore: async () => ({ state: "unavailable" }) }), { state: "unknown" });
  assert.deepEqual(await A.resolveArtfestAddress({ ...base, db: fakeDb(), resolveStore: async () => ({ state: "suspended" }) }), { state: "suspended", canonicalHost: "atelier.magazine.artfest.ro" });
  const events = fakeDb({ profile: { serviceId: "s9", service: { vendorId: "v1", type: { code: "photo_video" } } } });
  assert.deepEqual(await A.resolveArtfestAddress({ ...base, db: events, resolveStore: live() }), { state: "unknown" });
  assert.deepEqual(await A.resolveArtfestAddress({ ...base, host: "necunoscut.magazine.artfest.ro", db: fakeDb(), resolveStore: live() }), { state: "unknown" });
});

test("limita planului la servire: Pro = 1 magazin public; al doilea e suspendat (nimic șters)", async () => {
  const base = { host: "atelier.magazine.artfest.ro", env: ENV, now: NOW, resolveHost: async () => ({ state: "unknown" }), resolveStore: live("pro") };
  // alt magazin al furnizorului a fost publicat primul
  const r = await A.resolveArtfestAddress({ ...base, db: fakeDb({ published: ["s0", "s1"] }) });
  assert.equal(r.state, "suspended");
  assert.equal(r.reason, "plan_store_limit");
  // Business = 3: ambele publice
  const b = await A.resolveArtfestAddress({ ...base, resolveStore: live("business"), db: fakeDb({ published: ["s0", "s1"] }) });
  assert.equal(b.state, "live");
});

test("resolveStorefrontHost: un domeniu obișnuit merge mai departe la domeniile proprii", async () => {
  assert.equal(await A.resolveArtfestAddress({ db: fakeDb(), host: "atelier-ana.ro", env: ENV }), null);
});
