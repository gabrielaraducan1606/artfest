// src/features/storeCategories/useStoreCategorySelection.js
//
// Starea selecției de categorii individuale pentru un produs (nou sau existent), folosită de toate
// formularele de produs (ProductModal, ProductEditModal, Smart Listing, Admin). Salvarea e separată de
// salvarea produsului: `save(productId)` după ce produsul există. Fără drept (Basic), nu scrie nimic.

import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../lib/api.js";
import {
  DEFAULT_STORE_CATEGORY_LIMITS,
  productStoreCategoriesUrl,
  sameSelection,
  storeCategoriesUrl,
  toggleCategory,
} from "./storeCategoriesLogic.js";

const EMPTY = { status: "idle", items: [], canManage: false, marketplaceStatus: null, limits: DEFAULT_STORE_CATEGORY_LIMITS };

/**
 * @param {{ serviceId?: string, productId?: string, admin?: boolean, enabled?: boolean }} opts
 *   serviceId: magazinul (obligatoriu pentru un produs nou); productId: produsul existent.
 */
export function useStoreCategorySelection({ serviceId, productId, admin = false, enabled = true } = {}) {
  const [state, setState] = useState(EMPTY);
  const [selected, setSelected] = useState([]);
  const [initial, setInitial] = useState([]);
  const [limited, setLimited] = useState(false);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;

  useEffect(() => {
    if (!enabled || (!serviceId && !productId)) {
      setState(EMPTY);
      return undefined;
    }
    let alive = true;
    setState((s) => ({ ...s, status: "loading" }));
    (async () => {
      try {
        let storeId = serviceId;
        let linked = [];
        if (productId) {
          const product = await api(productStoreCategoriesUrl({ productId, admin }));
          storeId = product?.serviceId || storeId;
          linked = Array.isArray(product?.storeCategoryIds) ? product.storeCategoryIds : [];
        }
        const store = await api(storeCategoriesUrl({ serviceId: storeId, admin }));
        if (!alive) return;
        setSelected(linked);
        setInitial(linked);
        setState({
          status: "ready",
          serviceId: storeId,
          items: Array.isArray(store?.items) ? store.items : [],
          canManage: Boolean(store?.canManage),
          marketplaceStatus: store?.marketplaceStatus || null,
          limits: { ...DEFAULT_STORE_CATEGORY_LIMITS, ...(store?.limits || {}) },
        });
      } catch (error) {
        if (!alive) return;
        // 503 = migrația neaplicată: funcția nu există încă, formularele rămân ca înainte
        setState({ ...EMPTY, status: error?.status === 503 ? "unsupported" : "error" });
      }
    })();
    return () => {
      alive = false;
    };
  }, [serviceId, productId, admin, enabled]);

  const toggle = useCallback(
    (id) => {
      const { next, limited: hit } = toggleCategory(selectedRef.current, id, state.limits.perProduct);
      setLimited(hit);
      setSelected(next);
    },
    [state.limits.perProduct]
  );

  const canEdit = state.status === "ready" && (state.canManage || admin);
  const dirty = canEdit && !sameSelection(selected, initial);

  /** Salvează după ce produsul există. Întoarce true dacă a scris ceva. Erorile se propagă apelantului. */
  const save = useCallback(
    async (savedProductId) => {
      const id = savedProductId || productId;
      if (!id || !dirty) return false;
      const sent = selectedRef.current;
      await api(productStoreCategoriesUrl({ productId: id, admin }), { method: "PUT", body: { storeCategoryIds: sent } });
      setInitial(sent);
      return true;
    },
    [productId, dirty, admin]
  );

  return { ...state, selected, toggle, limited, canEdit, dirty, save };
}
