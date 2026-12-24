// Emailul de anulare pentru comenzile fără cont: baza simulată, emailurile simulate (MAIL_PROVIDER=simulate).
import test, { before, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";

const logs = new Map();
let order;
const prisma = {
  order: { findUnique: async () => order },
  emailLog: {
    create: async ({ data }) => {
      if (logs.has(data.id)) throw Object.assign(new Error("dup"), { code: "P2002" });
      logs.set(data.id, { createdAt: new Date(), ...data });
      return { id: data.id };
    },
    updateMany: async ({ where }) => {
      const row = logs.get(where.id);
      if (row?.status !== "FAILED") return { count: 0 };
      row.status = "QUEUED";
      return { count: 1 };
    },
    update: async ({ where, data }) => Object.assign(logs.get(where.id), data),
  },
};
let messaging;
let mailer;

before(async () => {
  process.env.MAIL_PROVIDER = "simulate";
  mock.module("../db.js", { namedExports: { prisma } });
  mailer = await import("../lib/mailer.js");
  messaging = await import("./orderMessaging.js");
});

beforeEach(() => {
  logs.clear();
  const ship = (id, name) => ({ id, status: "REFUSED", depositStatus: "NOT_REQUESTED", service: { title: name, profile: { displayName: name } }, vendor: null });
  order = {
    id: "o1", orderNumber: "AF-1", userId: null, isGuestOrder: true, status: "CANCELLED", salesChannel: "OWN_STORE",
    shippingAddress: { name: "Ana", email: "ana@example.test" }, paidAt: null, stripeChargeId: null,
    shipments: [ship("s1", "atelier a")],
    twoStores() { this.shipments.push({ ...ship("s2", "alt magazin"), status: "PENDING" }); this.status = "PENDING"; this.salesChannel = "MARKETPLACE"; return this; },
  };
});

const byVendor = (extra = {}) => messaging.sendOrderCancelledMessage({ orderId: "o1", shipmentId: "s1", userId: order.userId, vendorId: "v1", shippingAddress: {}, cancelReason: "stock_issue", ...extra });

test("furnizorul anulează: un singur email, cu magazinul și numărul comenzii, chiar dacă apelul se repetă", async () => {
  await Promise.all([byVendor(), byVendor()]);
  await byVendor();
  assert.equal(logs.size, 1);
  const log = [...logs.values()][0];
  assert.deepEqual([log.id, log.toEmail, log.status, log.orderId], ["order-cancelled-guest-s1", "ana@example.test", "SENT", "o1"]);
  assert.equal(log.subject, "Comanda #AF-1 a fost anulată - atelier a");
});

test("trimiterea eșuată se poate relua", async () => {
  await byVendor();
  logs.get("order-cancelled-guest-s1").status = "FAILED";
  await byVendor();
  assert.equal(logs.get("order-cancelled-guest-s1").status, "SENT");
});

test("Admin: toată comanda, cheie separată; comenzile cu cont, manuale sau fără email nu primesc acest email", async () => {
  await messaging.notifyGuestOrderCancelled({ orderId: "o1" });
  assert.ok(logs.has("order-cancelled-guest-o1"));
  logs.clear();
  for (const patch of [{ userId: "u1" }, { isGuestOrder: false, salesChannel: "VENDOR_MANUAL" }, { shippingAddress: {} }]) {
    const saved = order;
    order = { ...order, ...patch };
    assert.equal(await messaging.notifyGuestOrderCancelled({ orderId: "o1" }), null);
    order = saved;
  }
  assert.equal(logs.size, 0);
});

test("mai multe magazine: doar magazinul care a anulat e numit, restul comenzii rămâne", async () => {
  order.twoStores();
  await byVendor();
  const { subject } = logs.get("order-cancelled-guest-s1");
  assert.equal(subject, "Produse anulate din comanda #AF-1 - Artfest");
});

test("conținutul: motivul doar dacă există, fără promisiunea unei rambursări", () => {
  const c = (x) => mailer.guestOrderCancelledContent({ orderNumber: "AF-1", storeName: "atelier a", customerName: "Ana", ...x }).lines;
  assert.equal(c({}).length, 1);
  assert.match(c({ cancelReason: "stock_issue" })[1], /stoc epuizat/);
  assert.deepEqual([c({ cancelReason: "other", cancelReasonNote: " Motivul meu " })[1], c({ cancelReason: "other" }).length], ["Motiv: Motivul meu", 1]);
  assert.ok(!c({ cancelReason: "stock_issue" }).some((l) => /ramburs/i.test(l)));
  const paid = c({ paidOnline: true }).join(" ");
  assert.match(paid, /confirmă doar anularea/);
  assert.doesNotMatch(paid, /vei primi|vom returna|am inițiat/i);
});
