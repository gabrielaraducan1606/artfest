// backend/src/services/storefrontAccounts/vendorStoreCustomers.js
//
// „Clienții mei” (dashboard vânzător, Business): clienții cu cont ai magazinelor independente ale ACESTUI vânzător,
// separat pe magazin. Doar citire. Un vânzător nu vede niciodată clienții altui vânzător (filtru vendorId pe fiecare
// interogare + magazinul trebuie să fie al lui).
//
// Valoarea comenzilor (regula, explicită):
//   - comenzi valide = cele legate de cont, NEanulate (status != CANCELLED);
//   - valoare = suma totalurilor comenzilor valide - rambursările REUȘITE (OrderRefund status SUCCEEDED) pe ele;
//   - comenzile anulate se numără separat și nu intră în valoare (o comandă plătită și anulată e rambursată integral).
// Comenzile fără cont (guest) NU sunt atribuite clienților, nici după email.
import { prisma as defaultPrisma } from "../../db.js";
import { getEffectivePlan } from "../effectivePlan.js";
import { customerAccountRights, customerAccountsEnabled } from "./storefrontCustomerAccounts.js";

export class StoreCustomersError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const cents = (n) => Math.round(Number(n || 0) * 100);

/** Agregarea comenzilor pe client (exportată pentru teste). */
export function aggregateCustomerOrders(orders = [], refunds = []) {
  const refundedByOrder = new Map();
  for (const r of refunds) {
    if (r.status !== "SUCCEEDED") continue;
    refundedByOrder.set(r.orderId, (refundedByOrder.get(r.orderId) || 0) + Number(r.amountCents || 0));
  }
  const byCustomer = new Map();
  for (const o of orders) {
    const id = o.storefrontCustomerId;
    if (!id) continue;
    const agg = byCustomer.get(id) || { ordersCount: 0, cancelledCount: 0, valueCents: 0, refundedCents: 0, lastOrderAt: null };
    if (o.status === "CANCELLED") agg.cancelledCount += 1;
    else {
      agg.ordersCount += 1;
      const refunded = Math.min(refundedByOrder.get(o.id) || 0, cents(o.total));
      agg.valueCents += cents(o.total) - refunded;
      agg.refundedCents += refunded;
    }
    if (!agg.lastOrderAt || new Date(o.createdAt) > new Date(agg.lastOrderAt)) agg.lastOrderAt = o.createdAt;
    byCustomer.set(id, agg);
  }
  return byCustomer;
}

export function createVendorStoreCustomers({ db = defaultPrisma, env = process.env, loadPlan = (vendorId) => getEffectivePlan(vendorId, { db }) } = {}) {
  async function access(vendorId) {
    if (!customerAccountsEnabled(env) || !db.storefrontCustomer) throw new StoreCustomersError(404, "not_found", "Funcționalitatea nu este disponibilă.");
    const { mode } = customerAccountRights(await loadPlan(vendorId));
    // după trecerea pe alt plan datele rămân și se pot consulta; conturile noi doar pe Business
    return { business: mode === "full" };
  }

  async function stores(vendorId) {
    // magazinele independente ale vânzătorului (serviciile lui cu Store Builder), inclusiv cele nepublicate acum
    const rows = await db.vendorService.findMany({ where: { vendorId: String(vendorId), independentStore: { isNot: null } }, select: { id: true, title: true } }).catch(() => []);
    return rows.map((r) => ({ serviceId: r.id, name: r.title || "Magazin" }));
  }

  async function list(vendorId, { serviceId = null, q = "", page = 1, pageSize = 25 } = {}) {
    const { business } = await access(vendorId);
    const own = await stores(vendorId);
    if (serviceId && !own.some((s) => s.serviceId === String(serviceId))) throw new StoreCustomersError(404, "store_not_found", "Magazinul nu a fost găsit.");
    const term = String(q || "").trim().slice(0, 100);
    const where = {
      vendorId: String(vendorId),
      status: "ACTIVE",
      ...(serviceId ? { serviceId: String(serviceId) } : {}),
      ...(term ? { OR: [{ name: { contains: term, mode: "insensitive" } }, { email: { contains: term, mode: "insensitive" } }, { phone: { contains: term } }] } : {}),
    };
    const size = Math.min(Math.max(Number(pageSize) || 25, 1), 100);
    const p = Math.max(Number(page) || 1, 1);
    const [total, customers] = await Promise.all([
      db.storefrontCustomer.count({ where }),
      db.storefrontCustomer.findMany({ where, orderBy: { createdAt: "desc" }, skip: (p - 1) * size, take: size, select: { id: true, serviceId: true, name: true, email: true, phone: true, createdAt: true, emailVerifiedAt: true } }),
    ]);
    const ids = customers.map((c) => c.id);
    const orders = ids.length ? await db.order.findMany({ where: { storefrontCustomerId: { in: ids } }, select: { id: true, storefrontCustomerId: true, status: true, total: true, createdAt: true } }) : [];
    const refunds = orders.length ? await db.orderRefund.findMany({ where: { orderId: { in: orders.map((o) => o.id) } }, select: { orderId: true, status: true, amountCents: true } }) : [];
    const agg = aggregateCustomerOrders(orders, refunds);
    const storeName = new Map(own.map((s) => [s.serviceId, s.name]));
    return {
      business,
      stores: own,
      total,
      page: p,
      pageSize: size,
      customers: customers.map((c) => ({
        id: c.id,
        storeId: c.serviceId,
        storeName: storeName.get(c.serviceId) || "Magazin",
        name: c.name,
        email: c.email,
        phone: c.phone || "",
        registeredAt: c.createdAt,
        emailVerified: Boolean(c.emailVerifiedAt),
        ...(agg.get(c.id) || { ordersCount: 0, cancelledCount: 0, valueCents: 0, refundedCents: 0, lastOrderAt: null }),
      })),
    };
  }

  async function detail(vendorId, customerId) {
    await access(vendorId);
    const c = await db.storefrontCustomer.findFirst({ where: { id: String(customerId), vendorId: String(vendorId), status: "ACTIVE" }, select: { id: true, serviceId: true, name: true, email: true, phone: true, createdAt: true } });
    if (!c) throw new StoreCustomersError(404, "customer_not_found", "Clientul nu a fost găsit.");
    const orders = await db.order.findMany({ where: { storefrontCustomerId: c.id }, orderBy: { createdAt: "desc" }, take: 200, select: { id: true, orderNumber: true, status: true, total: true, currency: true, createdAt: true, paymentMethod: true, shipments: { select: { id: true, status: true, vendorId: true } } } });
    // apărare suplimentară: doar comenzile care aparțin acestui vânzător
    const mine = orders.filter((o) => o.shipments.every((s) => String(s.vendorId) === String(vendorId)));
    const refunds = mine.length ? await db.orderRefund.findMany({ where: { orderId: { in: mine.map((o) => o.id) } }, select: { orderId: true, status: true, amountCents: true } }) : [];
    const agg = aggregateCustomerOrders(mine.map((o) => ({ ...o, storefrontCustomerId: c.id })), refunds).get(c.id) || { ordersCount: 0, cancelledCount: 0, valueCents: 0, refundedCents: 0, lastOrderAt: null };
    const refundedByOrder = aggregateRefunds(refunds);
    return {
      customer: { id: c.id, storeId: c.serviceId, name: c.name, email: c.email, phone: c.phone || "", registeredAt: c.createdAt, ...agg },
      orders: mine.map((o) => ({ id: o.id, orderNumber: o.orderNumber, status: o.status, shipmentId: o.shipments[0]?.id || null, shipmentStatus: o.shipments[0]?.status || null, totalCents: cents(o.total), refundedCents: refundedByOrder.get(o.id) || 0, currency: o.currency || "RON", paymentMethod: o.paymentMethod, createdAt: o.createdAt })),
    };
  }

  return { list, detail };
}

function aggregateRefunds(refunds) {
  const m = new Map();
  for (const r of refunds) if (r.status === "SUCCEEDED") m.set(r.orderId, (m.get(r.orderId) || 0) + Number(r.amountCents || 0));
  return m;
}
