// src/features/planServices/planServicesView.js
//
// Textele și formatările pentru secțiunea „Magazin independent și domeniu” și pentru programări.
// Fără JSX și fără apeluri API. Starea, intervalele libere și drepturile vin de la server
// (GET /api/vendors/me/plan-services, backend/src/services/planServices/).

// aceeași formulare ca backend/src/services/planServices/common.js -> CONTACT_TEXT (testul le compară)
export const CONTACT_TEXT =
  "După activarea abonamentului, echipa Artfest te va contacta pentru alegerea și configurarea domeniului propriu, de luni până vineri, între orele 08:00 și 16:00. Dacă preferi, îți poți programa o discuție la o oră convenabilă pentru tine.";

export const TIME_ZONE = "Europe/Bucharest";

export const MEETING_NOTE = "Discuția este telefonică. Programarea nu reprezintă rezervarea domeniului.";

export const MEETING_STATUS_LABELS = {
  SCHEDULED: "Programată",
  COMPLETED: "Finalizată",
  CANCELLED: "Anulată",
  NO_ANSWER: "Nu am reușit să te contactăm",
};

export const DOMAIN_TONES = { OPEN: "info", IN_PROGRESS: "info", COMPLETED: "ok", CANCELLED: "muted" };

const dayFormat = new Intl.DateTimeFormat("ro-RO", { timeZone: TIME_ZONE, weekday: "long", day: "numeric", month: "long" });
const dayYearFormat = new Intl.DateTimeFormat("ro-RO", { timeZone: TIME_ZONE, weekday: "long", day: "numeric", month: "long", year: "numeric" });
const timeFormat = new Intl.DateTimeFormat("ro-RO", { timeZone: TIME_ZONE, hour: "2-digit", minute: "2-digit" });

const capitalize = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);

/** „Luni, 4 ianuarie 2027, ora 08:00” (ora României, indiferent de fusul browserului). */
export function formatMeetingWhen(value) {
  if (!value) return "";
  const d = new Date(value);
  return `${capitalize(dayYearFormat.format(d))}, ora ${timeFormat.format(d)}`;
}

export const formatTime = (value) => timeFormat.format(new Date(value));

/** Eticheta unei zile din lista serverului („YYYY-MM-DD” local) -> „Luni, 4 ianuarie”. */
export function formatDayLabel(ymd) {
  const [y, m, d] = ymd.split("-").map(Number);
  // amiaza UTC cade în aceeași zi calendaristică în România
  return capitalize(dayFormat.format(new Date(Date.UTC(y, m - 1, d, 12))));
}

/** Zilele cu intervale libere, pentru selectorul de zi. */
export function dayOptions(days = []) {
  return days.filter((d) => d.slots?.length).map((d) => ({ value: d.date, label: `${formatDayLabel(d.date)} (${d.slots.length} intervale)` }));
}

export function slotsForDay(days = [], ymd) {
  return days.find((d) => d.date === ymd)?.slots || [];
}

/** Validare minimă în browser; regula finală e în backend. */
export function validatePhone(value) {
  const raw = String(value || "").trim();
  if (!raw) return "Introdu numărul de telefon.";
  if (!/^\+?[\d\s().-]+$/.test(raw)) return "Numărul de telefon poate conține doar cifre, spații și „+”.";
  const digits = raw.replace(/\D/g, "").length;
  return digits < 9 || digits > 15 ? "Numărul de telefon nu pare complet." : "";
}

/**
 * Ce afișează secțiunea din dashboard, din răspunsul serverului.
 * @returns {{ mode: "unavailable"|"basic"|"paid", ... }}
 */
export function describeSection(data) {
  if (!data) return { mode: "loading" };
  if (!data.plan?.isPaidPlan) return { mode: "basic" };
  if (data.available === false) return { mode: "unavailable", planName: data.plan.name };
  const domain = data.domainRequests?.[0] || null;
  return {
    mode: "paid",
    planName: data.plan.name,
    welcome: `Bun venit în Artfest ${data.plan.name}!`,
    domain,
    extraDomains: (data.domainRequests || []).slice(1),
    meeting: data.meeting,
    meetingIsPast: Boolean(data.meetingIsPast),
    canSchedule: Boolean(data.canSchedule),
    showContactText: Boolean(domain && ["OPEN", "IN_PROGRESS"].includes(domain.status)),
  };
}

export const errorMessage = (e, fallback = "Operațiunea nu a reușit. Încearcă din nou.") => e?.data?.message || e?.message || fallback;
