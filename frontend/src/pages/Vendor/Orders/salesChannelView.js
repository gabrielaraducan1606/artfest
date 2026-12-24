// Canalul de vânzare al unei comenzi, în dashboardul furnizorului (Order.salesChannel, stabilit de server).
// null = comandă istorică fără canal salvat: nu primește etichetă presupusă.

export const SALES_CHANNEL_SHORT_LABELS = Object.freeze({
  MARKETPLACE: "Marketplace",
  OWN_STORE: "Site propriu",
  VENDOR_MANUAL: "Comandă manuală",
});

export function salesChannelLabel(channel) {
  return SALES_CHANNEL_SHORT_LABELS[channel] || null;
}

export const SALES_CHANNEL_FILTER_OPTIONS = Object.freeze([
  { value: "", label: "Toate canalele" },
  { value: "MARKETPLACE", label: "Marketplace" },
  { value: "OWN_STORE", label: "Site propriu" },
  { value: "VENDOR_MANUAL", label: "Comandă manuală" },
  { value: "UNKNOWN", label: "Fără canal înregistrat (comenzi mai vechi)" },
]);

/** Magazinele pentru filtru (doar dacă furnizorul are mai multe). */
export function storeFilterOptions(services) {
  const list = (Array.isArray(services) ? services : [])
    .filter((s) => s && s.id)
    .map((s) => ({ value: String(s.id), label: s.profile?.displayName || s.title || "Magazin" }));
  return list.length > 1 ? [{ value: "", label: "Toate magazinele" }, ...list] : [];
}
