// src/features/storeBuilder/CategoriesDialog.jsx
//
// „Gestionează categoriile” din Store Builder: ACELAȘI StoreCategoriesManager ca pagina „Categoriile magazinului”
// (aceleași API-uri, validări, limite și drepturi de plan). Categoriile aparțin magazinului, nu șablonului.
// onChanged: după fiecare modificare salvată (previzualizarea se reîncarcă; ciorna din editor rămâne neatinsă).

import { useEffect, useRef } from "react";
import { X } from "lucide-react";
import StoreCategoriesManager from "../storeCategories/StoreCategoriesManager.jsx";
import styles from "./StoreBuilder.module.css";

export default function CategoriesDialog({ serviceId, storeSlug, onChanged, onClose }) {
  const panelRef = useRef(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const previous = document.activeElement;
    const { overflow } = document.body.style;
    document.body.style.overflow = "hidden";
    panelRef.current?.focus();
    const onKey = (e) => {
      if (e.key === "Escape") closeRef.current?.();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = overflow;
      previous?.focus?.();
    };
  }, []);

  return (
    <div className={styles.dialogBackdrop} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={panelRef}
        className={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="sb-categories-title"
        tabIndex={-1}
      >
        <div className={styles.dialogHead}>
          <h2 id="sb-categories-title" className={styles.h2}>Categoriile magazinului</h2>
          <button type="button" className={styles.icon} onClick={onClose} aria-label="Închide categoriile">
            <X size={18} aria-hidden="true" />
          </button>
        </div>
        <p className={styles.muted}>
          Creează categorii și subcategorii, schimbă ordinea, ascunde-le sau asociază produsele existente. Modificările se
          salvează imediat și apar în previzualizare. Le adaugi în meniu din secțiunea „Meniu”.
        </p>
        <div className={styles.dialogBody}>
          <StoreCategoriesManager serviceId={serviceId} storeSlug={storeSlug} onChanged={onChanged} />
        </div>
        <div className={styles.dialogFoot}>
          <button type="button" className={styles.primary} onClick={onClose}>Gata</button>
        </div>
      </div>
    </div>
  );
}
