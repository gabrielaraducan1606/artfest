// Administrare domenii: alegerea metodei DNS din serviciile existente (fără rețea).
// Rulare: node --test src/services/domains/dnsAssessment.test.js

import { test } from "node:test";
import assert from "node:assert/strict";
import { allowsNameserverChange, assessDns, dnsInventory, isAssessment } from "./dnsAssessment.js";

const NS = ["ns1.vercel-dns.com", "ns2.vercel-dns.com"];
const base = { nameservers: ["ns1.rotld.ro"], mx: [], txt: [], a: [], aaaa: [], wwwCname: [], wwwA: [], failures: [] };
const assess = (patch) => assessDns({ ...base, ...patch }, { expectedNameservers: NS, now: new Date("2027-01-01T00:00:00Z") });

test("domeniu nou (fără înregistrări sau nedelegat): nameserverele Vercel sunt permise", () => {
  assert.equal(assess({}).status, "clean");
  assert.equal(assess({ nameservers: [] }).status, "clean", "nedelegat încă");
  assert.equal(allowsNameserverChange(assess({})), true);
  // doar TXT-ul de verificare Vercel nu e „alt serviciu”
  assert.equal(assess({ txt: ["vc-domain-verify=velora.ro,abc"] }).status, "clean");
});

test("servicii existente: MX, TXT, site / parcare, www => se păstrează furnizorul DNS; nameserverele NU", () => {
  for (const [why, patch] of [
    ["email", { mx: [{ exchange: "mx.mail.ro", priority: 10 }] }],
    ["SPF / verificări", { txt: ["v=spf1 include:_spf.google.com ~all"] }],
    ["site / parcare pe @", { a: ["192.0.2.10"] }],
    ["IPv6 pe @", { aaaa: ["2001:db8::1"] }],
    ["www CNAME", { wwwCname: ["site.example.net"] }],
    ["www A", { wwwA: ["192.0.2.11"] }],
  ]) {
    const a = assess(patch);
    assert.equal(a.status, "services", why);
    assert.equal(allowsNameserverChange(a), false, why);
    assert.ok(a.reasons.length >= 1, why);
  }
});

test("eroare DNS / situație neclară: NU se presupune că domeniul e liber; fără verificare = neclar", () => {
  const a = assess({ failures: ["NS", "MX"] });
  assert.equal(a.status, "unknown");
  assert.equal(allowsNameserverChange(a), false);
  assert.match(a.reasons[0], /Nu presupunem/);
  assert.equal(assessDns(null, { expectedNameservers: NS }).status, "unknown");
  // o „confirmare” veche ({mx, txt} fără status) nu e o verificare
  assert.equal(isAssessment({ mx: [], txt: [] }), false);
  assert.equal(allowsNameserverChange({ mx: [], txt: [] }), false);
});

test("DNS-ul deja la Vercel: nimic de schimbat; inventarul arată ce se păstrează și ce site vechi se înlocuiește", () => {
  assert.equal(assess({ nameservers: [...NS], a: ["76.76.21.21"], mx: [{ exchange: "mx.mail.ro", priority: 10 }] }).status, "vercel_dns");

  const a = assess({ mx: [{ exchange: "mx.mail.ro", priority: 10 }], txt: ["v=spf1 -all"], a: ["192.0.2.10", "76.76.21.21"], wwwCname: ["site.example.net"] });
  const inv = dnsInventory(a, [
    { type: "A", name: "@", value: "76.76.21.21" },
    { type: "CNAME", name: "www", value: "cname.vercel-dns.com." },
  ]);
  assert.deepEqual(inv.preserve, [
    { type: "MX", name: "@", value: "10 mx.mail.ro" },
    { type: "TXT", name: "@", value: "v=spf1 -all" },
  ]);
  assert.deepEqual(inv.conflicts, [
    { type: "A", name: "@", current: "192.0.2.10", replaceWith: "76.76.21.21" },
    { type: "CNAME", name: "www", current: "site.example.net", replaceWith: "cname.vercel-dns.com" },
  ]);
});
