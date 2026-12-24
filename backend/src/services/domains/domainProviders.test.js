// Administrare domenii: adaptorul Vercel (cu fetch simulat - ZERO rețea) și orchestrarea conectării
// pe adaptorul simulat (toate scenariile: succes, DNS incomplet, verificare eșuată, SSL, eroare API).
// Rulare: node --test src/services/domains/domainProviders.test.js

import { test } from "node:test";
import assert from "node:assert/strict";
import { createVercelProvider } from "./providers/vercelProvider.js";
import { createSimulatedProvider } from "./providers/simulatedProvider.js";
import { createDnsProbe, nameserversMatch } from "./providers/dnsProbe.js";
import { ProviderError } from "./providers/providerError.js";
import { evaluateConnection } from "./domainConnection.js";
import { domainsInfraConfig, publicInfraView } from "../../config/domainsInfra.js";

const TOKEN = "vercel_token_SECRET_123";

function fakeFetch(routes) {
  const calls = [];
  const impl = async (url, init) => {
    const u = new URL(url);
    calls.push({ method: init.method, path: u.pathname, query: Object.fromEntries(u.searchParams), body: init.body ? JSON.parse(init.body) : null, auth: init.headers.Authorization });
    const handler = routes[`${init.method} ${u.pathname}`];
    const [status, body, headers = {}] = handler ? handler(calls.at(-1)) : [404, { error: { code: "not_found" } }];
    return new Response(body === undefined ? "" : JSON.stringify(body), { status, headers });
  };
  return { impl, calls };
}

test("Vercel: endpointurile oficiale, tokenul doar în antet, echipa în query, limitat la proiectul magazinelor", async () => {
  const { impl, calls } = fakeFetch({
    "POST /v10/projects/prj_stores/domains": ({ body }) => [200, { name: body.name, verified: true, verification: [], redirect: body.redirect || null }],
    "GET /v6/domains/velora.ro/config": () => [200, { misconfigured: false, configuredBy: "A", recommendedIPv4: [{ rank: 1, value: ["76.76.21.21"] }], recommendedCNAME: [], acceptedChallenges: ["http-01"] }],
    "DELETE /v9/projects/prj_stores/domains/www.velora.ro": () => [200, {}],
  });
  const vercel = createVercelProvider({ token: TOKEN, projectId: "prj_stores", teamId: "team_1", fetchImpl: impl });
  await vercel.addProjectDomain({ name: "www.velora.ro", redirect: "velora.ro" });
  const config = await vercel.getDomainConfig("velora.ro");
  await vercel.removeProjectDomain("www.velora.ro");

  assert.deepEqual(calls[0].body, { name: "www.velora.ro", redirect: "velora.ro", redirectStatusCode: 308 });
  assert.equal(calls[0].auth, `Bearer ${TOKEN}`);
  assert.equal(calls[0].query.teamId, "team_1");
  assert.equal(calls[1].query.projectIdOrName, "prj_stores");
  assert.equal(config.misconfigured, false);
  assert.ok(calls.every((c) => c.path.includes("prj_stores") || c.path.startsWith("/v6/domains/")), "doar proiectul magazinelor");
});

test("Vercel: 409 pe ACELAȘI proiect = idempotent; 409 în alt cont = eroare clară; 429 / 5xx mapate; tokenul nu apare în erori", async () => {
  const { impl } = fakeFetch({
    "POST /v10/projects/prj_stores/domains": ({ body }) =>
      body.name === "velora.ro" ? [409, { error: { code: "domain_already_in_use", message: "already assigned" } }] : [409, { error: { code: "domain_taken" } }],
    "GET /v9/projects/prj_stores/domains/velora.ro": () => [200, { name: "velora.ro", verified: true, verification: [] }],
    "GET /v9/projects/prj_stores/domains/altul.ro": () => [404, { error: { code: "not_found" } }],
    "POST /v9/projects/prj_stores/domains/rate.ro/verify": () => [429, { error: { code: "rate_limited" } }, { "retry-after": "42" }],
    "GET /v6/domains/down.ro/config": () => [503, {}],
  });
  const vercel = createVercelProvider({ token: TOKEN, projectId: "prj_stores", fetchImpl: impl });

  assert.equal((await vercel.addProjectDomain({ name: "velora.ro" })).verified, true);
  await assert.rejects(vercel.addProjectDomain({ name: "altul.ro" }), (e) => e instanceof ProviderError && e.code === "domain_in_use_elsewhere");
  await assert.rejects(vercel.verifyProjectDomain("rate.ro"), (e) => e.code === "rate_limited" && e.retryAfter === 42);
  await assert.rejects(vercel.getDomainConfig("down.ro"), (e) => e.code === "provider_unavailable" && !String(e.message).includes(TOKEN));
  assert.equal(await vercel.getProjectDomain("altul.ro"), null);

  const failing = createVercelProvider({ token: TOKEN, projectId: "p", fetchImpl: async () => { throw new Error(`connect ECONNREFUSED ${TOKEN}`); } });
  await assert.rejects(failing.getProjectDomain("x.ro"), (e) => e.code === "provider_unavailable" && !e.message.includes(TOKEN));
});

test("configurația: implicit SIMULARE; real doar cu comutator + token + proiect, pe server; fără secrete în vederea Admin", () => {
  assert.equal(domainsInfraConfig({}).mode, "simulated");
  assert.equal(domainsInfraConfig({ VERCEL_API_TOKEN: TOKEN, VERCEL_STORES_PROJECT_ID: "p", NODE_ENV: "production" }).mode, "simulated", "fără comutator");
  assert.equal(domainsInfraConfig({ DOMAINS_LIVE_ENABLED: "true", VERCEL_API_TOKEN: TOKEN, VERCEL_STORES_PROJECT_ID: "p", NODE_ENV: "development" }).mode, "simulated", "local");
  assert.equal(domainsInfraConfig({ DOMAINS_LIVE_ENABLED: "true", VERCEL_API_TOKEN: TOKEN, VERCEL_STORES_PROJECT_ID: "p", NODE_ENV: "production" }).mode, "vercel");
  const view = publicInfraView({ DOMAINS_LIVE_ENABLED: "true", VERCEL_API_TOKEN: TOKEN, VERCEL_STORES_PROJECT_ID: "p", NODE_ENV: "production" });
  assert.ok(!JSON.stringify(view).includes(TOKEN));

  // simularea: doar local / test ȘI baza DEV sau localhost (aceeași verificare ca la Stripe TEST), nu doar NODE_ENV
  const DEV = "postgresql://u:p@ep-damp-dust-ahv3dwxi-pooler.c-3.us-east-1.aws.neon.tech/neondb";
  const PROD = "postgresql://u:p@ep-green-star-abc123-pooler.c-3.us-east-1.aws.neon.tech/neondb";
  const OTHER = "postgresql://u:p@db.altcineva.example.com/app";
  const LOCAL = "postgresql://postgres@127.0.0.1:55443/domains_test";
  const sim = (env) => domainsInfraConfig(env);
  assert.deepEqual([sim({ NODE_ENV: "development", DATABASE_URL: DEV }).simulationAllowed, sim({ NODE_ENV: "development", DATABASE_URL: DEV }).purchaseProvider], [true, "simulated"]);
  assert.equal(sim({ NODE_ENV: "test", DATABASE_URL: LOCAL }).simulationAllowed, true);
  for (const [why, env] of [
    ["producție", { NODE_ENV: "production", DATABASE_URL: DEV }],
    ["baza de producție, local", { NODE_ENV: "development", DATABASE_URL: PROD }],
    ["DIRECT_URL de producție", { NODE_ENV: "development", DATABASE_URL: DEV, DIRECT_URL: PROD }],
    ["bază necunoscută", { NODE_ENV: "development", DATABASE_URL: OTHER }],
    ["fără bază", { NODE_ENV: "development" }],
    ["server Render cu NODE_ENV greșit", { NODE_ENV: "development", DATABASE_URL: DEV, RENDER: "true" }],
    ["NODE_ENV necunoscut", { NODE_ENV: "staging", DATABASE_URL: DEV }],
  ]) {
    const cfg = sim(env);
    assert.deepEqual([cfg.simulationAllowed, cfg.purchaseProvider], [false, "vercel"], why);
    assert.ok(cfg.simulationProblems.length > 0, why);
  }
  assert.equal(publicInfraView({ NODE_ENV: "development", DATABASE_URL: PROD }).simulationAllowed, false);
});

test("DNS: nameserverele se compară fără majuscule / punct final; erorile DNS reale devin cod clar", async () => {
  assert.equal(nameserversMatch(["NS1.vercel-dns.com.", "ns2.vercel-dns.com"], ["ns1.vercel-dns.com", "ns2.vercel-dns.com"]), true);
  assert.equal(nameserversMatch(["ns1.vercel-dns.com"], ["ns1.vercel-dns.com", "ns2.vercel-dns.com"]), false);
  const probe = createDnsProbe({
    resolver: {
      resolveNs: async () => { throw Object.assign(new Error("x"), { code: "ESERVFAIL" }); },
      resolveMx: async () => { throw Object.assign(new Error("x"), { code: "ENODATA" }); },
      resolveTxt: async () => [["v=spf1 ", "-all"]],
      resolve4: async () => { throw Object.assign(new Error("x"), { code: "ENOTFOUND" }); },
      resolve6: async () => { throw Object.assign(new Error("x"), { code: "ENODATA" }); },
      resolveCname: async () => { throw Object.assign(new Error("x"), { code: "ETIMEOUT" }); },
    },
    fetchImpl: async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "CERT_HAS_EXPIRED" } }); },
  });
  await assert.rejects(probe.lookupNameservers("x.ro"), (e) => e.code === "dns_lookup_failed");
  // „nu există” = răspuns valid; eșecurile (SERVFAIL, TIMEOUT, metodă lipsă) apar în failures, nu ca „liber”
  assert.deepEqual(await probe.inspectDomain("x.ro"), {
    nameservers: [],
    mx: [],
    txt: ["v=spf1 -all"],
    a: [],
    aaaa: [],
    wwwCname: [],
    wwwA: [],
    failures: ["NS", "CNAME www"],
  });
  assert.deepEqual(await probe.checkHttps("https://x.ro/"), { ok: false, certValid: false, status: null, location: null, error: "CERT_HAS_EXPIRED" });
});

const DOMAIN = { hostname: "velora.ro", wwwEnabled: true, dnsMode: "vercel_nameservers" };

test("conectare simulată (succes): nameservere -> confirmare -> DNS -> SSL -> conectat; fiecare pas idempotent", async () => {
  let sim = createSimulatedProvider({});
  const run = () => evaluateConnection({ domain: DOMAIN, provider: sim.provider, probe: sim.probe });

  let r = await run();
  assert.equal(r.techStatus, "AWAITING_NAMESERVERS");
  assert.deepEqual(r.state.expectedNameservers, ["ns1.vercel-dns.com", "ns2.vercel-dns.com"]);
  r = await run(); // reapăsare: nimic dublat
  assert.equal(sim.state().projectDomains.length, 2, "domeniul + www, o singură dată");
  assert.deepEqual(sim.state().projectDomains.find((d) => d.name === "www.velora.ro").redirect, "velora.ro");

  sim.markNameserversSet();
  assert.equal((await run()).techStatus, "AWAITING_DNS");
  assert.equal((await run()).techStatus, "AWAITING_SSL");
  r = await run();
  assert.equal(r.techStatus, "CONNECTED");
  assert.deepEqual([r.patch.sslStatus, r.patch.httpsStatus, r.patch.wwwStatus, r.patch.siteStatus], ["issued", "ok", "redirecting", "ok"]);

  // starea se păstrează între cereri (persistată pe domeniu)
  sim = createSimulatedProvider(sim.state());
  assert.equal((await run()).techStatus, "CONNECTED");
});

test("conectare simulată: verificare eșuată, DNS incomplet, SSL indisponibil, eroare API cu reîncercare", async () => {
  const verify = createSimulatedProvider({ scenario: "verification_failed" });
  const v = await evaluateConnection({ domain: DOMAIN, provider: verify.provider, probe: verify.probe });
  assert.equal(v.techStatus, "NEEDS_VERIFICATION");
  assert.equal(v.state.verification[0].type, "TXT");
  assert.match(v.state.verification[0].domain, /^_vercel\./);

  const dns = createSimulatedProvider({ scenario: "dns_incomplete" });
  dns.markNameserversSet();
  for (let i = 0; i < 4; i += 1) assert.equal((await evaluateConnection({ domain: DOMAIN, provider: dns.provider, probe: dns.probe })).techStatus, "AWAITING_NAMESERVERS");
  const external = await evaluateConnection({ domain: { ...DOMAIN, dnsMode: "external_records" }, provider: dns.provider, probe: dns.probe });
  assert.equal(external.techStatus, "AWAITING_DNS");
  assert.deepEqual(external.state.recommendedRecords.map((x) => x.type), ["A", "CNAME"]);

  const ssl = createSimulatedProvider({ scenario: "ssl_unavailable" });
  ssl.markNameserversSet();
  let last;
  for (let i = 0; i < 5; i += 1) last = await evaluateConnection({ domain: DOMAIN, provider: ssl.provider, probe: ssl.probe });
  assert.equal(last.techStatus, "AWAITING_SSL");

  const api = createSimulatedProvider({ scenario: "api_error" });
  await assert.rejects(evaluateConnection({ domain: DOMAIN, provider: api.provider, probe: api.probe }), (e) => e.code === "provider_unavailable");
  const retried = createSimulatedProvider(api.state());
  assert.equal((await evaluateConnection({ domain: DOMAIN, provider: retried.provider, probe: retried.probe })).techStatus, "AWAITING_NAMESERVERS");
});

test("furnizorul DNS actual (external_records): A + CNAME din Vercel, fără nameservere; verificat efectiv, pas cu pas", async () => {
  const sim = createSimulatedProvider({ scenario: "existing_records" });
  const domain = { ...DOMAIN, dnsMode: "external_records" };
  const run = () => evaluateConnection({ domain, provider: sim.provider, probe: sim.probe });
  let r = await run();
  assert.equal(r.techStatus, "AWAITING_DNS", "înregistrările nu sunt încă adăugate");
  assert.deepEqual(r.state.recommendedRecords, [
    { type: "A", name: "@", host: "velora.ro", value: "76.76.21.21" },
    { type: "CNAME", name: "www", host: "www.velora.ro", value: "sim0000.vercel-dns-017.com." },
  ]);
  assert.deepEqual(r.state.observedNameservers, ["ns1.dns-furnizor.ro", "ns2.dns-furnizor.ro"], "nameserverele rămân la furnizorul actual");
  assert.equal((await run()).techStatus, "AWAITING_SSL");
  assert.equal((await run()).techStatus, "CONNECTED");

  // verificarea proprietății cerută: TXT-ul + A / CNAME apar împreună (Adminul le adaugă dintr-o dată)
  const v = createSimulatedProvider({ scenario: "verification_failed" });
  const nv = await evaluateConnection({ domain, provider: v.provider, probe: v.probe });
  assert.equal(nv.techStatus, "NEEDS_VERIFICATION");
  assert.deepEqual(nv.state.recommendedRecords.map((x) => x.type), ["A", "CNAME"]);
  assert.equal(nv.state.verification[0].type, "TXT");
});
