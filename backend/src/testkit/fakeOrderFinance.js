// Operațiunile financiare ale comenzilor (OrderTransfer / OrderRefund / OrderTransferReversal) și listările
// Stripe folosite de services/orderFinance.js, în memorie. DOAR pentru teste; nu e importat de producție.

const P2002 = (target) => Object.assign(new Error(`Unique constraint failed: ${target}`), { code: "P2002" });
const P2025 = () => Object.assign(new Error("Record not found"), { code: "P2025" });
const ACTIVE = ["STARTED", "RECOVERING", "REFUNDING", "PENDING", "BLOCKED"];

const same = (a, b) => (a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b);

function matches(row, where = {}) {
  return Object.entries(where).every(([key, cond]) => {
    const value = row[key] ?? null;
    if (cond && typeof cond === "object" && !(cond instanceof Date)) {
      if ("in" in cond) return cond.in.includes(value);
      if ("notIn" in cond) return !cond.notIn.includes(value);
      if ("not" in cond) return value !== cond.not;
    }
    return same(value, cond ?? null);
  });
}

// aceleași constrângeri ca în migrația 20261219140000_order_financial_operations
const UNIQUE = {
  orderTransfer: [["stripeTransferId"], ["idempotencyKey"], ["orderId", "vendorId", "stripeChargeId"]],
  orderRefund: [["stripeRefundId"], ["idempotencyKey"]],
  orderTransferReversal: [["stripeReversalId"], ["idempotencyKey"], ["refundId", "stripeTransferId"]],
};
const DEFAULTS = {
  orderTransfer: { status: "INTENT", stripeTransferId: null, error: null },
  orderRefund: { status: "STARTED", stripeRefundId: null, blockCode: null, error: null, actorId: null, completedAt: null },
  orderTransferReversal: { status: "INTENT", stripeReversalId: null, error: null },
};

/** Adaugă cele trei modele și blocarea comenzii pe un Prisma fals. Întoarce rândurile, pentru verificări. */
export function installOrderFinanceDb(db) {
  const rows = { orderTransfer: [], orderRefund: [], orderTransferReversal: [] };
  let seq = 0;

  for (const [name, store] of Object.entries(rows)) {
    const check = (candidate, self) => {
      for (const fields of UNIQUE[name]) {
        if (fields.some((f) => candidate[f] == null)) continue;
        if (store.some((r) => r !== self && fields.every((f) => r[f] === candidate[f]))) throw P2002(fields.join(","));
      }
      if (name === "orderRefund" && ACTIVE.includes(candidate.status) && store.some((r) => r !== self && r.orderId === candidate.orderId && ACTIVE.includes(r.status))) {
        throw P2002("OrderRefund_one_active_per_order");
      }
    };
    const write = (row, data) => {
      check({ ...row, ...data }, row);
      return Object.assign(row, data);
    };
    db[name] = {
      findMany: async ({ where } = {}) => store.filter((r) => matches(r, where)).map((r) => ({ ...r })),
      findFirst: async ({ where } = {}) => {
        const row = store.find((r) => matches(r, where));
        return row ? { ...row } : null;
      },
      findUnique: async ({ where }) => {
        const row = store.find((r) => matches(r, where));
        return row ? { ...row } : null;
      },
      create: async ({ data }) => {
        const row = { id: `${name}_${++seq}`, createdAt: new Date(), updatedAt: new Date(), ...DEFAULTS[name], ...data };
        check(row, null);
        store.push(row);
        return { ...row };
      },
      update: async ({ where, data }) => {
        const row = store.find((r) => matches(r, where));
        if (!row) throw P2025();
        return { ...write(row, data) };
      },
      updateMany: async ({ where, data }) => {
        const found = store.filter((r) => matches(r, where));
        found.forEach((r) => write(r, data));
        return { count: found.length };
      },
    };
  }

  db.$queryRaw ??= async () => [];

  if (db.reset) {
    const reset = db.reset;
    db.reset = (...args) => {
      for (const store of Object.values(rows)) store.length = 0;
      return reset.apply(db, args);
    };
  }
  return rows;
}

/**
 * Listările Stripe peste starea unui Stripe fals existent.
 * `transfers` / `refunds` / `charge` sunt funcții: întorc starea curentă din test.
 */
export function installStripeLists(stripe, { orderId, charge, transfers, refunds }) {
  const transfer = ({ params, ...state }) => ({
    currency: "ron", created: 2, destination: "acct_test", source_transaction: null,
    transfer_group: `order_${orderId}`, metadata: { orderId },
    ...params, ...state,
  });
  const all = () => [...transfers()].map(transfer);

  stripe.transfers.list = async (p = {}) => ({ data: all().filter((t) => !p.transfer_group || t.transfer_group === p.transfer_group), has_more: false });
  stripe.transfers.retrieve = async (id) => {
    const found = all().find((t) => t.id === id);
    if (!found) throw Object.assign(new Error("No such transfer"), { code: "resource_missing", statusCode: 404 });
    return found;
  };
  stripe.refunds.list = async () => ({ data: refunds().map((r, i) => ({ id: `re_${i + 1}`, status: "succeeded", ...r })), has_more: false });
  stripe.charges.retrieve = async () => ({ currency: "ron", created: 1, metadata: {}, ...charge() });
  return stripe;
}
