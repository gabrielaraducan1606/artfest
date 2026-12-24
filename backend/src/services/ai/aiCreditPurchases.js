// backend/src/services/ai/aiCreditPurchases.js
//
// Cumpărarea pachetelor de credite AI: plată UNICĂ prin Stripe Checkout (mode "payment", fără abonament).
//
//  1. startPurchase: pachetul ACTIV din Admin (preț și credite din baza de date, nu din cerere) -> achiziție PENDING
//     + sesiune Checkout (metadata.kind = "ai_credit_purchase"). Idempotent pe Idempotency-Key.
//  2. webhook checkout.session.completed / async_payment_succeeded cu plata confirmată -> PAID + creditele se
//     adaugă O SINGURĂ DATĂ (wallet.purchase cu referința = id-ul achiziției) + cererea de document fiscal.
//     Fără plată confirmată NU se alocă nimic.
//  3. checkout.session.expired -> EXPIRED (abandonată); async_payment_failed -> FAILED. Nimic alocat.
//  4. rambursări: din Admin (adminRefund, cu plafon și credite blocate înainte de Stripe) sau externe din Stripe
//     (charge.refunded -> fiecare rambursare reconciliată o dată; depășirea părții neconsumate = incident în Admin).
//
// Comutator: AI_CREDIT_PURCHASE_ENABLED=true, OPRIT implicit. Pe un server publicat cere în plus aprobarea
// AI_CREDIT_PRODUCTION_PURCHASE=approved, debitarea activă, Stripe LIVE și facturarea reală aprobată.
// Toate încasările merg în contul Stripe principal Artfest: fără Connect, transfer_data, on_behalf_of sau split.
import crypto from "node:crypto";
import { prisma as defaultPrisma } from "../../db.js";
import { isAiCreditDebitActive, isDeployedEnv, isAiCreditWalletVisible, isProductionApproved } from "./aiCreditFlags.js";
import { aiCreditInvoicingSettings, recordAiCreditInvoiceRequest } from "./aiCreditInvoices.js";
import { isVerifiedLocalStripeTest, webhookSecrets } from "../../config/localStripeTest.js";

export const PURCHASE_KIND = "ai_credit_purchase";
const CHECKOUT_MINUTES = 30;

export class AiCreditPurchaseError extends Error {
  constructor(code, message, status = 409) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/**
 * Poate fi pornită o plată pentru credite AI în acest mediu? Motivele (coduri stabile) explică exact ce lipsește:
 *  - deployed_server: pe serverele publicate (producție, Render, Vercel) cumpărarea e OPRITĂ până la aprobarea
 *    explicită AI_CREDIT_PRODUCTION_PURCHASE=approved; cu aprobarea, se cer în plus (doar pe serverele publicate):
 *      debit_off           debitarea nu e activă (creditele cumpărate n-ar avea la ce folosi);
 *      stripe_not_live     cheia Stripe nu e LIVE (sk_live_) în producție;
 *      webhook_secret_missing  STRIPE_WEBHOOK_SECRET lipsește;
 *      invoicing_not_live  facturarea reală nu e aprobată și configurată (decizia: fără vânzare fără factură);
 *  - switch_off: AI_CREDIT_PURCHASE_ENABLED nu e "true";
 *  - wallet_hidden: portofelul nu e afișat (AI_CREDIT_WALLET_UI=off);
 *  - stripe_not_test: local se acceptă DOAR mediul Stripe TEST verificat (cheie sk_test_, bază DEV, APP_URL pe
 *    localhost, NODE_ENV=development) - niciodată o plată reală;
 *  - webhook_secret_missing: fără secretul webhook (STRIPE_WEBHOOK_SECRET sau „npm run stripe:listen”) plata nu
 *    s-ar confirma niciodată, deci creditele n-ar fi alocate;
 *  - invoicing_off: evidența facturii lipsește (AI_CREDIT_INVOICING_MODE = off).
 * Pachetele active se verifică separat (ruta /packs: no_active_packs).
 */
export function aiCreditPurchaseAvailability(env = process.env, { secrets = webhookSecrets, verifiedLocal = isVerifiedLocalStripeTest } = {}) {
  const reasons = [];
  const deployed = isDeployedEnv(env);
  const invoicing = aiCreditInvoicingSettings(env);
  if (deployed && !isProductionApproved(env, "AI_CREDIT_PRODUCTION_PURCHASE")) reasons.push("deployed_server");
  if (String(env.AI_CREDIT_PURCHASE_ENABLED ?? "").trim().toLowerCase() !== "true") reasons.push("switch_off");
  if (!isAiCreditWalletVisible(env)) reasons.push("wallet_hidden");
  if (deployed) {
    if (!isAiCreditDebitActive(env)) reasons.push("debit_off");
    if (String(env.NODE_ENV ?? "").trim().toLowerCase() === "production" && !String(env.STRIPE_SECRET_KEY ?? "").startsWith("sk_live_")) reasons.push("stripe_not_live");
    if (!String(env.STRIPE_WEBHOOK_SECRET ?? "").trim()) reasons.push("webhook_secret_missing");
    if (invoicing.mode !== "live") reasons.push("invoicing_not_live");
  } else {
    if (!verifiedLocal(env)) reasons.push("stripe_not_test");
    if (!secrets(env).length) reasons.push("webhook_secret_missing");
  }
  if (invoicing.mode === "off") reasons.push("invoicing_off");
  return { available: reasons.length === 0, reasons };
}

export function isAiCreditPurchaseEnabled(env = process.env, deps) {
  return aiCreditPurchaseAvailability(env, deps).available;
}

const entry = (now, text) => ({ at: now.toISOString(), text });
const isMissingTable = (e) => e?.code === "P2021" || /does not exist|42P01/i.test(String(e?.message || ""));
const idOf = (v) => (typeof v === "string" ? v : v?.id) || null;

/** Doar o cale relativă din aplicație (fără alt domeniu) pentru revenirea după plată. */
export function safeReturnPath(value) {
  const p = String(value || "").trim();
  if (!p.startsWith("/") || p.startsWith("//") || p.includes("\\") || p.length > 200) return "/desktop";
  return p;
}

function withQuery(origin, path, params) {
  const url = new URL(path, origin);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return url.toString();
}

/** Creditele încă neconsumate dintr-un pachet: cât s-a alocat, minus ce s-a rambursat, plafonat la soldul cumpărat. */
export function unconsumedCredits(purchase, wallet) {
  const left = Math.max(0, Number(purchase.credits || 0) - Number(purchase.refundedCredits || 0));
  return Math.min(left, Math.max(0, Number(wallet?.purchased || 0)));
}

/** Suma maximă rambursabilă = partea neconsumată, proporțional cu prețul (bani întregi). */
export function refundQuote(purchase, wallet) {
  const credits = unconsumedCredits(purchase, wallet);
  const cents = purchase.credits ? Math.floor((Number(purchase.priceCents) * credits) / Number(purchase.credits)) : 0;
  return { credits, cents: Math.max(0, Math.min(cents, Number(purchase.priceCents) - Number(purchase.refundedCents || 0))) };
}

export function createAiCreditPurchases({ db = defaultPrisma, stripe, wallet, packs, env = process.env, now = () => new Date(), appOrigin = env.APP_ORIGIN || env.FRONTEND_URL || "http://localhost:5173", logger = console, isEnabled = () => isAiCreditPurchaseEnabled(env) } = {}) {
  async function startPurchase({ vendorId, userId = null, packId, idempotencyKey = null, returnPath = "/desktop" }) {
    if (!isEnabled()) throw new AiCreditPurchaseError("purchase_unavailable", "Cumpărarea creditelor AI nu este disponibilă încă.", 503);
    const pack = (await packs.list({ activeOnly: true })).find((p) => p.id === String(packId || ""));
    if (!pack) throw new AiCreditPurchaseError("pack_not_found", "Pachetul nu mai este disponibil.", 404);
    if (!(pack.priceCents > 0)) throw new AiCreditPurchaseError("pack_without_price", "Pachetul nu are un preț valid.", 409);
    const key = idempotencyKey ? String(idempotencyKey).slice(0, 80) : null;
    if (key) {
      const existing = await db.aiCreditPurchase.findUnique({ where: { vendorId_idempotencyKey: { vendorId, idempotencyKey: key } } });
      if (existing?.stripeCheckoutSessionId && existing.status === "PENDING") {
        const session = await stripe.checkout.sessions.retrieve(existing.stripeCheckoutSessionId);
        if (session?.url && session.status === "open") return { purchaseId: existing.id, url: session.url, repeated: true };
      }
      if (existing) throw new AiCreditPurchaseError("purchase_exists", "Această cumpărare a fost deja inițiată. Reîncarcă pagina.");
    }
    const at = now();
    const path = safeReturnPath(returnPath);
    const purchase = await db.aiCreditPurchase.create({
      data: {
        vendorId,
        packId: pack.id,
        packName: pack.name,
        credits: pack.credits,
        priceCents: pack.priceCents,
        currency: pack.currency || "RON",
        idempotencyKey: key,
        returnPath: path,
        createdByUserId: userId ? String(userId).slice(0, 64) : null,
        history: [entry(at, "Plată inițiată")],
      },
    });
    let session;
    try {
      session = await stripe.checkout.sessions.create(
        {
          mode: "payment",
          // doar card (decizia 2026-12-22): fără Klarna sau alte metode activate automat în contul Stripe
          payment_method_types: ["card"],
          line_items: [
            {
              quantity: 1,
              price_data: {
                currency: String(pack.currency || "RON").toLowerCase(),
                unit_amount: pack.priceCents,
                product_data: { name: `Credite AI Artfest - ${pack.name}`, description: `${pack.credits} credite AI. Creditele cumpărate nu expiră.` },
              },
            },
          ],
          metadata: { kind: PURCHASE_KIND, purchaseId: purchase.id, vendorId, packId: pack.id },
          payment_intent_data: { metadata: { kind: PURCHASE_KIND, purchaseId: purchase.id, vendorId } },
          client_reference_id: purchase.id,
          expires_at: Math.floor(at.getTime() / 1000) + CHECKOUT_MINUTES * 60,
          success_url: withQuery(appOrigin, path, { aiCredits: "success", purchase: purchase.id }),
          cancel_url: withQuery(appOrigin, path, { aiCredits: "cancelled", purchase: purchase.id }),
        },
        { idempotencyKey: `ai-credit-purchase-${purchase.id}` }
      );
    } catch (error) {
      await db.aiCreditPurchase.update({ where: { id: purchase.id }, data: { status: "FAILED", lastError: String(error?.message || error).slice(0, 500) } });
      throw new AiCreditPurchaseError("checkout_failed", "Plata nu a putut fi pornită. Încearcă din nou.", 502);
    }
    await db.aiCreditPurchase.update({ where: { id: purchase.id }, data: { stripeCheckoutSessionId: session.id, livemode: Boolean(session.livemode) } });
    return { purchaseId: purchase.id, url: session.url };
  }

  /** Plata confirmată: PAID + credite (o singură dată) + cererea de document. Idempotent. */
  async function confirmPaid(session) {
    const purchaseId = session?.metadata?.purchaseId;
    if (!purchaseId) return { handled: false };
    const purchase = await db.aiCreditPurchase.findUnique({ where: { id: String(purchaseId) } });
    if (!purchase) return { handled: true, ignored: "unknown_purchase" };
    if (session.payment_status !== "paid") return { handled: true, waiting: true }; // plată asincronă: așteptăm confirmarea
    if (Number(session.amount_total) !== Number(purchase.priceCents)) {
      await db.aiCreditPurchase.update({ where: { id: purchase.id }, data: { lastError: `Sumă neașteptată: ${session.amount_total}` } });
      return { handled: true, ignored: "amount_mismatch" };
    }
    const at = now();
    const paymentIntentId = idOf(session.payment_intent);
    await db.aiCreditPurchase.updateMany({
      where: { id: purchase.id, status: { in: ["PENDING", "EXPIRED", "FAILED"] } },
      data: { status: "PAID", paidAt: at, stripePaymentIntentId: paymentIntentId, livemode: Boolean(session.livemode), history: [...(purchase.history || []), entry(at, "Plată confirmată")] },
    });
    // creditele: referința = id-ul achiziției -> un webhook repetat nu le dublează
    const credit = await wallet.purchase({ vendorId: purchase.vendorId, packCredits: purchase.credits, reference: purchase.id, userId: purchase.createdByUserId, note: purchase.packName });
    await db.aiCreditPurchase.updateMany({ where: { id: purchase.id, creditedAt: null }, data: { creditedAt: at } });
    await recordAiCreditInvoiceRequest({
      db,
      settings: aiCreditInvoicingSettings(env),
      purchase: { ...purchase, paidAt: purchase.paidAt || at, livemode: Boolean(session.livemode) },
      kind: "PURCHASE",
      sourceRef: paymentIntentId || session.id,
      amountCents: purchase.priceCents,
      credits: purchase.credits,
      now: at,
      logger,
    });
    // comisionul Stripe (informativ, pentru Admin); nu blochează niciodată confirmarea
    try {
      await recordStripeFee(purchase.id);
    } catch (error) {
      logger.warn?.("[ai credit purchases] stripe fee:", error?.message || error);
    }
    return { handled: true, credited: !credit.repeated };
  }

  /**
   * Comisionul Stripe real al plății (balance transaction), notat O SINGURĂ DATĂ în istoricul achiziției
   * ({ stripeFee: { feeCents, currency, netCents, balanceTransactionId } }) - fără registru separat.
   * null = încă indisponibil (Stripe nu a decontat tranzacția) -> Adminul îl poate citi ulterior.
   */
  async function recordStripeFee(purchaseId) {
    const p = await db.aiCreditPurchase.findUnique({ where: { id: String(purchaseId) } });
    if (!p?.stripePaymentIntentId) return null;
    const known = (Array.isArray(p.history) ? p.history : []).find((h) => h && h.stripeFee);
    if (known) return known.stripeFee;
    const pi = await stripe.paymentIntents.retrieve(p.stripePaymentIntentId, { expand: ["latest_charge.balance_transaction"] });
    const bt = pi?.latest_charge?.balance_transaction;
    if (!bt || typeof bt !== "object") return null;
    const fee = { feeCents: Math.trunc(Number(bt.fee) || 0), currency: String(bt.currency || "").toUpperCase(), netCents: Math.trunc(Number(bt.net) || 0), balanceTransactionId: String(bt.id || "") };
    const at = now();
    // condiționat de versiune: un alt webhook / Admin care a scris între timp nu e suprascris
    await db.aiCreditPurchase.updateMany({
      where: { id: p.id, updatedAt: p.updatedAt },
      data: { history: [...(p.history || []), { ...entry(at, `Comision Stripe: ${fee.feeCents / 100} ${fee.currency}`), stripeFee: fee }] },
    });
    return fee;
  }

  async function markClosed(session, status, text) {
    const purchaseId = session?.metadata?.purchaseId;
    if (!purchaseId) return { handled: false };
    const at = now();
    const purchase = await db.aiCreditPurchase.findUnique({ where: { id: String(purchaseId) } });
    if (!purchase) return { handled: true, ignored: "unknown_purchase" };
    // doar din PENDING (o plată eșuată nu devine „abandonată” la expirarea ulterioară a sesiunii); istoricul păstrează trecerea
    await db.aiCreditPurchase.updateMany({
      where: { id: purchase.id, status: "PENDING" },
      data: { status, lastError: text, history: [...(Array.isArray(purchase.history) ? purchase.history : []), entry(at, text)] },
    });
    return { handled: true, status, at };
  }

  /* ---------------- rambursări ---------------- */
  //
  // Rambursarea din Admin (adminRefund), în ordinea asta:
  //   1. cererea se înregistrează în istoricul achiziției (condiționat de versiune: o singură cerere activă);
  //   2. creditele aferente se BLOCHEAZĂ (scoase din sold) înainte de Stripe - nu mai pot fi consumate între timp;
  //   3. abia apoi rambursarea Stripe (cheie de idempotență = cererea: dublu-click / reîncercare = o singură rambursare).
  //   Stripe refuză -> creditele revin; rezultat necunoscut -> cererea rămâne „de reîncercat” cu aceeași cheie.
  // Tipuri, tratate separat:
  //   commercial     suma maximă = contravaloarea creditelor NECONSUMATE din pachet (plafon în backend);
  //   mandatory      rambursare obligatorie (ex. legală) și
  //   artfest_error  eroare Artfest: pot depăși partea neconsumată (până la suma rămasă), motiv obligatoriu,
  //                  fără incident - decizia e asumată de Admin; creditele scoase sunt tot doar cele neconsumate.
  // O rambursare pornită DIRECT din Stripe (fără cerere Artfest) se tratează ca externă: se scad creditele
  // proporționale încă neconsumate; dacă suma depășește contravaloarea lor, diferența se înregistrează exact
  // (suma reală rambursată rămâne cea din Stripe) și se deschide un incident vizibil în Admin.
  const REFUND_MODES = { commercial: "Rambursare comercială", mandatory: "Rambursare obligatorie", artfest_error: "Rambursare pentru o eroare Artfest" };
  const historyOf = (p) => (Array.isArray(p?.history) ? p.history : []);
  const holdsOf = (p) => historyOf(p).filter((h) => h && h.refundHold).map((h) => h.refundHold);
  const seenRefunds = (p) => new Set(historyOf(p).filter((h) => h && h.stripeRefund).map((h) => h.stripeRefund.id));
  const valueOf = (p, credits) => (p.credits ? Math.floor((Number(p.priceCents) * credits) / Number(p.credits)) : 0);
  const creditsFor = (p, cents) => (p.priceCents ? Math.ceil((Number(p.credits) * cents) / Number(p.priceCents)) : 0);
  // sumele trimise la Stripe și încă neconfirmate prin webhook (nu sunt încă în refundedCents)
  const inFlightCents = (p) => holdsOf(p).filter((h) => h.state === "sent").reduce((a, h) => a + h.cents, 0);

  /** Citește-modifică-scrie istoricul (și câmpurile) condiționat de versiune; reîncearcă la concurență. */
  async function mutate(purchaseId, change) {
    for (let i = 0; i < 6; i++) {
      const p = await db.aiCreditPurchase.findUnique({ where: { id: purchaseId } });
      if (!p) return null;
      const c = change(p);
      if (!c) return p;
      const { count } = await db.aiCreditPurchase.updateMany({ where: { id: p.id, updatedAt: p.updatedAt }, data: { history: c.history ?? historyOf(p), ...(c.data || {}) } });
      if (count === 1) return { ...p, ...(c.data || {}), history: c.history ?? historyOf(p) };
    }
    throw new AiCreditPurchaseError("purchase_busy", "Achiziția este modificată chiar acum. Încearcă din nou.", 409);
  }
  const patchHold = (p, requestId, patch, text) =>
    historyOf(p)
      .map((h) => (h?.refundHold?.requestId === requestId ? { ...h, refundHold: { ...h.refundHold, ...(typeof patch === "function" ? patch(h.refundHold) : patch) } } : h))
      .concat(text ? [entry(now(), text)] : []);

  /** Cât se poate rambursa acum, pe tipuri (Admin). */
  async function refundLimits(purchaseId) {
    const p = await db.aiCreditPurchase.findUnique({ where: { id: String(purchaseId) } });
    if (!p) throw new AiCreditPurchaseError("purchase_not_found", "Achiziția nu există.", 404);
    const w = await wallet.adminWallet(p.vendorId);
    const unconsumed = unconsumedCredits(p, w?.wallet || w);
    const remainingCents = Math.max(0, Number(p.priceCents) - Number(p.refundedCents || 0) - inFlightCents(p));
    const busy = holdsOf(p).some((h) => h.state === "pending" || h.state === "unknown");
    return { p, unconsumed, remainingCents, commercialMaxCents: Math.min(valueOf(p, unconsumed), remainingCents), exceptionalMaxCents: remainingCents, busy };
  }

  async function revertHold(p, hold, reasonText) {
    const r = hold.credits > 0 ? await wallet.revertPurchaseRefund({ vendorId: p.vendorId, reference: `hold:${hold.requestId}`, note: "Rambursare respinsă" }) : { restored: 0 };
    return mutate(p.id, (cur) => {
      const h = holdsOf(cur).find((x) => x.requestId === hold.requestId);
      if (!h || h.state === "failed") return null;
      return {
        history: patchHold(cur, hold.requestId, { state: "failed", error: reasonText }, `Rambursare nefinalizată (${reasonText}); ${r.restored} credite restituite`),
        data: { refundedCredits: Math.max(0, Number(cur.refundedCredits || 0) - Number(h.credits || 0)) },
      };
    });
  }

  async function sendRefund(p, hold) {
    try {
      const refund = await stripe.refunds.create(
        { payment_intent: p.stripePaymentIntentId, amount: hold.cents, reason: "requested_by_customer", metadata: { kind: PURCHASE_KIND, purchaseId: p.id, aiCreditRefundRequest: hold.requestId, mode: hold.mode } },
        { idempotencyKey: `ai-credit-refund-${hold.requestId}` }
      );
      if (refund.status === "failed" || refund.status === "canceled") {
        await revertHold(p, hold, `Stripe: ${refund.status}`);
        throw new AiCreditPurchaseError("refund_rejected", "Stripe a respins rambursarea. Creditele au fost restituite.", 409);
      }
      const saved = await mutate(p.id, (cur) => ({
        // webhook-ul poate sosi înaintea acestui pas: o cerere deja confirmată rămâne confirmată
        history: patchHold(cur, hold.requestId, (h) => ({ state: h.state === "confirmed" ? "confirmed" : "sent", stripeRefundId: refund.id }), `Trimisă la Stripe (${refund.id})`),
      }));
      return { ok: true, refund: holdsOf(saved).find((h) => h.requestId === hold.requestId) };
    } catch (error) {
      if (error instanceof AiCreditPurchaseError) throw error;
      const definite = Number(error?.statusCode) >= 400 && Number(error?.statusCode) < 500;
      if (definite) {
        await revertHold(p, hold, String(error?.message || "respinsă").slice(0, 200));
        throw new AiCreditPurchaseError("refund_rejected", "Stripe a respins rambursarea. Creditele au fost restituite.", 409);
      }
      await mutate(p.id, (cur) => ({ history: patchHold(cur, hold.requestId, { state: "unknown", error: String(error?.message || error).slice(0, 200) }, "Rezultat Stripe necunoscut: de reîncercat") }));
      throw new AiCreditPurchaseError("refund_unknown", "Rezultatul rambursării nu este cunoscut. Reîncearcă aceeași cerere: nu se va rambursa de două ori.", 502);
    }
  }

  /**
   * Rambursarea din Admin. requestId = cheia cererii (aceeași cerere repetată = același rezultat, fără a doua
   * rambursare). amountCents lipsă = maximul permis pentru tip.
   */
  async function adminRefund({ purchaseId, mode = "commercial", amountCents = null, reason = "", requestId, adminId = null }) {
    if (!REFUND_MODES[mode]) throw new AiCreditPurchaseError("invalid_mode", "Tipul rambursării nu este valid.", 400);
    const why = String(reason || "").trim().slice(0, 300);
    if (why.length < 5) throw new AiCreditPurchaseError("reason_required", "Motivul rambursării este obligatoriu (minimum 5 caractere).", 400);
    const rid = String(requestId || "").trim().slice(0, 80);
    if (rid.length < 8) throw new AiCreditPurchaseError("request_id_required", "Cererea nu are un identificator valid.", 400);
    const id = String(purchaseId);
    for (let attempt = 0; attempt < 4; attempt++) {
      const lim = await refundLimits(id);
      const { p } = lim;
      const existing = holdsOf(p).find((h) => h.requestId === rid);
      if (existing) {
        if (existing.state === "unknown") return sendRefund(p, existing); // aceeași cheie Stripe: fără dublare
        return { ok: existing.state !== "failed", repeated: true, refund: existing };
      }
      if (!["PAID", "PARTIALLY_REFUNDED"].includes(p.status) || !p.stripePaymentIntentId) {
        throw new AiCreditPurchaseError("not_refundable", "Achiziția nu poate fi rambursată în starea actuală.", 409);
      }
      if (lim.busy) throw new AiCreditPurchaseError("refund_in_progress", "O altă rambursare pentru acest pachet este în curs.", 409);
      const maxCents = mode === "commercial" ? lim.commercialMaxCents : lim.exceptionalMaxCents;
      const amount = amountCents == null || amountCents === "" ? maxCents : Math.trunc(Number(amountCents));
      if (!(amount > 0) || !Number.isFinite(amount)) throw new AiCreditPurchaseError("nothing_to_refund", "Nu există o sumă rambursabilă pentru acest tip.", 409);
      if (amount > maxCents) {
        const e = new AiCreditPurchaseError("amount_exceeds_limit", `Suma maximă pentru acest tip este ${(maxCents / 100).toFixed(2)} ${p.currency}.`, 400);
        e.maxCents = maxCents;
        throw e;
      }
      const credits = Math.min(lim.unconsumed, creditsFor(p, amount));
      const at = now();
      const hold = { requestId: rid, mode, cents: amount, credits, reason: why, adminId: adminId ? String(adminId).slice(0, 64) : null, state: "pending", at: at.toISOString() };
      // 1. cererea: o singură cerere activă (versiunea achiziției se schimbă -> cererea simultană recitește și e refuzată)
      const { count } = await db.aiCreditPurchase.updateMany({
        where: { id: p.id, updatedAt: p.updatedAt },
        data: { history: [...historyOf(p), { ...entry(at, `${REFUND_MODES[mode]} cerută: ${amount / 100} ${p.currency}, ${credits} credite blocate. Motiv: ${why}`), refundHold: hold }] },
      });
      if (count !== 1) continue;
      // 2. creditele, blocate înainte de Stripe
      const r = credits > 0 ? await wallet.refundPurchase({ vendorId: p.vendorId, credits, reference: `hold:${rid}`, note: REFUND_MODES[mode] }) : { removed: 0 };
      // consumate chiar acum (între calcul și blocare): la rambursarea comercială suma scade la contravaloarea lor
      const cents = mode === "commercial" && r.removed < credits ? Math.min(amount, valueOf(p, r.removed)) : amount;
      const saved = await mutate(p.id, (cur) => ({
        history: patchHold(cur, rid, { credits: r.removed, cents }),
        data: { refundedCredits: Number(cur.refundedCredits || 0) + r.removed },
      }));
      const current = holdsOf(saved).find((h) => h.requestId === rid);
      if (!(current.cents > 0)) {
        await revertHold(saved, current, "nimic de rambursat");
        throw new AiCreditPurchaseError("nothing_to_refund", "Creditele au fost consumate între timp; nu mai există o sumă rambursabilă.", 409);
      }
      // 3. Stripe
      return sendRefund(saved, current);
    }
    throw new AiCreditPurchaseError("purchase_busy", "Achiziția este modificată chiar acum. Încearcă din nou.", 409);
  }

  /** Webhook charge.refunded: reconciliază fiecare rambursare Stripe a plății, o singură dată. */
  async function syncRefund(charge) {
    const paymentIntentId = idOf(charge?.payment_intent);
    if (!paymentIntentId) return { handled: false };
    const purchase = await db.aiCreditPurchase.findUnique({ where: { stripePaymentIntentId: paymentIntentId } });
    if (!purchase) return { handled: false };
    // sursa adevărului: lista rambursărilor din Stripe (fiecare cu id-ul și metadatele ei)
    const list = await stripe.refunds.list({ payment_intent: paymentIntentId, limit: 100 });
    const refunds = (list?.data || []).filter((r) => r.status === "succeeded" || r.status === "pending").sort((a, b) => a.created - b.created);
    const result = { handled: true, removed: 0, shortfall: 0, incidents: 0 };
    for (const refund of refunds) {
      const p = await db.aiCreditPurchase.findUnique({ where: { id: purchase.id } });
      if (seenRefunds(p).has(refund.id)) continue;
      const hold = holdsOf(p).find((h) => h.stripeRefundId === refund.id || (refund.metadata?.aiCreditRefundRequest && h.requestId === refund.metadata.aiCreditRefundRequest));
      const at = now();
      let removed = 0;
      let incident = null;
      if (hold) {
        removed = hold.credits; // blocate deja la cerere
      } else {
        // externă (din Stripe): creditele proporționale încă neconsumate; referința = id-ul rambursării (idempotent)
        const wanted = Math.max(0, Math.min(Number(p.credits) - Number(p.refundedCredits || 0), creditsFor(p, refund.amount)));
        const r = wanted > 0 ? await wallet.refundPurchase({ vendorId: p.vendorId, credits: wanted, reference: refund.id, note: "Rambursare din Stripe" }) : { removed: 0, shortfall: 0 };
        removed = r.removed;
        if (removed < wanted) {
          const covered = Math.min(refund.amount, valueOf(p, removed));
          incident = { refundId: refund.id, cents: refund.amount, coveredCents: covered, excessCents: refund.amount - covered, consumedCredits: wanted - removed, source: "stripe_external", status: "open", at: at.toISOString() };
        }
      }
      const text = hold
        ? `Rambursare confirmată de Stripe (${refund.id}): ${refund.amount / 100} ${p.currency}, ${removed} credite`
        : `Rambursare din Stripe (${refund.id}): ${refund.amount / 100} ${p.currency}; ${removed} credite neconsumate scoase${incident ? `; INCIDENT: ${incident.excessCents / 100} ${p.currency} peste contravaloarea creditelor neconsumate (${incident.consumedCredits} credite deja folosite)` : ""}`;
      await mutate(p.id, (cur) => {
        if (seenRefunds(cur).has(refund.id)) return null;
        const base = hold ? patchHold(cur, hold.requestId, { state: "confirmed", stripeRefundId: refund.id }) : historyOf(cur);
        return {
          history: [...base, { ...entry(at, text), stripeRefund: { id: refund.id, cents: refund.amount, credits: removed, source: hold ? "artfest" : "stripe_external", mode: hold?.mode || null }, ...(incident ? { refundIncident: incident } : {}) }],
          data: {
            ...(hold ? {} : { refundedCredits: Number(cur.refundedCredits || 0) + removed }),
            ...(incident ? { lastError: `Incident rambursare: ${incident.excessCents / 100} ${cur.currency} peste partea neconsumată (${incident.consumedCredits} credite deja folosite).` } : {}),
          },
        };
      });
      await recordAiCreditInvoiceRequest({ db, settings: aiCreditInvoicingSettings(env), purchase: p, kind: "REFUND", sourceRef: refund.id, amountCents: refund.amount, credits: removed, now: at, logger });
      result.removed += hold ? 0 : removed;
      if (incident) {
        result.incidents += 1;
        result.shortfall += incident.consumedCredits;
      }
    }
    // totalul real rambursat (din Stripe) și starea
    const totalRefunded = Math.min(Number(charge.amount_refunded || 0), Number(purchase.priceCents));
    await mutate(purchase.id, (cur) => {
      if (totalRefunded <= Number(cur.refundedCents || 0)) return null;
      return { data: { refundedCents: totalRefunded, status: totalRefunded >= Number(cur.priceCents) ? "REFUNDED" : "PARTIALLY_REFUNDED" } };
    });
    return result;
  }

  /**
   * Evenimentele Stripe ale achizițiilor de credite. { handled: false } = evenimentul nu e al nostru și își
   * continuă drumul neschimbat în webhook-ul existent.
   */
  async function handleStripeEvent(event) {
    const object = event?.data?.object;
    const ours = object?.metadata?.kind === PURCHASE_KIND;
    switch (event?.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded":
        return ours ? confirmPaid(object) : { handled: false };
      case "checkout.session.async_payment_failed":
        return ours ? markClosed(object, "FAILED", "Plata nu a reușit.") : { handled: false };
      case "checkout.session.expired":
        return ours ? markClosed(object, "EXPIRED", "Plata a fost abandonată.") : { handled: false };
      case "charge.refunded":
        // orice rambursare trece pe aici: fără tabelul achizițiilor (migrație neaplicată) evenimentul își
        // continuă drumul neschimbat, nu blochează rambursările comenzilor
        try {
          return await syncRefund(object);
        } catch (error) {
          if (isMissingTable(error)) return { handled: false };
          throw error;
        }
      default:
        return { handled: false };
    }
  }

  async function vendorPurchase(vendorId, purchaseId) {
    const p = await db.aiCreditPurchase.findFirst({ where: { id: String(purchaseId), vendorId } });
    return p ? { id: p.id, status: p.status, credits: p.credits, priceCents: p.priceCents, currency: p.currency, packName: p.packName, paidAt: p.paidAt, creditedAt: p.creditedAt } : null;
  }

  return { startPurchase, handleStripeEvent, confirmPaid, syncRefund, vendorPurchase, recordStripeFee, adminRefund, refundLimits, REFUND_MODES };
}

export const newIdempotencyKey = () => crypto.randomUUID();

/** Comisionul Stripe notat în istoricul unei achiziții (sau null). */
export function purchaseStripeFee(purchase) {
  const h = (Array.isArray(purchase?.history) ? purchase.history : []).find((x) => x && x.stripeFee);
  return h ? h.stripeFee : null;
}
