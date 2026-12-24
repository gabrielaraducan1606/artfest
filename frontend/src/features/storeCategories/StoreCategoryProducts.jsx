// src/features/storeCategories/StoreCategoryProducts.jsx
//
// Asocierea produselor EXISTENTE ale magazinului cu o categorie individuală (din „Categoriile magazinului”
// și din Store Builder). Fără API nou:
//   GET /api/vendors/store/:slug/products              produsele magazinului (proprietar, inclusiv inactive)
//   GET / PUT /api/vendors/me/store-categories/products/:id   categoriile unui produs (aceeași regulă ca în formular)
// Fiecare bifă salvează imediat doar produsul respectiv; limita pe produs vine din backend (mesajul lui).

import { useEffect, useMemo, useState } from "react";
import { api } from "../../lib/api.js";
import { productStoreCategoriesUrl, storeCategoryErrorMessage, toggleCategory } from "./storeCategoriesLogic.js";
import styles from "./StoreCategories.module.css";

const PAGE = 60;
const MAX_PAGES = 20; // 1.200 de produse; peste, căutarea rămâne disponibilă în formularul produsului
const PARALLEL = 4;

async function mapLimited(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function loadStoreProducts(storeSlug) {
  const all = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const data = await api(`/api/vendors/store/${encodeURIComponent(storeSlug)}/products?limit=${PAGE}&page=${page}`);
    const items = Array.isArray(data?.items) ? data.items : [];
    all.push(...items);
    if (items.length < PAGE || (data?.total && all.length >= data.total)) break;
  }
  return all;
}

const productImage = (p) => p.image || p.imageUrl || (Array.isArray(p.images) ? p.images[0]?.url || p.images[0] : null) || null;

export default function StoreCategoryProducts({ storeSlug, category, onChanged, onClose }) {
  const [state, setState] = useState({ status: "loading", items: [] }); // items: { id, title, image, ids }
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState(""); // id-ul produsului în curs
  const [message, setMessage] = useState(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const products = await loadStoreProducts(storeSlug);
        const withIds = await mapLimited(products, PARALLEL, async (p) => {
          const data = await api(productStoreCategoriesUrl({ productId: p.id }));
          return { id: p.id, title: p.title || p.name || "Produs fără titlu", image: productImage(p), ids: data?.storeCategoryIds || [] };
        });
        if (alive) setState({ status: "ready", items: withIds });
      } catch (error) {
        if (alive) setState({ status: "error", items: [], text: storeCategoryErrorMessage(error, "Nu am putut încărca produsele magazinului.") });
      }
    })();
    return () => {
      alive = false;
    };
  }, [storeSlug]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = q ? state.items.filter((p) => p.title.toLowerCase().includes(q)) : state.items;
    // produsele deja din categorie, primele
    return [...list].sort((a, b) => Number(b.ids.includes(category.id)) - Number(a.ids.includes(category.id)));
  }, [state.items, query, category.id]);

  const linked = state.items.filter((p) => p.ids.includes(category.id)).length;

  async function toggle(product) {
    if (saving) return;
    const { next, limited } = toggleCategory(product.ids, category.id);
    if (limited) {
      setMessage({ kind: "error", text: `„${product.title}” are deja numărul maxim de categorii individuale.` });
      return;
    }
    setSaving(product.id);
    setMessage(null);
    try {
      const data = await api(productStoreCategoriesUrl({ productId: product.id }), { method: "PUT", body: { storeCategoryIds: next } });
      const ids = data?.storeCategoryIds || next;
      setState((s) => ({ ...s, items: s.items.map((p) => (p.id === product.id ? { ...p, ids } : p)) }));
      onChanged?.();
    } catch (error) {
      setMessage({ kind: "error", text: storeCategoryErrorMessage(error) });
    } finally {
      setSaving("");
    }
  }

  return (
    <section className={styles.productsPanel} aria-label={`Produsele din categoria ${category.name}`}>
      <div className={styles.productsHead}>
        <strong>Produse în „{category.name}”</strong>
        <button type="button" className={styles.secondary} onClick={onClose}>Gata</button>
      </div>
      <p className={styles.muted}>
        Bifează produsele existente care fac parte din această categorie. Modificarea se salvează imediat și nu schimbă
        produsul (prețul, stocul, categoria Artfest rămân la fel).
      </p>

      {state.status === "loading" ? <p role="status">Se încarcă produsele…</p> : null}
      {state.status === "error" ? <p role="alert" className={styles.error}>{state.text}</p> : null}

      {state.status === "ready" ? (
        <>
          <label className={styles.field}>
            Caută produsul
            <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Numele produsului" />
          </label>
          <small className={styles.muted}>{linked === 1 ? "1 produs în categorie" : `${linked} produse în categorie`}</small>
          <div aria-live="polite">
            {message ? <p className={message.kind === "ok" ? styles.ok : styles.error}>{message.text}</p> : null}
          </div>
          {shown.length ? (
            <ul className={styles.productChecklist}>
              {shown.map((p) => (
                <li key={p.id}>
                  <label className={styles.productCheck}>
                    <input
                      type="checkbox"
                      checked={p.ids.includes(category.id)}
                      disabled={Boolean(saving)}
                      onChange={() => toggle(p)}
                    />
                    {p.image ? <img src={p.image} alt="" loading="lazy" /> : <span className={styles.productNoImage} aria-hidden="true" />}
                    <span>{p.title}</span>
                    {saving === p.id ? <small className={styles.muted}> · se salvează…</small> : null}
                  </label>
                </li>
              ))}
            </ul>
          ) : (
            <p className={styles.muted}>{state.items.length ? "Niciun produs nu se potrivește căutării." : "Magazinul nu are încă produse."}</p>
          )}
        </>
      ) : null}
    </section>
  );
}
