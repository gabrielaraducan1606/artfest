// src/features/storefront/useStorefrontCart.js
//
// Coșul magazinului deschis (domeniul sau previzualizarea), în browser. Starea e sincronizată între taburile
// aceluiași magazin (evenimentul „storage”) și între componentele paginii (CART_EVENT). Validarea prețurilor și
// a stocului se face pe server (source.cart), nu aici.

import { useCallback, useEffect, useMemo, useState } from "react";
import { CART_EVENT, addLine, cartStorageKey, countItems, readCart, removeLine, setLineQty, writeCart } from "./storefrontCart.js";

export function storageKeyForSource(source) {
  return cartStorageKey({ mode: source?.mode, host: source?.host, serviceId: source?.serviceId });
}

export default function useStorefrontCart(source) {
  const key = useMemo(() => storageKeyForSource(source), [source]);
  const [lines, setLines] = useState(() => readCart(key));
  const [persisted, setPersisted] = useState(true);

  useEffect(() => {
    setLines(readCart(key));
    const reload = (event) => {
      if (event.type === "storage" && event.key !== key) return;
      if (event.type === CART_EVENT && event.detail !== key) return;
      setLines(readCart(key));
    };
    window.addEventListener("storage", reload);
    window.addEventListener(CART_EVENT, reload);
    return () => {
      window.removeEventListener("storage", reload);
      window.removeEventListener(CART_EVENT, reload);
    };
  }, [key]);

  const commit = useCallback(
    (next) => {
      setLines(next);
      setPersisted(writeCart(key, next));
      window.dispatchEvent(new CustomEvent(CART_EVENT, { detail: key }));
    },
    [key]
  );

  // fără stocare (ex. navigare privată strictă): coșul rămâne doar în pagina deschisă
  const current = () => (persisted ? readCart(key) : lines);

  return {
    lines,
    count: countItems(lines),
    persisted,
    add: (line) => {
      const result = addLine(current(), line);
      if (result.added) commit(result.lines);
      return result;
    },
    setQty: (lineKey, qty) => commit(setLineQty(current(), lineKey, qty)),
    remove: (lineKey) => commit(removeLine(current(), lineKey)),
    clear: () => commit([]),
    replace: commit,
  };
}
