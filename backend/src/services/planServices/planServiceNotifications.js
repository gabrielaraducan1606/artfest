// backend/src/services/planServices/planServiceNotifications.js
//
// Emailurile și notificările in-app ale abonamentelor Pro/Business, FĂRĂ DUPLICATE:
//  - fiecare eveniment are o cheie (kind:refId) revendicată prin INSERT în PlanServiceDispatch
//    înainte de trimitere; al doilea apel (webhook repetat, dublu-click, job paralel) nu trimite;
//  - aceeași cheie e trimisă ca idempotencyKey la Resend, deci o reîncercare după un răspuns
//    pierdut nu dublează emailul;
//  - notificările in-app au dedupeKey unic;
//  - FAILED se reia de job (retryFailedPlanServiceEvents), de cel mult MAX_ATTEMPTS ori.
// Transportul de email e cel existent (lib/mailer.js), injectabil în teste (deps.mailer).

import { prisma as defaultPrisma } from "../../db.js";
import { offerPriceAt } from "../launchOffer.js";
import { OPEN_DOMAIN_STATUSES, isP2002 } from "./common.js";

const MAX_ATTEMPTS = 3;
const RETRY_AFTER_MS = 10 * 60 * 1000;
const PLAN_NAMES = { pro: "Pro", business: "Business" };
const DASHBOARD_PATH = "/desktop#magazin-independent";
const ADMIN_MEETINGS_PATH = "/admin/meetings";

const loadMailer = async (deps) => deps.mailer ?? (await import("../../lib/mailer.js"));

const formatLei = (cents) => `${(Number(cents || 0) / 100).toLocaleString("ro-RO", { maximumFractionDigits: 2 })} lei`;
const formatDay = (value) =>
  value ? new Date(value).toLocaleDateString("ro-RO", { timeZone: "Europe/Bucharest", day: "numeric", month: "long", year: "numeric" }) : "";

async function vendorContact(db, vendorId) {
  const vendor = await db.vendor.findUnique({
    where: { id: vendorId },
    select: { id: true, displayName: true, userId: true, user: { select: { id: true, email: true, firstName: true, status: true } } },
  });
  if (!vendor) return null;
  return {
    vendorId: vendor.id,
    userId: vendor.user?.id ?? vendor.userId ?? null,
    email: vendor.user?.status === "ACTIVE" ? vendor.user.email : null,
    recipientName: vendor.user?.firstName || vendor.displayName || "",
    vendorName: vendor.displayName || "Furnizor",
  };
}

async function activeAdmins(db) {
  return db.user.findMany({ where: { role: "ADMIN", status: "ACTIVE" }, select: { id: true }, take: 50 });
}

async function meetingContext(db, meetingId) {
  const meeting = await db.vendorMeeting.findUnique({
    where: { id: meetingId },
    include: { rescheduledFrom: { select: { startsAt: true } }, domainRequest: { select: { status: true } } },
  });
  if (!meeting) return null;
  return { meeting, when: meetingWhen(meeting.startsAt), previousWhen: meeting.rescheduledFrom ? meetingWhen(meeting.rescheduledFrom.startsAt) : null };
}

// același format ca lib/mailer.js -> formatMeetingWhenRo (fără a încărca mailerul doar pentru dată)
export function meetingWhen(value) {
  const d = new Date(value);
  return `${d.toLocaleDateString("ro-RO", { timeZone: "Europe/Bucharest", weekday: "long", day: "numeric", month: "long", year: "numeric" })}, ora ${d.toLocaleTimeString("ro-RO", { timeZone: "Europe/Bucharest", hour: "2-digit", minute: "2-digit" })}`;
}

/*
 * Constructorii: din refId -> ce se trimite. null = nimic de trimis (SKIPPED).
 * { email?: {...}, vendorNotification?: {...}, adminNotification?: {...} }
 */
const BUILDERS = {
  async subscription_welcome(db, refId) {
    const sub = await db.vendorSubscription.findUnique({ where: { id: refId }, include: { plan: true } });
    if (!sub) return null;
    const contact = await vendorContact(db, sub.vendorId);
    const planName = sub.plan?.name || PLAN_NAMES[sub.plan?.code] || "Pro";
    const domain = await db.vendorDomainRequest.findUnique({ where: { vendorId_slot: { vendorId: sub.vendorId, slot: 1 } } });
    const period = sub.meta?.period === "year" ? "anual" : "lunar";
    const priceCents = offerPriceAt(sub.meta?.offer, sub.plan?.code, sub.meta?.period, new Date()) ?? sub.meta?.priceCents;
    const domainNote =
      domain && !OPEN_DOMAIN_STATUSES.includes(domain.status)
        ? domain.status === "COMPLETED"
          ? `Domeniul tău${domain.configuredDomain ? ` ${domain.configuredDomain}` : ""} este deja configurat. Reactivarea abonamentului nu include un domeniu nou.`
          : "Pentru domeniu, echipa Artfest te poate ajuta la cerere, conform condițiilor planului."
        : null;
    return {
      email: contact?.email && {
        to: contact.email,
        userId: contact.userId,
        recipientName: contact.recipientName,
        planName,
        periodLabel: period,
        priceLabel: priceCents ? `${formatLei(priceCents)}/${sub.meta?.period === "year" ? "an" : "lună"}` : null,
        paidThrough: formatDay(sub.endAt),
        domainNote,
        path: DASHBOARD_PATH,
      },
      vendorNotification: contact && {
        vendorId: sub.vendorId,
        userId: contact.userId,
        title: `Bun venit în Artfest ${planName}!`,
        body: domainNote || "Echipa Artfest te va contacta pentru alegerea și configurarea domeniului. Poți programa și o discuție.",
        link: DASHBOARD_PATH,
      },
    };
  },

  async admin_domain_request(db, refId) {
    const request = await db.vendorDomainRequest.findUnique({
      where: { id: refId },
      include: { service: { select: { profile: { select: { displayName: true } } } } },
    });
    if (!request) return null;
    const contact = await vendorContact(db, request.vendorId);
    const planName = PLAN_NAMES[request.planCode] || request.planCode;
    const notifyEmail = String(process.env.SUBSCRIPTION_ADMIN_NOTIFY_EMAIL || "").trim();
    return {
      adminNotification: {
        title: `Solicitare nouă de domeniu: ${contact?.vendorName || "furnizor"}`,
        body: `Abonament ${planName} cu plata confirmată. Furnizorul așteaptă să fie contactat.`,
        link: `${ADMIN_MEETINGS_PATH}?tab=contact`,
      },
      email: notifyEmail
        ? {
            to: notifyEmail,
            userId: null,
            recipientName: "",
            vendorName: contact?.vendorName || "Furnizor",
            planName,
            storeName: request.service?.profile?.displayName || "",
            path: `${ADMIN_MEETINGS_PATH}?tab=contact`,
          }
        : null,
      emailKind: "admin_domain_request",
    };
  },

  async meeting_confirmed(db, refId) {
    return meetingBuilder(db, refId, "meeting_confirmed", {
      vendorTitle: "Discuția cu echipa Artfest este programată",
      adminTitle: "Programare nouă",
    });
  },
  async meeting_rescheduled(db, refId) {
    return meetingBuilder(db, refId, "meeting_rescheduled", {
      vendorTitle: "Discuția cu echipa Artfest a fost reprogramată",
      adminTitle: "Programare reprogramată",
    });
  },
  async meeting_cancelled(db, refId) {
    return meetingBuilder(db, refId, "meeting_cancelled", {
      vendorTitle: "Discuția cu echipa Artfest a fost anulată",
      adminTitle: "Programare anulată",
    });
  },
  // Administrare domenii: expirarea domeniului (refId = <domainId>:<YYYY-MM-DD expirare>:<30|15|7|0>).
  // Doar notificare în Admin (fără email): reînnoirea se plătește manual la RoTLD.
  async domain_expiry(db, refId) {
    const [domainId, , milestoneRaw] = String(refId).split(":");
    const domain = db.vendorDomain
      ? await db.vendorDomain.findUnique({ where: { id: domainId }, select: { id: true, hostname: true, expiresAt: true, techStatus: true, vendorId: true } })
      : null;
    if (!domain || domain.techStatus === "DISCONNECTED") return null;
    const contact = await vendorContact(db, domain.vendorId);
    const milestone = Number(milestoneRaw);
    const day = formatDay(domain.expiresAt);
    return {
      adminNotification: {
        title: milestone === 0 ? `Domeniu expirat: ${domain.hostname}` : `Domeniul ${domain.hostname} expiră în ${milestone} zile`,
        body:
          milestone === 0
            ? `A expirat pe ${day} și nu a fost introdusă o reînnoire. Furnizor: ${contact?.vendorName || "-"}.`
            : `Expiră pe ${day}. Verifică eligibilitatea reînnoirii și, după plata la RoTLD, introdu factura și noua dată. Furnizor: ${contact?.vendorName || "-"}.`,
        link: `/admin/domains?domain=${domain.id}`,
      },
    };
  },

  async meeting_reminder(db, refId) {
    const built = await meetingBuilder(db, refId, "meeting_reminder", { vendorTitle: "Reamintire: discuția cu echipa Artfest" });
    // reamintirea are sens doar pentru o discuție încă programată
    return built && built.meeting.status === "SCHEDULED" ? built : null;
  },
};

async function meetingBuilder(db, refId, kind, { vendorTitle, adminTitle }) {
  const ctx = await meetingContext(db, refId);
  if (!ctx) return null;
  const { meeting, when, previousWhen } = ctx;
  const contact = await vendorContact(db, meeting.vendorId);
  const byVendor = kind === "meeting_cancelled" ? meeting.cancelledByRole === "VENDOR" : meeting.createdByRole === "VENDOR";
  return {
    meeting,
    email: contact?.email && {
      to: contact.email,
      userId: contact.userId,
      recipientName: contact.recipientName,
      when,
      previousWhen,
      phone: meeting.phone,
      durationMinutes: meeting.durationMinutes,
      preferredDomain: meeting.preferredDomain,
      domainOpen: OPEN_DOMAIN_STATUSES.includes(meeting.domainRequest?.status),
      path: DASHBOARD_PATH,
    },
    vendorNotification: contact && {
      vendorId: meeting.vendorId,
      userId: contact.userId,
      title: vendorTitle,
      body: when,
      link: DASHBOARD_PATH,
    },
    // Adminul află doar de acțiunile furnizorului (pe ale lui le știe)
    adminNotification:
      adminTitle && byVendor && kind !== "meeting_reminder"
        ? { title: `${adminTitle}: ${contact?.vendorName || "furnizor"}`, body: when, link: `${ADMIN_MEETINGS_PATH}?meeting=${meeting.id}` }
        : null,
  };
}

async function notify(db, data) {
  try {
    await db.notification.create({ data });
  } catch (error) {
    if (!isP2002(error)) throw error;
  }
}

async function deliver({ db, key, kind, deps }) {
  const built = await BUILDERS[kind](db, (await db.planServiceDispatch.findUnique({ where: { key } })).refId);
  if (!built) return "SKIPPED";

  if (built.vendorNotification) {
    const { vendorId, userId, title, body, link } = built.vendorNotification;
    await notify(db, { vendorId, userId, type: "billing", title, body, link, dedupeKey: `${key}:vendor` });
  }
  if (built.adminNotification) {
    for (const admin of await activeAdmins(db)) {
      await notify(db, { userId: admin.id, type: "system", ...built.adminNotification, dedupeKey: `${key}:admin:${admin.id}` });
    }
  }
  if (built.email) {
    const mailer = await loadMailer(deps);
    const { to, userId, ...context } = built.email;
    await mailer.sendPlanServiceEmail({ to, userId, idempotencyKey: key, kind: built.emailKind || kind, ...context });
    return "SENT";
  }
  return built.vendorNotification || built.adminNotification ? "SENT" : "SKIPPED";
}

async function run({ db, key, kind, deps, now }) {
  try {
    const status = await deliver({ db, key, kind, deps });
    await db.planServiceDispatch.update({ where: { key }, data: { status, sentAt: status === "SENT" ? now : null, lastError: null } });
    return { status };
  } catch (error) {
    await db.planServiceDispatch
      .update({ where: { key }, data: { status: "FAILED", attempts: { increment: 1 }, lastError: String(error?.message || error).slice(0, 500) } })
      .catch(() => {});
    console.error("[plan services] notificarea nu a fost trimisă", { key, message: error?.message });
    return { status: "FAILED" };
  }
}

/**
 * Trimite O SINGURĂ DATĂ evenimentul (kind, refId). Nu aruncă.
 * @returns {Promise<{ status: "SENT" | "SKIPPED" | "FAILED" | "DUPLICATE" }>}
 */
export async function dispatchPlanServiceEvent({ db = defaultPrisma, kind, refId, vendorId = null, now = new Date(), deps = {} }) {
  if (!BUILDERS[kind] || !refId || !db?.planServiceDispatch) return { status: "SKIPPED" };
  const key = `${kind}:${refId}`;
  try {
    await db.planServiceDispatch.create({ data: { key, kind, refId, vendorId, status: "PENDING" } });
  } catch (error) {
    if (isP2002(error)) return { status: "DUPLICATE" };
    console.error("[plan services] evenimentul nu a fost înregistrat", { key, code: error?.code, message: error?.message });
    return { status: "FAILED" };
  }
  return run({ db, key, kind, deps, now });
}

/** Reia trimiterile eșuate (job). Aceeași cheie de idempotență -> fără email dublat. */
export async function retryFailedPlanServiceEvents({ db = defaultPrisma, now = new Date(), deps = {} } = {}) {
  const rows = await db.planServiceDispatch.findMany({
    where: { status: "FAILED", attempts: { lt: MAX_ATTEMPTS }, updatedAt: { lt: new Date(now.getTime() - RETRY_AFTER_MS) } },
    orderBy: { updatedAt: "asc" },
    take: 20,
  });
  const results = [];
  for (const row of rows) {
    // revendicare: un singur proces reia rândul
    const { count } = await db.planServiceDispatch.updateMany({ where: { key: row.key, status: "FAILED", updatedAt: row.updatedAt }, data: { status: "PENDING" } });
    if (count === 1) results.push(await run({ db, key: row.key, kind: row.kind, deps, now }));
  }
  return { retried: results.length, sent: results.filter((r) => r.status === "SENT").length };
}

export const PLAN_SERVICE_EVENT_KINDS = Object.freeze(Object.keys(BUILDERS));
