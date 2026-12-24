// src/features/storeCategories/persistStoreCategories.js
//
// Formularele de produs care salvează prin părinte (ProductModal -> onSave) țin selecția în `form`:
//   form.storeCategoryIds         lista aleasă
//   form.storeCategoryIdsChanged  true doar dacă s-a modificat și vânzătorul are drept (Pro / Business)
// După ce produsul e salvat (și are id), părintele apelează persistFormStoreCategories. O eroare aici nu
// anulează salvarea produsului: se întoarce mesajul, pentru afișare.

import { api } from "../../lib/api.js";
import { formStoreCategoriesPending, productStoreCategoriesUrl, storeCategoryErrorMessage } from "./storeCategoriesLogic.js";

export { formStoreCategoriesPending, withoutStoreCategoryFields } from "./storeCategoriesLogic.js";

export async function persistFormStoreCategories(productId, form, { admin = false } = {}) {
  if (!productId || !formStoreCategoriesPending(form)) return { saved: false, error: null };
  try {
    await api(productStoreCategoriesUrl({ productId, admin }), {
      method: "PUT",
      body: { storeCategoryIds: form.storeCategoryIds },
    });
    return { saved: true, error: null };
  } catch (error) {
    return {
      saved: false,
      error: storeCategoryErrorMessage(error, "Produsul a fost salvat, dar categoriile magazinului nu. Încearcă din nou."),
    };
  }
}
