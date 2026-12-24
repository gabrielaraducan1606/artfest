// Stripe în memorie pentru testele de abonamente: abonamente, facturi, programări, Checkout.
// NU e importat de cod de producție. Timpul (secunde) vine din `getClock`.

import assert from "node:assert/strict";
import Stripe from "stripe";

const sdk = new Stripe("sk_test_fake");
const copy = (v) => structuredClone(v);

export function addPeriod(t, interval) {
  const d = new Date(t * 1000);
  if (interval === "year") d.setUTCFullYear(d.getUTCFullYear() + 1);
  else d.setUTCMonth(d.getUTCMonth() + 1);
  return d.getTime() / 1000;
}

function must(map, id) {
  if (map.has(id)) return map.get(id);
  throw Object.assign(new Error(`No such ${id}`), { type: "StripeInvalidRequestError", code: "resource_missing" });
}

export function createFakeStripeBilling({ getClock, setClock }) {
  const S = {};
  let seq = 0;

  const reset = () => {
    for (const key of ["prices", "coupons", "subs", "invoices", "sessions", "schedules"]) S[key] = new Map();
    Object.assign(S, { calls: [], cardWorks: true, onRetrieve: null });
  };
  reset();

  // ca la Stripe: cuponul se aplică doar produsului lui, până la finalul termenului
  const net = (sub, price, at) => {
    const coupon = sub.discounts[0]?.coupon;
    const applies = coupon && at < sub.discounts[0].end && coupon.applies_to.products.includes(price.product);
    return price.unit_amount - (applies ? coupon.amount_off : 0);
  };

  const addPrice = (id, interval, unit_amount, product = id) => {
    S.prices.set(id, { id, product, active: true, currency: "ron", unit_amount, recurring: { interval, interval_count: 1 } });
    return id;
  };

  const line = (amount, start, end, price) => ({ amount, period: { start, end }, price });

  function newInvoice(sub, lines, billing_reason) {
    const amount = Math.max(0, lines.reduce((sum, l) => sum + l.amount, 0));
    const paid = S.cardWorks;
    const invoice = {
      id: `in_${++seq}`,
      subscription: sub.id,
      customer: sub.customer,
      created: getClock(),
      number: `N-${seq}`,
      livemode: false,
      billing_reason,
      payment_intent: `pi_${seq}`,
      currency: "ron",
      status: paid ? "paid" : "open",
      attempted: true,
      amount_due: amount,
      amount_paid: paid ? amount : 0,
      amount_remaining: paid ? 0 : amount,
      hosted_invoice_url: `https://invoice.test/${seq}`,
      lines: { data: lines },
    };
    S.invoices.set(invoice.id, invoice);
    sub.latest_invoice = invoice.id;
    return invoice;
  }

  function applyPrice(sub, price) {
    if (sub.item.price.recurring.interval !== price.recurring.interval) {
      sub.periodStart = getClock();
      sub.periodEnd = addPeriod(getClock(), price.recurring.interval);
    }
    sub.item = { ...sub.item, price };
  }

  function proration(sub, price, at) {
    const left = (sub.periodEnd - at) / (sub.periodEnd - sub.periodStart);
    const sameInterval = sub.item.price.recurring.interval === price.recurring.interval;
    return [
      line(-Math.round(net(sub, sub.item.price, sub.periodStart) * left), at, sub.periodEnd, sub.item.price),
      sameInterval
        ? line(Math.round(net(sub, price, at) * left), at, sub.periodEnd, price)
        : line(net(sub, price, at), at, addPeriod(at, price.recurring.interval), price),
    ];
  }

  const viewSub = (sub, expand = []) => {
    const { item, periodStart, periodEnd, ...rest } = sub;
    return copy({
      ...rest,
      items: { data: [item] },
      current_period_start: periodStart,
      current_period_end: periodEnd,
      discounts: expand.includes("discounts") ? sub.discounts : sub.discounts.map((d) => d.id),
      latest_invoice: expand.includes("latest_invoice") ? S.invoices.get(sub.latest_invoice) : sub.latest_invoice,
      schedule: expand.includes("schedule") && sub.schedule ? S.schedules.get(sub.schedule) : sub.schedule,
    });
  };

  const stripe = {
    webhooks: sdk.webhooks, // semnătura reală
    prices: { retrieve: async (id) => copy(must(S.prices, id)) },
    coupons: { retrieve: async (id) => copy(must(S.coupons, id)) },
    customers: {
      create: async (data) => ({ id: `cus_${data.metadata.vendorId}`, ...data }),
      update: async (_id, data) => S.calls.push(["customer.update", data]),
      retrieve: async (id) => ({
        id,
        invoice_settings: { default_payment_method: { card: { brand: "visa", last4: "4242", exp_month: 1, exp_year: 2030 } } },
      }),
    },
    checkout: {
      sessions: {
        create: async (data) => {
          const session = { ...copy(data), id: `cs_${++seq}`, status: "open", url: `https://checkout.test/${seq}`, subscription: null };
          S.sessions.set(session.id, session);
          return copy(session);
        },
        retrieve: async (id) => copy(must(S.sessions, id)),
        expire: async (id) => {
          const session = must(S.sessions, id);
          if (session.status !== "open") throw new Error("session not open");
          session.status = "expired";
          return copy(session);
        },
      },
    },
    subscriptions: {
      list: async ({ customer }) => ({
        data: [...S.subs.values()].filter((s) => s.customer === customer).map((s) => viewSub(s)),
      }),
      retrieve: async (id, { expand } = {}) => {
        const view = viewSub(must(S.subs, id), expand);
        await S.onRetrieve?.();
        return view;
      },
      update: async (id, data) => {
        const sub = must(S.subs, id);
        if ("cancel_at_period_end" in data) sub.cancel_at_period_end = data.cancel_at_period_end;
        if ("default_payment_method" in data) sub.default_payment_method = data.default_payment_method || null;
        if (data.items) {
          assert.equal(data.payment_behavior, "pending_if_incomplete");
          const price = must(S.prices, data.items[0].price);
          if (price.id === sub.item.price.id) return viewSub(sub); // aceeași cheie de idempotență
          const invoice = newInvoice(sub, proration(sub, price, data.proration_date), "subscription_update");
          if (invoice.status === "paid") applyPrice(sub, price);
          else sub.pending_update = { expires_at: getClock() + 23 * 3600, subscription_items: [{ price }] };
        }
        return viewSub(sub);
      },
      cancel: async (id, data = {}) => {
        Object.assign(must(S.subs, id), {
          status: "canceled",
          ended_at: getClock(),
          cancellation_details: { reason: "cancellation_requested", comment: data.cancellation_details?.comment ?? null },
        });
      },
    },
    subscriptionSchedules: {
      create: async ({ from_subscription }) => {
        const sub = must(S.subs, from_subscription);
        const schedule = {
          id: `sched_${++seq}`,
          status: "active",
          current_phase: { start_date: sub.periodStart, end_date: sub.periodEnd },
          phases: [],
        };
        S.schedules.set(schedule.id, schedule);
        sub.schedule = schedule.id;
        return copy(schedule);
      },
      update: async (id, { phases, end_behavior }) => {
        assert.equal(end_behavior, "release");
        assert.ok(phases.every((p) => p.proration_behavior === "none"));
        // o fază fără reduceri explicite le pierde pe cele ale abonamentului
        const owner = [...S.subs.values()].find((s) => s.schedule === id);
        for (const p of phases) assert.deepEqual((p.discounts || []).map((d) => d.discount), owner.discounts.map((d) => d.id));
        must(S.schedules, id).phases = [phases[0], { ...phases[1], start_date: phases[0].end_date }];
      },
      release: async (id) => {
        must(S.schedules, id).status = "released";
        for (const sub of S.subs.values()) if (sub.schedule === id) sub.schedule = null;
      },
    },
    invoices: {
      list: async ({ subscription, customer, status }) => ({
        data: [...S.invoices.values()]
          .filter(
            (i) =>
              (!subscription || i.subscription === subscription) &&
              (!customer || i.customer === customer) &&
              (!status || i.status === status)
          )
          .reverse()
          .map(copy),
      }),
      createPreview: async ({ subscription, subscription_details: d }) => ({
        amount_due: proration(must(S.subs, subscription), must(S.prices, d.items[0].price), d.proration_date).reduce(
          (sum, l) => sum + l.amount,
          0
        ),
      }),
      voidInvoice: async (id) => {
        const invoice = must(S.invoices, id);
        invoice.status = "void";
        must(S.subs, invoice.subscription).pending_update = null;
      },
    },
  };

  const lastSub = () => [...S.subs.values()].at(-1);

  /** Clientul completează pagina Checkout. */
  function payCheckout({ works = true } = {}) {
    const session = [...S.sessions.values()].at(-1);
    assert.equal(session.status, "open");
    assert.equal(session.subscription_data.trial_period_days, undefined);
    S.cardWorks = works;
    const now = getClock();
    const price = S.prices.get(session.line_items[0].price);
    const end = addPeriod(now, price.recurring.interval);
    const coupon = session.discounts && must(S.coupons, session.discounts[0].coupon);
    let until = now;
    for (let i = 0; coupon && i < coupon.duration_in_months; i += 1) until = addPeriod(until, "month");
    const sub = {
      id: `sub_${++seq}`,
      customer: session.customer,
      metadata: session.subscription_data.metadata,
      status: works ? "active" : "incomplete",
      start_date: now,
      periodStart: now,
      periodEnd: end,
      item: { id: "si_1", price },
      cancel_at_period_end: false,
      default_payment_method: "pm_1",
      schedule: null,
      pending_update: null,
      discounts: coupon ? [{ id: `di_${seq}`, coupon, end: until }] : [],
    };
    S.subs.set(sub.id, sub);
    newInvoice(sub, [line(net(sub, price, now), now, end, price)], "subscription_create");
    if (works) Object.assign(session, { status: "complete", subscription: sub.id });
    return { sub, session };
  }

  /** Ce face Stripe singur la finalul perioadei: anulare, schimbare programată, reînnoire. */
  function renew(sub = lastSub(), { works = true } = {}) {
    setClock(sub.periodEnd + 3600);
    if (sub.cancel_at_period_end) {
      Object.assign(sub, {
        status: "canceled",
        ended_at: sub.periodEnd,
        cancellation_details: { reason: "cancellation_requested" },
      });
      return;
    }
    if (sub.schedule) {
      sub.item = { ...sub.item, price: S.prices.get(S.schedules.get(sub.schedule).phases[1].items[0].price) };
      sub.schedule = null;
    }
    S.cardWorks = works;
    const start = sub.periodEnd;
    sub.periodStart = start;
    sub.periodEnd = addPeriod(start, sub.item.price.recurring.interval);
    newInvoice(sub, [line(net(sub, sub.item.price, start), start, sub.periodEnd, sub.item.price)], "subscription_cycle");
    sub.status = works ? "active" : "past_due";
  }

  function payOpenInvoice(sub = lastSub()) {
    const invoice = S.invoices.get(sub.latest_invoice);
    assert.equal(invoice.status, "open");
    Object.assign(invoice, { status: "paid", amount_paid: invoice.amount_due, amount_remaining: 0 });
    if (sub.pending_update) {
      applyPrice(sub, sub.pending_update.subscription_items[0].price);
      sub.pending_update = null;
    }
    sub.status = "active";
  }

  const latestInvoice = (sub = lastSub()) => S.invoices.get(sub.latest_invoice);

  return { S, stripe, reset, addPrice, viewSub, lastSub, latestInvoice, payCheckout, renew, payOpenInvoice };
}

/** Evenimentul serializat + antetul de semnătură, ca la Stripe. */
export function signedEvent({ id, type, object, secret }) {
  const payload = JSON.stringify({ id, object: "event", type, data: { object } });
  const signature = sdk.webhooks.generateTestHeaderString({ payload, secret, timestamp: Math.floor(Date.now() / 1000) });
  return { payload, signature };
}
