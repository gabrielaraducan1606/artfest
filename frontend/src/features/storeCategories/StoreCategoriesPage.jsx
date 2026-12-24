// src/features/storeCategories/StoreCategoriesPage.jsx
//
// Pagina vânzătorului: /vendor/categorii-magazin?magazin=<serviceId>. Categoriile sunt per magazin.

import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api } from "../../lib/api.js";
import StoreCategoriesManager from "./StoreCategoriesManager.jsx";
import styles from "./StoreCategories.module.css";

export default function StoreCategoriesPage() {
  const [params, setParams] = useSearchParams();
  const [stores, setStores] = useState(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    api("/api/vendors/me/services?includeProfile=1")
      .then((data) => {
        if (!alive) return;
        setStores((data?.items || []).filter((s) => (s.type?.code || s.typeCode) === "products"));
      })
      .catch(() => alive && setFailed(true));
    return () => {
      alive = false;
    };
  }, []);

  const requested = params.get("magazin") || "";
  const current = stores?.find((s) => s.id === requested) || stores?.[0] || null;

  return (
    <div className={styles.page}>
      <h1 className={styles.h1}>Categoriile magazinului</h1>
      <p className={styles.muted}>
        Organizează produsele în categorii și subcategorii proprii. Ele apar pe pagina magazinului tău și pot fi
        folosite în meniul magazinului online. Categoriile Artfest ale produselor rămân neschimbate.
      </p>

      {failed ? <p role="alert" className={styles.error}>Nu am putut încărca magazinele. Reîncarcă pagina.</p> : null}
      {!stores && !failed ? <p role="status">Se încarcă…</p> : null}
      {stores && !stores.length ? <p className={styles.muted}>Nu ai încă un magazin de produse.</p> : null}

      {stores && stores.length > 1 ? (
        <label className={styles.field}>
          Magazinul
          <select value={current?.id || ""} onChange={(e) => setParams({ magazin: e.target.value })}>
            {stores.map((s) => (
              <option key={s.id} value={s.id}>{s.storeName || s.title || s.id}</option>
            ))}
          </select>
        </label>
      ) : null}

      {current ? <StoreCategoriesManager key={current.id} serviceId={current.id} storeSlug={current.profile?.slug || ""} /> : null}
    </div>
  );
}
