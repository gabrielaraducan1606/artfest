// src/pages/Vendor/ProfilMagazin/components/StoreOwnerViewBar.jsx
//
// Proprietarul, pe pagina magazinului - feluri distincte de a vedea magazinul (ownerStoreLinks):
//   - „Vezi profilul pe Artfest”: profilul public din MARKETPLACE (identitatea Artfest), ca un client, fără
//     instrumente (?vedere=client, tab nou); doar dacă magazinul apare în marketplace;
//   - „Previzualizează site-ul propriu”: CIORNA magazinului independent, pe tot ecranul, fără domeniu (privată);
//   - „Accesează site-ul public”: magazinul independent PUBLICAT, pe domeniul lui; doar după ce domeniul e
//     conectat + aprobat și magazinul e publicat (aceeași regulă ca pentru vizitatori, verificată de server);
//   - „Personalizează magazinul”: Store Builder cu magazinul deja ales (drepturile planului se aplică acolo).
// ClientViewBanner: banda din modul „client”, cu ieșirea înapoi la administrare.

import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ExternalLink, Eye, Globe, MonitorSmartphone, Palette, X } from "lucide-react";
import { api } from "../../../../lib/api.js";
import { STORE_BUILDER_ENABLED } from "../../../../config/features.js";
import { ownerStoreLinks } from "../../../../config/vendorNavigation.js";
import styles from "./css/StoreOwnerViewBar.module.css";

/** Domeniul prin care magazinul e public acum (null = încă nepublic sau eroare: butonul nu apare). */
function usePublicSite(serviceId) {
  const [publicSite, setPublicSite] = useState(null);
  useEffect(() => {
    if (!STORE_BUILDER_ENABLED || !serviceId) return undefined;
    let alive = true;
    api(`/api/vendors/me/store-builder/${encodeURIComponent(serviceId)}/public-site`)
      .then((r) => alive && setPublicSite(r?.publicSite || null))
      .catch(() => alive && setPublicSite(null));
    return () => {
      alive = false;
    };
  }, [serviceId]);
  return publicSite;
}

export default function StoreOwnerViewBar({ pathname, serviceId, marketplaceStatus }) {
  const publicSite = usePublicSite(serviceId);
  const links = ownerStoreLinks({
    pathname,
    serviceId,
    marketplaceStatus,
    publicSite,
    dev: Boolean(import.meta.env?.DEV),
    port: typeof window !== "undefined" ? window.location.port : "",
  });

  return (
    <div className={styles.bar} role="group" aria-label="Magazinul tău">
      <p className={styles.note}>
        {links.inMarketplace
          ? "Instrumentele de administrare de pe această pagină sunt vizibile doar pentru tine."
          : "Magazinul nu apare în marketplace Artfest: clienții îl văd pe site-ul tău propriu. Previzualizarea e privată."}
      </p>
      <div className={styles.actions}>
        {links.marketplaceProfile ? (
          <Link className={styles.secondary} to={links.marketplaceProfile} target="_blank" rel="noopener">
            <Eye size={16} aria-hidden="true" />
            Vezi profilul pe Artfest
            <span className={styles.srOnly}> (profilul din marketplace, ca un client, tab nou)</span>
          </Link>
        ) : null}
        {links.sitePreview ? (
          <Link className={styles.secondary} to={links.sitePreview} target="_blank" rel="noopener">
            <MonitorSmartphone size={16} aria-hidden="true" />
            Previzualizează site-ul propriu
            <span className={styles.srOnly}> (previzualizare privată, tab nou)</span>
          </Link>
        ) : null}
        {links.publicSite ? (
          <a className={styles.secondary} href={links.publicSite} target="_blank" rel="noopener noreferrer">
            <Globe size={16} aria-hidden="true" />
            Accesează site-ul public
            <ExternalLink size={14} aria-hidden="true" />
            <span className={styles.srOnly}> ({publicSite?.hostname}, tab nou)</span>
          </a>
        ) : null}
        {links.storeBuilder ? (
          <Link className={styles.primary} to={links.storeBuilder}>
            <Palette size={16} aria-hidden="true" />
            Personalizează magazinul
          </Link>
        ) : null}
      </div>
    </div>
  );
}

export function ClientViewBanner({ pathname }) {
  return (
    <div className={styles.banner} role="status">
      <span>
        <strong>Vezi profilul tău pe Artfest ca un client.</strong> Instrumentele de administrare sunt ascunse; este
        pagina publică din marketplace, nu site-ul tău propriu.
      </span>
      <Link className={styles.secondary} to={pathname}>
        <X size={16} aria-hidden="true" />
        Înapoi la administrare
      </Link>
    </div>
  );
}
