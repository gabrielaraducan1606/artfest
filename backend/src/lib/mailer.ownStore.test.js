// Identitatea magazinului în emailurile către cumpărător pentru comenzile de pe site-ul propriu (OWN_STORE):
// confirmarea plății, expirarea, rambursarea (inclusiv cea automată) și anularea. Marketplace: neschimbat.
// Furnizorul de email e înlocuit în test (mock „resend”): niciun email real, nicio conexiune.
//
// Rulare: npm run test:backend:file -- src/lib/mailer.ownStore.test.js

process.env.DATABASE_URL = "postgresql://test:test@127.0.0.1:5/x";
process.env.MAIL_PROVIDER = "resend";
process.env.RESEND_API_KEY = "re_test";
process.env.SMTP_USER_NOREPLY ||= "noreply@example.com";
process.env.APP_URL = "https://artfest.test";

import test, { before, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";

const logs = new Map();
const delivered = [];
let shipments = [];
let orderRow = null;
const prisma = {
  order: { findUnique: async () => orderRow },
  shipment: { findMany: async () => shipments },
  emailLog: {
    create: async ({ data }) => {
      if (logs.has(data.id)) throw Object.assign(new Error("dup"), { code: "P2002" });
      logs.set(data.id, { createdAt: new Date(), ...data });
      return { id: data.id };
    },
    findFirst: async ({ where }) => [...logs.values()].find((l) => (where.id?.in || []).includes(l.id)) || null,
    updateMany: async () => ({ count: 0 }),
    update: async ({ where, data }) => Object.assign(logs.get(where.id) || {}, data),
    upsert: async ({ create }) => create,
  },
};

let mailer, brandMod, emails;
before(async () => {
  mock.module("../db.js", { namedExports: { prisma } });
  mock.module("resend", { namedExports: { Resend: class { emails = { send: async (m) => (delivered.push(m), { data: { id: `m${delivered.length}` }, error: null }) }; } } });
  mailer = await import("./mailer.js");
  brandMod = await import("../services/storefront/buyerBrand.js");
  emails = await import("../services/storefront/ownStoreOrderEmails.js");
});

beforeEach(() => {
  logs.clear();
  delivered.length = 0;
  shipments = [{ direction: "OUTBOUND", service: { title: "Servicii", profile: { displayName: "Atelier A" } }, vendor: { displayName: "SRL A" } }];
  orderRow = {
    id: "o1", orderNumber: "AF-1", total: 89, currency: "RON", status: "PAID", paidAt: new Date(), salesChannel: "OWN_STORE",
    customerName: "Ana Pop", customerEmail: "ana@example.test", shippingAddress: { email: "ana@example.test" }, userId: null,
  };
});

const last = () => delivered.at(-1);
const noMarketplace = (m) => {
  const all = `${m.html}\n${m.text}`;
  assert.ok(!all.includes("artfest.test"), "fără linkuri spre marketplace");
  assert.ok(!all.includes("<img"), "fără logo Artfest");
};

test("buyerBrand: OWN_STORE -> numele magazinului; marketplace, vechi sau neclar -> Artfest", async () => {
  assert.deepEqual(await brandMod.buyerBrand(orderRow, { db: prisma }), { ownStore: true, storeName: "Atelier A" });
  assert.equal((await brandMod.buyerBrand({ ...orderRow, salesChannel: "MARKETPLACE" }, { db: prisma })).ownStore, false);
  assert.equal((await brandMod.buyerBrand({ ...orderRow, salesChannel: null }, { db: prisma })).ownStore, false);
  shipments = [...shipments, { direction: "OUTBOUND", service: { profile: { displayName: "Alt magazin" } } }];
  assert.equal((await brandMod.buyerBrand(orderRow, { db: prisma })).ownStore, false);
  // canalul citit din baza de date când lipsește din obiect
  shipments = shipments.slice(0, 1);
  const { salesChannel, ...withoutChannel } = orderRow;
  assert.equal((await brandMod.buyerBrand(withoutChannel, { db: prisma })).storeName, "Atelier A");
  assert.equal(salesChannel, "OWN_STORE");
});

test("confirmarea plății: doar pentru OWN_STORE, o singură dată, cu identitatea magazinului", async () => {
  await Promise.all([emails.notifyOwnStorePaymentConfirmed({ orderId: "o1", prisma }), emails.notifyOwnStorePaymentConfirmed({ orderId: "o1", prisma })]);
  await emails.notifyOwnStorePaymentConfirmed({ orderId: "o1", prisma });
  assert.equal(delivered.length, 1);
  const m = last();
  assert.match(m.from, /^"Atelier A" </);
  assert.equal(m.subject, "Plata pentru comanda #AF-1 a fost confirmată - Atelier A");
  assert.match(m.html, /Atelier A/);
  assert.match(m.text, /prin platforma Artfest/);
  noMarketplace(m);
  assert.equal(logs.get("order-paid-ownstore-o1").template, "order_paid_own_store");

  delivered.length = 0;
  logs.clear();
  orderRow = { ...orderRow, salesChannel: "MARKETPLACE" };
  await emails.notifyOwnStorePaymentConfirmed({ orderId: "o1", prisma });
  orderRow = { ...orderRow, salesChannel: "OWN_STORE", paidAt: null };
  await emails.notifyOwnStorePaymentConfirmed({ orderId: "o1", prisma });
  assert.equal(delivered.length, 0);
});

test("expirarea plății: magazinul propriu fără linkuri marketplace; marketplace neschimbat", async () => {
  const brand = await brandMod.buyerBrand(orderRow, { db: prisma });
  await mailer.sendCardPaymentExpiredEmail({ to: "ana@example.test", order: orderRow, brand });
  let m = last();
  assert.equal(m.subject, "Comanda #AF-1 a expirat - Atelier A");
  assert.match(m.from, /^"Atelier A" </);
  noMarketplace(m);

  await mailer.sendCardPaymentExpiredEmail({ to: "ana@example.test", order: { ...orderRow, salesChannel: "MARKETPLACE" } });
  m = last();
  assert.equal(m.subject, "Comanda #AF-1 a expirat - Artfest");
  assert.ok(!/^"Atelier A"/.test(m.from || ""));
  assert.match(m.html, /artfest\.test/);
});

test("rambursare + rambursare automată (plată după anulare): identitatea magazinului; eșecul numește operatorul plății", async () => {
  const brand = await brandMod.buyerBrand(orderRow, { db: prisma });
  await mailer.sendOrderRefundEmail({ to: "ana@example.test", order: orderRow, state: "succeeded", amountCents: 8900, refundKey: "re_1", brand });
  let m = last();
  assert.equal(m.subject, "Rambursare confirmată pentru comanda #AF-1 - Atelier A");
  assert.match(m.from, /^"Atelier A" </);
  noMarketplace(m);

  await mailer.sendOrderRefundEmail({ to: "ana@example.test", order: orderRow, state: "pending", amountCents: 8900, refundKey: "re_2", late: true, brand });
  m = last();
  assert.match(m.text, /Plata cu cardul a ajuns după ce comanda fusese anulată/);
  assert.match(m.subject, /- Atelier A$/);
  await mailer.sendOrderRefundEmail({ to: "ana@example.test", order: orderRow, state: "failed", amountCents: 8900, refundKey: "re_2", late: true, brand });
  m = last();
  assert.match(m.text, /Echipa Artfest, care procesează plățile pentru Atelier A/);
  noMarketplace(m);

  // marketplace: ca înainte
  await mailer.sendOrderRefundEmail({ to: "ana@example.test", order: { ...orderRow, userId: "u1", salesChannel: "MARKETPLACE" }, state: "succeeded", amountCents: 8900, refundKey: "re_3" });
  m = last();
  assert.equal(m.subject, "Rambursare confirmată pentru comanda #AF-1 - Artfest");
  assert.match(m.html, /artfest\.test\/comenzile-mele/);
});

test("anularea (comandă fără cont de pe site-ul propriu): identitatea magazinului, ca înainte", async () => {
  await mailer.sendGuestOrderCancelledEmail({ to: "ana@example.test", order: orderRow, cancelKey: "s1", ownStore: true, storeName: "Atelier A", customerName: "Ana", cancelReason: "stock_issue", paidOnline: true });
  const m = last();
  assert.equal(m.subject, "Comanda #AF-1 a fost anulată - Atelier A");
  assert.match(m.from, /^"Atelier A" </);
  assert.match(m.text, /Email automat trimis pentru magazinul Atelier A, prin platforma Artfest/);
  noMarketplace(m);
});

test("numele magazinului e curățat (fără injecție în antet / HTML)", async () => {
  shipments = [{ direction: "OUTBOUND", service: { profile: { displayName: 'Rău "<b>x</b>"\r\nBcc: a@b.c' } } }];
  const brand = await brandMod.buyerBrand(orderRow, { db: prisma });
  assert.ok(!/[\r\n<>"]/.test(brand.storeName));
  await mailer.sendOwnStorePaymentConfirmedEmail({ to: "ana@example.test", order: orderRow, brand });
  const m = last();
  assert.ok(!/[\r\n]/.test(m.subject));
  assert.ok(!m.html.includes("<b>x</b>"));
});
