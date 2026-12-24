// src/pages/Vendor/ProfilMagazin/utils/productEditPayload.js
//
// Salvarea unui produs EXISTENT din editorul de produs (ProductModal, pagina produsului,
// „Modificări solicitate”): se trimit DOAR câmpurile modificate efectiv.
//
// Reutilizează regula deja folosită de editarea Smart Listing (buildEditPayload):
//   buildProductPayload(original) vs buildProductPayload(editat) - aceleași normalizări,
//   deci un câmp neatins (inclusiv cele ascunse în „Informații suplimentare”) nu pleacă,
//   iar PUT /api/vendors/products/:id (parțial) îl lasă exact cum e pe server.
// În plus față de Smart Listing: profilul de colet se trimite întreg când se schimbă o parte
// din el (greutatea și dimensiunile se validează împreună pe server).

import { buildEditPayload } from "../../../../features/smartListing/smartListingEdit.js";
import { SHIPPING_PROFILE_FIELDS, shippingPayloadFromForm } from "../../../../utils/productShippingForm.js";

// [câmpuri, cum se calculează valorile complete ale grupului din formularul editat]
const EXTRA_GROUPS = [[SHIPPING_PROFILE_FIELDS, shippingPayloadFromForm]];

/**
 * @returns {{ payload: Object, changed: string[], unchanged: boolean }}
 *   unchanged = nimic de scris (nici confirmare GPSR) -> salvarea nu atinge produsul.
 */
export function buildProductEditPayload(originalForm, editedForm) {
  const { payload, changed } = buildEditPayload(originalForm || {}, editedForm || {});
  const after = { ...payload };
  const keys = new Set(changed);
  for (const [group, valuesOf] of EXTRA_GROUPS) {
    if (group.some((key) => keys.has(key))) {
      const full = valuesOf(editedForm || {});
      for (const key of group) {
        if (key in full) {
          after[key] = full[key];
          keys.add(key);
        }
      }
    }
  }
  return { payload: after, changed: [...keys], unchanged: keys.size === 0 && !after.gpsrConfirmation };
}
