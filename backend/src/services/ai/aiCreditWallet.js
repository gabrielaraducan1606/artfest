// backend/src/services/ai/aiCreditWallet.js
//
// Portofelul de credite AI în baza de date (regulile: aiCreditWalletRules.js; docs/credite-ai-analiza.md §14-§15).
//
// Fiecare operație e o tranzacție care blochează rândul portofelului furnizorului (SELECT ... FOR UPDATE):
// două operațiuni pornite simultan nu pot vedea amândouă același sold, deci deficitul rămâne controlat.
//
// Fluxul unei acțiuni taxabile (aiMeteredOperation.js):
//   reserve()  la ÎNCEPUT  -> permisă doar dacă există credite disponibile (rezervare cu expirare);
//   commit()   la SUCCES   -> debitare integrală; ce nu acoperă soldul devine deficit intern (plafonat);
//   release()  la EȘEC     -> nimic debitat.
// Alocarea lunară (Europe/Bucharest) se face la prima folosire din lună și printr-o trecere orară
// (createMonthlyGrantScheduler), idempotent pe perioadă. purchase() compensează întâi deficitul.
//
// Debitarea e oprită implicit și imposibilă în producție (aiCreditFlags.js). Fără plăți automate,
// fără sume în bani: doar credite. Tabelele: migrațiile 20261211120000 + 20261212120000.

import crypto from "node:crypto";
import {
  DEFAULT_WALLET_LIMITS,
  applyBonus,
  applyCharge,
  applyMonthlyUpdate,
  applyPurchase,
  decideReservation,
  displayAvailable,
  nextGrantAt,
  noticeAfterCharge,
  quotePurchase,
  reservationDeniedMessage,
  walletPeriod,
} from "./aiCreditWalletRules.js";
import { isAiCreditDebitActive } from "./aiCreditFlags.js";

/** Compatibilitate: starea debitării în mediul curent (oprită implicit, imposibilă în producție). */
export const AI_CREDIT_DEBIT_AVAILABLE = isAiCreditDebitActive();

const W = `"AiCreditWallet"`;
const R = `"AiCreditReservation"`;
const L = `"AiCreditLedger"`;

const MISSING_SCHEMA = /42P01|42703|P2021|P2022|does not exist/i;
export const isMissingWalletSchema = (error) => MISSING_SCHEMA.test(`${error?.code || ""} ${error?.meta?.code || ""} ${error?.message || ""}`);

const toInt = (v) => (typeof v === "bigint" ? Number(v) : Math.trunc(Number(v) || 0));
const iso = (d) => (d ? new Date(d).toISOString() : null);

function walletFromRow(row) {
  return {
    monthly: toInt(row?.monthlyCredits),
    bonus: toInt(row?.bonusCredits),
    purchased: toInt(row?.purchasedCredits),
    deficit: toInt(row?.deficitCredits),
    monthlyAllowance: toInt(row?.monthlyAllowance),
    monthlyPeriod: row?.monthlyPeriod || null,
    planCode: row?.planCode || null,
  };
}

async function lockWallet(tx, vendorId) {
  await tx.$executeRawUnsafe(`INSERT INTO ${W} ("vendorId") VALUES ($1) ON CONFLICT ("vendorId") DO NOTHING`, vendorId);
  const rows = await tx.$queryRawUnsafe(`SELECT * FROM ${W} WHERE "vendorId" = $1 FOR UPDATE`, vendorId);
  return walletFromRow(rows[0]);
}

async function saveWallet(tx, vendorId, w, extra = {}) {
  await tx.$executeRawUnsafe(
    `UPDATE ${W} SET "monthlyCredits" = $2, "bonusCredits" = $3, "purchasedCredits" = $4, "deficitCredits" = $5,
       "monthlyAllowance" = $6, "monthlyPeriod" = COALESCE($7, "monthlyPeriod"), "planCode" = COALESCE($8, "planCode"),
       "updatedAt" = NOW()
     WHERE "vendorId" = $1`,
    vendorId,
    w.monthly,
    w.bonus,
    w.purchased,
    w.deficit,
    w.monthlyAllowance,
    w.monthlyPeriod ?? null,
    extra.planCode ?? null
  );
}

async function ledger(tx, row, { ignoreDuplicate = false } = {}) {
  await tx.$executeRawUnsafe(
    `INSERT INTO ${L} ("vendorId", "kind", "credits", "monthlyAfter", "bonusAfter", "purchasedAfter", "deficitAfter",
       "reservationId", "reference", "feature", "note", "createdByUserId")
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)${ignoreDuplicate ? ` ON CONFLICT DO NOTHING` : ""}`,
    row.vendorId,
    row.kind,
    row.credits,
    row.wallet.monthly,
    row.wallet.bonus,
    row.wallet.purchased,
    row.wallet.deficit,
    row.reservationId ?? null,
    row.reference ?? null,
    row.feature ?? null,
    row.note ?? null,
    row.userId ?? null
  );
}

/** Alocarea planului efectiv acum: { planCode, allowance } (valorile lunare din Admin, implicit 20/100/300). */
export async function resolvePlanAllowance(vendorId, { db, settings } = {}) {
  const [{ getEffectivePlan }, { aiSettings }] = await Promise.all([import("../effectivePlan.js"), import("./aiSettings.js")]);
  const effective = await getEffectivePlan(vendorId, db ? { db } : {});
  return allowanceFor(effective?.planCode, (settings || aiSettings).get().planMonthlyCredits);
}

/** Un cod de plan necunoscut (ex. plan vechi arhivat) primește alocarea Basic. */
export function allowanceFor(planCode, planMonthlyCredits = {}) {
  const code = String(planCode || "basic").toLowerCase();
  const credits = Object.prototype.hasOwnProperty.call(planMonthlyCredits, code) ? planMonthlyCredits[code] : planMonthlyCredits.basic;
  return { planCode: code, allowance: Math.max(0, toInt(credits)) };
}

/**
 * @param {{ db, now?, limits?: () => object, resolveAllowance?: (vendorId) => Promise<{planCode, allowance}> }} deps
 *   limits = limitele din Admin (aiSettings.wallet); resolveAllowance = planul efectiv + creditele lunare din Admin.
 */
export function createAiCreditWallet({
  db,
  now = () => new Date(),
  limits = () => DEFAULT_WALLET_LIMITS,
  resolveAllowance = (vendorId) => resolvePlanAllowance(vendorId, { db }),
} = {}) {
  const tx = (fn) => db.$transaction(fn, { timeout: 10_000, maxWait: 5_000 });
  const currentLimits = () => ({ ...DEFAULT_WALLET_LIMITS, ...(limits() || {}) });

  // rezervările expirate nu mai țin credite; dacă operațiunea se termină totuși, commit() o debitează (plafonat)
  async function expireStale(t, vendorId, at) {
    await t.$executeRawUnsafe(
      `UPDATE ${R} SET "status" = 'expired' WHERE "vendorId" = $1 AND "status" = 'active' AND "expiresAt" <= $2`,
      vendorId,
      at
    );
  }

  async function activeReservations(t, vendorId) {
    return t.$queryRawUnsafe(`SELECT "credits", "overdraft" FROM ${R} WHERE "vendorId" = $1 AND "status" = 'active'`, vendorId);
  }

  /** În tranzacție, sub blocare: alocarea lunară / diferența după upgrade, dacă e cazul. */
  async function applyMonthlyLocked(t, vendorId, wallet, plan, at) {
    if (!plan) return wallet;
    const period = walletPeriod(at);
    let held = 0;
    if (wallet.monthlyPeriod !== period && wallet.monthly > 0) {
      await expireStale(t, vendorId, at);
      held = (await activeReservations(t, vendorId)).reduce((n, r) => n + toInt(r.credits), 0);
    }
    const u = applyMonthlyUpdate(wallet, { period, allowance: plan.allowance, held });
    if (!u.changed) return wallet;
    await saveWallet(t, vendorId, u.wallet, { planCode: plan.planCode });
    for (const e of u.entries) {
      await ledger(t, { vendorId, kind: e.kind, credits: e.credits, wallet: u.wallet, reference: e.reference }, { ignoreDuplicate: true });
    }
    return { ...u.wallet, planCode: plan.planCode };
  }

  /** Alocarea lunară a unui furnizor (furnizor nou, lună nouă, upgrade). Idempotentă. */
  async function ensureMonthlyGrant({ vendorId, plan = null }) {
    const p = plan || (await resolveAllowance(vendorId));
    return tx(async (t) => {
      const wallet = await lockWallet(t, vendorId);
      return applyMonthlyLocked(t, vendorId, wallet, p, now());
    });
  }

  /** Începutul unei operațiuni taxabile. Idempotent pe idempotencyKey. */
  async function reserve({ vendorId, feature, credits, idempotencyKey }) {
    if (!vendorId || !idempotencyKey) throw new Error("ai_wallet_reserve_args");
    const plan = await resolveAllowance(vendorId).catch(() => null);
    return tx(async (t) => {
      // întâi blocarea portofelului: două cereri simultane cu aceeași cheie se serializează și a doua primește
      // rezervarea primei (fără eroare de cheie duplicată)
      let wallet = await lockWallet(t, vendorId);
      const existing = await t.$queryRawUnsafe(`SELECT * FROM ${R} WHERE "idempotencyKey" = $1`, idempotencyKey);
      if (existing[0]) {
        const r = existing[0];
        return { ok: r.status !== "released", reservationId: r.id, overdraft: r.overdraft, repeated: true };
      }
      const at = now();
      wallet = await applyMonthlyLocked(t, vendorId, wallet, plan, at);
      await expireStale(t, vendorId, at);
      const active = await activeReservations(t, vendorId);
      const lim = currentLimits();
      const decision = decideReservation({ wallet, active, cost: credits, limits: lim });
      if (!decision.ok) {
        return {
          ok: false,
          reason: decision.reason,
          message: reservationDeniedMessage(decision.reason, { free: decision.free, cost: credits }),
          available: displayAvailable(wallet),
        };
      }
      const id = crypto.randomUUID();
      await t.$executeRawUnsafe(
        `INSERT INTO ${R} ("id", "vendorId", "feature", "credits", "coveredCredits", "overdraft", "status", "idempotencyKey", "expiresAt")
         VALUES ($1, $2, $3, $4, $5, $6, 'active', $7, $8)`,
        id,
        vendorId,
        String(feature).slice(0, 48),
        Math.trunc(credits),
        decision.covered,
        decision.overdraft,
        String(idempotencyKey).slice(0, 120),
        new Date(at.getTime() + lim.reservationMinutes * 60_000)
      );
      return { ok: true, reservationId: id, overdraft: decision.overdraft, available: displayAvailable(wallet) };
    });
  }

  /**
   * Succes: debitare integrală (deficit plafonat pentru ce nu acoperă soldul). Idempotent.
   * Acceptă și o rezervare expirată (operațiune terminată cu întârziere: furnizorul a primit rezultatul).
   * actualCredits (opțional) < credite rezervate -> se debitează doar cât s-a folosit; niciodată mai mult.
   */
  async function commit({ reservationId, actualCredits = null }) {
    return tx(async (t) => {
      const rows = await t.$queryRawUnsafe(`SELECT * FROM ${R} WHERE "id" = $1 FOR UPDATE`, reservationId);
      const r = rows[0];
      if (!r) return { ok: false, reason: "not_found" };
      if (r.status !== "active" && r.status !== "expired") return { ok: true, alreadySettled: r.status };
      const wallet = await lockWallet(t, r.vendorId);
      const reserved = toInt(r.credits);
      const credits = actualCredits === null ? reserved : Math.min(reserved, Math.max(0, toInt(actualCredits)));
      const charge = applyCharge(wallet, credits, { maxDeficit: currentLimits().maxDeficitCredits });
      await saveWallet(t, r.vendorId, charge.wallet);
      const base = { vendorId: r.vendorId, wallet: charge.wallet, reservationId: r.id, feature: r.feature };
      const fromBalance = charge.fromMonthly + charge.fromBonus + charge.fromPurchased;
      if (fromBalance > 0) await ledger(t, { ...base, kind: "debit", credits: fromBalance });
      if (charge.deficitAdded > 0) await ledger(t, { ...base, kind: "deficit", credits: charge.deficitAdded });
      if (charge.waived > 0) await ledger(t, { ...base, kind: "deficit_waived", credits: charge.waived, note: r.status === "expired" ? "finalizare întârziată" : null });
      await t.$executeRawUnsafe(
        `UPDATE ${R} SET "status" = 'committed', "chargedCredits" = $2, "deficitCredits" = $3, "settledAt" = NOW() WHERE "id" = $1`,
        r.id,
        charge.charged,
        charge.deficitAdded
      );
      // furnizorului: doar creditele disponibile (minimum 0) și, la epuizare, informarea
      return { ok: true, charged: charge.charged, available: charge.availableAfter, notice: noticeAfterCharge(charge) };
    });
  }

  /** Eșec (sau anulare): nimic debitat. Idempotent. */
  async function release({ reservationId }) {
    const n = await db.$executeRawUnsafe(
      `UPDATE ${R} SET "status" = 'released', "settledAt" = NOW() WHERE "id" = $1 AND "status" IN ('active', 'expired')`,
      reservationId
    );
    return { ok: true, released: toInt(n) > 0 };
  }

  /** Ce va deveni disponibil dintr-un pachet - afișat înainte de confirmarea achiziției. */
  async function quote({ vendorId, packCredits }) {
    const rows = await db.$queryRawUnsafe(`SELECT * FROM ${W} WHERE "vendorId" = $1`, vendorId);
    return quotePurchase(walletFromRow(rows[0]), packCredits);
  }

  /**
   * Pachet cumpărat voluntar (apelat DOAR după plata confirmată; plata neconectată încă).
   * Idempotent pe reference (ex. id-ul plății). Compensează întâi deficitul.
   */
  async function purchase({ vendorId, packCredits, reference, userId = null, note = null }) {
    if (!vendorId || !reference) throw new Error("ai_wallet_purchase_args");
    return tx(async (t) => {
      const wallet = await lockWallet(t, vendorId);
      const done = await t.$queryRawUnsafe(
        `SELECT 1 FROM ${L} WHERE "vendorId" = $1 AND "kind" = 'purchase' AND "reference" = $2`,
        vendorId,
        reference
      );
      if (done.length) return { ok: true, repeated: true, available: displayAvailable(wallet) };
      const p = applyPurchase(wallet, packCredits);
      await saveWallet(t, vendorId, p.wallet);
      await ledger(t, { vendorId, kind: "purchase", credits: p.packCredits, wallet: p.wallet, reference, userId, note });
      if (p.compensated > 0) {
        await ledger(t, { vendorId, kind: "compensation", credits: p.compensated, wallet: p.wallet, reference, userId });
      }
      return { ok: true, ...p, available: displayAvailable(p.wallet) };
    });
  }

  /**
   * Rambursarea unui pachet (decizia 2026-12-22: doar partea NECONSUMATĂ). Scoate din creditele cumpărate cel
   * mult `credits`, niciodată mai mult decât soldul cumpărat rămas (soldul nu devine negativ, nu se creează
   * deficit). Idempotent pe referință (id-ul rambursării Stripe). shortfall > 0 = rambursare mai mare decât
   * partea neconsumată -> de verificat de Admin.
   */
  async function refundPurchase({ vendorId, credits, reference, note = null }) {
    if (!vendorId || !reference) throw new Error("ai_wallet_refund_args");
    return tx(async (t) => {
      const wallet = await lockWallet(t, vendorId);
      const done = await t.$queryRawUnsafe(
        `SELECT "credits" FROM ${L} WHERE "vendorId" = $1 AND "kind" = 'purchase_refund' AND "reference" = $2`,
        vendorId,
        reference
      );
      if (done.length) return { ok: true, repeated: true, removed: toInt(done[0].credits), shortfall: 0, available: displayAvailable(wallet) };
      const wanted = Math.max(0, toInt(credits));
      const removed = Math.min(wanted, Math.max(0, toInt(wallet.purchased)));
      const next = { ...wallet, purchased: toInt(wallet.purchased) - removed };
      await saveWallet(t, vendorId, next);
      await ledger(t, { vendorId, kind: "purchase_refund", credits: removed, wallet: next, reference, note });
      return { ok: true, removed, shortfall: wanted - removed, available: displayAvailable(next) };
    });
  }

  /**
   * Restituirea creditelor blocate pentru o rambursare pe care Stripe a refuzat-o (nimic rambursat).
   * Idempotent pe referință; niciodată mai mult decât s-a blocat cu referința originală.
   */
  async function revertPurchaseRefund({ vendorId, reference, note = null }) {
    if (!vendorId || !reference) throw new Error("ai_wallet_refund_revert_args");
    return tx(async (t) => {
      const wallet = await lockWallet(t, vendorId);
      const done = await t.$queryRawUnsafe(`SELECT 1 FROM ${L} WHERE "vendorId" = $1 AND "kind" = 'purchase_refund_reverted' AND "reference" = $2`, vendorId, reference);
      if (done.length) return { ok: true, repeated: true, restored: 0, available: displayAvailable(wallet) };
      const held = await t.$queryRawUnsafe(`SELECT "credits" FROM ${L} WHERE "vendorId" = $1 AND "kind" = 'purchase_refund' AND "reference" = $2`, vendorId, reference);
      const credits = toInt(held[0]?.credits);
      if (!credits) return { ok: true, restored: 0, available: displayAvailable(wallet) };
      const next = { ...wallet, purchased: toInt(wallet.purchased) + credits };
      await saveWallet(t, vendorId, next);
      await ledger(t, { vendorId, kind: "purchase_refund_reverted", credits, wallet: next, reference, note });
      return { ok: true, restored: credits, available: displayAvailable(next) };
    });
  }

  /** Credite bonus din Admin: motiv obligatoriu, idempotent pe requestId (dublu-click nu dublează). */
  async function grantBonus({ vendorId, credits, reason, requestId, userId = null }) {
    if (!vendorId || !requestId || !String(reason || "").trim()) throw new Error("ai_wallet_bonus_args");
    return tx(async (t) => {
      const wallet = await lockWallet(t, vendorId);
      const done = await t.$queryRawUnsafe(
        `SELECT 1 FROM ${L} WHERE "vendorId" = $1 AND "kind" = 'bonus' AND "reference" = $2`,
        vendorId,
        requestId
      );
      if (done.length) return { ok: true, repeated: true, available: displayAvailable(wallet) };
      const b = applyBonus(wallet, credits);
      await saveWallet(t, vendorId, b.wallet);
      await ledger(t, { vendorId, kind: "bonus", credits: b.granted, wallet: b.wallet, reference: requestId, userId, note: String(reason).trim().slice(0, 300) });
      return { ok: true, granted: b.granted, bonus: b.wallet.bonus, available: displayAvailable(b.wallet) };
    });
  }

  /** Vederea furnizorului: solduri pe găleți, fără deficit (intern). Face alocarea lunară dacă e scadentă. */
  async function vendorView(vendorId) {
    const at = now();
    const w = await ensureMonthlyGrant({ vendorId });
    return {
      available: displayAvailable(w),
      monthly: w.monthly,
      bonus: w.bonus,
      purchased: w.purchased,
      monthlyAllowance: w.monthlyAllowance,
      planCode: w.planCode || null,
      period: w.monthlyPeriod,
      nextGrantAt: nextGrantAt(at).toISOString(),
    };
  }

  /** Istoricul furnizorului: consumul pe operațiune + creditele primite. Fără deficit / compensări / motive interne. */
  async function vendorHistory(vendorId, { limit = 30 } = {}) {
    const n = Math.min(100, Math.max(1, Number(limit) || 30));
    const rows = await db.$queryRawUnsafe(
      `SELECT * FROM (
         SELECT 'usage' AS "kind", "chargedCredits" AS "credits", "feature", "settledAt" AS "at", "id" AS "ref"
         FROM ${R} WHERE "vendorId" = $1 AND "status" = 'committed'
         UNION ALL
         SELECT 'released' AS "kind", "credits", "feature", "settledAt" AS "at", "id" AS "ref"
         FROM ${R} WHERE "vendorId" = $1 AND "status" = 'released' AND "settledAt" IS NOT NULL
         UNION ALL
         SELECT "kind", "credits", NULL AS "feature", "createdAt" AS "at", "id"::text AS "ref"
         FROM ${L} WHERE "vendorId" = $1 AND "kind" IN ('monthly_grant', 'monthly_topup', 'monthly_expired', 'bonus', 'purchase', 'purchase_refund', 'purchase_refund_reverted') AND "credits" > 0
       ) h ORDER BY "at" DESC LIMIT $2`,
      vendorId,
      n
    );
    return rows.map((r) => ({ id: `${r.kind}:${r.ref}`, kind: r.kind, credits: toInt(r.credits), feature: r.feature || null, at: iso(r.at) }));
  }

  /** Trecerea lunară: furnizorii fără portofel sau cu perioada veche primesc alocarea. Idempotentă. */
  async function sweepMonthly({ batchSize = 100, maxBatches = 200, loadPlans } = {}) {
    const period = walletPeriod(now());
    let granted = 0;
    let failed = 0;
    const skip = new Set();
    for (let i = 0; i < maxBatches; i++) {
      const rows = await db.$queryRawUnsafe(
        `SELECT v."id" FROM "Vendor" v LEFT JOIN ${W} w ON w."vendorId" = v."id"
         WHERE w."vendorId" IS NULL OR w."monthlyPeriod" IS DISTINCT FROM $1
         ORDER BY v."id" LIMIT $2`,
        period,
        batchSize + skip.size
      );
      const ids = rows.map((r) => r.id).filter((id) => !skip.has(id)).slice(0, batchSize);
      if (!ids.length) break;
      const planOf = loadPlans ? await loadPlans(ids) : null;
      for (const id of ids) {
        try {
          await ensureMonthlyGrant({ vendorId: id, plan: planOf ? planOf(id) : null });
          granted++;
        } catch (error) {
          // migrațiile portofelului neaplicate: oprire imediată (nu încerca fiecare furnizor)
          if (isMissingWalletSchema(error)) throw error;
          failed++;
          skip.add(id);
        }
      }
    }
    return { period, granted, failed };
  }

  /* ---------------- Admin ---------------- */

  async function adminDeficits({ limit = 100 } = {}) {
    const [rows, totals] = await Promise.all([
      db.$queryRawUnsafe(
        `SELECT * FROM ${W} WHERE "deficitCredits" > 0 ORDER BY "deficitCredits" DESC, "updatedAt" DESC LIMIT $1`,
        Math.min(500, Math.max(1, Number(limit) || 100))
      ),
      db.$queryRawUnsafe(`SELECT COUNT(*)::int AS "vendors", COALESCE(SUM("deficitCredits"), 0)::int AS "credits" FROM ${W} WHERE "deficitCredits" > 0`),
    ]);
    return {
      totals: { vendors: toInt(totals[0]?.vendors), credits: toInt(totals[0]?.credits) },
      vendors: rows.map((r) => ({
        vendorId: r.vendorId,
        deficit: toInt(r.deficitCredits),
        available: displayAvailable(walletFromRow(r)),
        planCode: r.planCode || null,
        updatedAt: iso(r.updatedAt),
      })),
    };
  }

  const HISTORY_KINDS = [
    "deficit",
    "deficit_waived",
    "compensation",
    "purchase",
    "bonus",
    "debit",
    "monthly_grant",
    "monthly_topup",
    "monthly_carry",
    "monthly_expired",
    "admin_adjust",
    "purchase_refund",
    "purchase_refund_reverted",
  ];

  /** Istoricul pentru Admin: deficite, compensări, pachete, bonusuri (implicit) sau orice tip. */
  async function adminHistory({ kinds = ["deficit", "compensation", "purchase", "bonus"], vendorId = null, limit = 100 } = {}) {
    const list = kinds.filter((k) => HISTORY_KINDS.includes(k));
    const params = [list];
    let where = `"kind" = ANY($1::text[])`;
    if (vendorId) {
      params.push(vendorId);
      where += ` AND "vendorId" = $${params.length}`;
    }
    params.push(Math.min(500, Math.max(1, Number(limit) || 100)));
    const rows = await db.$queryRawUnsafe(
      `SELECT "id", "vendorId", "kind", "credits", "deficitAfter", "reference", "feature", "note", "createdByUserId", "createdAt"
       FROM ${L} WHERE ${where} ORDER BY "createdAt" DESC, "id" DESC LIMIT $${params.length}`,
      ...params
    );
    return rows.map((r) => ({
      id: String(r.id),
      vendorId: r.vendorId,
      kind: r.kind,
      credits: toInt(r.credits),
      deficitAfter: toInt(r.deficitAfter),
      reference: r.reference || null,
      feature: r.feature || null,
      note: r.note || null,
      createdByUserId: r.createdByUserId || null,
      createdAt: iso(r.createdAt),
    }));
  }

  /** Portofelul complet al unui furnizor, pentru Admin (inclusiv deficitul). Nu face alocări. */
  async function adminWallet(vendorId) {
    const rows = await db.$queryRawUnsafe(`SELECT * FROM ${W} WHERE "vendorId" = $1`, vendorId);
    const w = walletFromRow(rows[0]);
    return { exists: Boolean(rows[0]), ...w, available: displayAvailable(w) };
  }

  return {
    reserve,
    commit,
    release,
    quote,
    purchase,
    grantBonus,
    refundPurchase,
    revertPurchaseRefund,
    ensureMonthlyGrant,
    vendorView,
    vendorHistory,
    sweepMonthly,
    adminDeficits,
    adminHistory,
    adminWallet,
    HISTORY_KINDS,
  };
}

/**
 * Alocarea lunară programată: o trecere la pornire și apoi orar; după ce o perioadă e completă,
 * nu mai atinge baza de date până la luna următoare (Neon poate adormi). Recuperarea după o
 * perioadă în care serverul nu a mers e automată: contează doar perioada curentă (creditele lunare
 * nu se cumulează), iar prima folosire din lună face oricum alocarea.
 */
export function createMonthlyGrantScheduler({ wallet, isEnabled, loadPlans, now = () => new Date(), intervalMs = 3_600_000, startDelayMs = 60_000, logger = console } = {}) {
  let timer = null;
  let first = null;
  let completedPeriod = null;
  let running = false;

  async function tick() {
    if (running || !isEnabled()) return null;
    const period = walletPeriod(now());
    if (completedPeriod === period) return null;
    running = true;
    try {
      const r = await wallet.sweepMonthly({ loadPlans });
      if (!r.failed) completedPeriod = period;
      if (r.granted || r.failed) logger.info?.(`[ai-credits] alocare lunară ${r.period}: ${r.granted} furnizori, ${r.failed} eșuați`);
      return r;
    } catch (error) {
      // fără tabele / coloane (migrațiile neaplicate): nicio încercare până la luna următoare sau repornire
      if (isMissingWalletSchema(error)) completedPeriod = period;
      else logger.warn?.("[ai-credits] alocarea lunară a eșuat:", String(error?.message || error).slice(0, 200));
      return null;
    } finally {
      running = false;
    }
  }

  return {
    tick,
    start() {
      if (timer) return;
      first = setTimeout(tick, startDelayMs);
      first.unref?.();
      timer = setInterval(tick, intervalMs);
      timer.unref?.();
    },
    stop() {
      clearTimeout(first);
      clearInterval(timer);
      timer = null;
    },
    status: () => ({ completedPeriod, running }),
  };
}

/** Planurile mai multor furnizori dintr-o singură citire (pentru trecerea lunară). */
export async function loadPlanAllowances(vendorIds, { db, settings } = {}) {
  const [{ loadEffectivePlanResolver }, { aiSettings }] = await Promise.all([import("../effectivePlan.js"), import("./aiSettings.js")]);
  const planAt = await loadEffectivePlanResolver(vendorIds, db ? { db } : {});
  const credits = (settings || aiSettings).get().planMonthlyCredits;
  return (vendorId) => allowanceFor(planAt(vendorId)?.planCode, credits);
}

/**
 * Compatibilitate (etapa 1): punctul de integrare simplu. Folosește aiMeteredOperation.js pentru rute noi.
 */
export async function beginMeteredOperation({ wallet, vendorId, feature, credits, idempotencyKey, active = isAiCreditDebitActive() }) {
  if (!active || !wallet) return { active: false, ok: true };
  const r = await wallet.reserve({ vendorId, feature, credits, idempotencyKey });
  return { active: true, ...r };
}
