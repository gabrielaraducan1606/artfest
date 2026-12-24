// src/features/storefront/useBareBody.js
import { useEffect } from "react";

/*
 * Stilurile globale ale marketplace-ului lasă pe <body> marginea implicită și spațiul pentru antetul / bara de
 * jos Artfest (aici nu există): anulate doar cât e deschisă previzualizarea (ca la /cadou), apoi refăcute.
 */
export default function useBareBody() {
  useEffect(() => {
    const { style } = document.body;
    const previous = { margin: style.margin, paddingTop: style.paddingTop, paddingBottom: style.paddingBottom };
    style.margin = "0";
    style.paddingTop = "0";
    style.paddingBottom = "0";
    return () => Object.assign(style, previous);
  }, []);
}
