// src/payments/orchestrator.test.js
//
// Teste deterministe pentru createPaymentForOrder() - protecția
// CENTRALĂ obligatorie pentru ORICE flux de plată CARD (creare
// comandă, retry payment, accept ofertă din assistant).
//
// Mocăm STRICT "../db.js" (Prisma) și "../lib/stripe.js" (Stripe
// client) cu node:test mock.module - restul e codul REAL de
// producție (orchestrator.js + vendorStripeStatus.js, neatinse).
//
// IMPORTANT: mock.module + import dinamic afectează doar modulele
// încărcate DUPĂ înregistrarea mock-ului; orchestrator.js importă
// static "./vendorStripeStatus.js", care la rândul lui importă
// "../db.js" - dacă am re-importa orchestrator.js cu query string
// nou la fiecare test, vendorStripeStatus.js ar rămâne cache-uit
// cu legătura din PRIMUL import. De aceea înregistrăm mock-urile o
// singură dată, importăm orchestrator.js o singură dată, și
// mutăm starea fake-db-ului (mutabilă) între teste.
//
// Rulare: node --experimental-test-module-mocks --test src/payments/orchestrator.test.js

process.env.DATABASE_URL =
  "postgresql://test:test@127.0.0.1:5"; // niciodată contactat cu adevărat
process.env.APP_URL = "https://app.test";

import { test, mock } from "node:test";
import assert from "node:assert/strict";

function readyVendor(id, overrides = {}) {
  return {
    id,
    stripeAccountId: `acct_${id}`,
    stripeChargesEnabled: true,
    stripePayoutsEnabled: true,
    stripeDetailsSubmitted: true,
    stripeConnectStatus: "enabled",
    ...overrides,
  };
}

/* =========================================================
   Fake DB mutabil - o singură instanță, reconfigurată per test
========================================================= */
let shipments = [];
let vendors = [];

const fakeDb = {
  __setShipments(rows) {
    shipments = rows;
  },
  __setVendors(rows) {
    vendors = rows;
  },

  shipment: {
    findMany: async ({ where: { orderId } }) =>
      shipments
        .filter((s) => s.orderId === orderId)
        .map((s) => ({ vendorId: s.vendorId })),
  },

  vendor: {
    findMany: async ({ where: { id: { in: ids } } }) =>
      vendors.filter((v) => ids.includes(v.id)).map((v) => ({ ...v })),
  },

  order: {
    update: async ({ where: { id }, data }) => ({ id, ...data }),
    // salvarea condiționată a sesiunii (comandă încă PENDING și neplătită)
    updateMany: async ({ where: { id } }) => ({ count: fakeDb.__notPayable?.has(id) ? 0 : 1 }),
  },
};

let lastSessionCreateArgs = null;
const expiredSessions = [];

// starea reală a conturilor Connect, confirmată înainte de orice plată cu cardul
const activeAccount = { charges_enabled: true, payouts_enabled: true, details_submitted: true, capabilities: { transfers: "active" } };
let accountOverrides = {};

const fakeStripe = {
  accounts: { retrieve: async (id) => ({ id, ...activeAccount, ...accountOverrides[id] }) },
  checkout: {
    sessions: {
      expire: async (id) => {
        expiredSessions.push(id);
        return { id, status: "expired" };
      },
      create: async (opts) => {
        lastSessionCreateArgs = opts;
        return {
          id: "cs_test_1",
          url: "https://checkout.stripe.test/cs_test_1",
        };
      },
    },
  },
};

mock.module("../db.js", {
  namedExports: { prisma: fakeDb },
});

mock.module("../lib/stripe.js", {
  namedExports: { stripe: fakeStripe },
});

const { createPaymentForOrder } = await import("./orchestrator.js");

/* =========================================================
   E. createPaymentForOrder cu vendor fără Stripe -> blocat
========================================================= */
test("E. createPaymentForOrder: vendor fără Stripe -> CardPaymentUnavailableError", async () => {
  fakeDb.__setShipments([{ orderId: "order-1", vendorId: "vendor-a" }]);
  fakeDb.__setVendors([readyVendor("vendor-a", { stripeAccountId: null })]);

  await assert.rejects(
    () =>
      createPaymentForOrder({
        id: "order-1",
        total: 100,
        currency: "RON",
        userId: "user-1",
      }),
    (err) => {
      assert.equal(err.code, "vendor_stripe_not_active");
      assert.equal(err.status, 400);
      return true;
    }
  );
});

/* =========================================================
   I/J/K, la nivelul fluxului complet de plată
========================================================= */
test("I. chargesEnabled=false -> blocat prin createPaymentForOrder", async () => {
  fakeDb.__setShipments([{ orderId: "order-1", vendorId: "vendor-a" }]);
  fakeDb.__setVendors([
    readyVendor("vendor-a", { stripeChargesEnabled: false }),
  ]);

  await assert.rejects(() =>
    createPaymentForOrder({ id: "order-1", total: 100, userId: "user-1" })
  );
});

test("J. payoutsEnabled=false -> blocat prin createPaymentForOrder", async () => {
  fakeDb.__setShipments([{ orderId: "order-1", vendorId: "vendor-a" }]);
  fakeDb.__setVendors([
    readyVendor("vendor-a", { stripePayoutsEnabled: false }),
  ]);

  await assert.rejects(() =>
    createPaymentForOrder({ id: "order-1", total: 100, userId: "user-1" })
  );
});

test("K. connectStatus='restricted' -> blocat prin createPaymentForOrder", async () => {
  fakeDb.__setShipments([{ orderId: "order-1", vendorId: "vendor-a" }]);
  fakeDb.__setVendors([
    readyVendor("vendor-a", { stripeConnectStatus: "restricted" }),
  ]);

  await assert.rejects(() =>
    createPaymentForOrder({ id: "order-1", total: 100, userId: "user-1" })
  );
});

/* =========================================================
   C. Multi-vendor, unul fără Stripe -> blocat integral
========================================================= */
test("C. multi-vendor, unul fără Stripe -> blocat integral", async () => {
  fakeDb.__setShipments([
    { orderId: "order-1", vendorId: "vendor-a" },
    { orderId: "order-1", vendorId: "vendor-b" },
  ]);
  fakeDb.__setVendors([
    readyVendor("vendor-a"),
    readyVendor("vendor-b", { stripeDetailsSubmitted: false }),
  ]);

  await assert.rejects(() =>
    createPaymentForOrder({ id: "order-1", total: 100, userId: "user-1" })
  );
});

/* =========================================================
   L. vendor(i) complet activ(i) -> fluxul CARD existent
   rămâne funcțional (creează Checkout Session, nu aruncă)
========================================================= */
test("L. vendor complet activ -> Checkout Session creată normal", async () => {
  fakeDb.__setShipments([{ orderId: "order-1", vendorId: "vendor-a" }]);
  fakeDb.__setVendors([readyVendor("vendor-a")]);

  const payment = await createPaymentForOrder({
    id: "order-1",
    total: 150,
    currency: "RON",
    userId: "user-1",
  });

  assert.equal(payment.provider, "stripe");
  assert.equal(payment.redirectUrl, "https://checkout.stripe.test/cs_test_1");
  assert.equal(lastSessionCreateArgs.metadata.orderId, "order-1");
});

test("L. multi-vendor, toți activi -> Checkout Session creată normal", async () => {
  fakeDb.__setShipments([
    { orderId: "order-1", vendorId: "vendor-a" },
    { orderId: "order-1", vendorId: "vendor-b" },
  ]);
  fakeDb.__setVendors([readyVendor("vendor-a"), readyVendor("vendor-b")]);

  const payment = await createPaymentForOrder({
    id: "order-1",
    total: 150,
    currency: "RON",
    userId: "user-1",
  });

  assert.equal(payment.provider, "stripe");
});

/* =========================================================
   Comandă fără shipments -> nu blochează (nimic de verificat);
   nu ar trebui să existe în practică, dar nu trebuie să crape
   pe verificarea Stripe.
========================================================= */
test("comandă fără shipments -> verificarea Stripe nu blochează", async () => {
  fakeDb.__setShipments([]);
  fakeDb.__setVendors([]);

  const payment = await createPaymentForOrder({
    id: "order-empty",
    total: 100,
    currency: "RON",
    userId: "user-1",
  });

  assert.equal(payment.provider, "stripe");
});

/* =========================================================
   GUEST: success/cancel URL - guestAccessToken (neschimbat) vs.
   guestReturnToken (paymentToken din reminder-ul de plată)
========================================================= */

test("user autentificat: success -> /multumim?order=… (raportare achiziție), cancel -> pagina comenzii", async () => {
  fakeDb.__setShipments([{ orderId: "order-user-1", vendorId: "vendor-a" }]);
  fakeDb.__setVendors([readyVendor("vendor-a")]);

  await createPaymentForOrder({
    id: "order-user-1",
    total: 100,
    currency: "RON",
    userId: "user-1",
  });

  assert.equal(
    lastSessionCreateArgs.success_url,
    "https://app.test/multumim?order=order-user-1&payment=success"
  );

  assert.equal(
    lastSessionCreateArgs.cancel_url,
    "https://app.test/comanda/order-user-1?payment=cancelled"
  );
});

test("guest, doar guestAccessToken: success -> /multumim cu ?token=, cancel -> pagina publică a comenzii", async () => {
  fakeDb.__setShipments([{ orderId: "order-guest-1", vendorId: "vendor-a" }]);
  fakeDb.__setVendors([readyVendor("vendor-a")]);

  await createPaymentForOrder({
    id: "order-guest-1",
    total: 100,
    currency: "RON",
    isGuestOrder: true,
    guestAccessToken: "plain-guest-token",
  });

  assert.equal(
    lastSessionCreateArgs.success_url,
    "https://app.test/multumim?order=order-guest-1&token=plain-guest-token&payment=success"
  );

  assert.equal(
    lastSessionCreateArgs.cancel_url,
    "https://app.test/comanda-guest/order-guest-1?token=plain-guest-token&payment=cancelled"
  );
});

test("guest, cu guestReturnToken + guestReturnTokenParam=paymentToken (reminder plată): /multumim și cancel cu ?paymentToken=", async () => {
  fakeDb.__setShipments([{ orderId: "order-guest-2", vendorId: "vendor-a" }]);
  fakeDb.__setVendors([readyVendor("vendor-a")]);

  await createPaymentForOrder({
    id: "order-guest-2",
    total: 100,
    currency: "RON",
    isGuestOrder: true,
    guestReturnToken: "jwt-payment-token",
    guestReturnTokenParam: "paymentToken",
  });

  assert.equal(
    lastSessionCreateArgs.success_url,
    "https://app.test/multumim?order=order-guest-2&paymentToken=jwt-payment-token&payment=success"
  );

  assert.equal(
    lastSessionCreateArgs.cancel_url,
    "https://app.test/comanda-guest/order-guest-2?paymentToken=jwt-payment-token&payment=cancelled"
  );
});

test("guest, fără niciun token de acces -> guest_access_token_missing (neschimbat)", async () => {
  fakeDb.__setShipments([{ orderId: "order-guest-3", vendorId: "vendor-a" }]);
  fakeDb.__setVendors([readyVendor("vendor-a")]);

  await assert.rejects(
    () =>
      createPaymentForOrder({
        id: "order-guest-3",
        total: 100,
        currency: "RON",
        isGuestOrder: true,
      }),
    (err) => {
      assert.equal(err.message, "guest_access_token_missing");
      return true;
    }
  );
});

test("salvare condiționată: comanda nu mai e PENDING / neplătită -> sesiunea nouă e expirată imediat, plata refuzată", async () => {
  fakeDb.__setShipments([{ orderId: "order-gone", vendorId: "vendor-a" }]);
  fakeDb.__setVendors([readyVendor("vendor-a")]);
  fakeDb.__notPayable = new Set(["order-gone"]);
  expiredSessions.length = 0;

  try {
    await assert.rejects(
      () => createPaymentForOrder({ id: "order-gone", total: 100, currency: "RON", userId: "user-1" }),
      (err) => {
        assert.equal(err.code, "order_not_payable");
        assert.equal(err.status, 409);
        return true;
      }
    );
    assert.deepEqual(expiredSessions, ["cs_test_1"]);
  } finally {
    fakeDb.__notPayable = null;
  }
});

test("regula de expirare inactivă (implicit): sesiunea se creează fără expires_at, ca înainte", async () => {
  fakeDb.__setShipments([{ orderId: "order-plain", vendorId: "vendor-a" }]);
  fakeDb.__setVendors([readyVendor("vendor-a")]);

  await createPaymentForOrder({ id: "order-plain", total: 100, currency: "RON", userId: "user-1", paymentMethod: "CARD", createdAt: new Date(Date.now() - 5 * 60 * 60 * 1000) });
  assert.equal("expires_at" in lastSessionCreateArgs, false);
});

/* =========================================================
   Verificarea preventivă direct în Stripe
========================================================= */
test("cont activ la noi, dar inactiv în Stripe (sau Stripe indisponibil) -> nicio sesiune de plată", async () => {
  fakeDb.__setVendors([readyVendor("vendor-a"), readyVendor("vendor-b")]);
  fakeDb.__setShipments([
    { orderId: "order-live", vendorId: "vendor-a" },
    { orderId: "order-live", vendorId: "vendor-b" },
  ]);
  const order = { id: "order-live", orderNumber: "AF-L", total: 100, currency: "RON", shippingAddress: {}, userId: "u1" };
  lastSessionCreateArgs = null;

  for (const bad of [{ payouts_enabled: false }, { charges_enabled: false }, { capabilities: { transfers: "inactive" } }]) {
    accountOverrides = { "acct_vendor-b": bad };
    await assert.rejects(createPaymentForOrder(order), { code: "vendor_stripe_not_active" });
  }
  accountOverrides = {};

  const { retrieve } = fakeStripe.accounts;
  fakeStripe.accounts.retrieve = async () => { throw new Error("stripe_down"); };
  await assert.rejects(createPaymentForOrder(order), /stripe_down/);
  fakeStripe.accounts.retrieve = retrieve;
  assert.equal(lastSessionCreateArgs, null);
});
