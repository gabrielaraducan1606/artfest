// Protecțiile checkout-ului de pe domeniul propriu care nu cer o bază de date.
import test from "node:test";
import assert from "node:assert/strict";
import { getStorefrontOrder, ownStoreShipmentItemRow, placeStorefrontOrder, storefrontCheckoutFlags, storefrontOrderAccess, storefrontOrderId } from "./storefrontCheckout.js";
import { consentRecord } from "./storefrontLegal.js";

const env = { STOREFRONT_CHECKOUT_ENABLED: "1", JWT_SECRET: "test" };
const key = "k".repeat(24);
const site = (serviceId = "s1", state = "live") => ({ resolveStore: async () => ({ state, store: { serviceId } }) });
const code = (c) => (e) => e.code === c;

test("plasarea e oprită implicit; cardul și emailurile nu sunt active", async () => {
  assert.deepEqual(storefrontCheckoutFlags({}), { placeEnabled: false, testMode: false, cardEnabled: false, samedayEnabled: false, emailsEnabled: false });
  await assert.rejects(placeStorefrontOrder({ host: "a.ro", body: {}, env: {}, db: {} }), code("checkout_not_available"));
});

test("magazin suspendat / necunoscut, cheie lipsă, card: refuz înainte de orice scriere", async () => {
  const db = { order: { findUnique: async () => null } };
  const run = (body, deps) => placeStorefrontOrder({ host: "a.ro", body, env, db, deps });
  await assert.rejects(run({}, site()), code("idempotency_key_required"));
  await assert.rejects(run({ idempotencyKey: key }, site("s1", "suspended")), code("store_suspended"));
  await assert.rejects(run({ idempotencyKey: key }, site("s1", "unknown")), code("store_unknown"));
  await assert.rejects(run({ idempotencyKey: key, paymentMethod: "CARD" }, site()), code("payment_method_unavailable"));
});

test("retrimiterea întoarce comanda existentă, cu același token", async () => {
  const id = storefrontOrderId("s1", key);
  assert.notEqual(id, storefrontOrderId("s2", key));
  const db = { order: { findUnique: async ({ where }) => ({ id: where.id, orderNumber: "AF-1", total: 10, paymentMethod: "COD", shipments: [{ serviceId: "s1" }] }) } };
  const res = await placeStorefrontOrder({ host: "a.ro", body: { idempotencyKey: key }, env, db, deps: site() });
  assert.deepEqual([res.replayed, res.orderId, res.accessToken], [true, id, storefrontOrderAccess(id, env).token]);
});

test("confirmarea: doar token valid, neexpirat, pe magazinul comenzii", async () => {
  const id = storefrontOrderId("s1", key);
  const { token, tokenHash } = storefrontOrderAccess(id, env);
  let where = null;
  const order = { orderNumber: "AF-1", total: 10, subtotal: 8, shippingTotal: 2, shippingAddress: {}, shipments: [{ serviceId: "s1", status: "PENDING", items: [] }] };
  const db = { order: { findFirst: async (q) => ((where = q.where), q.where.guestAccessTokenHash === tokenHash ? order : null) } };
  const view = (t, deps = site()) => getStorefrontOrder({ host: "a.ro", orderId: id, token: t, db, env, deps });
  assert.equal((await view(token)).totalCents, 1000);
  assert.ok(where.guestAccessExpiresAt.gt instanceof Date);
  await assert.rejects(view("0".repeat(64)), code("order_not_found"));
  await assert.rejects(view(""), code("order_not_found"));
  await assert.rejects(view(token, site("s2")), code("order_not_found"));
});

test("acordurile: toate documentele, cu versiunea păstrată", () => {
  const legal = { seller: { name: "A" }, final: false, documents: [{ type: "tos", version: "1.0.0" }, { type: "privacy", version: "2.0.0" }] };
  assert.equal(consentRecord(legal, ["tos"]), null);
  assert.deepEqual(consentRecord(legal, ["tos", "privacy"]).documents.map((d) => d.version), ["1.0.0", "2.0.0"]);
});

test("linia comenzii: reducerea finanțată de furnizor, aceleași formule ca în marketplace", () => {
  const row = ownStoreShipmentItemRow({ productId: "p", title: "P", qty: 2, price: 90, originalPrice: 100, hasDiscount: true, vendorDiscountPercent: 10 }, "sh", null);
  assert.deepEqual([row.price, row.originalPrice, row.discountAmount, row.vendorDiscountAmount, row.platformDiscountAmount], [90, 100, 20, 20, 0]);
});
