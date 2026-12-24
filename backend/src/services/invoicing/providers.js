// src/services/invoicing/providers.js
//
// Catalogul programelor de facturare ale FURNIZORULUI. Capabilitățile sunt declarate per program, după
// documentația oficială citită (vezi docs/facturare-integrari-furnizori.md) - nimic presupus comun.
// Doar EXTERNAL și OBLIO sunt implementate acum; restul apar în Setări ca „în pregătire”.
//
// Contul SmartBill al Artfest (SMARTBILL_* din mediu) NU apare aici: el facturează doar serviciile platformei.

export const INVOICING_PROVIDERS = Object.freeze({
  EXTERNAL: {
    code: "EXTERNAL",
    label: "Alt program de facturare (încărcare PDF)",
    implemented: true,
    requiresPaidPlan: false,
    capabilities: { upload: true, issue: false, pdf: true, storno: false, efacturaStatus: false, idempotencyKey: false, listCompanies: false, listSeries: false },
  },
  OBLIO: {
    code: "OBLIO",
    label: "Oblio",
    implemented: true,
    requiresPaidPlan: true,
    // oblio.eu/api: OAuth client_credentials, mai multe firme (cif), serii, idempotencyKey, storno prin
    // referenceDocument, stare e-Factura (einvoiceStatus). Trimiterea în SPV: NEACTIVATĂ în Artfest.
    capabilities: { upload: true, issue: true, pdf: true, storno: true, efacturaStatus: true, efacturaSend: false, idempotencyKey: true, listCompanies: true, listSeries: true },
  },
  SMARTBILL: {
    code: "SMARTBILL",
    label: "SmartBill (contul furnizorului)",
    implemented: false,
    requiresPaidPlan: true,
    // fără cheie de idempotență; restul de confirmat cu SmartBill (documentația API nu a putut fi citită)
    capabilities: { upload: true, issue: false, pdf: false, storno: false, efacturaStatus: false, idempotencyKey: false },
  },
  FGO: {
    code: "FGO",
    label: "FGO",
    implemented: false,
    requiresPaidPlan: true,
    capabilities: { upload: true }, // documentația API nu e încă disponibilă
  },
  FACTURIS_ONLINE: {
    code: "FACTURIS_ONLINE",
    label: "Facturis Online",
    implemented: false,
    requiresPaidPlan: true,
    capabilities: { upload: true, idempotencyKey: true }, // unique_id_insert (eroarea 2056 la duplicat)
  },
});

export const providerOf = (code) => INVOICING_PROVIDERS[String(code || "").toUpperCase()] || null;

export const publicProviderList = () =>
  Object.values(INVOICING_PROVIDERS).map(({ code, label, implemented, requiresPaidPlan, capabilities }) => ({
    code,
    label,
    implemented,
    requiresPaidPlan,
    capabilities,
  }));
