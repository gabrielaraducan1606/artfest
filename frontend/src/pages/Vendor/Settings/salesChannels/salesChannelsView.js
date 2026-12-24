// Textele și starea afișată în „Canale de vânzare” (pur, testabil cu node --test).
// Datele vin din GET /api/vendors/me/sales-channels; regulile sunt pe server (marketplaceParticipation.js).

import { OWN_STORE_UPGRADE_LABEL } from "../../../../features/commissionPolicy/commissionPolicyView.js";

export const SALES_CHANNELS_API = "/api/vendors/me/sales-channels";

/** 500 -> "5%", 0 -> "0%", null -> null */
export function percent(bps) {
  if (bps === null || bps === undefined || !Number.isFinite(Number(bps))) return null;
  const value = Number(bps) / 100;
  return `${Number.isInteger(value) ? value : value.toFixed(2).replace(/\.?0+$/, "")}%`;
}

/** Starea unui magazin în marketplace, ca text scurt + ton. */
export function marketplaceRowState(store) {
  if (store.marketplaceStatus === "PENDING_REVIEW") {
    return { label: "În evaluare la echipa Artfest", tone: "muted" };
  }
  if (!store.eligible) return { label: "Nu este disponibil în marketplace", tone: "muted" };
  if (store.optedOut) return { label: "Nu participă în marketplace (alegerea ta)", tone: "off" };
  if (!store.inMarketplace) return { label: "Participă, dar magazinul nu este activ", tone: "muted" };
  return { label: "Vizibil în marketplace", tone: "on" };
}

/** Acțiunea disponibilă pe rând (sau motivul pentru care lipsește). */
export function marketplaceRowAction(store) {
  if (store.canOptOut) return { kind: "opt_out", label: "Nu mai vinde în marketplace" };
  if (store.canOptIn) return { kind: "opt_in", label: "Vinde din nou în marketplace" };
  if (store.reason === "plan_required") {
    return { kind: "none", note: "Alegerea canalelor de vânzare este disponibilă cu Pro sau Business." };
  }
  if (store.reason === "pending_review" || store.reason === "not_eligible") {
    return { kind: "none", note: "Participarea în marketplace o stabilește echipa Artfest." };
  }
  return { kind: "none", note: null };
}

export const SUPPORT_URL = "/vendor/support";

const DEPENDENCY_TYPES = {
  homepage_feature: "Promovare pe pagina principală",
  vendor_campaign: "Campanie",
  artfest_promotion: "Promoție Artfest",
  creator_collaboration: "Colaborare Artfest Creators",
  influencer_collection: "Colecție a unui influencer",
  ad: "Reclamă Artfest",
};

const shortDate = (value) => {
  const d = value ? new Date(value) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toLocaleDateString("ro-RO", { timeZone: "Europe/Bucharest" }) : null;
};

/** O linie pe element: „Campanie: Reduceri de iarnă (până la 31.12.2026)”. */
export function dependencyLines(dependencies = []) {
  return dependencies.map((d) => {
    const type = DEPENDENCY_TYPES[d.type] || "Promovare";
    const until = shortDate(d.endsAt);
    return `${type}: ${d.label || "fără nume"}${until ? ` (până la ${until})` : ""}`;
  });
}

/**
 * Rândul „Magazin pe domeniul propriu”. Pe Basic (available=false) nu se afișează procentul (protecția
 * tehnică din backend), ci că funcția e disponibilă cu Pro sau Business.
 */
export function ownStoreChannelLabel(ownPercent, available) {
  if (!available) return { title: "Magazin pe domeniul propriu", detail: OWN_STORE_UPGRADE_LABEL };
  return {
    title: `Magazin pe domeniul propriu · comision ${ownPercent}`,
    detail: "Disponibil cu un domeniu conectat și magazinul publicat",
  };
}

/** Textul confirmării la renunțarea la marketplace. */
export function optOutConfirmation(store, commission) {
  const own = percent(commission?.ownStoreBps);
  return {
    title: `Retragi „${store.name}” din Artfest Marketplace?`,
    points: [
      "Magazinul și produsele lui nu vor mai apărea în marketplace: căutare, categorii, recomandări, pagina principală, colecții și feed-uri.",
      own
        ? `Continui să vinzi pe domeniul tău, cu comision ${own} pe comenzile de acolo.`
        : "Continui să vinzi pe domeniul tău.",
      "Comenzile deja plasate, facturile și încasările nu se schimbă.",
      "Produsele, categoriile, designul și Store Builder rămân la fel; poți reveni oricând cât magazinul este eligibil.",
    ],
    confirmLabel: "Da, retrage din marketplace",
  };
}

/* ---------- revenirea pe Basic ---------- */

export const BASIC_RETURN_CHOICES = {
  CONTINUE: "continue_marketplace",
  KEEP: "keep_unpublished",
};

/** Magazinele retrase din marketplace care pot reveni (eligibile): doar pentru ele se cere alegerea. */
export function storesAwaitingBasicChoice(channels) {
  if (!channels?.supported) return [];
  return (channels.stores || []).filter((s) => s.optedOut && s.canOptIn);
}
