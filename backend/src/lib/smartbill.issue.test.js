// Cum se încheie o încercare de emitere în SmartBill. fetch simulat, fără rețea.
// Rulare: node --test src/lib/smartbill.issue.test.js

import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";

Object.assign(process.env, { SMARTBILL_EMAIL: "t@t.test", SMARTBILL_TOKEN: "x", SMARTBILL_COMPANY_VAT_CODE: "RO1" });
const { getSmartBillInvoiceTotal, issueSmartBillInvoice } = await import("./smartbill.js");

afterEach(() => mock.restoreAll());
const respond = (status, body) =>
  mock.method(globalThis, "fetch", async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status }));
const failWith = (code) =>
  mock.method(globalThis, "fetch", async () => {
    throw Object.assign(new TypeError("fetch failed"), { cause: { code } });
  });
const outcome = () => issueSmartBillInvoice({ seriesName: "S" }).then(() => "issued", (e) => e.outcome);

test("succes: seria și numărul, prin endpointul documentat", async () => {
  const call = respond(200, { errorText: "", series: "S", number: "12", documentId: 3 });
  assert.deepEqual(await issueSmartBillInvoice({ seriesName: "S" }), { series: "S", number: "12", documentId: "3" });
  const [url, init] = call.mock.calls[0].arguments;
  assert.match(url, /\/invoice\/v2$/);
  assert.deepEqual(JSON.parse(init.body), { companyVatCode: "RO1", seriesName: "S" });
});

test("refuz explicit: factura sigur nu există", async () => {
  for (const [status, body] of [[400, { errorText: "Client invalid!" }], [200, { errorText: "Seria nu a fost gasita!" }], [401, {}]]) {
    respond(status, body);
    assert.equal(await outcome(), "rejected");
  }
});

test("cererea nu a ajuns: se poate reîncerca", async () => {
  respond(429, {});
  assert.equal(await outcome(), "not_sent");
  for (const code of ["ECONNREFUSED", "ENOTFOUND", "UND_ERR_CONNECT_TIMEOUT"]) {
    failWith(code);
    assert.equal(await outcome(), "not_sent");
  }
});

test("răspuns pierdut, 5xx sau fără număr: necunoscut, deci verificare manuală", async () => {
  for (const code of ["ECONNRESET", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT"]) {
    failWith(code);
    assert.equal(await outcome(), "unknown");
  }
  for (const [status, body] of [[500, { errorText: "Internal" }], [502, "<html>"], [200, "<html>"], [200, { errorText: "", series: "S" }]]) {
    respond(status, body);
    assert.equal(await outcome(), "unknown");
  }
});

test("totalul unei facturi existente: null dacă nu există, eroare dacă nu știm", async () => {
  respond(200, { errorText: "", invoiceTotalAmount: 149 });
  assert.equal(await getSmartBillInvoiceTotal({ seriesName: "S", number: "1" }), 149);
  respond(400, { errorText: "Factura nu a fost gasita" });
  assert.equal(await getSmartBillInvoiceTotal({ seriesName: "S", number: "1" }), null);
  respond(500, {});
  await assert.rejects(getSmartBillInvoiceTotal({ seriesName: "S", number: "1" }));
});
