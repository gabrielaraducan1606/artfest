// Administrare domenii: rutele REALE (auth, rol ADMIN, antetele documentelor private, ruta publică
// domeniu -> magazin). Serviciul e înlocuit (fără DB, fără rețea).
// Rulare: node --experimental-test-module-mocks --test src/routes/adminDomainsRoutes.test.js

process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:5/x";
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";

import { test, mock, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import cookieParser from "cookie-parser";
import jwt from "jsonwebtoken";

const calls = [];
const PDF = Buffer.from("%PDF-1.4 factura");
let server;
let base;

before(async () => {
  const serviceUrl = new URL("../services/domains/domainService.js", import.meta.url).href;
  const rules = await import("../services/domains/domainRules.js");
  const record = (name, result) => async (args) => {
    calls.push({ name, args });
    return typeof result === "function" ? result(args) : result;
  };
  mock.module(serviceUrl, {
    namedExports: {
      DomainError: rules.DomainError,
      listDomains: record("listDomains", { items: [], total: 0 }),
      getDomainDetail: record("getDomainDetail", { domain: { id: "d1" } }),
      getRequestDetail: record("getRequestDetail", {}),
      updateRequestStage: record("updateRequestStage", {}),
      confirmPurchase: record("confirmPurchase", { domain: { id: "d1" } }),
      updateDomain: record("updateDomain", {}),
      connectDomain: record("connectDomain", { status: "AWAITING_NAMESERVERS" }),
      checkDomain: record("checkDomain", {}),
      confirmNameservers: record("confirmNameservers", {}),
      approvePublication: record("approvePublication", () => {
        throw new rules.DomainError(409, "publication_not_ready", "Publicarea nu poate fi aprobată încă.");
      }),
      revokePublication: record("revokePublication", {}),
      disconnectDomain: record("disconnectDomain", {}),
      recordRenewal: record("recordRenewal", {}),
      correctCost: record("correctCost", {}),
      uploadCostDocument: record("uploadCostDocument", (args) => ({ document: { fileName: args.file.originalname, size: args.file.buffer.length } })),
      readCostDocument: record("readCostDocument", { fileName: "factură rotld.pdf", mimeType: "application/pdf", sizeBytes: PDF.length, content: PDF }),
      setDocsStatus: record("setDocsStatus", {}),
      financeSummary: record("financeSummary", { totals: {} }),
      financeCsv: record("financeCsv", "﻿Data plății;Domeniu\r\n"),
      // adresa Artfest Studio (artfestStoreAddress.js): fără domenii proprii permise de plan în acest test
      planAllowedStoreServices: async () => [],
      resolveStoreByHost: record("resolveStoreByHost", ({ host }) =>
        host === "velora.ro" ? { state: "live", canonicalHost: "velora.ro", store: { name: "Velora" } } : host === "pauza.ro" ? { state: "suspended", canonicalHost: "pauza.ro" } : { state: "unknown" }
      ),
    },
  });

  const requestsUrl = new URL("../services/planServices/domainRequests.js", import.meta.url).href;
  const { PlanServiceError } = await import("../services/planServices/common.js");
  mock.module(requestsUrl, {
    namedExports: {
      searchVendorsForDomainRequest: record("searchVendorsForDomainRequest", { items: [{ id: "v1", name: "Velora", available: 2 }] }),
      addDomainRequestByAdmin: record("addDomainRequestByAdmin", (args) => {
        if (args.vendorId === "plin") throw new PlanServiceError(409, "domain_limit_reached", "Planul Pro include maximum 1 domeniu, iar furnizorul le folosește deja (1).");
        return { id: "r9", slot: 2, preferredDomain: "velora2.ro", serviceId: args.serviceId, vendorId: args.vendorId };
      }),
    },
  });
  // catalogul Storefront (produse / categorii / colecții) e testat în vendorStoreBuilder.routes.test.js;
  // aici contează doar maparea domeniu -> stare (live / suspendat / necunoscut) și cache-ul
  mock.module(new URL("../services/storefront/storefrontSite.js", import.meta.url).href, {
    namedExports: {
      publicStorefront: async ({ host }) => {
        const { resolveStoreByHost } = await import(serviceUrl);
        const result = await resolveStoreByHost({ host });
        return result.state === "live" ? { ...result, service: { id: "s1", vendorId: "v1" }, categories: [] } : result;
      },
    },
  });
  mock.module(new URL("../services/storefront/storefrontResponses.js", import.meta.url).href, {
    namedExports: {
      siteResponse: async (ctx) => ({ store: ctx.store, config: ctx.config ?? null, storeCategories: ctx.categories, content: { categories: [], collections: [] } }),
      productsResponse: async () => ({ items: [] }),
      productResponse: async () => null,
      cartResponse: async () => ({ lines: [], summary: { itemsCount: 0 }, ready: false }),
    },
  });
  const { default: adminDomainsRoutes } = await import("./adminDomainsRoutes.js");
  const { default: storefrontRoutes } = await import("./storefrontRoutes.js");
  const app = express();
  app.use(cookieParser());
  app.use(express.json());
  app.use("/api/admin", adminDomainsRoutes);
  app.use("/api/storefront", storefrontRoutes);
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server?.close());

const token = (role) => jwt.sign({ sub: `${role}-1`, role }, process.env.JWT_SECRET);
const req = (path, { role, method = "GET", body, headers = {} } = {}) =>
  fetch(`${base}${path}`, {
    method,
    headers: { ...(role ? { Authorization: `Bearer ${token(role)}` } : {}), ...(body && !(body instanceof FormData) ? { "Content-Type": "application/json" } : {}), ...headers },
    body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
  });

test("doar ADMIN: fără autentificare 401, vânzător / client 403 pe toate rutele, inclusiv documente și export", async () => {
  const routes = [
    ["GET", "/api/admin/domains"],
    ["GET", "/api/admin/domains/d1"],
    ["POST", "/api/admin/domains/d1/connect"],
    ["POST", "/api/admin/domains/d1/disconnect"],
    ["GET", "/api/admin/domains/documents/doc1"],
    ["POST", "/api/admin/domains/costs/c1/documents"],
    ["GET", "/api/admin/domains/finance/export.csv"],
    ["GET", "/api/admin/domains/vendors?q=vel"],
    ["POST", "/api/admin/domains/requests"],
  ];
  const before = calls.length;
  for (const [method, path] of routes) {
    assert.equal((await req(path, { method })).status, 401, `${method} ${path}`);
    for (const role of ["VENDOR", "USER", "INFLUENCER"]) assert.equal((await req(path, { method, role })).status, 403, `${role} ${method} ${path}`);
  }
  assert.equal(calls.length, before, "serviciul nu a fost apelat");
});

test("ADMIN: lista validează filtrele; operațiunile primesc utilizatorul pentru audit; erorile au mesaj în română", async () => {
  assert.equal((await req("/api/admin/domains?stage=ACTIVE&page=2", { role: "ADMIN" })).status, 200);
  assert.equal((await req("/api/admin/domains?stage=INEXISTENT", { role: "ADMIN" })).status, 400);

  // nu mai există „confirmarea riscului”: câmpul vechi nu ajunge la serviciu
  const res = await req("/api/admin/domains/d1/connect", { role: "ADMIN", method: "POST", body: { acknowledgeExistingRecords: true } });
  assert.equal(res.status, 200);
  assert.deepEqual(calls.at(-1).args, { id: "d1", adminUserId: "ADMIN-1" });
  assert.equal(res.headers.get("cache-control"), "private, no-store");

  const refused = await req("/api/admin/domains/d1/publication/approve", { role: "ADMIN", method: "POST" });
  assert.equal(refused.status, 409);
  assert.match((await refused.json()).message, /nu poate fi aprobată/);

  // câmpuri necunoscute la achiziție (ex. date de card) sunt refuzate
  const card = await req("/api/admin/domains", {
    role: "ADMIN",
    method: "POST",
    body: { hostname: "x.ro", registrantType: "PERSON", registrantName: "X", purchasedAt: "2027-01-01", expiresAt: "2028-01-01", cost: { amount: "60", cardNumber: "4242424242424242" } },
  });
  assert.equal(card.status, 400);
});

test("documentul: doar descărcare, fără cache, nosniff, sandbox; încărcarea trece prin multer (10 MB)", async () => {
  const res = await req("/api/admin/domains/documents/doc1", { role: "ADMIN" });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/pdf");
  assert.match(res.headers.get("content-disposition"), /^attachment;/);
  assert.equal(res.headers.get("cache-control"), "private, no-store");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.match(res.headers.get("content-security-policy"), /sandbox/);
  assert.equal(Buffer.from(await res.arrayBuffer()).toString(), PDF.toString());

  const form = new FormData();
  form.set("kind", "INVOICE");
  form.set("file", new Blob([PDF], { type: "application/pdf" }), "factura.pdf");
  const up = await req("/api/admin/domains/costs/c1/documents", { role: "ADMIN", method: "POST", body: form });
  assert.equal(up.status, 200);
  assert.deepEqual((await up.json()).document, { fileName: "factura.pdf", size: PDF.length });

  const big = new FormData();
  big.set("file", new Blob([Buffer.alloc(10 * 1024 * 1024 + 1)]), "mare.pdf");
  assert.equal((await req("/api/admin/domains/costs/c1/documents", { role: "ADMIN", method: "POST", body: big })).status, 413);
});

test("export CSV: atașament text/csv, privat", async () => {
  const res = await req("/api/admin/domains/finance/export.csv?from=2027-01-01&to=2027-12-31", { role: "ADMIN" });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /^text\/csv/);
  assert.match(res.headers.get("content-disposition"), /attachment; filename="domenii-costuri-2027-01-01-2027-12-31\.csv"/);
  assert.equal(res.headers.get("cache-control"), "private, no-store");
});

test("public: magazinul doar pentru domeniul aprobat; suspendat 410; necunoscut 404; cache per domeniu", async () => {
  const live = await req("/api/storefront/site?host=velora.ro");
  assert.equal(live.status, 200);
  assert.equal((await live.json()).store.name, "Velora");
  assert.match(live.headers.get("cache-control"), /public, max-age=60/);

  const suspended = await req("/api/storefront/site?host=pauza.ro");
  assert.equal(suspended.status, 410);
  assert.deepEqual(await suspended.json(), { ok: false, state: "suspended", canonicalHost: "pauza.ro" });

  const unknown = await req("/api/storefront/site?host=necunoscut.ro");
  assert.equal(unknown.status, 404);
  assert.deepEqual(await unknown.json(), { ok: false, state: "unknown" });

  // coșul: doar pentru magazinul live; răspuns per client, necacheat; suspendat / necunoscut fără coș
  const cart = await req("/api/storefront/cart?host=velora.ro", { method: "POST", body: { lines: [] } });
  assert.equal(cart.status, 200);
  assert.match(cart.headers.get("cache-control"), /no-store/);
  assert.equal((await req("/api/storefront/cart?host=pauza.ro", { method: "POST", body: { lines: [] } })).status, 410);
  assert.equal((await req("/api/storefront/cart?host=necunoscut.ro", { method: "POST", body: { lines: [] } })).status, 404);
});

test("„Adaugă domeniu”: căutare furnizor + solicitare manuală cu magazin obligatoriu; limitele vin din backend, în română", async () => {
  const search = await req("/api/admin/domains/vendors?q=vel", { role: "ADMIN" });
  assert.equal(search.status, 200);
  assert.deepEqual(calls.at(-1), { name: "searchVendorsForDomainRequest", args: { q: "vel" } });

  const ok = await req("/api/admin/domains/requests", { role: "ADMIN", method: "POST", body: { vendorId: "v1", serviceId: "s2", preferredDomain: "velora2.ro", notes: "al doilea magazin" } });
  assert.equal(ok.status, 200);
  assert.deepEqual((await ok.json()).request, { id: "r9", slot: 2, preferredDomain: "velora2.ro", serviceId: "s2" });
  assert.deepEqual(calls.at(-1).args, { vendorId: "v1", serviceId: "s2", preferredDomain: "velora2.ro", notes: "al doilea magazin", adminUserId: "ADMIN-1", requireStore: true });

  assert.equal((await req("/api/admin/domains/requests", { role: "ADMIN", method: "POST", body: { vendorId: "v1" } })).status, 400, "magazinul e obligatoriu");
  assert.equal((await req("/api/admin/domains/requests", { role: "ADMIN", method: "POST", body: { vendorId: "v1", serviceId: "s2", slot: 7 } })).status, 400, "câmpuri necunoscute refuzate");

  const full = await req("/api/admin/domains/requests", { role: "ADMIN", method: "POST", body: { vendorId: "plin", serviceId: "s1" } });
  assert.equal(full.status, 409);
  assert.deepEqual(await full.json(), { ok: false, error: "domain_limit_reached", message: "Planul Pro include maximum 1 domeniu, iar furnizorul le folosește deja (1)." });
});
