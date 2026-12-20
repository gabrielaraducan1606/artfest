// src/services/orderPaymentBlock.js
//
// Când NU se procesează o plată CARD (fără PAID, fără transfer): comanda e CANCELLED sau are o livrare
// OUTBOUND REFUSED / RETURNED. Funcție pură, folosită de webhook, checkout și orderFinance.js.

const CANCELLED_SHIPMENT_STATUSES = ["REFUSED", "RETURNED"];

/*
 * `order` trebuie încărcat cu `shipments` (id, status, direction).
 * Întoarce null dacă plata poate fi procesată normal.
 */
export function getOrderPaymentBlockReason({ order }) {
  if (String(order?.status || "").toUpperCase() === "CANCELLED") {
    return "order_cancelled";
  }

  const outbound = (order?.shipments || []).filter(
    (shipment) => String(shipment?.direction || "OUTBOUND") !== "RETURN"
  );

  if (
    outbound.some((shipment) =>
      CANCELLED_SHIPMENT_STATUSES.includes(
        String(shipment?.status || "").toUpperCase()
      )
    )
  ) {
    return "shipment_cancelled";
  }

  return null;
}

/** Nota Admin lăsată de o rambursare a versiunii anterioare, care nu avea operațiuni salvate. */
export const REFUNDED_BEFORE = /Refund Stripe re_|rambursată automat/;

/**
 * Starea rambursării integrale pentru client: "SUCCEEDED" | "PENDING" | "REVIEW" | null. Doar date din Neon.
 * null = fără rambursare; comenzile rambursate de versiunea anterioară au doar nota Admin.
 */
export async function customerRefundStatus(prisma, order) {
  if (String(order.paymentMethod).toUpperCase() !== "CARD" || !order.paidAt) return null;
  const rows = await prisma.orderRefund.findMany({ where: { orderId: order.id, scope: "FULL", status: { not: "CANCELLED" } }, orderBy: { createdAt: "desc" } });
  if (rows.length) return ["SUCCEEDED", "PENDING"].includes(rows[0].status) ? rows[0].status : "REVIEW";
  return REFUNDED_BEFORE.test(order.adminNotes || "") ? "SUCCEEDED" : null;
}
