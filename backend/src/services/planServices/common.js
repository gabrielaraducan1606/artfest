// backend/src/services/planServices/common.js
//
// Elemente comune pentru serviciile incluse în abonamentele Pro/Business
// (solicitări de domeniu, discuții telefonice, Admin).

// textul afișat înainte de plată, în dashboard și în emailul de bun venit (aceeași formulare peste tot;
// frontend: features/planServices/planServicesTexts.js, mailer: PLAN_SERVICE_CONTACT_TEXT - testele le compară)
export const CONTACT_TEXT =
  "După activarea abonamentului, echipa Artfest te va contacta pentru alegerea și configurarea domeniului propriu, de luni până vineri, între orele 08:00 și 16:00. Dacă preferi, îți poți programa o discuție la o oră convenabilă pentru tine.";

export const PAID_PLAN_CODES = Object.freeze(["pro", "business"]);
// statusurile unui abonament plătit cu prima plată confirmată (grația inclusă)
export const PAID_LIVE_STATUSES = Object.freeze(["active", "canceled_at_period_end", "past_due"]);
export const OPEN_DOMAIN_STATUSES = Object.freeze(["OPEN", "IN_PROGRESS"]);
// regula comercială stabilită: Pro 1 domeniu, Business maximum 3 (unul pe magazin eligibil)
export const MAX_DOMAINS_BY_PLAN = Object.freeze({ pro: 1, business: 3 });

export class PlanServiceError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export const unavailable = () =>
  new PlanServiceError(503, "plan_services_unavailable", "Funcția nu este disponibilă momentan (migrația bazei de date nu este aplicată).");

/** Migrația neaplicată (P2021 / P2022) sau client Prisma negenerat: 503 clar, nu eroare de server. */
export async function withPlanServiceTables(db, run) {
  if (!db?.vendorDomainRequest || !db?.vendorMeeting) throw unavailable();
  try {
    return await run();
  } catch (error) {
    if (error?.code === "P2021" || error?.code === "P2022") throw unavailable();
    throw error;
  }
}

export async function planServiceTablesReady(db) {
  try {
    await withPlanServiceTables(db, () => db.vendorDomainRequest.findFirst({ select: { id: true } }));
    return true;
  } catch (error) {
    if (error instanceof PlanServiceError) return false;
    throw error;
  }
}

/** Telefon: cifre, spații, „-”, „.”, paranteze și „+” la început; 9-15 cifre. */
export function normalizePhone(value) {
  const raw = String(value ?? "").trim();
  if (!raw || raw.length > 32 || !/^\+?[\d\s().-]+$/.test(raw)) return null;
  const digits = raw.replace(/\D/g, "");
  if (digits.length < 9 || digits.length > 15) return null;
  return (raw.startsWith("+") ? "+" : "") + digits;
}

/**
 * Domeniul preferat: doar formatul (fără verificare de disponibilitate, fără WHOIS).
 * Se acceptă și fără extensie („atelierul-meu” -> „atelierul-meu.ro”).
 */
export function normalizeDomain(value) {
  const raw = String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/\/.*$/, "");
  if (!raw) return null;
  const domain = raw.includes(".") ? raw : `${raw}.ro`;
  const labels = domain.split(".");
  const ok =
    domain.length <= 253 &&
    labels.length >= 2 &&
    labels.every((l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l)) &&
    /^[a-z]{2,24}$/.test(labels.at(-1));
  return ok ? domain : undefined; // undefined = invalid, null = gol
}

export const isP2002 = (error) => error?.code === "P2002";
