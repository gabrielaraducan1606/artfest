// src/features/storeCategories/useStoreCategoryFilter.js
//
// Filtrul pe categoriile individuale, pe pagina magazinului din marketplace. Sursa: rutele publice
//   GET /api/public/store/:slug/store-categories   (Basic / magazin în afara marketplace => [])
//   GET /api/public/store/:slug/products?category=<slug>
// Starea e în adresă (?categorie=<slug>), ca linkul să poată fi distribuit.

import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api } from "../../lib/api.js";
import { STORE_CATEGORY_PARAM, findActiveCategory } from "./storeCategoriesLogic.js";

export function useStoreCategoryFilter(storeSlug) {
  const [params, setParams] = useSearchParams();
  const [categories, setCategories] = useState([]);
  const [result, setResult] = useState({ slug: "", status: "idle", products: [] });
  const requested = params.get(STORE_CATEGORY_PARAM) || "";

  useEffect(() => {
    if (!storeSlug) return undefined;
    let alive = true;
    api(`/api/public/store/${encodeURIComponent(storeSlug)}/store-categories`)
      .then((data) => alive && setCategories(Array.isArray(data?.items) ? data.items : []))
      .catch(() => alive && setCategories([]));
    return () => {
      alive = false;
    };
  }, [storeSlug]);

  // o categorie din adresă care nu (mai) există public e ignorată: lista completă
  const { active, root } = useMemo(() => findActiveCategory(categories, requested), [categories, requested]);
  const activeSlug = active?.slug || "";

  useEffect(() => {
    if (!storeSlug || !activeSlug) {
      setResult({ slug: "", status: "idle", products: [] });
      return undefined;
    }
    let alive = true;
    setResult({ slug: activeSlug, status: "loading", products: [] });
    api(`/api/public/store/${encodeURIComponent(storeSlug)}/products?category=${encodeURIComponent(activeSlug)}`)
      .then((data) => {
        if (!alive) return;
        const items = Array.isArray(data?.items) ? data.items : Array.isArray(data) ? data : [];
        setResult({ slug: activeSlug, status: "ready", products: items });
      })
      .catch(() => alive && setResult({ slug: activeSlug, status: "error", products: [] }));
    return () => {
      alive = false;
    };
  }, [storeSlug, activeSlug]);

  const select = (slug) => {
    const next = new URLSearchParams(params);
    if (slug) next.set(STORE_CATEGORY_PARAM, slug);
    else next.delete(STORE_CATEGORY_PARAM);
    setParams(next, { replace: true, preventScrollReset: true });
  };

  return {
    categories,
    active,
    root,
    select,
    filtering: Boolean(activeSlug),
    status: activeSlug ? result.status : "idle",
    products: activeSlug && result.slug === activeSlug ? result.products : null,
  };
}
