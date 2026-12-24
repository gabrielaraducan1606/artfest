// Setări -> Marketplace și magazine: o fișă pentru FIECARE magazin (pur, testabil cu node --test).
// Combină trei răspunsuri existente, fără API nou:
//   - GET /api/vendors/me/sales-channels   -> participarea în marketplace (stores[].id / name / ...);
//   - GET /api/vendors/me/plan-services    -> planul, solicitările de domeniu, starea tehnică a domeniilor;
//   - GET /api/vendors/me/store-builder    -> magazinele și ciorna / versiunea publicată a site-ului.
// Regulile rămân pe server; aici doar se afișează și se aleg butoanele.

import { siteStatusLabel } from "../storeBuilder/storeBuilderLogic.js";
import { marketplaceRowState } from "../../pages/Vendor/Settings/salesChannels/salesChannelsView.js";

const OPEN_REQUEST = ["OPEN", "IN_PROGRESS"];

/** Starea domeniului unui magazin: domeniu tehnic (VendorDomain) sau doar solicitare. */
export function domainForStore(serviceId, planServices) {
  const id = String(serviceId);
  const domain = (planServices?.domains || []).find((d) => String(d.store?.id || "") === id) || null;
  const request = (planServices?.domainRequests || []).find((r) => String(r.store?.id || "") === id) || null;
  return { domain, request };
}

export function domainSummary({ domain, request }) {
  if (domain) {
    const connected = domain.connection?.status === "CONNECTED";
    return {
      hostname: domain.hostname,
      connection: domain.connection?.label || (connected ? "Conectat" : "În curs de conectare"),
      tone: domain.state === "live" ? "on" : domain.state === "suspended" ? "off" : connected ? "muted" : "muted",
      publicUrl: domain.state === "live" ? `https://${domain.wwwHostname || domain.hostname}` : null,
      suspended: domain.state === "suspended" ? domain.suspendedReason : null,
    };
  }
  if (request && OPEN_REQUEST.includes(request.status)) {
    const name = request.preferredDomain || null;
    return {
      hostname: name,
      connection: request.ownedByVendor ? "Domeniu propriu: în verificare la echipa Artfest" : name ? "Domeniu inclus: în configurare" : "Domeniu inclus: alege denumirea",
      tone: "muted",
      publicUrl: null,
      suspended: null,
    };
  }
  return { hostname: null, connection: "Fără domeniu", tone: "muted", publicUrl: null, suspended: null };
}

/** Starea publicării site-ului, cu domeniul: publicat + live = public. */
export function publicationSummary(site, domainInfo) {
  const label = siteStatusLabel(site);
  if (domainInfo.suspended) return { label: `${label} · suspendat (${domainInfo.suspended === "plan_store_limit" ? "limita planului" : "abonament"})`, tone: "off" };
  if (domainInfo.publicUrl) return { label: `${label} · public pe domeniu`, tone: "on" };
  if (site?.status === "PUBLISHED") return { label: `${label} · nepublic încă (domeniul nu e activ)`, tone: "muted" };
  return { label, tone: "muted" };
}

/**
 * Rândurile afișate. Ordinea: magazinele din Store Builder (toate magazinele de produse ale furnizorului),
 * completate cu cele din canalele de vânzare care lipsesc.
 */
export function storeRows({ channels, planServices, builder }) {
  const paid = Boolean(planServices?.plan?.isPaidPlan);
  const builderOn = Boolean(planServices?.storeBuilder?.enabled ?? builder);
  const byId = new Map();
  for (const s of builder?.stores || []) byId.set(String(s.serviceId), { id: String(s.serviceId), name: s.name, site: s.site || null, slug: s.slug || null });
  for (const s of channels?.stores || []) {
    const id = String(s.id);
    const row = byId.get(id) || { id, name: s.name, site: null, slug: null };
    byId.set(id, { ...row, channel: s });
  }
  return [...byId.values()].map((row) => {
    const dom = domainForStore(row.id, planServices);
    const domain = domainSummary(dom);
    const hasDomain = Boolean(dom.domain || (dom.request && OPEN_REQUEST.includes(dom.request.status) && dom.request.preferredDomain));
    return {
      ...row,
      marketplace: row.channel ? marketplaceRowState(row.channel) : { label: "—", tone: "muted" },
      ownStore: row.site ? (row.site.status === "PUBLISHED" ? "Site configurat și publicat" : "Site în lucru (ciornă)") : "Neconfigurat",
      domain,
      publication: publicationSummary(row.site, domain),
      domainId: dom.domain?.id || null,
      actions: {
        // Basic: fără operațiuni de domeniu (rezervate Pro / Business); se afișează beneficiile + upgrade
        domain: !paid ? null : hasDomain ? "manage" : "connect",
        customize: builderOn,
        preview: builderOn && Boolean(row.site),
        publicUrl: domain.publicUrl,
      },
    };
  });
}

