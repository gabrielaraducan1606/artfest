// src/couriers/tracking/transferReleaseInput.js
//
// PREGĂTIT, NECONECTAT: datele unei livrări pentru services/transferReleasePolicy.js, DOAR din surse confirmate:
//  - ShipmentTrackingEvent.mappedStatus (statusMap-ul explicit al contului PLATFORM, scris doar cu ID-uri
//    confirmate de Sameday; implicit DELIVERED nu e mapat, deci livrarea nu poate fi „dovedită” automat);
//  - AWB-ul CURENT al livrării (CourierAwb CREATED legat de shipment): evenimentele unui AWB anulat nu contează;
//  - rambursările / disputele comenzii (OrderRefund activ sau reușit, Order.stripeDisputeStatus dacă există).
// Generarea AWB-ului NU e o dovadă. Nimic nu se scrie; nicio decizie nu se execută aici.
// Activarea (job + createOrderTransfer la RELEASE) cere TRANSFER_RELEASE_POLICY_ENABLED + reguli aprobate.

import { decideTransferRelease, releaseEventKey, transferReleaseConfig } from "../../services/transferReleasePolicy.js";

const OPEN_OR_DONE_REFUNDS = ["STARTED", "RECOVERING", "REFUNDING", "PENDING", "BLOCKED", "SUCCEEDED"];

/** Construiește intrarea politicii pentru o livrare (doar citiri). */
export async function loadTransferReleaseInput({ db, shipmentId }) {
  const shipment = await db.shipment.findUnique({
    where: { id: String(shipmentId) },
    select: {
      id: true, orderId: true, vendorId: true, status: true, direction: true, method: true, fulfillment: true, awb: true,
      order: { select: { id: true, paymentMethod: true, status: true, paidAt: true } },
    },
  });
  if (!shipment || shipment.direction !== "OUTBOUND") return null;

  const currentAwb = await db.courierAwb.findFirst({
    where: { shipmentId: shipment.id, status: "CREATED" },
    orderBy: { createdAt: "desc" },
    select: { id: true, awbNumber: true },
  });
  const trackingEvents = currentAwb
    ? await db.shipmentTrackingEvent.findMany({
        where: { shipmentId: shipment.id, courierAwbId: currentAwb.id, mappedStatus: { not: null } },
        select: { id: true, dedupeKey: true, mappedStatus: true, inReturn: true, occurredAt: true, createdAt: true, courierAwbId: true },
        orderBy: { createdAt: "asc" },
      })
    : [];
  const refunds = await db.orderRefund.count({ where: { orderId: shipment.orderId, status: { in: OPEN_OR_DONE_REFUNDS } } });

  return {
    order: shipment.order,
    shipment: { ...shipment, currentAwbId: currentAwb?.id || null },
    trackingEvents,
    incidents: { refund: refunds > 0 },
  };
}

/**
 * Decizia (fără efecte) pentru o livrare. `evidence` / `adminHold` / alte incidente le furnizează apelantul
 * (vânzător, Admin) - modelul lor de date nu există încă. Cheia de procesare evită dublarea pe același eveniment.
 */
export async function previewTransferRelease({ db, shipmentId, evidence = {}, adminHold = null, extraIncidents = {}, now = new Date(), config = transferReleaseConfig() }) {
  const input = await loadTransferReleaseInput({ db, shipmentId });
  if (!input) return null;
  const decision = decideTransferRelease({ ...input, evidence, adminHold, incidents: { ...input.incidents, ...extraIncidents }, now, config });
  const trigger = input.trackingEvents.find((e) => e.mappedStatus === "DELIVERED" && !e.inReturn) || null;
  return { ...decision, processingKey: releaseEventKey(shipmentId, trigger) };
}
