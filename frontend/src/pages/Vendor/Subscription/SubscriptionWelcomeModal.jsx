// src/pages/Vendor/Subscription/SubscriptionWelcomeModal.jsx
//
// Bun venit după activarea unui abonament Pro / Business NOU, confirmată de server (întoarcerea din Stripe
// Checkout + /billing/subscription/refresh cu planul plătit activ). O singură dată pentru activarea
// respectivă (takeWelcome în subscriptionView.js). „Personalizează magazinul” = Store Builder existent, cu
// magazinul ales (la mai multe magazine, ex. Business, se alege aici). Domeniul NU e prezentat ca fiind conectat.
// Editorul rămâne oricând accesibil din dashboard, meniu și profilul magazinului.

import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Globe, LayoutGrid, Palette, X } from "lucide-react";
import { api } from "../../../lib/api";
import { STORE_BUILDER_ENABLED } from "../../../config/features.js";
import { storeBuilderUrl } from "../../../config/vendorNavigation.js";
import styles from "./SubscriptionWelcomeModal.module.css";

const DOMAIN_TEXT =
  "Echipa Artfest te va contacta de luni până vineri, între orele 8:00 și 16:00, pentru configurarea domeniului.";

function useProductStores(enabled) {
  const [stores, setStores] = useState(null);
  useEffect(() => {
    if (!enabled) return undefined;
    let alive = true;
    api("/api/vendors/me/services?includeProfile=1")
      .then((data) => {
        if (!alive) return;
        const items = (data?.items || []).filter((s) => (s?.type?.code || s?.typeCode) === "products");
        setStores(items.map((s) => ({ id: s.id, name: s.profile?.displayName || s.title || "Magazin fără nume" })));
      })
      .catch(() => alive && setStores([]));
    return () => {
      alive = false;
    };
  }, [enabled]);
  return stores;
}

export default function SubscriptionWelcomeModal({ planName, onClose }) {
  const navigate = useNavigate();
  const stores = useProductStores(STORE_BUILDER_ENABLED);
  const [storeId, setStoreId] = useState("");
  const panelRef = useRef(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (stores?.length && !storeId) setStoreId(stores[0].id);
  }, [stores, storeId]);

  useEffect(() => {
    const previous = document.activeElement;
    const { overflow } = document.body.style;
    document.body.style.overflow = "hidden";
    panelRef.current?.focus();
    const onKey = (e) => e.key === "Escape" && closeRef.current?.();
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = overflow;
      previous?.focus?.();
    };
  }, []);

  const customize = () => {
    onClose();
    navigate(storeBuilderUrl(storeId));
  };

  return (
    <div className={styles.backdrop} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={panelRef} className={styles.modal} role="dialog" aria-modal="true" aria-labelledby="welcome-title" tabIndex={-1}>
        <button type="button" className={styles.close} onClick={onClose} aria-label="Închide">
          <X size={18} aria-hidden="true" />
        </button>
        <h2 id="welcome-title" className={styles.title}>Felicitări! Abonamentul tău {planName} este activ.</h2>
        <p className={styles.lead}>
          Magazinul tău online începe să prindă contur. Personalizează-l și pregătește-l pentru clienții tăi.
        </p>
        <ul className={styles.steps}>
          <li>
            <Palette size={20} aria-hidden="true" />
            <span>
              <strong>Alege designul magazinului</strong> – personalizează șablonul, culorile, fonturile și imaginile.
            </span>
          </li>
          <li>
            <LayoutGrid size={20} aria-hidden="true" />
            <span>
              <strong>Organizează produsele</strong> – creează categorii, subcategorii și meniul magazinului.
            </span>
          </li>
          <li>
            <Globe size={20} aria-hidden="true" />
            <span>
              <strong>Domeniul tău propriu</strong> – {DOMAIN_TEXT}
            </span>
          </li>
        </ul>

        {STORE_BUILDER_ENABLED && stores && stores.length > 1 ? (
          <label className={styles.field}>
            Magazinul pe care îl personalizezi
            <select value={storeId} onChange={(e) => setStoreId(e.target.value)}>
              {stores.map((s) => (
                <option key={s.id} value={s.id}>{s.name}</option>
              ))}
            </select>
          </label>
        ) : null}

        <div className={styles.actions}>
          <button type="button" className={styles.secondary} onClick={onClose}>Configurez mai târziu</button>
          {STORE_BUILDER_ENABLED ? (
            <button type="button" className={styles.primary} onClick={customize} disabled={stores === null}>
              Personalizează magazinul
            </button>
          ) : null}
        </div>
        <p className={styles.hint}>Poți deschide oricând editorul din dashboard („Magazinul tău online”) sau din profilul magazinului.</p>
      </div>
    </div>
  );
}
