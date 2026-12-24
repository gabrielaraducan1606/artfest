// src/features/smartListing/SmartListingGpsrCompact.jsx
//
// Informațiile obligatorii GPSR într-o prezentare compactă: când toate răspunsurile sunt complete se vede
// un rezumat pe un rând, cu „Modifică”; altfel (sau la „Modifică”) formularul complet, NESCHIMBAT
// (ProductGpsrSection). Datele și regulile de validare / confirmare rămân exact aceleași.
import { useState } from "react";

import ProductGpsrSection from "../../pages/Vendor/ProfilMagazin/modals/ProductModal/components/ProductGpsrSection.jsx";
import { gpsrWarningsAnswer } from "../../utils/gpsrNotice.js";
import styles from "./SmartListing.module.css";

const filled = (value) => typeof value === "string" && value.trim().length > 0;

/** Rezumatul compact, sau null dacă mai e ceva de completat (atunci formularul rămâne deschis). */
export function gpsrCompactSummary(form, vendorGpsrState) {
  if (!form) return null;
  const warnings = gpsrWarningsAnswer(form.safetyWarnings);
  if (form.isOwnManufacturer !== true && form.isOwnManufacturer !== false) return null;
  if (warnings === null || (form.isForChildren !== true && form.isForChildren !== false)) return null;
  let producer;
  if (form.isOwnManufacturer === true) {
    if (!vendorGpsrState?.complete) return null;
    producer = filled(vendorGpsrState.saved?.name) ? `Eu (${vendorGpsrState.saved.name.trim()})` : "Eu";
  } else {
    if (!filled(form.manufacturerName) || !filled(form.manufacturerAddress) || !filled(form.manufacturerEmail)) return null;
    if (form.manufacturerInEU === false && !(filled(form.responsiblePersonName) && filled(form.responsiblePersonAddress) && filled(form.responsiblePersonEmail))) return null;
    if (form.manufacturerInEU !== true && form.manufacturerInEU !== false) return null;
    producer = form.manufacturerName.trim();
  }
  return {
    producer,
    warnings: warnings === "yes" ? "cu avertismente" : "fără avertismente",
    children: form.isForChildren ? "pentru copii" : "nu e pentru copii",
  };
}

// manufacturerProfile (doar Admin): datele centrale ale producătorului, citite fără rutele vânzătorului
export default function SmartListingGpsrCompact({ form, setForm, productId = null, vendorGpsrState, forceOpen = false, manufacturerProfile = null }) {
  const [open, setOpen] = useState(false);
  const summary = gpsrCompactSummary(form, vendorGpsrState);
  const editing = open || forceOpen || !summary || Boolean(vendorGpsrState?.draft);

  if (!editing) {
    return (
      <div className={styles.gpsrCompact} data-testid="gpsr-compact">
        <div className={styles.gpsrCompactText}>
          <strong>Siguranță (GPSR)</strong>
          <span>
            Producător: {summary.producer} · {summary.warnings} · {summary.children}
          </span>
        </div>
        <button type="button" className={styles.linkBtn} onClick={() => setOpen(true)}>
          Modifică
        </button>
      </div>
    );
  }

  return (
    <div className={styles.gpsrCompactOpen}>
      <ProductGpsrSection form={form} setForm={setForm} productId={productId} {...(manufacturerProfile ? { manufacturerProfile } : {})} />
      {summary && open ? (
        <button type="button" className={styles.linkBtn} onClick={() => setOpen(false)}>
          Restrânge
        </button>
      ) : null}
    </div>
  );
}
