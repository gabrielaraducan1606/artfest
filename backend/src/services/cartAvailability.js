// backend/src/services/cartAvailability.js
//
// Disponibilitatea unui produs pentru coș și limita de stoc pe produs - MUTATE 1:1 din routes/cartRoutes.js
// (fără nicio schimbare de comportament), ca aceleași reguli să fie folosite de coșul marketplace și de
// coșul magazinului independent (services/storefront/storefrontCart.js). Pur, fără DB.

export function productIsPublicAvailable(
  p
) {
  if (!p) {
    return false;
  }

  const availability =
    String(
      p.availability || ""
    )
      .trim()
      .toUpperCase();

  const orderMode =
    String(
      p.orderMode ||
        "DIRECT"
    )
      .trim()
      .toUpperCase();

  /*
   * Produsul trebuie să fie:
   * - activ
   * - vizibil
   * - aprobat
   */
  if (
    p.isActive !== true ||
    p.isHidden === true ||
    String(
      p.moderationStatus ||
        "PENDING"
    )
      .trim()
      .toUpperCase() !==
      "APPROVED"
  ) {
    return false;
  }

  /*
   * Produsele cu cerere de ofertă
   * NU intră în coș.
   */
  if (
    orderMode ===
    "QUOTE_ONLY"
  ) {
    return false;
  }

  /*
   * Sold out = indisponibil.
   */
  if (
    availability ===
    "SOLD_OUT"
  ) {
    return false;
  }

  /*
   * Produsele realizate la comandă
   * și cele în precomandă
   * pot fi cumpărate.
   */
  if (
    availability ===
      "MADE_TO_ORDER" ||
    availability ===
      "PREORDER"
  ) {
    return true;
  }

  /*
   * Pentru READY verificăm stocul.
   *
   * readyQty = null înseamnă:
   * stocul nu este urmărit numeric.
   */
  if (
    availability ===
    "READY"
  ) {
    if (
      p.readyQty ===
        null ||
      p.readyQty ===
        undefined
    ) {
      return true;
    }

    const readyQty =
      Number(
        p.readyQty
      );

    return (
      Number.isFinite(
        readyQty
      ) &&
      readyQty > 0
    );
  }

  return false;
}

export function getStockLimit(p) {
  /*
   * Stoc pe variante: readyQty e doar totalul calculat; limita se
   * verifică pe varianta aleasă (variantCartLimitError).
   */
  if (p?.stockScope === "VARIANT") {
    return null;
  }

  const availability =
    String(
      p?.availability ||
        "READY"
    ).toUpperCase();

  /*
   * MADE_TO_ORDER și PREORDER
   * nu au limită de stoc aici.
   */
  if (
    availability !==
    "READY"
  ) {
    return null;
  }

  if (
    p.readyQty === null ||
    p.readyQty === undefined
  ) {
    return null;
  }

  const stock = Number(
    p.readyQty
  );

  return Number.isFinite(
    stock
  )
    ? Math.max(
        0,
        stock
      )
    : 0;
}
