// backend/src/services/domains/providers/simulatedProvider.js
//
// Adaptor SIMULAT pentru Vercel + verificările DNS / HTTPS. Zero rețea. Starea simulării se păstrează pe
// domeniu (providerState.sim) ca Adminul să poată parcurge etapele reale ale conectării:
//
//   success (implicit)   domeniu nou: conectare -> așteaptă nameserverele -> („Am configurat”) propagare DNS
//                        -> certificat SSL -> conectat (câte o etapă la fiecare „Verifică din nou”)
//   existing_records     domeniul are MX / TXT (email): se păstrează furnizorul DNS actual (A + CNAME)
//   existing_site        domeniul are deja un site (A pe @, CNAME pe www): furnizorul DNS actual se păstrează
//   dns_error            interogarea DNS eșuează: situație neclară => furnizorul DNS actual se păstrează
//   verification_failed  Vercel cere TXT _vercel; verificarea eșuează mereu
//   dns_incomplete       nameserverele nu indică niciodată Vercel / înregistrările nu sunt adăugate niciodată
//   ssl_unavailable      DNS corect, certificatul nu se emite
//   api_error            prima cerere eșuează (Vercel indisponibil), reîncercarea reușește
//
// Cu furnizorul DNS actual (external_records): prima verificare = înregistrările lipsesc, a doua = DNS corect,
// a treia = certificat emis (adică „Verifică din nou” de două ori după conectare).
//
// Interfața e aceeași cu vercelProvider.js + dnsProbe.js (vezi domainConnection.js).

import { VERCEL_NAMESERVERS } from "../../../config/domainsInfra.js";
import { ProviderError } from "./providerError.js";

export const SIM_SCENARIOS = Object.freeze(["success", "existing_records", "existing_site", "dns_error", "verification_failed", "dns_incomplete", "ssl_unavailable", "api_error"]);

const ORIGINAL_NS = ["ns1.dns-furnizor.ro", "ns2.dns-furnizor.ro"];

export function createSimulatedProvider(simState = {}) {
  const sim = {
    scenario: SIM_SCENARIOS.includes(simState.scenario) ? simState.scenario : "success",
    projectDomains: Array.isArray(simState.projectDomains) ? [...simState.projectDomains] : [],
    failuresLeft: Number.isInteger(simState.failuresLeft) ? simState.failuresLeft : simState.scenario === "api_error" ? 1 : 0,
    checksAfterNs: Number.isInteger(simState.checksAfterNs) ? simState.checksAfterNs : 0,
    nameserversSet: simState.nameserversSet === true,
    externalChecks: Number.isInteger(simState.externalChecks) ? simState.externalChecks : 0,
    dnsMode: "vercel_nameservers",
    calls: 0,
  };
  const dnsReady = (minChecks) =>
    sim.scenario !== "dns_incomplete" &&
    (sim.dnsMode === "external_records" ? sim.externalChecks >= minChecks : sim.nameserversSet && sim.checksAfterNs >= minChecks);

  const maybeFail = () => {
    sim.calls += 1;
    if (sim.failuresLeft > 0) {
      sim.failuresLeft -= 1;
      throw new ProviderError("provider_unavailable", "Vercel indisponibil (simulat).", { status: 503 });
    }
  };
  const verification = (name) =>
    sim.scenario === "verification_failed"
      ? [{ type: "TXT", domain: `_vercel.${name.replace(/^www\./, "")}`, value: `vc-domain-verify=${name},sim0000000000`, reason: "pending_domain_verification" }]
      : [];
  const projectDomain = (entry) => ({
    name: entry.name,
    redirect: entry.redirect || null,
    verified: sim.scenario !== "verification_failed",
    verification: verification(entry.name),
  });

  const provider = {
    name: "simulated",
    projectRef: "sim-artfest-stores",
    nameservers: VERCEL_NAMESERVERS,

    async addProjectDomain({ name, redirect = null }) {
      maybeFail();
      let entry = sim.projectDomains.find((d) => d.name === name);
      if (!entry) {
        entry = { name, redirect };
        sim.projectDomains.push(entry);
      }
      return projectDomain(entry);
    },
    async getProjectDomain(name) {
      maybeFail();
      const entry = sim.projectDomains.find((d) => d.name === name);
      return entry ? projectDomain(entry) : null;
    },
    async verifyProjectDomain(name) {
      maybeFail();
      if (sim.scenario === "verification_failed") return { verified: false, code: "missing_txt_record" };
      return { verified: Boolean(sim.projectDomains.find((d) => d.name === name)) };
    },
    async getDomainConfig() {
      maybeFail();
      const ready = dnsReady(2);
      return {
        misconfigured: !ready,
        configuredBy: ready ? "A" : null,
        recommendedIPv4: [{ rank: 1, value: ["76.76.21.21"] }],
        recommendedCNAME: [{ rank: 1, value: "sim0000.vercel-dns-017.com." }],
        acceptedChallenges: ["http-01"],
      };
    },
    async removeProjectDomain(name) {
      maybeFail();
      sim.projectDomains = sim.projectDomains.filter((d) => d.name !== name);
      return { removed: true };
    },
  };

  const probe = {
    async lookupNameservers(_host, { dnsMode } = {}) {
      sim.dnsMode = dnsMode === "external_records" ? "external_records" : "vercel_nameservers";
      if (sim.dnsMode === "external_records") {
        sim.externalChecks += 1;
        return [...ORIGINAL_NS];
      }
      if (sim.scenario === "dns_incomplete" || !sim.nameserversSet) return [...ORIGINAL_NS];
      sim.checksAfterNs += 1;
      return [...VERCEL_NAMESERVERS];
    },
    async inspectDomain() {
      const empty = { nameservers: [...ORIGINAL_NS], mx: [], txt: [], a: [], aaaa: [], wwwCname: [], wwwA: [], failures: [] };
      if (sim.scenario === "dns_error") return { ...empty, nameservers: [], failures: ["NS", "MX"] };
      if (sim.nameserversSet && sim.scenario !== "dns_incomplete") return { ...empty, nameservers: [...VERCEL_NAMESERVERS] };
      if (sim.scenario === "existing_records") {
        return { ...empty, mx: [{ exchange: "mx.furnizor-email.ro", priority: 10 }], txt: ["v=spf1 include:furnizor-email.ro ~all"] };
      }
      if (sim.scenario === "existing_site") return { ...empty, a: ["192.0.2.10"], wwwCname: ["site-vechi.example.net"] };
      return empty;
    },
    async checkHttps(url) {
      if (!dnsReady(3) || sim.scenario === "ssl_unavailable") return { ok: false, certValid: false, status: null, error: "certificate_pending" };
      const { hostname } = new URL(url);
      return hostname.startsWith("www.")
        ? { ok: true, certValid: true, status: 308, location: `https://${hostname.slice(4)}/` }
        : { ok: true, certValid: true, status: 200, location: null };
    },
  };

  /** Starea de salvat pe domeniu după operațiune. */
  const state = () => ({
    scenario: sim.scenario,
    projectDomains: sim.projectDomains,
    failuresLeft: sim.failuresLeft,
    checksAfterNs: sim.checksAfterNs,
    nameserversSet: sim.nameserversSet,
    externalChecks: sim.externalChecks,
  });
  /** „Am configurat nameserverele” (în simulare: de acum delegarea „se propagă”). */
  const markNameserversSet = () => {
    sim.nameserversSet = true;
  };

  return { provider, probe, state, markNameserversSet };
}
