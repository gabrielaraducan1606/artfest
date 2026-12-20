// Verificarea read-only a transferurilor din Stripe: zero confirmat nu se confundă cu „nu știm”.
import test from "node:test";
import assert from "node:assert/strict";
import { inspectOrderTransfers, loadOrderStripeState, platformRefundBlockers } from "./orderStripeState.js";

const charge = {
  id: "ch_1", amount: 15000, amount_captured: 15000, amount_refunded: 0, currency: "ron", created: 1000,
  transfer_group: "order_o1", paid: true, captured: true, disputed: false, livemode: true,
};
const tr = (id, extra = {}) => ({
  id, amount: 7000, amount_reversed: 0, currency: "ron", created: 2000, destination: "acct_1",
  metadata: {}, transfer_group: null, source_transaction: null, ...extra,
});

// imită filtrele și paginarea Stripe; orice altă metodă (create / createReversal) lipsește -> ar arunca
function fakeStripe({ transfers = [], refunds = [], fail = null, pageSize = 100 } = {}) {
  const page = (rows, { starting_after }) => {
    const from = starting_after ? rows.findIndex((r) => r.id === starting_after) + 1 : 0;
    return { data: rows.slice(from, from + pageSize), has_more: from + pageSize < rows.length };
  };
  return {
    transfers: {
      list: async (p) => {
        if (fail) throw fail;
        return page(transfers.filter((t) => (!p.transfer_group || t.transfer_group === p.transfer_group) && (!p.created || t.created >= p.created.gte)), p);
      },
      retrieve: async (id) => {
        const found = transfers.find((t) => t.id === id);
        if (!found) throw Object.assign(new Error("missing"), { code: "resource_missing" });
        return found;
      },
    },
    refunds: { list: async (p) => page(refunds, p) },
    charges: { retrieve: async () => charge },
    paymentIntents: { retrieve: async () => ({ id: "pi_1", status: "succeeded", latest_charge: "ch_1", metadata: { orderId: "o1" } }) },
  };
}
const inspect = (options, extra = {}) => inspectOrderTransfers({ stripe: fakeStripe(options), orderId: "o1", charge, ...extra });

test("zero transferuri: confirmat doar după un răspuns complet; transferurile altor comenzi sunt ignorate", async () => {
  const other = tr("tr_x", { metadata: { orderId: "o2" }, transfer_group: "order_o2", source_transaction: "ch_2" });
  assert.equal((await inspect({ transfers: [other] })).state, "none_confirmed");
});

test("eroare Stripe sau listă incompletă: unavailable, niciodată zero", async () => {
  const failed = await inspect({ fail: Object.assign(new Error("x"), { type: "StripeConnectionError" }) });
  assert.deepEqual([failed.state, failed.reason], ["unavailable", "StripeConnectionError"]);
  const many = [1, 2, 3].map((n) => tr(`tr_${n}`, { metadata: { orderId: "o2" } }));
  assert.equal((await inspect({ transfers: many, pageSize: 1 }, { maxPages: 2 })).state, "unavailable");
});

test("formatele tuturor versiunilor sunt găsite, inclusiv cel vechi fără transfer_group", async () => {
  const current = tr("tr_now", { metadata: { orderId: "o1", vendorId: "v1" }, transfer_group: "order_o1", source_transaction: "ch_1" });
  const april = tr("tr_apr", { amount: 4000, amount_reversed: 1000, metadata: { orderId: "o1", vendorId: "v2" }, transfer_group: "order_o1" });
  const february = tr("tr_feb", { amount: 3000, metadata: { orderId: "o1", vendorId: "v3" } });
  const result = await inspect({ transfers: [current, april, february], pageSize: 1 }, { knownTransferIds: ["tr_now"] });
  assert.equal(result.state, "found");
  assert.deepEqual(result.transfers.map((t) => [t.id, t.remainingCents, t.inLedger]), [["tr_now", 7000, true], ["tr_apr", 3000, false], ["tr_feb", 3000, false]]);
});

test("situații neclare: ambiguous, nu zero și nu found", async () => {
  const code = async (transfers, known = []) => {
    const r = await inspect({ transfers }, { knownTransferIds: known });
    assert.equal(r.state, "ambiguous");
    return r.issues.map((i) => i.code);
  };
  assert.deepEqual(await code([tr("tr_g", { metadata: { vendorId: "v1" } })]), ["unattributed_transfer"]);
  assert.deepEqual(await code([tr("tr_g", { metadata: { vendorId: "v1" } })], ["tr_g"]), ["grouped_transfer"]);
  // recuperat integral: nu mai blochează
  assert.equal((await inspect({ transfers: [tr("tr_g", { amount: 3000, amount_reversed: 3000, metadata: { vendorId: "v1" } })] })).state, "none_confirmed");
  assert.deepEqual(await code([], ["tr_lost"]), ["ledger_transfer_not_in_stripe"]);
  assert.deepEqual(await code([tr("tr_o", { transfer_group: "order_o1", metadata: { orderId: "o2" } })]), ["transfer_of_other_order"]);
  assert.deepEqual(await code([tr("tr_c", { metadata: { orderId: "o1" }, source_transaction: "ch_9" })]), ["transfer_of_other_charge"]);
  assert.deepEqual(await code([tr("tr_big", { amount: 15001, metadata: { orderId: "o1" } })]), ["transfers_exceed_charge"]);
});

test("rambursarea din soldul platformei: permisă doar fără transferuri și fără rambursări active", async () => {
  const blockers = async (options) => platformRefundBlockers(await loadOrderStripeState({ stripe: fakeStripe(options), orderId: "o1", paymentIntentId: "pi_1" }));
  assert.deepEqual(await blockers({}), []);
  assert.deepEqual(await blockers({ refunds: [{ id: "re_1", status: "failed", amount: 15000 }] }), []);
  assert.deepEqual(await blockers({ refunds: [{ id: "re_1", status: "pending", amount: 15000 }] }), ["refund_already_exists"]);
  assert.deepEqual(await blockers({ transfers: [tr("tr_1", { metadata: { orderId: "o1" } })] }), ["transfers_found"]);
  assert.deepEqual(await blockers({ fail: new Error("down") }), ["transfers_unavailable"]);
});
