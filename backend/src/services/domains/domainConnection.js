// backend/src/services/domains/domainConnection.js
//
// Orchestrarea tehnică a conectării unui domeniu la proiectul COMUN al magazinelor independente.
// Fără DB: primește domeniul + adaptorul (Vercel real sau simulat) + verificările DNS/HTTPS și întoarce
// noua stare tehnică. Fiecare pas e IDEMPOTENT (adăugarea unui domeniu existent pe proiect = succes),
// deci reapăsarea „Conectează” / „Verifică din nou” nu creează nimic dublat.
//
// Ordinea verificărilor (prima neîndeplinită decide statusul):
//   1. domeniul principal + aliasul www (redirect 308 -> principal) pe proiect
//   2. proprietatea (Vercel: TXT _vercel dacă domeniul e folosit în alt cont)    -> NEEDS_VERIFICATION
//   3. nameserverele de la RoTLD indică Vercel (doar mod vercel_nameservers)     -> AWAITING_NAMESERVERS
//      (mod external_records: furnizorul DNS actual rămâne; se verifică doar A / CNAME, pasul 4)
//   4. configurația DNS văzută de Vercel (misconfigured = false)                 -> AWAITING_DNS
//   5. HTTPS cu certificat valid pe domeniul principal                           -> AWAITING_SSL
//   6. www redirecționează spre domeniul principal + magazinul răspunde          -> CONNECTED
// Confirmarea manuală a Adminului („Am configurat nameserverele”) NU trece niciun pas: doar verificarea.

import { nameserversMatch } from "./providers/dnsProbe.js";

export async function evaluateConnection({ domain, provider, probe }) {
  const host = domain.hostname;
  const www = `www.${host}`;
  const state = {
    projectRef: provider.projectRef,
    expectedNameservers: [...provider.nameservers],
    checkedAt: new Date().toISOString(),
  };

  // 1. pe proiect (idempotent)
  const apex = (await provider.getProjectDomain(host)) || (await provider.addProjectDomain({ name: host }));
  if (domain.wwwEnabled) {
    const existingWww = await provider.getProjectDomain(www);
    if (!existingWww) await provider.addProjectDomain({ name: www, redirect: host });
  }

  // 2. proprietatea
  state.verified = apex.verified;
  state.verification = apex.verification || [];
  if (!apex.verified) {
    const result = await provider.verifyProjectDomain(host);
    state.verified = result.verified;
    if (!result.verified) {
      state.verificationCode = result.code || "verification_failed";
      // cu furnizorul DNS actual, Adminul adaugă dintr-o dată TXT-ul de verificare + A / CNAME
      if (domain.dnsMode === "external_records") {
        state.recommendedRecords = recommendedRecords(host, await provider.getDomainConfig(host), domain.wwwEnabled);
      }
      return { techStatus: "NEEDS_VERIFICATION", state, patch: pending() };
    }
    state.verification = [];
  }

  // 3. nameserverele (doar în modul în care Vercel găzduiește DNS-ul)
  const observed = await probe.lookupNameservers(host, { dnsMode: domain.dnsMode });
  state.observedNameservers = observed;
  if (domain.dnsMode === "vercel_nameservers" && !nameserversMatch(observed, provider.nameservers)) {
    return { techStatus: "AWAITING_NAMESERVERS", state, patch: pending() };
  }

  // 4. configurația DNS
  const config = await provider.getDomainConfig(host);
  state.recommendedRecords = recommendedRecords(host, config, domain.wwwEnabled);
  state.configuredBy = config.configuredBy;
  if (config.misconfigured) return { techStatus: "AWAITING_DNS", state, patch: pending() };

  // 5. HTTPS pe domeniul principal
  const https = await probe.checkHttps(`https://${host}/`);
  if (!https.certValid) return { techStatus: "AWAITING_SSL", state, patch: { ...pending(), sslStatus: "pending" } };

  // 6. www + răspunsul magazinului
  let wwwStatus = "disabled";
  if (domain.wwwEnabled) {
    const w = await probe.checkHttps(`https://${www}/`);
    const target = w.location ? safeHost(w.location) : null;
    wwwStatus = w.certValid && [301, 308].includes(w.status) && target === host ? "redirecting" : "pending";
  }
  const siteStatus = https.ok ? "ok" : "error";
  const connected = wwwStatus !== "pending" && siteStatus === "ok";
  return {
    techStatus: connected ? "CONNECTED" : "AWAITING_SSL",
    state,
    patch: { sslStatus: "issued", httpsStatus: https.ok ? "ok" : "error", wwwStatus, siteStatus },
  };
}

const pending = () => ({ sslStatus: "pending", httpsStatus: "pending", wwwStatus: "pending", siteStatus: "pending" });

function safeHost(location) {
  try {
    return new URL(location).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** Înregistrările de configurat dacă DNS-ul NU e la Vercel (mod external_records). Valorile vin din API. */
export function recommendedRecords(host, config, wwwEnabled) {
  const ipv4 = config.recommendedIPv4?.find((r) => r.rank === 1)?.value?.[0] || config.recommendedIPv4?.[0]?.value?.[0] || null;
  const cname = config.recommendedCNAME?.find((r) => r.rank === 1)?.value || config.recommendedCNAME?.[0]?.value || null;
  const records = [];
  if (ipv4) records.push({ type: "A", name: "@", host, value: ipv4 });
  if (wwwEnabled && cname) records.push({ type: "CNAME", name: "www", host: `www.${host}`, value: cname });
  return records;
}
