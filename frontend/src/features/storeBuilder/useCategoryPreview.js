// src/features/storeBuilder/useCategoryPreview.js
//
// Navigarea din previzualizare spre o categorie individuală (meniul magazinului): produsele vin din ruta
// PRIVATĂ de previzualizare (?category=<id>). Comun pentru editor și previzualizarea „cum vede clientul”.

import { useCallback, useState } from "react";
import { api } from "../../lib/api.js";
import { STORE_BUILDER_API } from "./storeBuilderLogic.js";

const findStoreCategory = (tree, id) => tree.flatMap((c) => [c, ...(c.children || [])]).find((c) => c.id === id) || null;

export default function useCategoryPreview(serviceId, storeCategories) {
  const [previewCategory, setPreviewCategory] = useState(null); // { id, name, status, products }

  const navigatePreview = useCallback(
    async (target) => {
      if (target?.type !== "storeCategory") {
        if (target?.type === "home" || target?.type === "products") setPreviewCategory(null);
        return;
      }
      const category = findStoreCategory(storeCategories, target.ref);
      if (!category) {
        setPreviewCategory({ id: target.ref, name: "Categorie indisponibilă", status: "ready", products: [] });
        return;
      }
      setPreviewCategory({ id: category.id, name: category.name, status: "loading", products: [] });
      try {
        const data = await api(`${STORE_BUILDER_API}/${encodeURIComponent(serviceId)}/preview?category=${encodeURIComponent(category.id)}`);
        setPreviewCategory((current) =>
          current?.id === category.id ? { ...current, status: "ready", products: data?.products || [] } : current
        );
      } catch {
        setPreviewCategory((current) => (current?.id === category.id ? { ...current, status: "error" } : current));
      }
    },
    [serviceId, storeCategories]
  );

  const clearPreviewCategory = useCallback(() => setPreviewCategory(null), []);
  return { previewCategory, navigatePreview, clearPreviewCategory };
}
