// src/features/storefront/StorefrontPublicApp.jsx
//
// Aplicația publică a unui magazin independent, pe domeniul lui: DOAR versiunea publicată
// (GET /api/storefront/site?host=). Fără contul Artfest, fără analytics / cookie-uri de marketing, fără
// coș sau checkout în această etapă. Un domeniu necunoscut / neaprobat nu afișează niciun magazin;
// un magazin suspendat afișează doar mesajul de indisponibilitate.
// Pornită din main.jsx (storefrontHostFromLocation): domeniile de test locale și, doar cu
// VITE_STOREFRONT_HOSTING_ENABLED=1 într-un build de producție, domeniile proprii ale magazinelor.

import { useEffect, useMemo, useState } from "react";
import { BrowserRouter, Route, Routes, useLocation } from "react-router-dom";
import StorefrontApp from "./StorefrontApp.jsx";
import { publicSource } from "./storefrontSource.js";
import useBareBody from "./useBareBody.js";
import { applyStorefrontHead } from "./storefrontHead.js";

/** Metadatele SEO ale paginii curente, de la server, la fiecare navigare (ultima cerere câștigă). */
function StorefrontSeo({ source }) {
  const location = useLocation();
  useEffect(() => {
    let alive = true;
    const path = `${location.pathname}${location.search}`;
    source
      .seo(path)
      .then((res) => alive && applyStorefrontHead(res?.seo))
      .catch(() => {}); // fără metadate: pagina rămâne funcțională
    return () => {
      alive = false;
    };
  }, [source, location.pathname, location.search]);
  return null;
}

const STATE_STYLE = {
  minHeight: "100vh",
  display: "grid",
  placeContent: "center",
  padding: 24,
  textAlign: "center",
  font: '16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif',
  color: "#26221f",
};

function Unavailable({ suspended }) {
  useEffect(() => {
    applyStorefrontHead({ title: suspended ? "Magazin temporar indisponibil" : "Magazin indisponibil", robots: "noindex, nofollow" });
  }, [suspended]);
  return (
    <main style={STATE_STYLE} data-testid={suspended ? "storefront-suspended" : "storefront-unknown"}>
      <h1 style={{ margin: "0 0 8px", fontSize: 26 }}>
        {suspended ? "Magazinul este temporar indisponibil" : "Acest magazin nu este disponibil"}
      </h1>
      <p style={{ margin: 0 }}>{suspended ? "Te rugăm să revii mai târziu." : "Verifică adresa introdusă."}</p>
    </main>
  );
}

/** https://<domeniu><cale> doar pentru un host valid, diferit de cel curent. */
function redirectTarget(host, location) {
  const h = String(host || "").toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/.test(h) || !h.includes(".") || h === String(location?.hostname || "").toLowerCase()) return null;
  return `https://${h}${location.pathname || "/"}${location.search || ""}`;
}

export default function StorefrontPublicApp({ host }) {
  const source = useMemo(() => publicSource(host), [host]);
  const [state, setState] = useState({ status: "loading" });

  useBareBody();

  useEffect(() => {
    let alive = true;
    source
      .site()
      .then((site) => {
        if (!alive) return;
        // adresa Artfest a unui magazin cu domeniu propriu live: aceeași pagină, pe domeniu
        const target = redirectTarget(site?.redirectTo, window.location);
        if (target) return window.location.replace(target);
        setState({ status: "ready", site });
      })
      .catch((error) => alive && setState({ status: "error", error }));
    return () => {
      alive = false;
    };
  }, [source]);

  if (state.status === "loading") return null;
  if (state.status === "error") {
    if (state.error?.status === 410) return <Unavailable suspended />;
    if (state.error?.status === 404) return <Unavailable />;
    return (
      <main style={STATE_STYLE} role="alert">
        <p>Magazinul nu a putut fi încărcat. Încearcă din nou.</p>
      </main>
    );
  }

  return (
    <BrowserRouter>
      <Routes>
        <Route path="/*" element={<StorefrontApp source={source} site={state.site} />} />
      </Routes>
      <StorefrontSeo source={source} />
    </BrowserRouter>
  );
}
