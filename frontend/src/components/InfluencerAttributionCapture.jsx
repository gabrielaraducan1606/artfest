// src/components/InfluencerAttributionCapture.jsx

/*
 * Captură globală a parametrilor de atribuire din URL, pe ORICE pagină -
 * component mic, montat o singură dată direct în <BrowserRouter>, care
 * reacționează la schimbarea rutei.
 *
 * Referral (influencer ȘI vendor): ?ref= (+ ?cref= - proprietarul unei
 * colecții de influencer). Tipul codului NU e cunoscut aici - codurile sunt
 * ținute DOAR în memoria aplicației (utils/referralMemory.js) și trimise la
 * checkout, unde serverul le validează și decide tipul
 * (services/referralAttribution.js).
 *
 * Colecție vendor: ?vcol=<slug> (refresh / tab nou pe produsul din colecție
 * sau pe /checkout) -> aceeași memorie de referral (vendorCollectionSlugs).
 *
 * Campanie vendor: ?camp=<slug> (refresh pe produsul din campanie / pe
 * /checkout) -> memoria de campanie (utils/campaignAttribution.js),
 * revalidată server-side (services/campaignAttribution.js).
 *
 * Clienții proprii ai magazinelor (OWN_ATTRIBUTION_ENABLED): cu consimțământ, vizita prin ?ref= se
 * reține și pe server (utils/ownAttribution.js). Oprit -> nimic din ce urmează nu se schimbă.
 *
 * În rest: fără request, fără localStorage / cookie, fără click tracking.
 * Consimțământ referral: politica unică ATTRIBUTION_REQUIRES_CONSENT
 * (config/features.js), aplicată în utils/referralMemory.js. Campaniile nu
 * depind de consimțământ.
 */

import { useEffect, useRef } from "react";
import { useLocation } from "react-router-dom";

import { captureReferralsFromUrl } from "../utils/influencerAttributionApp.js";
import { CAMPAIGN_PARAM, captureCampaignsFromSearch } from "../utils/campaignAttribution.js";
import { ARTFEST_AD_PARAM, VENDOR_COLLECTION_PARAM } from "../utils/referralMemory.js";
import { captureAdLandingOnce, listenOwnAttributionConsent, syncOwnAttribution } from "../utils/ownAttribution.js";
import { useAuth } from "../pages/Auth/Context/context.js";

export default function InfluencerAttributionCapture() {
  const location = useLocation();
  const { me } = useAuth();
  const userId = me?.id || null;
  const userIdRef = useRef(userId);
  userIdRef.current = userId;

  useEffect(() => {
    captureAdLandingOnce(location.search);

    const params = new URLSearchParams(location.search);

    if (params.has("ref") || params.has("cref") || params.has(VENDOR_COLLECTION_PARAM) || params.has(ARTFEST_AD_PARAM)) {
      captureReferralsFromUrl(location.search);
    }

    if (params.has(CAMPAIGN_PARAM)) {
      captureCampaignsFromSearch(location.search);
    }

    // userId: după autentificare, atribuirile vizitatorului trec pe cont
    void syncOwnAttribution({ userId });
  }, [location.search, userId]);

  useEffect(() => listenOwnAttributionConsent(() => ({ userId: userIdRef.current })), []);

  return null;
}
