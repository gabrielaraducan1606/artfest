// backend/src/services/domains/dnsAssessment.js
//
// Alegerea metodei de configurare DNS, din imaginea DNS a domeniului (dnsProbe.inspectDomain). Fără rețea.
//
//   clean        domeniu nou, fără servicii DNS: metoda implicită = nameserverele Vercel (setate la RoTLD)
//   vercel_dns   nameserverele indică deja Vercel: nimic de schimbat la RoTLD
//   services     MX, TXT, site / parcare pe domeniul principal sau www configurat: se PĂSTREAZĂ furnizorul
//                DNS actual; se adaugă doar A (@) + CNAME (www) din Vercel; nameserverele NU se schimbă
//   unknown      o interogare DNS a eșuat: NU presupunem că domeniul e liber => tratat ca „services”
//
// Schimbarea nameserverelor e permisă DOAR pentru clean / vercel_dns. Nu există confirmare a riscului
// care să o deblocheze: o nouă verificare DNS „curată” este singura cale.

import { nameserversMatch } from "./providers/dnsProbe.js";

export const DNS_STATUS_LABELS = Object.freeze({
  clean: "Domeniu nou, fără servicii DNS existente",
  vercel_dns: "DNS-ul domeniului este deja la Vercel",
  services: "Domeniul are servicii DNS existente",
  unknown: "Situația DNS este neclară (verificarea a eșuat)",
});

// TXT-urile puse chiar de Vercel pentru verificarea proprietății nu înseamnă „alt serviciu”
const OWN_TXT = /^vc-domain-verify=/;

const list = (v) => (Array.isArray(v) ? v : []);

/**
 * @param {object|null} raw  rezultatul inspectDomain (sau null dacă verificarea nu a rulat deloc)
 * @returns {{ status, reasons: string[], nameservers, records, failures, checkedAt }}
 */
export function assessDns(raw, { expectedNameservers, now = new Date() } = {}) {
  const checkedAt = now.toISOString();
  const records = {
    mx: list(raw?.mx),
    txt: list(raw?.txt).filter((t) => !OWN_TXT.test(t)),
    a: list(raw?.a),
    aaaa: list(raw?.aaaa),
    wwwCname: list(raw?.wwwCname),
    wwwA: list(raw?.wwwA),
  };
  const nameservers = list(raw?.nameservers);
  const failures = raw ? list(raw.failures) : ["DNS"];

  if (failures.length) {
    return {
      status: "unknown",
      reasons: [`Interogarea DNS a eșuat (${failures.join(", ")}). Nu presupunem că domeniul este liber de alte servicii.`],
      nameservers,
      records,
      failures,
      checkedAt,
    };
  }

  const onVercel = nameservers.length > 0 && nameserversMatch(nameservers, expectedNameservers || []);
  if (onVercel) return { status: "vercel_dns", reasons: [], nameservers, records, failures, checkedAt };

  const reasons = [];
  if (records.mx.length) reasons.push("Email configurat (înregistrări MX).");
  if (records.txt.length) reasons.push("Înregistrări TXT (de exemplu SPF sau verificări ale altor servicii).");
  if (records.a.length || records.aaaa.length) reasons.push("Domeniul principal indică deja un server (A / AAAA): site existent sau pagină de parcare.");
  if (records.wwwCname.length || records.wwwA.length) reasons.push("Subdomeniul www este deja configurat (CNAME / A).");

  return { status: reasons.length ? "services" : "clean", reasons, nameservers, records, failures, checkedAt };
}

/** Schimbarea nameserverelor e permisă doar pe baza unei verificări DNS „curate”, nu a unei confirmări. */
export const allowsNameserverChange = (assessment) => ["clean", "vercel_dns"].includes(assessment?.status);

/** Evaluările vechi (înainte de această regulă) aveau doar { mx, txt }: nu sunt o verificare completă. */
export function isAssessment(value) {
  return Boolean(value && typeof value === "object" && typeof value.status === "string" && DNS_STATUS_LABELS[value.status]);
}

/**
 * Pentru Admin: ce se păstrează neschimbat (MX / TXT / alte servicii) și ce înregistrări de site există deja
 * pe @ / www (le înlocuiește doar Adminul, la furnizorul DNS, după acordul furnizorului).
 */
export function dnsInventory(assessment, recommended = []) {
  if (!isAssessment(assessment)) return { preserve: [], conflicts: [] };
  const r = assessment.records;
  const preserve = [
    ...r.mx.map((m) => ({ type: "MX", name: "@", value: `${m.priority ?? ""} ${m.exchange}`.trim() })),
    ...r.txt.map((t) => ({ type: "TXT", name: "@", value: t })),
  ];
  const wantA = recommended.find((x) => x.type === "A")?.value;
  const wantCname = recommended.find((x) => x.type === "CNAME")?.value?.replace(/\.$/, "");
  const conflicts = [
    ...r.a.filter((ip) => ip !== wantA).map((ip) => ({ type: "A", name: "@", current: ip, replaceWith: wantA || null })),
    ...r.aaaa.map((ip) => ({ type: "AAAA", name: "@", current: ip, replaceWith: null })),
    ...r.wwwCname.filter((c) => c.replace(/\.$/, "") !== wantCname).map((c) => ({ type: "CNAME", name: "www", current: c, replaceWith: wantCname || null })),
    ...(r.wwwCname.length ? [] : r.wwwA.map((ip) => ({ type: "A", name: "www", current: ip, replaceWith: wantCname ? `CNAME ${wantCname}` : null }))),
  ];
  return { preserve, conflicts };
}
