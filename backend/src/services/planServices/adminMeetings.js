// backend/src/services/planServices/adminMeetings.js
//
// Admin „Întâlniri și programări”: lista / calendarul programărilor și căutarea furnizorilor
// pentru o programare creată manual. Doar ADMIN (rutele verifică rolul).

import { prisma as defaultPrisma } from "../../db.js";
import { loadEffectivePlanResolver, planRights } from "../effectivePlan.js";
import { PlanServiceError, withPlanServiceTables } from "./common.js";
import { DOMAIN_STATUS_LABELS } from "./vendorPlanServices.js";

const STATUSES = ["SCHEDULED", "COMPLETED", "CANCELLED", "NO_ANSWER"];
const MAX_RANGE_DAYS = 120;

export async function listMeetingsAdmin({ db = defaultPrisma, from, to, status, vendorId, now = new Date() }) {
  return withPlanServiceTables(db, async () => {
    const start = from ? new Date(from) : new Date(now.getTime() - 7 * 864e5);
    const end = to ? new Date(to) : new Date(now.getTime() + 60 * 864e5);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) {
      throw new PlanServiceError(400, "invalid_period", "Perioada nu este validă.");
    }
    if (end - start > MAX_RANGE_DAYS * 864e5) throw new PlanServiceError(400, "period_too_long", `Perioada poate avea cel mult ${MAX_RANGE_DAYS} de zile.`);
    const statuses = String(status || "")
      .split(",")
      .filter((s) => STATUSES.includes(s));

    const meetings = await db.vendorMeeting.findMany({
      where: {
        startsAt: { gte: start, lt: end },
        ...(statuses.length ? { status: { in: statuses } } : {}),
        ...(vendorId ? { vendorId: String(vendorId) } : {}),
      },
      orderBy: { startsAt: "asc" },
      take: 1000,
      include: {
        vendor: { select: { id: true, displayName: true, user: { select: { email: true } } } },
        domainRequest: {
          select: { id: true, slot: true, status: true, preferredDomain: true, service: { select: { profile: { select: { displayName: true } } } } },
        },
      },
    });
    const planAt = await loadEffectivePlanResolver(meetings.map((m) => m.vendorId), { db, now });

    return meetings.map((m) => {
      const effective = planAt(m.vendorId);
      return {
        id: m.id,
        status: m.status,
        startsAt: m.startsAt,
        endsAt: m.endsAt,
        durationMinutes: m.durationMinutes,
        channel: m.channel,
        type: m.type,
        phone: m.phone,
        preferredDomain: m.preferredDomain || m.domainRequest?.preferredDomain || null,
        createdByRole: m.createdByRole,
        cancelledAt: m.cancelledAt,
        cancelledByRole: m.cancelledByRole,
        cancelReason: m.cancelReason,
        rescheduledFromId: m.rescheduledFromId,
        internalNotes: m.internalNotes,
        outcomeAt: m.outcomeAt,
        isPast: m.startsAt <= now,
        vendor: { id: m.vendor.id, name: m.vendor.displayName, email: m.vendor.user?.email || null },
        plan: { code: effective.planCode, name: effective.planName, isPaidPlan: planRights(effective).isPaidPlan },
        domainRequest: m.domainRequest
          ? {
              id: m.domainRequest.id,
              slot: m.domainRequest.slot,
              status: m.domainRequest.status,
              statusLabel: DOMAIN_STATUS_LABELS[m.domainRequest.status],
              store: m.domainRequest.service?.profile?.displayName || null,
            }
          : null,
      };
    });
  });
}

/** Căutare furnizori pentru programare manuală (nume magazin / email). */
export async function searchVendorsAdmin({ db = defaultPrisma, q, now = new Date() }) {
  const term = String(q || "").trim();
  if (term.length < 2) return [];
  const vendors = await db.vendor.findMany({
    where: {
      OR: [
        { displayName: { contains: term, mode: "insensitive" } },
        { user: { is: { email: { contains: term, mode: "insensitive" } } } },
        { services: { some: { profile: { is: { displayName: { contains: term, mode: "insensitive" } } } } } },
      ],
    },
    select: { id: true, displayName: true, phone: true, user: { select: { email: true, phone: true } }, billing: { select: { phone: true } } },
    take: 15,
  });
  const planAt = await loadEffectivePlanResolver(vendors.map((v) => v.id), { db, now });
  let requests = [];
  if (db.vendorDomainRequest) {
    requests = await db.vendorDomainRequest
      .findMany({ where: { vendorId: { in: vendors.map((v) => v.id) } }, select: { id: true, vendorId: true, slot: true, status: true } })
      .catch(() => []);
  }
  return vendors.map((v) => {
    const effective = planAt(v.id);
    return {
      id: v.id,
      name: v.displayName,
      email: v.user?.email || null,
      phone: v.phone || v.billing?.phone || v.user?.phone || "",
      plan: { code: effective.planCode, name: effective.planName },
      domainRequests: requests.filter((r) => r.vendorId === v.id).map((r) => ({ ...r, statusLabel: DOMAIN_STATUS_LABELS[r.status] })),
    };
  });
}
