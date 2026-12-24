// src/main.jsx

import React from "react";
import { createRoot } from "react-dom/client";

import App from "./App";
import AuthProvider from "./pages/Auth/Context/AuthProvider";
import AnalyticsIdentity from "./components/Analytics/AnalyticsIdentity.jsx";

import {
  setupAnalyticsConsentListener,
  trackPageView,
} from "../services/analytics.js";

import "./styles/variables.css";
import { storefrontHostFromLocation } from "./features/storefront/storefrontPaths.js";

/*
 * Magazinele independente (aplicația Storefront): DOAR în dezvoltare locală, pe domeniile de test
 * <domeniu>.localhost (domeniile simulate din Admin). Într-un build de producție doar cu
 * VITE_STOREFRONT_HOSTING_ENABLED=1, pe un host care nu e al Artfest (implicit OPRIT). Pe aceste adrese nu pornesc contul Artfest, analytics
 * sau pixelul de marketing.
 */
const STOREFRONT_HOST =
  typeof window !== "undefined"
    ? storefrontHostFromLocation(window.location, {
        dev: import.meta.env.DEV,
        // găzduirea publică a magazinelor: oprită până la aprobarea lansării (vezi docs/domenii-seo-magazine.md)
        hosting: import.meta.env.VITE_STOREFRONT_HOSTING_ENABLED === "1",
        // previzualizarea Vercel de test (niciodată producția: VITE_VERCEL_ENV e setat de Vercel la build)
        previewStoreHost: import.meta.env.VITE_VERCEL_ENV === "preview" ? import.meta.env.VITE_STOREFRONT_PREVIEW_STORE_HOST || null : null,
        platformHosts: String(import.meta.env.VITE_PLATFORM_HOSTS || "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean),
      })
    : null;

/* =========================================================
   SCROLL RESTORATION
========================================================= */

/*
 * Dezactivează restaurarea NATIVĂ a browserului (implicit "auto") -
 * ASTA era cauza saltului la refresh pe homepage (vezi
 * ScrollManager.jsx pentru explicația completă și mecanismul propriu,
 * bazat pe React Router). Trebuie setat CÂT MAI DEVREME, înainte ca
 * browserul să apuce să încerce restaurarea lui - o rulare într-un
 * efect React (după primul paint) ar fi prea târziu.
 */
if (typeof window !== "undefined" && "scrollRestoration" in window.history) {
  window.history.scrollRestoration = "manual";
}

/* =========================================================
   ANALYTICS + COOKIE CONSENT
========================================================= */

/*
 * Pornește listenerul pentru modificarea
 * preferințelor de cookies.
 *
 * Dacă marketing === false:
 * Meta Pixel NU este încărcat.
 *
 * Dacă utilizatorul apasă ulterior
 * "Accept toate", Pixelul va fi
 * inițializat automat.
 */
if (!STOREFRONT_HOST) setupAnalyticsConsentListener();

/*
 * PageView inițial.
 *
 * Dacă marketingul nu este acceptat,
 * funcția nu trimite nimic către Meta.
 */
if (!STOREFRONT_HOST) trackPageView();

/* =========================================================
   REACT
========================================================= */

const root = createRoot(
  document.getElementById("root")
);

const isProd =
  import.meta.env.PROD;

const tree = (
  <AuthProvider>
    {/* rol ne-personal + trafic intern (admin/vendor) pentru GA4 */}
    <AnalyticsIdentity />
    <App />
  </AuthProvider>
);

if (STOREFRONT_HOST) {
  import("./features/storefront/StorefrontPublicApp.jsx").then(({ default: StorefrontPublicApp }) => {
    root.render(<StorefrontPublicApp host={STOREFRONT_HOST} />);
  });
} else {
  root.render(
    isProd
      ? tree
      : tree
  );
}