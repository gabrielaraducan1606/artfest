// backend/src/services/planServices/planServiceJobs.js
//
// Job periodic (server.js, la 10 minute) - PORNEȘTE DOAR cu PLAN_SERVICES_JOBS_ENABLED=true:
//  - reamintirea dinaintea discuției (o singură dată per programare, cheie meeting_reminder:<id>);
//  - reluarea emailurilor / notificărilor eșuate;
//  - recuperarea solicitărilor de domeniu pentru plățile sincronizate înaintea migrației;
//  - notificările Admin de expirare a domeniilor (30 / 15 / 7 zile, la expirare), o singură dată fiecare.
// Fără migrație aplicată nu face nimic.

import { prisma as defaultPrisma } from "../../db.js";
import { planServiceTablesReady } from "./common.js";
import { reconcileDomainRequests } from "./domainRequests.js";
import { runDomainExpiryNotifications } from "../domains/domainService.js";
import { dispatchPlanServiceEvent, retryFailedPlanServiceEvents } from "./planServiceNotifications.js";

const HOUR = 60 * 60 * 1000;
// reamintire cu cel mult 24h înainte; nu și pentru discuțiile programate cu mai puțin de 12h înainte
// (confirmarea tocmai a fost trimisă) și nici cu mai puțin de 30 de minute înainte de începere
export const REMINDER_WINDOW_MS = 24 * HOUR;
export const REMINDER_MIN_LEAD_MS = 12 * HOUR;
export const REMINDER_LATEST_MS = 30 * 60 * 1000;

export async function runMeetingReminders({ db = defaultPrisma, now = new Date(), deps = {} } = {}) {
  const candidates = await db.vendorMeeting.findMany({
    where: {
      status: "SCHEDULED",
      startsAt: { gt: new Date(now.getTime() + REMINDER_LATEST_MS), lte: new Date(now.getTime() + REMINDER_WINDOW_MS) },
    },
    select: { id: true, vendorId: true, startsAt: true, createdAt: true },
    take: 200,
  });
  let sent = 0;
  for (const meeting of candidates) {
    if (meeting.startsAt.getTime() - meeting.createdAt.getTime() < REMINDER_MIN_LEAD_MS) continue;
    const result = await dispatchPlanServiceEvent({ db, kind: "meeting_reminder", refId: meeting.id, vendorId: meeting.vendorId, now, deps });
    if (result.status === "SENT") sent += 1;
  }
  return { candidates: candidates.length, sent };
}

export async function runPlanServiceJobs({ db = defaultPrisma, now = new Date(), deps = {} } = {}) {
  if (!(await planServiceTablesReady(db))) return { skipped: "tables_missing" };
  const reminders = await runMeetingReminders({ db, now, deps });
  const retries = await retryFailedPlanServiceEvents({ db, now, deps });
  const domains = await reconcileDomainRequests({ db, now, deps });
  const domainExpiry = await runDomainExpiryNotifications({ db, now, deps });
  return { reminders, retries, domains, domainExpiry };
}
