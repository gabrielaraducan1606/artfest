// Stripe simulat pentru plata unei comenzi: charge, transferuri, reversări, rambursări, chei de idempotență,
// limite de sumă și erori injectate. DOAR pentru teste; nu face rețea.

import { randomUUID } from "node:crypto";

const refusal = (code, message) => Object.assign(new Error(message), { code, statusCode: 400 });
export const timeout = () => Object.assign(new Error("request timed out"), { type: "StripeConnectionError" });

export function createStripeMoney({ orderId, chargeId = "ch_1", amount, disputed = false, metadata = {} }) {
  const charge = {
    id: chargeId, object: "charge", amount, amount_captured: amount, currency: "ron", created: 1000, paid: true, captured: true, disputed,
    transfer_group: `order_${orderId}`, metadata: { kind: "order_payment", orderId, ...metadata },
  };
  const transfers = [];
  const refunds = [];
  const byKey = new Map();
  const calls = { transfers: 0, reversals: 0, refunds: 0 };
  // următorul apel: "insufficient" | "refused" | "timeout" (nu s-a executat) | "timeout_after" (s-a executat) | "pending"
  const fail = { transfer: null, reversal: null, refund: null, read: null };
  // soldul vânzătorilor (bani): cont -> sumă; lipsă = fonduri suficiente, null = Stripe nu răspunde
  const balances = {};
  // unice între comenzi, ca în Stripe (coloanele sunt UNIQUE în baza de date)
  const newId = (prefix) => `${prefix}_${randomUUID().replaceAll("-", "")}`;

  const take = (name) => {
    const mode = fail[name];
    fail[name] = null;
    return mode;
  };
  const idempotent = async (kind, name, key, params, execute) => {
    if (!key) throw new Error("idempotencyKey lipsește");
    const previous = byKey.get(key);
    if (previous) {
      if (previous.params !== JSON.stringify(params)) throw refusal("idempotency_key_in_use", "parametri diferiți pentru aceeași cheie");
      if (previous.error) throw previous.error;
      return structuredClone(previous.result());
    }
    const mode = take(name);
    if (mode === "timeout") throw timeout();
    const record = { params: JSON.stringify(params) };
    try {
      if (mode === "insufficient") throw refusal("balance_insufficient", "Insufficient funds");
      if (mode === "refused") throw refusal("parameter_invalid", "Refused");
      const row = execute(mode);
      calls[kind] += 1;
      record.result = () => row;
    } catch (error) {
      record.error = error;
    }
    byKey.set(key, record); // Stripe păstrează și erorile pe cheie
    if (mode === "timeout_after") throw timeout();
    if (record.error) throw record.error;
    return structuredClone(record.result());
  };
  const refunded = () => refunds.filter((r) => !["failed", "canceled"].includes(r.status)).reduce((t, r) => t + r.amount, 0);
  const read = (value) => {
    if (fail.read) throw timeout();
    return structuredClone(value);
  };

  const stripe = {
    balance: {
      retrieve: async (_params, { stripeAccount }) => {
        if (balances[stripeAccount] === null) throw timeout();
        return { available: [{ currency: "ron", amount: 0 }], pending: [{ currency: "ron", amount: balances[stripeAccount] ?? 1e9 }] };
      },
    },
    charges: { retrieve: async () => read({ ...charge, amount_refunded: refunded(), refunded: refunded() >= amount }) },
    transfers: {
      list: async (p) => read({ data: transfers.filter((t) => !p.transfer_group || t.transfer_group === p.transfer_group), has_more: false }),
      retrieve: async (id) => read(transfers.find((t) => t.id === id)),
      listReversals: async (id) => read({ data: transfers.find((t) => t.id === id).reversals }),
      create: async (params, { idempotencyKey }) =>
        idempotent("transfers", "transfer", idempotencyKey, params, () => {
          const row = { id: newId("tr"), amount_reversed: 0, created: 1001, reversals: [], ...params };
          transfers.push(row);
          return row;
        }),
      createReversal: async (id, params, { idempotencyKey }) =>
        idempotent("reversals", "reversal", idempotencyKey, { id, ...params }, () => {
          const transfer = transfers.find((t) => t.id === id);
          if (params.amount > transfer.amount - transfer.amount_reversed) throw refusal("amount_too_large", "over reversal");
          transfer.amount_reversed += params.amount;
          const row = { id: newId("trr"), ...params };
          transfer.reversals.push(row);
          return row;
        }),
    },
    refunds: {
      list: async () => read({ data: refunds, has_more: false }),
      create: async (params, { idempotencyKey }) =>
        idempotent("refunds", "refund", idempotencyKey, params, (mode) => {
          if (params.amount > amount - refunded()) throw refusal("charge_already_refunded", "over refund");
          const row = { id: newId("re"), object: "refund", status: mode === "pending" ? "pending" : "succeeded", ...params };
          refunds.push(row);
          return row;
        }),
    },
  };

  return {
    stripe, charge, transfers, refunds, calls, fail, balances, refunded,
    /** Transfer existent; `known: false` = fără metadata / grup (versiuni vechi, manual). */
    addTransfer: (vendorId, cents, extra = {}) => {
      const row = {
        id: `tr_${vendorId}`, amount: cents, amount_reversed: 0, currency: "ron", created: 1001, destination: `acct_${vendorId}`,
        source_transaction: chargeId, transfer_group: `order_${orderId}`, metadata: { orderId, vendorId }, reversals: [], ...extra,
      };
      transfers.push(row);
      return row;
    },
    /** Rambursare făcută din Stripe Dashboard (fără metadatele noastre). */
    dashboardRefund: (cents, status = "succeeded") => {
      const row = { id: newId("re_dash"), object: "refund", charge: chargeId, amount: cents, status, metadata: {} };
      refunds.push(row);
      return row;
    },
  };
}
