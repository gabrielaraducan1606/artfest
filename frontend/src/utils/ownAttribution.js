// src/utils/ownAttribution.js
//
// Reținerea clienților proprii ai magazinelor (backend: services/ownAttribution.js).
//
//  - POST /api/attribution/touch doar cu consimțământul „Atribuire recomandări”: la un link ?ref=,
//    la sosirea din publicitatea Artfest, la acordarea consimțământului și după autentificare;
//  - la retragerea consimțământului: DELETE /api/attribution;
//  - fără consimțământ nu se apelează nimic: rămâne memoria navigării curente (referralMemory.js).
//
// Nu se salvează nimic în localStorage / sessionStorage; identificatorul e un cookie httpOnly al API-ului.

import { OWN_ATTRIBUTION_ENABLED } from "../config/features.js";
import { hasAttributionConsent } from "../lib/cookieConsent.js";
import { COOKIE_CONSENT_EVENT, REF_PARAM, captureArtfestAd, getReferralCheckoutFields } from "./referralMemory.js";

// identificatorii de click pe care rețelele îi pun doar pe reclame (fbclid apare și pe postări organice)
const AD_CLICK_PARAMS = ["gclid", "gbraid", "wbraid", "msclkid", "ttclid"];
const PAID_MEDIUMS = new Set(["cpc", "ppc", "paid", "paidsearch", "paid_search", "paid-search", "paidsocial", "paid_social", "paid-social", "display"]);

/** Sosire din publicitatea Artfest: reclamă plătită FĂRĂ ?ref= (cu ?ref= e reclama magazinului / influencerului). */
export function isArtfestAdLanding(search) {
  const params = new URLSearchParams(search || "");
  if (params.has(REF_PARAM)) return false;
  return (
    AD_CLICK_PARAMS.some((key) => params.get(key)) ||
    PAID_MEDIUMS.has(String(params.get("utm_medium") || "").trim().toLowerCase())
  );
}

export function createOwnAttributionSync({ request, getFields, hasConsent, enabled = true }) {
  let lastSent = "";
  let queue = Promise.resolve();

  // cererile merg pe rând: prima setează cookie-ul pe care îl folosește următoarea
  const enqueue = (task) => {
    queue = queue.then(task).catch(() => false);
    return queue;
  };

  function sync({ userId = null } = {}) {
    if (!enabled || !hasConsent()) return Promise.resolve(false);

    const { referralCodes = [], artfestAdAt } = getFields();
    if (!referralCodes.length && !artfestAdAt && !userId) return Promise.resolve(false);

    const body = { referralCodes, ...(artfestAdAt ? { artfestAdAt } : {}) };
    const signature = JSON.stringify([body, userId]);
    if (signature === lastSent) return Promise.resolve(false);
    lastSent = signature;

    return enqueue(async () => {
      try {
        await request("/api/attribution/touch", { method: "POST", body: JSON.stringify(body) });
        return true;
      } catch (error) {
        if (lastSent === signature) lastSent = ""; // reîncercat la următorul semnal
        throw error;
      }
    });
  }

  function forget() {
    if (!enabled) return Promise.resolve(false);
    lastSent = "";
    return enqueue(() => request("/api/attribution", { method: "DELETE" }).then(() => true));
  }

  // evenimentul `cookie:consent`
  function handleConsent(detail, context) {
    return detail?.attribution === true ? sync(context) : forget();
  }

  return { sync, forget, handleConsent };
}

/* ---------- instanța aplicației ---------- */

// un magazin nu poate „lipi” atribuirea încărcând Artfest ascuns, într-un iframe
const isFramed = () => {
  try {
    return window.top !== window.self;
  } catch {
    return true;
  }
};

const app = createOwnAttributionSync({
  enabled: OWN_ATTRIBUTION_ENABLED && typeof window !== "undefined" && !isFramed(),
  hasConsent: hasAttributionConsent,
  getFields: getReferralCheckoutFields,
  // import la cerere: utilitarele de atribuire rămân utilizabile fără clientul API
  request: async (path, options) => (await import("../lib/api.js")).api(path, options),
});

let landingChecked = false;

// doar prima pagină încărcată contează ca sosire; navigarea internă nu
export function captureAdLandingOnce(search) {
  if (landingChecked) return;
  landingChecked = true;
  if (OWN_ATTRIBUTION_ENABLED && isArtfestAdLanding(search)) captureArtfestAd();
}

export const syncOwnAttribution = app.sync;

export function listenOwnAttributionConsent(getContext) {
  const listener = (event) => void app.handleConsent(event?.detail, getContext());
  window.addEventListener(COOKIE_CONSENT_EVENT, listener);
  return () => window.removeEventListener(COOKIE_CONSENT_EVENT, listener);
}
