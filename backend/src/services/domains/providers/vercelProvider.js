// backend/src/services/domains/providers/vercelProvider.js
//
// Adaptorul REAL Vercel (REST API, documentația oficială verificată 2026-12-12). Folosit DOAR când
// config/domainsInfra.js întoarce mode "vercel" (comutator explicit + token + proiect, pe server).
// Toate cererile sunt limitate la proiectul COMUN al magazinelor (VERCEL_STORES_PROJECT_ID):
// adaptorul nu poate atinge proiectul artfest.ro și nici DNS-ul artfest.ro.
//
//   POST   /v10/projects/{project}/domains                { name, redirect?, redirectStatusCode? }
//   GET    /v9/projects/{project}/domains/{domain}
//   POST   /v9/projects/{project}/domains/{domain}/verify
//   GET    /v6/domains/{domain}/config?projectIdOrName=...
//   DELETE /v9/projects/{project}/domains/{domain}
// Limite (docs): creare/actualizare/ștergere domenii de proiect 100 / 60 s; verificare 100 / 60 s;
// config 500 / 60 s. 429 -> Retry-After. Tokenul nu apare niciodată în erori sau loguri.

import { VERCEL_API_BASE, VERCEL_NAMESERVERS } from "../../../config/domainsInfra.js";
import { ProviderError } from "./providerError.js";

const TIMEOUT_MS = 15_000;

function mapError(status, body, retryAfter) {
  const providerCode = body?.error?.code || null;
  const message = String(body?.error?.message || "").slice(0, 300);
  if (status === 401) return new ProviderError("unauthorized", "Token Vercel invalid.", { status, providerCode });
  if (status === 402) return new ProviderError("billing_required", "Plată Vercel necesară.", { status, providerCode });
  if (status === 403) return new ProviderError("forbidden", "Permisiune Vercel insuficientă.", { status, providerCode });
  if (status === 409) return new ProviderError("domain_in_use_elsewhere", message || "Domeniu deja folosit.", { status, providerCode });
  if (status === 429) return new ProviderError("rate_limited", "Limită de cereri Vercel.", { status, retryAfter, providerCode });
  if (status >= 500) return new ProviderError("provider_unavailable", "Vercel indisponibil.", { status, providerCode });
  return new ProviderError("invalid_request", message || "Cerere refuzată de Vercel.", { status, providerCode });
}

/**
 * @param {{ token: string, projectId: string, teamId?: string|null, fetchImpl?: typeof fetch }} opts
 */
export function createVercelProvider({ token, projectId, teamId = null, fetchImpl = globalThis.fetch }) {
  if (!token || !projectId) throw new Error("Vercel: token și proiect obligatorii");
  const project = encodeURIComponent(projectId);

  async function call(method, path, { body, query = {}, allow404 = false } = {}) {
    const url = new URL(path, VERCEL_API_BASE);
    if (teamId) url.searchParams.set("teamId", teamId);
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));

    let res;
    try {
      res = await fetchImpl(url, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new ProviderError("provider_unavailable", "Vercel nu a răspuns.");
    }
    if (allow404 && res.status === 404) return null;
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) throw mapError(res.status, json, Number(res.headers.get("retry-after")) || null);
    return json;
  }

  const view = (d) =>
    d && {
      name: d.name,
      redirect: d.redirect || null,
      verified: d.verified === true || d.verified === "true",
      verification: Array.isArray(d.verification)
        ? d.verification.map((v) => ({ type: v.type, domain: v.domain, value: v.value, reason: v.reason }))
        : [],
    };

  const getProjectDomain = async (name) =>
    view(await call("GET", `/v9/projects/${project}/domains/${encodeURIComponent(name)}`, { allow404: true }));

  return {
    name: "vercel",
    projectRef: projectId,
    nameservers: VERCEL_NAMESERVERS,

    /** Idempotent: dacă domeniul e deja pe ACEST proiect, 409 devine succes. */
    async addProjectDomain({ name, redirect = null }) {
      try {
        return view(
          await call("POST", `/v10/projects/${project}/domains`, {
            body: { name, ...(redirect ? { redirect, redirectStatusCode: 308 } : {}) },
          })
        );
      } catch (error) {
        if (error instanceof ProviderError && error.status === 409) {
          const existing = await getProjectDomain(name);
          if (existing) return existing;
        }
        throw error;
      }
    },

    getProjectDomain,

    async verifyProjectDomain(name) {
      try {
        const d = await call("POST", `/v9/projects/${project}/domains/${encodeURIComponent(name)}/verify`);
        return { verified: d?.verified === true || d?.verified === "true" };
      } catch (error) {
        if (error instanceof ProviderError && error.status === 400) return { verified: false, code: error.providerCode || "verification_failed" };
        throw error;
      }
    },

    async getDomainConfig(name) {
      const c = await call("GET", `/v6/domains/${encodeURIComponent(name)}/config`, { query: { projectIdOrName: projectId } });
      return {
        misconfigured: c?.misconfigured !== false,
        configuredBy: c?.configuredBy ?? null,
        recommendedIPv4: Array.isArray(c?.recommendedIPv4) ? c.recommendedIPv4 : [],
        recommendedCNAME: Array.isArray(c?.recommendedCNAME) ? c.recommendedCNAME : [],
        acceptedChallenges: Array.isArray(c?.acceptedChallenges) ? c.acceptedChallenges : [],
      };
    },

    /** Idempotent: un domeniu deja scos (404) e succes. */
    async removeProjectDomain(name) {
      await call("DELETE", `/v9/projects/${project}/domains/${encodeURIComponent(name)}`, { allow404: true });
      return { removed: true };
    },
  };
}
