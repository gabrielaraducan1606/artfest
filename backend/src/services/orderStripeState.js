// src/services/orderStripeState.js
//
// Starea REALĂ din Stripe a unei comenzi plătite cu cardul: plata, rambursările și transferurile
// către vânzători. DOAR citiri (retrieve / list) - nu creează, nu reversează, nu rambursează.
//
// Cum se recunoaște un transfer al comenzii, în funcție de versiunea care l-a creat:
//   - din aug. 2026:   source_transaction = charge, transfer_group = order_<id>, metadata.orderId;
//   - apr. - aug. 2026: transfer_group = order_<id>, metadata.orderId, fără source_transaction;
//   - feb. - apr. 2026: doar metadata.orderId, FĂRĂ transfer_group (o căutare după grup nu îl găsește);
//   - feb. 2026, plăți grupate pe vânzător: un transfer pentru MAI MULTE comenzi, doar metadata.vendorId
//     -> nu se poate atribui unei singure comenzi, deci rezultatul e "ambiguous".
// De aceea se parcurg și toate transferurile create după plată, nu doar grupul comenzii.
//
// Stări: "none_confirmed" (Stripe a răspuns complet și nu există niciunul), "found", "ambiguous",
// "unavailable" (eroare Stripe sau listă incompletă). Doar primele două permit o decizie automată.

const PAGE_SIZE = 100;
const DEFAULT_MAX_PAGES = 50;

const idOf = (value) => (value && typeof value === "object" ? value.id : value) || null;

class IncompleteListError extends Error {}

async function listAll(list, params, maxPages) {
  const rows = [];
  let startingAfter;

  for (let page = 0; page < maxPages; page += 1) {
    const result = await list({ ...params, limit: PAGE_SIZE, ...(startingAfter ? { starting_after: startingAfter } : {}) });
    if (!Array.isArray(result?.data)) throw new IncompleteListError("invalid_list_response");
    rows.push(...result.data);
    if (!result.has_more) return rows;
    startingAfter = result.data.at(-1)?.id;
    if (!startingAfter) throw new IncompleteListError("pagination_stuck");
  }
  throw new IncompleteListError("too_many_pages");
}

const failure = (error) => error?.code || error?.type || error?.message || "stripe_error";

/**
 * @param {object} p.charge             charge-ul Stripe al comenzii (id, amount, currency, created, transfer_group)
 * @param {string[]} [p.knownTransferIds] stripeTransferId din Neon (VendorEarningEntry)
 * @returns {Promise<{ state: string, transfers: object[], issues: object[], reason?: string }>}
 */
export async function inspectOrderTransfers({ stripe, orderId, charge, knownTransferIds = [], maxPages = DEFAULT_MAX_PAGES }) {
  const orderGroup = `order_${orderId}`;
  const known = new Set(knownTransferIds.filter(Boolean).map(String));
  const issues = [];
  const byId = new Map();

  try {
    const list = (params) => stripe.transfers.list(params);
    const groups = [...new Set([orderGroup, charge.transfer_group].filter(Boolean))];
    const lists = await Promise.all([
      ...groups.map((transfer_group) => listAll(list, { transfer_group }, maxPages)),
      listAll(list, { created: { gte: charge.created } }, maxPages),
    ]);
    for (const transfer of lists.flat()) byId.set(transfer.id, transfer);

    for (const id of known) {
      if (byId.has(id)) continue;
      try {
        byId.set(id, await stripe.transfers.retrieve(id));
      } catch (error) {
        if (error?.code !== "resource_missing") throw error;
        issues.push({ code: "ledger_transfer_not_in_stripe", transferId: id });
      }
    }
  } catch (error) {
    return { state: "unavailable", transfers: [], issues: [], reason: failure(error) };
  }

  const transfers = [];

  for (const transfer of byId.values()) {
    const source = idOf(transfer.source_transaction);
    const metaOrderId = transfer.metadata?.orderId || null;
    const group = transfer.transfer_group || null;

    const matchedBy = [
      known.has(transfer.id) && "ledger",
      metaOrderId === String(orderId) && "metadata",
      group && (group === orderGroup || group === charge.transfer_group) && "transfer_group",
      source === charge.id && "source_transaction",
    ].filter(Boolean);

    if (!matchedBy.length) {
      // fără niciun identificator de comandă: poate fi o plată grupată sau manuală care include comanda
      // (recuperat integral = niciun ban rămas la vânzător, deci nu mai contează)
      const open = Number(transfer.amount || 0) > Number(transfer.amount_reversed || 0);
      if (open && !metaOrderId && !source && !/^(order|deposit)_/.test(group || "")) {
        issues.push({ code: "unattributed_transfer", transferId: transfer.id, amountCents: transfer.amount, destination: idOf(transfer.destination) });
      }
      continue;
    }

    if (metaOrderId && metaOrderId !== String(orderId)) issues.push({ code: "transfer_of_other_order", transferId: transfer.id });
    if (source && source !== charge.id) issues.push({ code: "transfer_of_other_charge", transferId: transfer.id });
    if (transfer.currency !== charge.currency) issues.push({ code: "currency_mismatch", transferId: transfer.id });
    if (matchedBy.length === 1 && matchedBy[0] === "ledger") issues.push({ code: "grouped_transfer", transferId: transfer.id });

    const amountCents = Number(transfer.amount || 0);
    const reversedCents = Number(transfer.amount_reversed || 0);
    transfers.push({
      id: transfer.id,
      vendorId: transfer.metadata?.vendorId || null,
      destination: idOf(transfer.destination),
      amountCents,
      reversedCents,
      remainingCents: amountCents - reversedCents,
      matchedBy,
      inLedger: known.has(transfer.id),
    });
  }

  if (transfers.reduce((total, t) => total + t.amountCents, 0) > Number(charge.amount || 0)) {
    issues.push({ code: "transfers_exceed_charge" });
  }

  const state = issues.length ? "ambiguous" : transfers.length ? "found" : "none_confirmed";
  return { state, transfers, issues };
}

/** O rambursare eșuată sau anulată nu a ajuns la client. */
export const isLiveRefund = (refund) => !["failed", "canceled"].includes(refund?.status);

/** Toate rambursările unei plăți (lista completă sau eroare). */
export const listChargeRefunds = (stripe, chargeId, maxPages = DEFAULT_MAX_PAGES) =>
  listAll((params) => stripe.refunds.list(params), { charge: String(chargeId) }, maxPages);

/** Cât mai e de rambursat clientului (bani), după rambursările reale, inclusiv cele în așteptare. */
export function refundableCents(charge, refunds) {
  const live = refunds.filter(isLiveRefund).reduce((total, r) => total + Number(r.amount || 0), 0);
  // dacă una a eșuat, totalul de pe plată poate să o includă încă; altfel se ia valoarea cea mai prudentă
  const refunded = refunds.every(isLiveRefund) ? Math.max(live, Number(charge.amount_refunded || 0)) : live;
  return Math.max(0, Number(charge.amount_captured ?? charge.amount ?? 0) - refunded);
}

/** Plata, rambursările (pe status) și transferurile comenzii. Aruncă dacă plata nu poate fi citită. */
export async function loadOrderStripeState({ stripe, orderId, paymentIntentId, knownTransferIds = [], maxPages = DEFAULT_MAX_PAGES }) {
  const intent = await stripe.paymentIntents.retrieve(paymentIntentId);
  const chargeId = idOf(intent.latest_charge);
  if (!chargeId) throw new Error("payment_has_no_charge");

  const [charge, refunds] = await Promise.all([
    stripe.charges.retrieve(chargeId),
    listChargeRefunds(stripe, chargeId, maxPages),
  ]);
  const transfers = await inspectOrderTransfers({ stripe, orderId, charge, knownTransferIds, maxPages });

  const refundedCents = { succeeded: 0, pending: 0, failed: 0 };
  for (const refund of refunds) {
    const key =
      refund.status === "succeeded" ? "succeeded" : isLiveRefund(refund) ? "pending" : "failed";
    refundedCents[key] += Number(refund.amount || 0);
  }

  return {
    chargeId,
    livemode: Boolean(charge.livemode),
    currency: charge.currency,
    paid: intent.status === "succeeded" && charge.paid === true && charge.captured === true,
    belongsToOrder: intent.metadata?.orderId === String(orderId),
    disputed: Boolean(charge.disputed),
    paidCents: Number(charge.amount_captured ?? charge.amount ?? 0),
    refundedCents,
    remainingCents: refundableCents(charge, refunds),
    refunds: refunds.map((r) => ({ id: r.id, status: r.status, amountCents: r.amount })),
    transfers,
  };
}

/** Motivele pentru care o rambursare integrală din soldul platformei NU e sigură (listă goală = sigură). */
export function platformRefundBlockers(state) {
  return [
    !state.belongsToOrder && "payment_not_of_order",
    !state.paid && "payment_not_captured",
    state.disputed && "payment_disputed",
    state.refunds.some(isLiveRefund) && "refund_already_exists",
    state.transfers.state !== "none_confirmed" && `transfers_${state.transfers.state}`,
  ].filter(Boolean);
}
