// backend/src/services/fairReservationNotifications.js
//
// Notificări Admin pentru rezervările online ale catalogului târgului, prin infrastructura comună
// (createUserNotification + dedupeKey @unique => fără duplicate la retry / reîncărcare).
// Fără date personale ale clientului (nume / telefon) în notificări și emailuri.
// O eroare de notificare / email NU anulează operația (rezervarea e deja salvată).

import { prisma } from "../db.js";
import { createUserNotification } from "./notifications.js";
import { formatDateRo, formatLei, formatBucharestDateTime } from "../lib/fairCatalogFormat.js";

export const RESERVATION_ADMIN_LINK = (id) => `/admin?tab=artfestFair&section=reservations&reservation=${encodeURIComponent(id)}`;

const KINDS = {
  new: (r) => ({
    title: `Rezervare online nouă ${r.reference}`,
    body: `${r.itemCount || 0} produse · ${formatLei(r.totalCents)} · ridicare ${formatDateRo(r.pickupDate)}`,
  }),
  due_soon: (r) => ({
    title: `Rezervarea ${r.reference} expiră curând`,
    body: `Termen de ridicare: ${formatBucharestDateTime(r.pickupDeadlineAt)}`,
  }),
  expired: (r) => ({ title: `Rezervarea ${r.reference} a expirat`, body: "Produsele puse deoparte pot reveni la vânzare." }),
  canceled: (r) => ({ title: `Rezervarea ${r.reference} a fost anulată`, body: "Produsele puse deoparte pot reveni la vânzare." }),
  conflict: (r) => ({
    title: `Conflict de stoc: ${r.reference}`,
    body: "Unele produse rezervate nu mai sunt disponibile în cantitatea rezervată. Verifică rezervarea.",
  }),
};

async function activeAdmins(db) {
  return db.user.findMany({ where: { role: "ADMIN", status: "ACTIVE" }, select: { id: true }, take: 50 });
}

/**
 * Notificare în aplicație către fiecare Admin activ. `key` = cheia evenimentului (ex. „new”,
 * „due:<termen>”): aceeași cheie => o singură notificare per Admin.
 */
export async function notifyAdminsAboutReservation({ db = prisma, kind, reservation, key = kind, create = createUserNotification }) {
  try {
    const build = KINDS[kind];
    if (!build || !reservation?.id) return 0;
    const admins = await activeAdmins(db);
    const { title, body } = build(reservation);
    let created = 0;
    for (const admin of admins) {
      const n = await create(admin.id, {
        type: "system",
        title,
        body,
        link: RESERVATION_ADMIN_LINK(reservation.id),
        meta: { kind: `fair_reservation_${kind}`, reservationId: reservation.id, reference: reservation.reference },
        dedupeKey: `fair-res:${key}:${reservation.id}:${admin.id}`.slice(0, 190),
      });
      if (n) created += 1;
    }
    return created;
  } catch (error) {
    console.error("[fairReservation] notificare Admin eșuată:", error?.message || error);
    return 0;
  }
}

/**
 * Email către adresa configurată (FAIR_RESERVATION_NOTIFY_EMAIL), doar pentru solicitările noi.
 * Lipsa adresei / o eroare de trimitere nu blochează nimic. Conținut fără nume / telefon.
 */
export async function emailAdminAboutReservation({ reservation, env = process.env, send }) {
  const to = String(env.FAIR_RESERVATION_NOTIFY_EMAIL || "").trim();
  if (!to || !send) return { sent: false, reason: to ? "no_sender" : "not_configured" };
  try {
    const appUrl = String(env.APP_URL || "https://www.artfest.ro").replace(/\/+$/, "");
    await send({
      to,
      reference: reservation.reference,
      itemCount: reservation.itemCount || 0,
      totalLabel: formatLei(reservation.totalCents),
      pickupLabel: formatDateRo(reservation.pickupDate),
      paymentLabel: reservation.paymentMethod === "CARD_ON_PICKUP" ? "card la ridicare" : "numerar la ridicare",
      link: `${appUrl}${RESERVATION_ADMIN_LINK(reservation.id)}`,
      idempotencyKey: `fair-res-new-${reservation.id}`,
    });
    return { sent: true };
  } catch (error) {
    console.error("[fairReservation] email Admin eșuat:", error?.message || error);
    return { sent: false, reason: "send_failed" };
  }
}
