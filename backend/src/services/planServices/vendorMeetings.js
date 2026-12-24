// backend/src/services/planServices/vendorMeetings.js
//
// Discuțiile telefonice pentru domeniu și configurarea magazinului.
//
// Garanții:
//  - disponibilitatea se verifică DOAR în backend, în aceeași tranzacție cu scrierea, după un lock
//    tranzacțional pe calendar (pg_advisory_xact_lock): două cereri simultane pentru același interval
//    nu pot trece amândouă. Indexurile parțiale din migrație sunt a doua linie de apărare (P2002 -> 409);
//  - o singură programare activă (SCHEDULED) per solicitare de domeniu;
//  - furnizorul vede și modifică doar programările lui (vendorId din sesiune, nu din browser);
//  - doar intervale viitoare și libere; reprogramarea anulează rândul vechi și creează unul nou;
//  - programarea NU rezervă domeniul.
// Toate discuțiile sunt telefonice (channel PHONE). Calendarul are tipuri de întâlniri și un membru
// al echipei (hostUserId), ca alte calendare / tipuri să se poată adăuga fără schimbarea fluxului.

import { prisma as defaultPrisma } from "../../db.js";
import { loadEffectivePlanResolver, planRights } from "../effectivePlan.js";
import {
  DEFAULT_AVAILABILITY,
  DEFAULT_CALENDAR_KEY,
  DEFAULT_TIMEZONE,
  MEETING_TYPES,
  AvailabilitySchema,
  computeAvailableSlots,
  findSlot,
  normalizeAvailability,
} from "./meetingAvailability.js";
import { OPEN_DOMAIN_STATUSES, PlanServiceError, isP2002, normalizeDomain, normalizePhone, withPlanServiceTables } from "./common.js";
import { dispatchPlanServiceEvent } from "./planServiceNotifications.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const ACTIVE = "SCHEDULED";
const OUTCOMES = ["COMPLETED", "NO_ANSWER"];

const slotTaken = () =>
  new PlanServiceError(409, "slot_unavailable", "Intervalul ales nu mai este disponibil. Alege alt interval.");
const notFound = () => new PlanServiceError(404, "meeting_not_found", "Programarea nu există.");

/* ---------- calendar ---------- */

/** Calendarul implicit (creat la prima folosire cu programul luni-vineri 08:00-16:00). */
export async function getCalendar({ db = defaultPrisma, key = DEFAULT_CALENDAR_KEY } = {}) {
  return withPlanServiceTables(db, async () => {
    const found = await db.meetingCalendar.findUnique({ where: { key } });
    if (found) return found;
    if (key !== DEFAULT_CALENDAR_KEY) throw new PlanServiceError(404, "calendar_not_found", "Calendarul nu există.");
    try {
      return await db.meetingCalendar.create({
        data: {
          key,
          name: "Discuții telefonice: domeniu și magazin",
          meetingTypes: [...MEETING_TYPES],
          timezone: DEFAULT_TIMEZONE,
          availability: { ...DEFAULT_AVAILABILITY },
        },
      });
    } catch (error) {
      if (isP2002(error)) return db.meetingCalendar.findUnique({ where: { key } });
      throw error;
    }
  });
}

export function calendarView(calendar) {
  return {
    id: calendar.id,
    key: calendar.key,
    name: calendar.name,
    timezone: calendar.timezone,
    isActive: calendar.isActive,
    meetingTypes: calendar.meetingTypes,
    revision: calendar.revision,
    availability: normalizeAvailability(calendar.availability),
    updatedAt: calendar.updatedAt,
  };
}

/** Admin: salvează disponibilitatea, cu revizie (409 dacă altcineva a salvat între timp). */
export async function saveAvailability({ db = defaultPrisma, key = DEFAULT_CALENDAR_KEY, revision, availability, isActive, userId }) {
  const calendar = await getCalendar({ db, key });
  const parsed = AvailabilitySchema.safeParse(availability);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new PlanServiceError(400, "invalid_availability", issue?.message || "Configurația nu este validă.", { path: issue?.path });
  }
  const { count } = await db.meetingCalendar.updateMany({
    where: { id: calendar.id, revision: Number(revision) },
    data: {
      availability: parsed.data,
      ...(typeof isActive === "boolean" ? { isActive } : {}),
      revision: { increment: 1 },
      updatedById: userId ?? null,
    },
  });
  if (count !== 1) throw new PlanServiceError(409, "availability_conflict", "Programul a fost modificat între timp. Reîncarcă pagina.");
  return calendarView(await db.meetingCalendar.findUnique({ where: { id: calendar.id } }));
}

/* ---------- intervale ---------- */

const busyWhere = (calendarId, now, excludeId) => ({
  calendarId,
  status: ACTIVE,
  endsAt: { gt: now },
  ...(excludeId ? { id: { not: excludeId } } : {}),
});

async function freeSlots(db, calendar, now, { excludeMeetingId, fromYmd, toYmd } = {}) {
  if (!calendar.isActive) return [];
  const busy = await db.vendorMeeting.findMany({
    where: busyWhere(calendar.id, now, excludeMeetingId),
    select: { startsAt: true, endsAt: true },
  });
  return computeAvailableSlots({ availability: calendar.availability, timeZone: calendar.timezone, now, busy, fromYmd, toYmd });
}

/** Intervalele libere (fără date despre alte programări: doar orele). */
export async function listAvailableSlots({ db = defaultPrisma, now = new Date(), excludeMeetingId, fromYmd, toYmd } = {}) {
  const calendar = await getCalendar({ db });
  const days = await freeSlots(db, calendar, now, { excludeMeetingId, fromYmd, toYmd });
  const cfg = normalizeAvailability(calendar.availability);
  return { timezone: calendar.timezone, durationMinutes: cfg.durationMinutes, isActive: calendar.isActive, days };
}

/* ---------- eligibilitate furnizor ---------- */

async function vendorPlan(db, vendorId, now) {
  const planAt = await loadEffectivePlanResolver([vendorId], { db, now });
  const effective = planAt(vendorId);
  return { effective, rights: planRights(effective) };
}

/** Solicitarea de domeniu deschisă a furnizorului (sau cea cerută, dacă e a lui). */
async function vendorDomainRequest(db, vendorId, domainRequestId) {
  const where = domainRequestId ? { id: domainRequestId, vendorId } : { vendorId, status: { in: OPEN_DOMAIN_STATUSES } };
  const request = await db.vendorDomainRequest.findFirst({ where, orderBy: { slot: "asc" } });
  if (!request) {
    throw new PlanServiceError(409, "no_domain_request", "Programarea este disponibilă după activarea abonamentului Pro sau Business.");
  }
  if (!OPEN_DOMAIN_STATUSES.includes(request.status)) {
    throw new PlanServiceError(409, "domain_request_closed", "Configurarea domeniului este deja finalizată.");
  }
  return request;
}

/* ---------- scriere atomică ---------- */

async function lockCalendar(tx, calendarId) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`vendor-meeting-calendar:${calendarId}`}))`;
}

/**
 * Creează programarea (și, la reprogramare, anulează rândul vechi) într-o singură tranzacție.
 * @param {object} p
 * @param {"VENDOR"|"ADMIN"} p.role
 * @param {boolean} [p.outsideHours] doar Admin: ora stabilită telefonic, poate fi în afara programului
 */
async function writeMeeting(db, { calendar, vendorId, domainRequestId, startsAt, phone, preferredDomain, role, userId, rescheduleOf, outsideHours, notes, now }) {
  const cfg = normalizeAvailability(calendar.availability);
  const start = new Date(startsAt);
  if (Number.isNaN(start.getTime())) throw new PlanServiceError(400, "invalid_start", "Data sau ora nu sunt valide.");
  const duration = cfg.durationMinutes;
  const end = new Date(start.getTime() + duration * 60e3);

  try {
    return await db.$transaction(async (tx) => {
      await lockCalendar(tx, calendar.id);

      if (rescheduleOf) {
        const current = await tx.vendorMeeting.findUnique({ where: { id: rescheduleOf } });
        if (!current || current.status !== ACTIVE) throw new PlanServiceError(409, "meeting_not_active", "Programarea nu mai este activă.");
      }

      if (outsideHours) {
        if (start <= now) throw new PlanServiceError(400, "start_in_past", "Programarea trebuie să fie în viitor.");
        const clash = await tx.vendorMeeting.findFirst({
          where: { ...busyWhere(calendar.id, now, rescheduleOf), startsAt: { lt: end }, endsAt: { gt: start } },
          select: { id: true },
        });
        if (clash) throw slotTaken();
      } else {
        // aceeași regulă ca lista afișată, recalculată sub lock cu programările de acum
        const busy = await tx.vendorMeeting.findMany({
          where: busyWhere(calendar.id, now, rescheduleOf),
          select: { startsAt: true, endsAt: true },
        });
        const days = calendar.isActive
          ? computeAvailableSlots({ availability: cfg, timeZone: calendar.timezone, now, busy })
          : [];
        if (!findSlot(days, start)) throw slotTaken();
      }

      if (domainRequestId) {
        const other = await tx.vendorMeeting.findFirst({
          where: { domainRequestId, status: ACTIVE, ...(rescheduleOf ? { id: { not: rescheduleOf } } : {}) },
          select: { id: true, startsAt: true },
        });
        if (other && other.startsAt <= now) {
          throw new PlanServiceError(
            409,
            "previous_meeting_pending",
            "Discuția anterioară așteaptă actualizarea de către echipa Artfest. Te contactăm în cel mai scurt timp.",
            { meetingId: other.id }
          );
        }
        if (other) {
          throw new PlanServiceError(409, "already_scheduled", "Ai deja o discuție programată. O poți reprograma sau anula.", { meetingId: other.id });
        }
      }

      if (rescheduleOf) {
        await tx.vendorMeeting.update({
          where: { id: rescheduleOf },
          data: { status: "CANCELLED", cancelledAt: now, cancelledByRole: role, cancelReason: "reprogramată" },
        });
      }

      return tx.vendorMeeting.create({
        data: {
          calendarId: calendar.id,
          vendorId,
          domainRequestId: domainRequestId ?? null,
          type: "DOMAIN_SETUP",
          channel: "PHONE",
          status: ACTIVE,
          startsAt: start,
          endsAt: end,
          durationMinutes: duration,
          phone,
          preferredDomain,
          createdByRole: role,
          createdByUserId: userId ?? null,
          vendorConfirmedAt: role === "VENDOR" ? now : null,
          rescheduledFromId: rescheduleOf ?? null,
          internalNotes: notes ?? null,
        },
      });
    });
  } catch (error) {
    if (isP2002(error)) throw slotTaken();
    throw error;
  }
}

function parseContact({ phone, preferredDomain }) {
  const normalizedPhone = normalizePhone(phone);
  if (!normalizedPhone) throw new PlanServiceError(400, "invalid_phone", "Introdu un număr de telefon valid.");
  const domain = normalizeDomain(preferredDomain);
  if (domain === undefined) throw new PlanServiceError(400, "invalid_domain", "Domeniul preferat nu are un format valid (ex. atelierul-meu.ro).");
  return { phone: normalizedPhone, preferredDomain: domain };
}

/* ---------- furnizor ---------- */

/** Programare nouă făcută de furnizor. Cere abonament Pro/Business activ și solicitare de domeniu deschisă. */
export async function bookByVendor({ db = defaultPrisma, vendorId, userId, input, now = new Date(), deps = {} }) {
  return withPlanServiceTables(db, async () => {
    const { rights } = await vendorPlan(db, vendorId, now);
    if (!rights.isPaidPlan) throw new PlanServiceError(403, "plan_required", "Programarea este disponibilă pentru abonamentele Pro și Business.");
    const request = await vendorDomainRequest(db, vendorId, input.domainRequestId);
    const contact = parseContact(input);
    const calendar = await getCalendar({ db });
    const meeting = await writeMeeting(db, {
      calendar,
      vendorId,
      domainRequestId: request.id,
      startsAt: input.startsAt,
      ...contact,
      role: "VENDOR",
      userId,
      now,
    });
    if (contact.preferredDomain && !request.preferredDomain) {
      await db.vendorDomainRequest.updateMany({ where: { id: request.id, preferredDomain: null }, data: { preferredDomain: contact.preferredDomain } });
    }
    await dispatchPlanServiceEvent({ db, kind: "meeting_confirmed", refId: meeting.id, vendorId, now, deps });
    return meeting;
  });
}

async function ownActiveMeeting(db, vendorId, meetingId, now) {
  const meeting = await db.vendorMeeting.findFirst({ where: { id: meetingId, vendorId } });
  if (!meeting) throw notFound();
  if (meeting.status !== ACTIVE) throw new PlanServiceError(409, "meeting_not_active", "Programarea nu mai este activă.");
  if (meeting.startsAt <= now) throw new PlanServiceError(409, "meeting_started", "Discuția a început deja și nu mai poate fi modificată.");
  return meeting;
}

export async function rescheduleByVendor({ db = defaultPrisma, vendorId, userId, meetingId, input, now = new Date(), deps = {} }) {
  return withPlanServiceTables(db, async () => {
    const current = await ownActiveMeeting(db, vendorId, meetingId, now);
    const contact = parseContact({ phone: input.phone ?? current.phone, preferredDomain: input.preferredDomain ?? current.preferredDomain });
    const calendar = await db.meetingCalendar.findUnique({ where: { id: current.calendarId } });
    const meeting = await writeMeeting(db, {
      calendar,
      vendorId,
      domainRequestId: current.domainRequestId,
      startsAt: input.startsAt,
      ...contact,
      role: "VENDOR",
      userId,
      rescheduleOf: current.id,
      notes: current.internalNotes,
      now,
    });
    await dispatchPlanServiceEvent({ db, kind: "meeting_rescheduled", refId: meeting.id, vendorId, now, deps });
    return meeting;
  });
}

export async function cancelByVendor({ db = defaultPrisma, vendorId, meetingId, now = new Date(), deps = {} }) {
  return withPlanServiceTables(db, async () => {
    await ownActiveMeeting(db, vendorId, meetingId, now);
    return cancelMeeting({ db, meetingId, role: "VENDOR", reason: "anulată de furnizor", now, deps });
  });
}

async function cancelMeeting({ db, meetingId, role, reason, now, deps }) {
  const { count } = await db.vendorMeeting.updateMany({
    where: { id: meetingId, status: ACTIVE },
    data: { status: "CANCELLED", cancelledAt: now, cancelledByRole: role, cancelReason: reason?.slice(0, 500) || null },
  });
  if (count !== 1) throw new PlanServiceError(409, "meeting_not_active", "Programarea nu mai este activă.");
  const meeting = await db.vendorMeeting.findUnique({ where: { id: meetingId } });
  await dispatchPlanServiceEvent({ db, kind: "meeting_cancelled", refId: meeting.id, vendorId: meeting.vendorId, now, deps });
  return meeting;
}

/** Ce vede furnizorul: fără notițe interne și fără date despre alte programări. */
export function vendorMeetingView(meeting) {
  if (!meeting) return null;
  return {
    id: meeting.id,
    status: meeting.status,
    startsAt: meeting.startsAt,
    endsAt: meeting.endsAt,
    durationMinutes: meeting.durationMinutes,
    channel: meeting.channel,
    phone: meeting.phone,
    preferredDomain: meeting.preferredDomain,
    createdBy: meeting.createdByRole === "ADMIN" ? "artfest" : "vendor",
    cancelledAt: meeting.cancelledAt,
  };
}

/* ---------- Admin ---------- */

export async function createByAdmin({ db = defaultPrisma, adminUserId, input, now = new Date(), deps = {} }) {
  return withPlanServiceTables(db, async () => {
    const vendor = await db.vendor.findUnique({ where: { id: String(input.vendorId || "") }, select: { id: true } });
    if (!vendor) throw new PlanServiceError(404, "vendor_not_found", "Furnizorul nu există.");
    let domainRequestId = null;
    if (input.domainRequestId) {
      const request = await db.vendorDomainRequest.findFirst({ where: { id: input.domainRequestId, vendorId: vendor.id } });
      if (!request) throw new PlanServiceError(400, "invalid_domain_request", "Solicitarea nu aparține acestui furnizor.");
      domainRequestId = request.id;
    } else {
      const open = await db.vendorDomainRequest.findFirst({ where: { vendorId: vendor.id, status: { in: OPEN_DOMAIN_STATUSES } }, orderBy: { slot: "asc" } });
      domainRequestId = open?.id ?? null;
    }
    const contact = parseContact(input);
    const calendar = await getCalendar({ db });
    const meeting = await writeMeeting(db, {
      calendar,
      vendorId: vendor.id,
      domainRequestId,
      startsAt: input.startsAt,
      ...contact,
      role: "ADMIN",
      userId: adminUserId,
      outsideHours: input.outsideHours === true,
      notes: input.internalNotes ? String(input.internalNotes).slice(0, 5000) : null,
      now,
    });
    if (input.notifyVendor !== false) await dispatchPlanServiceEvent({ db, kind: "meeting_confirmed", refId: meeting.id, vendorId: vendor.id, now, deps });
    return meeting;
  });
}

export async function rescheduleByAdmin({ db = defaultPrisma, adminUserId, meetingId, input, now = new Date(), deps = {} }) {
  return withPlanServiceTables(db, async () => {
    const current = await db.vendorMeeting.findUnique({ where: { id: meetingId } });
    if (!current) throw notFound();
    if (current.status !== ACTIVE) throw new PlanServiceError(409, "meeting_not_active", "Programarea nu mai este activă.");
    const contact = parseContact({ phone: input.phone ?? current.phone, preferredDomain: input.preferredDomain ?? current.preferredDomain });
    const calendar = await db.meetingCalendar.findUnique({ where: { id: current.calendarId } });
    const meeting = await writeMeeting(db, {
      calendar,
      vendorId: current.vendorId,
      domainRequestId: current.domainRequestId,
      startsAt: input.startsAt,
      ...contact,
      role: "ADMIN",
      userId: adminUserId,
      rescheduleOf: current.id,
      outsideHours: input.outsideHours === true,
      notes: current.internalNotes,
      now,
    });
    if (input.notifyVendor !== false) await dispatchPlanServiceEvent({ db, kind: "meeting_rescheduled", refId: meeting.id, vendorId: meeting.vendorId, now, deps });
    return meeting;
  });
}

export async function cancelByAdmin({ db = defaultPrisma, meetingId, reason, notifyVendor = true, now = new Date(), deps = {} }) {
  return withPlanServiceTables(db, async () => {
    const meeting = await db.vendorMeeting.findUnique({ where: { id: meetingId } });
    if (!meeting) throw notFound();
    if (!notifyVendor) {
      const { count } = await db.vendorMeeting.updateMany({
        where: { id: meetingId, status: ACTIVE },
        data: { status: "CANCELLED", cancelledAt: now, cancelledByRole: "ADMIN", cancelReason: reason?.slice(0, 500) || null },
      });
      if (count !== 1) throw new PlanServiceError(409, "meeting_not_active", "Programarea nu mai este activă.");
      return db.vendorMeeting.findUnique({ where: { id: meetingId } });
    }
    return cancelMeeting({ db, meetingId, role: "ADMIN", reason, now, deps });
  });
}

/** Rezultatul discuției: Finalizată / Furnizorul nu a răspuns. Doar după începerea ei. */
export async function setOutcome({ db = defaultPrisma, meetingId, status, adminUserId, now = new Date() }) {
  return withPlanServiceTables(db, async () => {
    if (!OUTCOMES.includes(status)) throw new PlanServiceError(400, "invalid_status", "Status invalid.");
    const meeting = await db.vendorMeeting.findUnique({ where: { id: meetingId } });
    if (!meeting) throw notFound();
    if (meeting.startsAt > now) throw new PlanServiceError(409, "meeting_in_future", "Rezultatul se poate marca după ora programată.");
    if (!["SCHEDULED", ...OUTCOMES].includes(meeting.status)) throw new PlanServiceError(409, "meeting_cancelled", "Programarea este anulată.");
    return db.vendorMeeting.update({ where: { id: meetingId }, data: { status, outcomeAt: now, outcomeByUserId: adminUserId ?? null } });
  });
}

export async function updateNotes({ db = defaultPrisma, meetingId, notes }) {
  return withPlanServiceTables(db, async () => {
    const meeting = await db.vendorMeeting.findUnique({ where: { id: meetingId }, select: { id: true } });
    if (!meeting) throw notFound();
    return db.vendorMeeting.update({ where: { id: meetingId }, data: { internalNotes: notes ? String(notes).slice(0, 5000) : null } });
  });
}

/**
 * „Furnizori de contactat”: solicitare de domeniu nefinalizată, abonament eligibil și FĂRĂ
 * programare viitoare activă. O programare făcută de furnizor îl scoate din listă (fără sarcină
 * dublă); anularea îl readuce, cât timp solicitarea nu e rezolvată.
 */
export async function contactQueue({ db = defaultPrisma, now = new Date() } = {}) {
  return withPlanServiceTables(db, async () => {
    const requests = await db.vendorDomainRequest.findMany({
      where: { status: { in: OPEN_DOMAIN_STATUSES } },
      orderBy: { createdAt: "asc" },
      include: {
        vendor: { select: { id: true, displayName: true, phone: true, user: { select: { email: true, phone: true } } } },
        service: { select: { id: true, profile: { select: { displayName: true, slug: true } } } },
        meetings: { orderBy: { startsAt: "desc" }, select: { id: true, status: true, startsAt: true } },
      },
      take: 500,
    });
    const planAt = await loadEffectivePlanResolver(requests.map((r) => r.vendorId), { db, now });

    return requests
      .filter((r) => !r.meetings.some((m) => m.status === ACTIVE && m.startsAt > now))
      .map((r) => {
        const effective = planAt(r.vendorId);
        const rights = planRights(effective);
        const last = r.meetings[0] || null;
        return {
          domainRequestId: r.id,
          vendorId: r.vendorId,
          vendorName: r.vendor.displayName,
          phone: r.vendor.phone || r.vendor.user?.phone || null,
          email: r.vendor.user?.email || null,
          planCode: effective.planCode,
          planName: effective.planName,
          eligible: rights.isPaidPlan,
          requestStatus: r.status,
          slot: r.slot,
          preferredDomain: r.preferredDomain,
          store: r.service ? { id: r.service.id, name: r.service.profile?.displayName || null, slug: r.service.profile?.slug || null } : null,
          createdAt: r.createdAt,
          lastMeeting: last,
          // programare trecută rămasă „Programată”: Adminul trebuie să marcheze rezultatul
          needsOutcome: r.meetings.some((m) => m.status === ACTIVE && m.startsAt <= now),
        };
      })
      .filter((row) => row.eligible);
  });
}

export const MEETINGS_DAY_MS = DAY_MS;
