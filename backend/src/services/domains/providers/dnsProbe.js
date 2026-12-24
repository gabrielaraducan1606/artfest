// backend/src/services/domains/providers/dnsProbe.js
//
// Verificări REALE, doar citire (folosite numai în modul "vercel"): delegarea nameserverelor,
// serviciile DNS existente (NS, MX, TXT, A/AAAA, www) și răspunsul HTTPS.
// Nu modifică nimic. Redirecturile nu se urmează (se verifică doar ținta www -> domeniul principal).

import { promises as dns } from "node:dns";
import { ProviderError } from "./providerError.js";

const TIMEOUT_MS = 10_000;
const nsName = (value) => String(value || "").toLowerCase().replace(/\.$/, "");

// răspunsuri DNS valide care înseamnă „nu există înregistrarea” (nu eroare)
const NO_DATA = ["ENODATA", "ENOTFOUND", "NXDOMAIN"];

export function createDnsProbe({ resolver = dns, fetchImpl = globalThis.fetch } = {}) {
  const tolerate = async (fn, empty) => {
    try {
      return await fn();
    } catch (error) {
      if (["ENODATA", "ENOTFOUND", "ENOTIMP", "NXDOMAIN"].includes(error?.code)) return empty;
      throw new ProviderError("dns_lookup_failed", "Interogarea DNS a eșuat.");
    }
  };

  return {
    async lookupNameservers(hostname) {
      return (await tolerate(() => resolver.resolveNs(hostname), [])).map(nsName);
    },
    /**
     * Imaginea DNS a domeniului, înainte de alegerea metodei de configurare. Nu aruncă: fiecare interogare
     * eșuată (timeout, SERVFAIL, refuz) apare în failures => situația e „neclară”, nu „liberă”.
     * „Nu există” (NXDOMAIN / fără date) e un răspuns valid: lipsa înregistrării.
     */
    async inspectDomain(hostname) {
      const failures = [];
      const look = async (label, fn) => {
        try {
          return await fn();
        } catch (error) {
          if (!NO_DATA.includes(error?.code)) failures.push(label);
          return [];
        }
      };
      const www = `www.${hostname}`;
      const [nameservers, mx, txt, a, aaaa, wwwCname, wwwA] = await Promise.all([
        look("NS", () => resolver.resolveNs(hostname)),
        look("MX", () => resolver.resolveMx(hostname)),
        look("TXT", () => resolver.resolveTxt(hostname)),
        look("A", () => resolver.resolve4(hostname)),
        look("AAAA", () => resolver.resolve6(hostname)),
        look("CNAME www", () => resolver.resolveCname(www)),
        look("A www", () => resolver.resolve4(www)),
      ]);
      return {
        nameservers: nameservers.map(nsName),
        mx: mx.map((m) => ({ exchange: nsName(m.exchange), priority: m.priority })),
        txt: txt.map((parts) => (Array.isArray(parts) ? parts.join("") : String(parts))),
        a,
        aaaa,
        wwwCname: wwwCname.map(nsName),
        wwwA,
        failures,
      };
    },
    async checkHttps(url) {
      try {
        const res = await fetchImpl(url, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
        return { ok: res.status < 400, certValid: true, status: res.status, location: res.headers.get("location") };
      } catch (error) {
        // eroare TLS / conexiune: certificatul nu e încă valid sau domeniul nu răspunde
        return { ok: false, certValid: false, status: null, location: null, error: String(error?.cause?.code || error?.name || "fetch_failed") };
      }
    },
  };
}

export const nameserversMatch = (observed, expected) => {
  const set = new Set(observed.map(nsName));
  return expected.length > 0 && expected.every((ns) => set.has(nsName(ns)));
};
