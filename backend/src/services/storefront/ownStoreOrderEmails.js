// backend/src/services/storefront/ownStoreOrderEmails.js
//
// Confirmarea plății către cumpărătorul unei comenzi de pe site-ul propriu (salesChannel = OWN_STORE), după
// ce webhook-ul Stripe a marcat comanda plătită. Non-blocant și o singură dată per comandă (EmailLog id fix).
// Comenzile marketplace nu sunt atinse: confirmarea lor pleacă la plasare, ca înainte.

import { prisma as defaultPrisma } from "../../db.js";
import { buyerBrand } from "./buyerBrand.js";

export async function notifyOwnStorePaymentConfirmed({ orderId, prisma = defaultPrisma, send = null }) {
  try {
    const order = await prisma.order.findUnique({
      where: { id: String(orderId) },
      select: {
        id: true, orderNumber: true, total: true, currency: true, status: true, paidAt: true, salesChannel: true,
        customerName: true, customerEmail: true, shippingAddress: true,
      },
    });
    if (!order?.paidAt || order.status === "CANCELLED") return null;
    const brand = await buyerBrand(order, { db: prisma });
    if (!brand.ownStore) return null;
    const to = [order.customerEmail, order.shippingAddress?.email].find((email) => email && !String(email).endsWith("@deleted.local"));
    if (!to) return null;
    const sender = send || (await import("../../lib/mailer.js")).sendOwnStorePaymentConfirmedEmail;
    return await sender({ to, order, brand });
  } catch (error) {
    console.error("[own store] confirmarea plății nu a fost trimisă:", orderId, error?.message || error);
    return null;
  }
}
