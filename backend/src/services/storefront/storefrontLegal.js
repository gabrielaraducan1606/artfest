// backend/src/services/storefront/storefrontLegal.js
//
// Documentele pe care clientul le acceptă la plasarea unei comenzi pe domeniul propriu al unui magazin.
//
// ARHITECTURĂ (pregătită, fără texte noi):
//   - fiecare magazin va putea avea documentele LUI (termeni, confidențialitate, retur), legate de furnizor și
//     completate cu datele lui de identificare, pornind de la modele standard Artfest -> sursa `store`;
//   - până atunci (și DOAR pentru testare locală) se folosesc documentele Artfest existente din registrul
//     legal (backend/legal, lib/legal.js), marcate `provisional: true`: NU sunt termenii finali ai magazinului
//     independent și NU se publică așa;
//   - la plasare se păstrează exact ce a fost acceptat: tipul, versiunea, amprenta (checksum), sursa și
//     momentul -> Order.checkoutConsents (câmp existent; fără migrație).
// Textele juridice și mecanismul de acceptare se validează juridic înainte de publicare (decizie a userului).

import { loadLegalDoc } from "../../lib/legal.js";

export const STOREFRONT_LEGAL_TYPES = Object.freeze(["tos", "privacy"]);

/** Documente proprii ale magazinului: încă nu există (fără editor, fără tabel) -> mereu lista goală. */
export async function storeOwnLegalDocuments(/* service */) {
  return [];
}

// linkurile documentelor Artfest duc pe site-ul Artfest (pe domeniul magazinului calea relativă nu există)
const artfestSiteUrl = (env) => String(env.APP_URL || env.FRONTEND_URL || "").replace(/\/+$/, "");

function artfestDocument(type, load, siteUrl) {
  try {
    const doc = load(type);
    return {
      type,
      title: doc.title || type,
      version: String(doc.policyVersion || doc.version || doc.manifestVersion || ""),
      checksum: doc.checksum || doc.sourceChecksum || null,
      url: doc.publicUrl ? (siteUrl && doc.publicUrl.startsWith("/") ? `${siteUrl}${doc.publicUrl}` : doc.publicUrl) : null,
      source: "artfest_standard",
      provisional: true,
    };
  } catch {
    return null;
  }
}

/**
 * Ce vede clientul înainte de plasare: cine vinde, rolul Artfest (doar ca date, fără text juridic) și
 * documentele de acceptat, cu versiunea lor.
 */
export async function storefrontLegalInfo(service, { load = loadLegalDoc, ownDocuments = storeOwnLegalDocuments, env = process.env } = {}) {
  const own = await ownDocuments(service);
  const documents = own.length
    ? own
    : STOREFRONT_LEGAL_TYPES.map((type) => artfestDocument(type, load, artfestSiteUrl(env))).filter(Boolean);
  return {
    seller: { name: service?.storeName || "Magazin" },
    platform: { name: "Artfest", role: "platform" },
    documents,
    // false = documente provizorii (testare); comenzile reale cer documentele validate juridic
    final: documents.length > 0 && documents.every((d) => d.provisional !== true),
  };
}

/**
 * Evidența acceptării, salvată pe comandă. `accepted` = tipurile bifate de client; toate documentele afișate
 * sunt obligatorii. Întoarce null dacă lipsește vreo acceptare.
 */
export function consentRecord(legal, accepted, { now = new Date() } = {}) {
  const set = new Set((Array.isArray(accepted) ? accepted : []).map(String));
  if (!legal?.documents?.length || !legal.documents.every((d) => set.has(d.type))) return null;
  return {
    // compatibil cu checkout-ul fără cont din marketplace
    termsAccepted: set.has("tos"),
    privacyAccepted: set.has("privacy"),
    channel: "OWN_STORE",
    acceptedAt: now.toISOString(),
    seller: legal.seller,
    final: legal.final,
    documents: legal.documents.map((d) => ({ type: d.type, version: d.version, checksum: d.checksum, source: d.source, provisional: d.provisional === true })),
  };
}
