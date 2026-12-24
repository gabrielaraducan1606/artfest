// Clientul Oblio + credențialele + validarea PDF, DOAR cu răspunsuri simulate (fără rețea, fără documente reale).
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { buildOblioInvoicePayload, buildOblioStornoPayload, createOblioClient, OblioError } from "./oblioClient.js";
import { maskAccount, openInvoicingCredentials, sealInvoicingCredentials } from "./credentials.js";
import { validateInvoicePdf } from "./privateDocuments.js";
import { providerOf } from "./providers.js";

const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body, arrayBuffer: async () => new ArrayBuffer(0) });

function fakeOblio(handlers) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url));
    calls.push({ path: u.pathname, method: init.method || "GET", query: Object.fromEntries(u.searchParams), body: init.body, headers: init.headers || {} });
    const h = handlers[`${init.method || "GET"} ${u.pathname}`];
    if (!h) throw new Error(`neașteptat: ${init.method} ${u.pathname}`);
    return typeof h === "function" ? h(calls.at(-1)) : h;
  };
  return { calls, fetchImpl };
}
const TOKEN = json(200, { access_token: "tok-1", expires_in: "3600", token_type: "Bearer" });

test("token: form-urlencoded cu client_id / client_secret, reutilizat până la expirare", async () => {
  const f = fakeOblio({
    "POST /api/authorize/token": TOKEN,
    "GET /api/nomenclature/companies": json(200, { status: 200, data: [{ cif: "RO1", company: "Atelier SRL", userTypeAccess: "admin" }] }),
  });
  const c = createOblioClient({ email: "a@b.ro", secret: "s3", fetchImpl: f.fetchImpl });
  assert.deepEqual(await c.listCompanies(), [{ cif: "RO1", name: "Atelier SRL", access: "admin" }]);
  await c.listCompanies();
  const tokenCalls = f.calls.filter((x) => x.path === "/api/authorize/token");
  assert.equal(tokenCalls.length, 1);
  assert.equal(tokenCalls[0].headers["Content-Type"], "application/x-www-form-urlencoded");
  assert.equal(String(tokenCalls[0].body), "client_id=a%40b.ro&client_secret=s3");
  assert.equal(f.calls[1].headers.Authorization, "Bearer tok-1");
});

test("credențiale greșite -> auth; Oblio indisponibil -> not_sent", async () => {
  const bad = createOblioClient({ email: "a", secret: "b", fetchImpl: fakeOblio({ "POST /api/authorize/token": json(401, { statusMessage: "Invalid" }) }).fetchImpl });
  await assert.rejects(bad.listCompanies(), (e) => e instanceof OblioError && e.outcome === "auth");
  const down = createOblioClient({
    email: "a",
    secret: "b",
    fetchImpl: async () => {
      const e = new Error("fetch failed");
      e.cause = { code: "ECONNREFUSED" };
      throw e;
    },
  });
  await assert.rejects(down.listCompanies(), (e) => e.outcome === "not_sent");
});

test("emitere: idempotencyKey obligatorie; timeout / 5xx = unknown; 400 = rejected; fără reînnoire automată la 401", async () => {
  const ok = fakeOblio({
    "POST /api/authorize/token": TOKEN,
    "POST /api/docs/invoice": json(200, { status: 200, statusMessage: "Success", data: { seriesName: "FCT", number: "0053", link: "https://www.oblio.eu/utils/show_file/?id=1" } }),
  });
  const c = createOblioClient({ email: "a", secret: "b", fetchImpl: ok.fetchImpl });
  await assert.rejects(c.createInvoice({ cif: "RO1" }), (e) => e.outcome === "rejected");
  assert.deepEqual(await c.createInvoice({ cif: "RO1", idempotencyKey: "k1" }), { seriesName: "FCT", number: "0053", link: "https://www.oblio.eu/utils/show_file/?id=1" });
  assert.equal(JSON.parse(ok.calls.at(-1).body).idempotencyKey, "k1");

  for (const [status, outcome] of [[502, "unknown"], [400, "rejected"], [429, "not_sent"]]) {
    const f = fakeOblio({ "POST /api/authorize/token": TOKEN, "POST /api/docs/invoice": json(status, { statusMessage: "x" }) });
    await assert.rejects(createOblioClient({ email: "a", secret: "b", fetchImpl: f.fetchImpl }).createInvoice({ idempotencyKey: "k" }), (e) => e.outcome === outcome, String(status));
  }
  const timeout = fakeOblio({
    "POST /api/authorize/token": TOKEN,
    "POST /api/docs/invoice": () => {
      const e = new Error("timeout");
      e.name = "TimeoutError";
      throw e;
    },
  });
  await assert.rejects(createOblioClient({ email: "a", secret: "b", fetchImpl: timeout.fetchImpl }).createInvoice({ idempotencyKey: "k" }), (e) => e.outcome === "unknown");
  const unauthorized = fakeOblio({ "POST /api/authorize/token": TOKEN, "POST /api/docs/invoice": json(401, {}) });
  await assert.rejects(createOblioClient({ email: "a", secret: "b", fetchImpl: unauthorized.fetchImpl }).createInvoice({ idempotencyKey: "k" }), (e) => e.outcome === "auth");
  assert.equal(unauthorized.calls.filter((x) => x.path === "/api/docs/invoice").length, 1, "emiterea nu se retrimite automat");
});

test("starea e-Factura din listă (doar citire)", async () => {
  const f = fakeOblio({
    "POST /api/authorize/token": TOKEN,
    "GET /api/docs/invoice/list": json(200, { status: 200, data: [{ seriesName: "FCT", number: "0053", total: "100.00", canceled: 0, client: { cif: "" }, einvoiceStatus: { text: "Trimisa", sent: true, code: 1 } }] }),
  });
  const doc = await createOblioClient({ email: "a", secret: "b", fetchImpl: f.fetchImpl }).findInvoice({ cif: "RO1", seriesName: "FCT", number: "0053" });
  assert.deepEqual(doc.einvoice, { code: 1, text: "Trimisa", sent: true });
  assert.deepEqual([f.calls.at(-1).query.withEinvoiceStatus, f.calls.at(-1).query.cif], ["1", "RO1"]);
});

test("cererea de emitere: prețuri fără TVA, cota furnizorului mapată pe numele Oblio, fără email și stoc", () => {
  const invoice = { issueDate: "2027-01-10", currency: "RON", clientName: "Ana", clientEmail: "a@x.ro", lines: [{ description: "Cană", unitNet: 50, quantity: 2, vatRate: 19 }] };
  const p = buildOblioInvoicePayload({ cif: "RO1", seriesName: "FCT", invoice, vatRates: [{ name: "Normala", percent: 19 }, { name: "Redusa", percent: 9 }], idempotencyKey: "k" });
  assert.deepEqual(p.products[0], { name: "Cană", price: 50, measuringUnit: "buc", currency: "RON", vatName: "Normala", vatPercentage: 19, vatIncluded: 0, quantity: 2, save: 0 });
  assert.deepEqual([p.sendEmail, p.useStock, p.idempotencyKey, p.issueDate], [0, 0, "k", "2027-01-10"]);
  assert.throws(() => buildOblioInvoicePayload({ cif: "RO1", seriesName: "FCT", invoice, vatRates: [{ name: "Redusa", percent: 9 }], idempotencyKey: "k" }), { code: "vat_rate_not_in_oblio" });
  // storno: referința documentului; refund ales explicit
  assert.throws(() => buildOblioStornoPayload({ cif: "RO1", seriesName: "FCT", original: { seriesName: "FCT", number: "1" } }));
  assert.deepEqual(buildOblioStornoPayload({ cif: "RO1", seriesName: "FCT", original: { seriesName: "FCT", number: "1" }, refund: 1, idempotencyKey: "s" }).referenceDocument, { type: "Factura", seriesName: "FCT", number: "1", refund: 1 });
});

test("credențiale criptate, legate de furnizor și program; email mascat", () => {
  const env = { INTEGRATION_CREDENTIALS_KEY: crypto.randomBytes(32).toString("base64") };
  const sealed = sealInvoicingCredentials({ vendorId: "v1", provider: "OBLIO" }, { email: "a@b.ro", secret: "s" }, env);
  assert.ok(!sealed.credentialsCipher.includes("a@b.ro"));
  assert.deepEqual(openInvoicingCredentials({ vendorId: "v1", provider: "OBLIO", ...sealed }, env), { email: "a@b.ro", secret: "s" });
  assert.throws(() => openInvoicingCredentials({ vendorId: "v2", provider: "OBLIO", ...sealed }, env));
  assert.throws(() => openInvoicingCredentials({ vendorId: "v1", provider: "SMARTBILL", ...sealed }, env));
  assert.equal(maskAccount("ana.pop@firma.ro"), "a***@firma.ro");
});

test("PDF: doar fișiere PDF reale, sub 10 MB; catalogul de programe", () => {
  assert.equal(validateInvoicePdf(Buffer.from("%PDF-1.7\n...")).size, 12);
  assert.throws(() => validateInvoicePdf(Buffer.from("<html>")), { code: "invoice_file_not_pdf" });
  assert.throws(() => validateInvoicePdf(Buffer.alloc(0)), { code: "invoice_file_missing" });
  assert.throws(() => validateInvoicePdf(Buffer.concat([Buffer.from("%PDF-"), Buffer.alloc(10 * 1024 * 1024)])), { code: "invoice_file_too_large" });
  assert.deepEqual(["EXTERNAL", "OBLIO", "SMARTBILL", "FGO", "FACTURIS_ONLINE"].map((c) => providerOf(c).implemented), [true, true, false, false, false]);
  assert.equal(providerOf("OBLIO").capabilities.efacturaSend, false);
});
