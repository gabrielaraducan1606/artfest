// src/services/transferReleasePolicy.js
//
// ARHITECTURĂ PREGĂTITĂ, NECONECTATĂ: politica momentului în care plata unei livrări CARD devine transferabilă
// către vânzător. Azi transferul pleacă la confirmarea plății (webhook) și ASA RĂMÂNE: niciun flux nu importă
// acest modul pentru decizie. Activarea cere integrarea Sameday finalizată (statusMap confirmat pentru DELIVERED)
// și aprobarea regulilor comerciale (termenele de mai jos sunt o ciornă).
//
// Principii:
//  - generarea AWB NU e dovadă de expediere; contează doar evenimentele CONFIRMATE ale curierului
//    (ShipmentTrackingEvent.mappedStatus, din statusMap-ul explicit al contului) sau dovezi verificabile;
//  - nimic nu rămâne blocat pe termen nedeterminat: fiecare regulă are un termen de decontare, după care
//    transferul pleacă dacă nu există un incident deschis; un incident trece la Admin, cu termen de decizie;
//  - comenzile plătite înainte de START (sau fără politică activă) păstrează fluxul istoric (LEGACY);
//  - decizia e pură (fără scrieri, fără Stripe); executarea rămâne createOrderTransfer (blocare pe comandă,
//    cheie unică comandă+vânzător+plată, idempotentă), deci un eveniment repetat nu creează al doilea transfer.

export const TRANSFER_RELEASE_RULE_VERSION = "2027-draft-1";

const DAY = 24 * 60 * 60 * 1000;

/** Termene propuse (zile), de aprobat. */
export const RELEASE_RULES = Object.freeze({
  ARTFEST_SAMEDAY: Object.freeze({
    trigger: "DELIVERED confirmat de curier",
    evidence: ["eveniment Sameday DELIVERED (statusMap confirmat)", "AWB curent al livrării"],
    afterTriggerDays: 0,
    adminReviewAfterDays: 10, // fără predare/livrare confirmată la 10 zile de la plată -> Admin
    settlementDeadlineDays: 30, // termen maxim de la plată, dacă nu există incident
  }),
  VENDOR_COURIER: Object.freeze({
    trigger: "livrare marcată de vânzător cu număr de urmărire",
    evidence: ["curier + număr AWB introduse de vânzător", "dată de livrare marcată", "fără reclamație în perioada de așteptare"],
    afterTriggerDays: 3,
    adminReviewAfterDays: 14,
    settlementDeadlineDays: 30,
  }),
  PICKUP: Object.freeze({
    trigger: "ridicare personală confirmată",
    evidence: ["confirmarea cumpărătorului sau codul de ridicare introdus de vânzător", "data ridicării"],
    afterTriggerDays: 1,
    adminReviewAfterDays: 14,
    settlementDeadlineDays: 30,
  }),
  PERSONALIZED: Object.freeze({
    trigger: "livrare confirmată (curier sau ridicare), după regula livrării",
    evidence: ["dovada livrării, ca mai sus", "confirmarea personalizării de către cumpărător (fișierele/textul aprobat)"],
    afterTriggerDays: 0,
    adminReviewAfterDays: 30, // execuția durează: termenul pornește de la plată, dar e mai lung
    settlementDeadlineDays: 45,
  }),
  EVENT_SERVICE: Object.freeze({
    trigger: "data evenimentului trecută",
    evidence: ["data evenimentului din comandă", "fără reclamație în perioada de așteptare"],
    afterTriggerDays: 2,
    adminReviewAfterDays: null, // depinde de data evenimentului
    settlementDeadlineDays: null, // eveniment + 7 zile
  }),
});

const INCIDENT_SHIPMENT_STATUSES = ["REFUSED", "RETURNED", "CANCELLED"];

export function transferReleaseConfig(env = process.env) {
  const enabled = String(env.TRANSFER_RELEASE_POLICY_ENABLED || "").trim().toLowerCase() === "true";
  const startAt = env.TRANSFER_RELEASE_POLICY_START_AT ? new Date(env.TRANSFER_RELEASE_POLICY_START_AT) : null;
  const validStart = startAt && !Number.isNaN(startAt.getTime()) ? startAt : null;
  // activarea cere și integrarea Sameday confirmată; până atunci politica nu se aplică nicăieri
  return { enabled: Boolean(enabled && validStart), startAt: validStart, ruleVersion: TRANSFER_RELEASE_RULE_VERSION };
}

/** Tipul de regulă al unei livrări. */
export function releaseKind(shipment = {}) {
  if (shipment.isEventService || shipment.eventDate) return "EVENT_SERVICE";
  if (shipment.hasPersonalization) return "PERSONALIZED";
  if (shipment.pickup || shipment.deliveryMethod === "PICKUP") return "PICKUP";
  if (String(shipment.fulfillment || "").toUpperCase() === "ARTFEST_SAMEDAY") return "ARTFEST_SAMEDAY";
  return "VENDOR_COURIER";
}

/** Momentul declanșator dovedit, sau null. Doar evenimente confirmate (aplicate sau nu în status). */
export function releaseTrigger({ kind, shipment = {}, trackingEvents = [], evidence = {}, personalizationBase = null }) {
  const confirmed = (status) =>
    trackingEvents
      .filter((e) => e.mappedStatus === status && !e.inReturn && (!shipment.currentAwbId || !e.courierAwbId || e.courierAwbId === shipment.currentAwbId))
      .map((e) => new Date(e.occurredAt || e.createdAt))
      .sort((a, b) => a - b)[0] || null;

  switch (kind) {
    case "ARTFEST_SAMEDAY":
      return confirmed("DELIVERED");
    case "VENDOR_COURIER":
      return evidence.trackingNumber && evidence.courierName && evidence.deliveredAt ? new Date(evidence.deliveredAt) : null;
    case "PICKUP":
      return evidence.pickupConfirmedAt ? new Date(evidence.pickupConfirmedAt) : null;
    case "PERSONALIZED": {
      if (!evidence.personalizationApprovedAt) return null;
      const base = personalizationBase || (String(shipment.fulfillment || "").toUpperCase() === "ARTFEST_SAMEDAY" ? "ARTFEST_SAMEDAY" : evidence.pickupConfirmedAt ? "PICKUP" : "VENDOR_COURIER");
      return releaseTrigger({ kind: base, shipment, trackingEvents, evidence });
    }
    case "EVENT_SERVICE":
      return shipment.eventDate ? new Date(shipment.eventDate) : null;
    default:
      return null;
  }
}

/**
 * Decizia pentru o livrare plătită cu cardul. Fără efecte.
 * @returns {{ state: "LEGACY"|"RELEASE"|"WAIT"|"ADMIN_REVIEW"|"HOLD"|"NOT_TRANSFERABLE", reason: string,
 *             kind?: string, releaseAt?: Date|null, deadline?: Date|null, ruleVersion: string }}
 */
export function decideTransferRelease({ order, shipment, trackingEvents = [], evidence = {}, incidents = {}, adminHold = null, now = new Date(), config = transferReleaseConfig() }) {
  const base = { ruleVersion: config.ruleVersion };
  const paidAt = order?.paidAt ? new Date(order.paidAt) : null;
  if (!paidAt || String(order?.paymentMethod || "").toUpperCase() !== "CARD") return { ...base, state: "NOT_TRANSFERABLE", reason: "not_paid_by_card" };
  // fluxul istoric: politica oprită sau comanda plătită înainte de START
  if (!config.enabled || paidAt < config.startAt) return { ...base, state: "LEGACY", reason: "historical_flow" };

  if (order.status === "CANCELLED" || INCIDENT_SHIPMENT_STATUSES.includes(shipment?.status)) return { ...base, state: "NOT_TRANSFERABLE", reason: "order_or_shipment_closed" };
  if (incidents.refund || incidents.dispute) return { ...base, state: "NOT_TRANSFERABLE", reason: incidents.dispute ? "payment_disputed" : "refund_exists" };

  const kind = releaseKind(shipment);
  const rule = RELEASE_RULES[kind];
  const trigger = releaseTrigger({ kind, shipment, trackingEvents, evidence });
  const releaseAt = trigger ? new Date(trigger.getTime() + rule.afterTriggerDays * DAY) : null;
  const deadline =
    kind === "EVENT_SERVICE"
      ? shipment.eventDate ? new Date(new Date(shipment.eventDate).getTime() + 7 * DAY) : null
      : new Date(paidAt.getTime() + rule.settlementDeadlineDays * DAY);

  // incident deschis (reclamație, retur cerut) sau blocare Admin: decide Adminul, cu termen
  if (adminHold?.active) {
    const until = adminHold.until ? new Date(adminHold.until) : null;
    if (!until || until > now) return { ...base, state: "HOLD", reason: adminHold.reason || "admin_hold", kind, releaseAt, deadline: until };
  }
  if (incidents.complaint || incidents.returnRequested) return { ...base, state: "ADMIN_REVIEW", reason: incidents.complaint ? "customer_complaint" : "return_requested", kind, releaseAt, deadline };

  if (releaseAt && releaseAt <= now) return { ...base, state: "RELEASE", reason: "trigger_confirmed", kind, releaseAt, deadline };
  // fără blocare pe termen nedeterminat: la termen, fără incident, transferul pleacă
  if (deadline && deadline <= now) return { ...base, state: "RELEASE", reason: "settlement_deadline_reached", kind, releaseAt, deadline };
  if (!trigger && kind !== "EVENT_SERVICE" && rule.adminReviewAfterDays != null && paidAt.getTime() + rule.adminReviewAfterDays * DAY <= now) {
    return { ...base, state: "ADMIN_REVIEW", reason: "no_confirmed_delivery", kind, releaseAt, deadline };
  }
  return { ...base, state: "WAIT", reason: trigger ? "waiting_period" : "waiting_for_evidence", kind, releaseAt, deadline };
}

/**
 * Cheia de procesare a unui eveniment de curier pentru eliberare: același eveniment (dedupeKey din
 * ShipmentTrackingEvent) nu declanșează de două ori. Transferul însuși e unic per comandă+vânzător+plată.
 */
export const releaseEventKey = (shipmentId, trackingEvent) => `release:${shipmentId}:${trackingEvent?.dedupeKey || trackingEvent?.id || "deadline"}`;
