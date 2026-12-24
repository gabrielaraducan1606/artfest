// Portofelul de credite AI - regulile pure + mecanismul centralizat (docs/credite-ai-analiza.md §14-§15).
// Fără bază de date și fără apeluri AI. Rulare: node --test src/services/ai/aiCreditWalletRules.test.js

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyBonus,
  applyCharge,
  applyMonthlyUpdate,
  applyPurchase,
  DEFAULT_WALLET_LIMITS,
  decideReservation,
  displayAvailable,
  nextGrantAt,
  noticeAfterCharge,
  purchaseQuoteText,
  quotePurchase,
  reservationDeniedMessage,
  walletPeriod,
} from "./aiCreditWalletRules.js";
import { allowanceFor, beginMeteredOperation, createMonthlyGrantScheduler } from "./aiCreditWallet.js";
import { isAiCreditDebitActive, isAiCreditWalletVisible } from "./aiCreditFlags.js";
import { AiCreditsUnavailableError, createMeteredOperations, currentMeteredOperation } from "./aiMeteredOperation.js";
import { sanitizePack } from "./aiCreditPacks.js";
import { sanitizeAiSettingsPatch, defaultAiSettings } from "./aiSettings.js";

// comportamentul ISTORIC (cu toleranță), păstrat doar în cod; implicit e oprit (testele de la final)
const limits = { allowOverdraft: true, maxDeficitCredits: 10, maxConcurrentOperations: 3, reservationMinutes: 15 };

test("începutul: permis cu credite disponibile, chiar dacă nu acoperă tot costul; fără credite, refuzat", () => {
  assert.deepEqual(decideReservation({ wallet: { monthly: 5 }, cost: 2, limits }), { ok: true, overdraft: false, covered: 2, expectedDeficit: 0 });
  assert.deepEqual(decideReservation({ wallet: { monthly: 1 }, cost: 5, limits }), { ok: true, overdraft: true, covered: 1, expectedDeficit: 4 });
  assert.deepEqual(decideReservation({ wallet: { bonus: 1 }, cost: 5, limits }).covered, 1); // bonusul contează
  assert.deepEqual(decideReservation({ wallet: { monthly: 0, purchased: 0 }, cost: 1, limits }), { ok: false, reason: "no_credits" });
  // deficitul anterior nu blochează dacă există credite (ex. după alocarea lunară)
  assert.equal(decideReservation({ wallet: { monthly: 20, deficit: 4 }, cost: 2, limits }).ok, true);
});

test("operațiuni simultane: o singură operațiune neacoperită integral; plafon de operațiuni și de deficit", () => {
  const wallet = { monthly: 3 };
  assert.equal(decideReservation({ wallet, active: [], cost: 2, limits }).overdraft, false);
  assert.deepEqual(decideReservation({ wallet, active: [{ credits: 2, overdraft: false }], cost: 2, limits }), { ok: true, overdraft: true, covered: 1, expectedDeficit: 1 });
  assert.deepEqual(
    decideReservation({ wallet, active: [{ credits: 2, overdraft: false }, { credits: 2, overdraft: true }], cost: 1, limits }),
    { ok: false, reason: "operation_in_progress" }
  );
  assert.deepEqual(decideReservation({ wallet: { monthly: 2 }, active: [{ credits: 1, overdraft: true }], cost: 5, limits }), { ok: false, reason: "operation_in_progress" });
  assert.equal(decideReservation({ wallet: { monthly: 10 }, active: [{ credits: 1, overdraft: true }], cost: 5, limits }).ok, true);
  assert.deepEqual(decideReservation({ wallet: { monthly: 99 }, active: [{ credits: 1 }, { credits: 1 }, { credits: 1 }], cost: 1, limits }), { ok: false, reason: "too_many_operations" });
});

test("plafonul de deficit 10: operațiunile obișnuite pornesc chiar cu 1 credit; cele foarte mari sunt refuzate ÎNAINTE de început", () => {
  // costul maxim fix din registru e 5 credite: cu 1 credit, deficitul așteptat e 4 <= 10
  for (const cost of [1, 2, 5]) assert.equal(decideReservation({ wallet: { monthly: 1 }, cost, limits }).ok, true);
  // grupare 44 fotografii = 11 credite: 1 credit + 10 deficit -> permisă; 48 fotografii = 12 -> refuzată, cu mesaj clar
  assert.equal(decideReservation({ wallet: { monthly: 1 }, cost: 11, limits }).ok, true);
  const big = decideReservation({ wallet: { monthly: 1 }, cost: 12, limits });
  assert.deepEqual(big, { ok: false, reason: "operation_too_large", free: 1 });
  const msg = reservationDeniedMessage(big.reason, { free: big.free, cost: 12 });
  assert.equal(msg, "Operațiunea necesită 12 credite AI, iar soldul tău acoperă 1 credit AI. Poți alege mai puține fotografii, poți continua manual sau poți cumpăra credite suplimentare. Informațiile introduse rămân salvate.");
  // un deficit anterior reduce doar cât poate depăși o operațiune NOUĂ soldul
  assert.equal(decideReservation({ wallet: { monthly: 20, deficit: 8 }, cost: 22, limits }).ok, true);
  assert.equal(decideReservation({ wallet: { monthly: 20, deficit: 8 }, cost: 23, limits }).reason, "operation_too_large");
});

test("finalizarea: debitare integrală (lunare, bonus, cumpărate); diferența devine deficit; afișat minimum 0", () => {
  const c = applyCharge({ monthly: 1, bonus: 1, purchased: 2, deficit: 0 }, 6);
  assert.equal(c.wallet.monthly + c.wallet.bonus + c.wallet.purchased, 0);
  assert.equal(c.wallet.deficit, 2);
  assert.deepEqual([c.charged, c.fromMonthly, c.fromBonus, c.fromPurchased, c.deficitAdded, c.waived, c.availableAfter], [6, 1, 1, 2, 2, 0, 0]);
  assert.equal(displayAvailable({ deficit: 9 }), 0);
  assert.match(noticeAfterCharge(c).message, /Ai folosit toate creditele AI disponibile\. Poți cumpăra credite suplimentare/);
  assert.equal(noticeAfterCharge(applyCharge({ monthly: 5 }, 1)), null);
  assert.ok(!/-\d|datorie|plată/i.test(noticeAfterCharge(c).message));
});

test("finalizarea întârziată nu depășește niciodată plafonul: excesul e iertat, nu se cere furnizorului", () => {
  const c = applyCharge({ monthly: 0, deficit: 8 }, 5, { maxDeficit: 10 });
  assert.equal(c.wallet.deficit, 10);
  assert.equal(c.deficitAdded, 2);
  assert.equal(c.waived, 3);
  assert.equal(applyCharge({ deficit: 12 }, 2, { maxDeficit: 10 }).deficitAdded, 0); // plafon micșorat între timp
});

test("cumpărarea: deficitul se compensează întâi; numărul creditelor disponibile e afișat înainte", () => {
  const q = quotePurchase({ deficit: 3 }, 50);
  assert.deepEqual(q, { packCredits: 50, deficit: 3, compensated: 3, willBecomeAvailable: 47, remainingDeficit: 0, availableNow: 0, availableAfter: 47 });
  assert.equal(purchaseQuoteText(q), "Pachetul are 50 credite AI. 3 credite AI acoperă creditele folosite peste sold la ultima operațiune, deci vor deveni disponibile 47 credite AI.");
  assert.equal(purchaseQuoteText(quotePurchase({ deficit: 0 }, 20)), "Vei primi 20 credite AI disponibile imediat.");
  const p = applyPurchase({ monthly: 4, bonus: 2, purchased: 1, deficit: 3 }, 50);
  assert.deepEqual([p.wallet.monthly, p.wallet.bonus, p.wallet.purchased, p.wallet.deficit], [4, 2, 48, 0]);
  assert.equal(quotePurchase({ monthly: 4, bonus: 2 }, 10).availableAfter, 16);
  const small = applyPurchase({ deficit: 30 }, 20);
  assert.deepEqual([small.wallet.purchased, small.wallet.deficit], [0, 10]);
});

test("bonus: găleată separată, nu compensează deficitul", () => {
  const b = applyBonus({ monthly: 3, deficit: 4 }, 10);
  assert.deepEqual([b.wallet.bonus, b.wallet.deficit, displayAvailable(b.wallet)], [10, 4, 13]);
});

test("alocarea lunară: întreagă (deficitul nu o diminuează), idempotentă, cu raportarea creditelor ținute de operațiuni", () => {
  // furnizor nou
  const n = applyMonthlyUpdate({}, { period: "2026-12", allowance: 20 });
  assert.deepEqual([n.wallet.monthly, n.wallet.monthlyAllowance, n.wallet.monthlyPeriod], [20, 20, "2026-12"]);
  assert.deepEqual(n.entries.map((e) => e.kind), ["monthly_grant"]);
  // aceeași perioadă: nimic (fără alocare dublă)
  assert.equal(applyMonthlyUpdate(n.wallet, { period: "2026-12", allowance: 20 }).changed, false);
  // lună nouă: lunarele rămase expiră, bonus/cumpărate/deficit neatinse
  const g = applyMonthlyUpdate({ monthly: 7, bonus: 2, purchased: 5, deficit: 4, monthlyAllowance: 100, monthlyPeriod: "2026-11" }, { period: "2026-12", allowance: 100 });
  assert.deepEqual([g.wallet.monthly, g.wallet.bonus, g.wallet.purchased, g.wallet.deficit], [100, 2, 5, 4]);
  assert.deepEqual(g.entries.map((e) => [e.kind, e.credits]), [["monthly_expired", 7], ["monthly_grant", 100]]);
  // operațiune începută pe 30 noiembrie (2 credite ținute), terminată pe 1 decembrie: nu consumă din alocarea nouă
  const carry = applyMonthlyUpdate({ monthly: 7, monthlyPeriod: "2026-11" }, { period: "2026-12", allowance: 20, held: 2 });
  assert.equal(carry.wallet.monthly, 22);
  assert.deepEqual(carry.entries.map((e) => [e.kind, e.credits]), [["monthly_expired", 5], ["monthly_carry", 2], ["monthly_grant", 20]]);
  assert.equal(applyCharge(carry.wallet, 2).wallet.monthly, 20);
});

test("upgrade, downgrade, anulare, reactivare și modificarea din Admin în aceeași lună", () => {
  const basic = applyMonthlyUpdate({}, { period: "2026-12", allowance: 20 }).wallet;
  const spent = applyCharge(basic, 15).wallet; // 5 rămase
  const pro = applyMonthlyUpdate(spent, { period: "2026-12", allowance: 100 });
  assert.deepEqual(pro.entries, [{ kind: "monthly_topup", credits: 80, reference: "2026-12:100" }]);
  assert.equal(pro.wallet.monthly, 85);
  // anulare / downgrade: nimic retras în luna curentă
  assert.equal(applyMonthlyUpdate(pro.wallet, { period: "2026-12", allowance: 20 }).changed, false);
  // reactivare Pro în aceeași lună: fără a doua alocare
  assert.equal(applyMonthlyUpdate(pro.wallet, { period: "2026-12", allowance: 100 }).changed, false);
  // Admin mărește Pro la 120: se acordă diferența de 20
  assert.equal(applyMonthlyUpdate(pro.wallet, { period: "2026-12", allowance: 120 }).entries[0].credits, 20);
  // luna următoare, după anulare: Basic
  assert.equal(applyMonthlyUpdate(pro.wallet, { period: "2027-01", allowance: 20 }).wallet.monthly, 20);
  // plan necunoscut (arhivat) -> Basic; alocările din Admin
  assert.deepEqual(allowanceFor("pro", { basic: 20, pro: 100 }), { planCode: "pro", allowance: 100 });
  assert.deepEqual(allowanceFor("starter_2024", { basic: 20, pro: 100 }), { planCode: "starter_2024", allowance: 20 });
});

test("perioada în Europe/Bucharest: 1 ianuarie 00:30 ora României e deja ianuarie; următoarea alocare la miezul nopții local", () => {
  assert.equal(walletPeriod(new Date("2026-12-31T22:30:00Z")), "2027-01"); // 00:30 în România (UTC+2)
  assert.equal(walletPeriod(new Date("2026-12-31T21:59:00Z")), "2026-12");
  assert.equal(nextGrantAt(new Date("2026-12-10T10:00:00Z")).toISOString(), "2026-12-31T22:00:00.000Z");
  assert.equal(nextGrantAt(new Date("2027-03-15T10:00:00Z")).toISOString(), "2027-03-31T21:00:00.000Z"); // ora de vară
  assert.equal(nextGrantAt(new Date("2026-12-31T22:30:00Z")).toISOString(), "2027-01-31T22:00:00.000Z");
});

test("comutatoare: debitarea oprită implicit și imposibilă pe serverele publicate; portofelul vizibil doar local implicit", () => {
  assert.equal(isAiCreditDebitActive({}), false);
  assert.equal(isAiCreditDebitActive({ AI_CREDIT_DEBIT: "on" }), true);
  assert.equal(isAiCreditDebitActive({ AI_CREDIT_DEBIT: "on", NODE_ENV: "production" }), false);
  assert.equal(isAiCreditDebitActive({ AI_CREDIT_DEBIT: "on", RENDER: "true" }), false);
  assert.equal(isAiCreditWalletVisible({}), true);
  assert.equal(isAiCreditWalletVisible({ RENDER_SERVICE_ID: "x" }), false);
  assert.equal(isAiCreditWalletVisible({ AI_CREDIT_WALLET_UI: "off" }), false);
});

test("mecanismul centralizat: oprit = operațiunea rulează exact ca azi, fără portofel", async () => {
  const wallet = { reserve: () => assert.fail("nu trebuie apelat") };
  const m = createMeteredOperations({ wallet, settings: { get: () => ({ featureCredits: {} }) }, isActive: () => false });
  assert.deepEqual(await m.run({ vendorId: "v", feature: "product_analyze", operation: async () => 42 }), { result: 42, credits: { active: false, nested: false } });
  assert.deepEqual(await beginMeteredOperation({ wallet, vendorId: "v", feature: "product_analyze", credits: 2, idempotencyKey: "k", active: false }), { active: false, ok: true });
});

test("mecanismul centralizat: un cost per operațiune; succes = debit, eșec = restituire, refuz înainte de apelul AI", async () => {
  const calls = [];
  const wallet = {
    reserve: async (a) => (calls.push(["reserve", a.feature, a.credits]), a.vendorId === "fara" ? { ok: false, reason: "no_credits", message: "x", available: 0 } : { ok: true, reservationId: "r1" }),
    commit: async () => (calls.push(["commit"]), { charged: 3, available: 0, notice: { type: "credits_exhausted" } }),
    release: async () => (calls.push(["release"]), { ok: true }),
  };
  const m = createMeteredOperations({ wallet, settings: { get: () => ({ featureCredits: {} }) }, isActive: () => true, logger: { warn() {} } });

  // grupare 12 fotografii = 3 credite O DATĂ, oricâte apeluri AI interne / operațiuni imbricate
  const r = await m.run({
    vendorId: "v",
    feature: "product_batch_group",
    input: { imageCount: 12 },
    operation: async () => {
      assert.equal(currentMeteredOperation().cost, 3);
      const inner = await m.run({ vendorId: "v", feature: "product_analyze", operation: async () => "intern" });
      assert.equal(inner.credits.nested, true);
      return "ok";
    },
  });
  assert.equal(r.result, "ok");
  assert.equal(r.credits.notice.type, "credits_exhausted");
  assert.deepEqual(calls, [["reserve", "product_batch_group", 3], ["commit"]]);

  calls.length = 0;
  await assert.rejects(m.run({ vendorId: "v", feature: "product_analyze", operation: async () => { throw new Error("openai down"); } }), /openai down/);
  assert.deepEqual(calls, [["reserve", "product_analyze", 2], ["release"]]);

  let aiCalled = false;
  await assert.rejects(
    m.run({ vendorId: "fara", feature: "product_analyze", operation: async () => { aiCalled = true; } }),
    (e) => e instanceof AiCreditsUnavailableError && e.status === 409
  );
  assert.equal(aiCalled, false);

  // asistentul gratuit (întrebări) nu e taxabil
  calls.length = 0;
  await m.run({ vendorId: "v", feature: "assistant_knowledge", operation: async () => 1 });
  assert.deepEqual(calls, []);
});

test("alocarea programată: după o perioadă completă nu mai atinge baza până luna următoare", async () => {
  let sweeps = 0;
  let clock = new Date("2026-12-10T10:00:00Z");
  const s = createMonthlyGrantScheduler({ wallet: { sweepMonthly: async () => (sweeps++, { period: "x", granted: 0, failed: 0 }) }, isEnabled: () => true, now: () => clock, logger: { info() {}, warn() {} } });
  await s.tick();
  await s.tick();
  assert.equal(sweeps, 1);
  clock = new Date("2026-12-31T22:30:00Z"); // 1 ianuarie, ora României
  await s.tick();
  assert.equal(sweeps, 2);
  const off = createMonthlyGrantScheduler({ wallet: { sweepMonthly: async () => assert.fail() }, isEnabled: () => false });
  assert.equal(await off.tick(), null);
});

test("pachete: validare; limitele portofelului din Admin (deficit implicit 10)", () => {
  assert.deepEqual(sanitizePack({ name: " Pachet  50 ", credits: 50, priceCents: 4900 }), { value: { name: "Pachet 50", credits: 50, priceCents: 4900 }, errors: [] });
  assert.deepEqual(sanitizePack({ name: "x", credits: 0, priceCents: -1 }).errors, ["name", "credits", "priceCents"]);
  assert.deepEqual(sanitizePack({ isActive: "da" }, { partial: true }).errors, ["isActive"]);
  assert.deepEqual(defaultAiSettings({}).wallet, { ...limits, allowOverdraft: false });
  // toleranța nu se poate reporni din Admin
  assert.deepEqual(sanitizeAiSettingsPatch({ wallet: { allowOverdraft: true } }).errors, ["wallet.allowOverdraft:not_configurable"]);
  assert.deepEqual(sanitizeAiSettingsPatch({ wallet: { maxDeficitCredits: 20 } }), { value: { wallet: { maxDeficitCredits: 20 } }, errors: [] });
  assert.deepEqual(sanitizeAiSettingsPatch({ wallet: { maxConcurrentOperations: 0, reservationMinutes: 500 } }).errors, [
    "wallet.maxConcurrentOperations:invalid",
    "wallet.reservationMinutes:invalid",
  ]);
});

test("trecerea lunară se oprește la prima eroare de schemă (migrații neaplicate), fără a încerca fiecare furnizor", async () => {
  const { createAiCreditWallet } = await import("./aiCreditWallet.js");
  let txCalls = 0;
  const db = {
    $queryRawUnsafe: async () => [{ id: "a" }, { id: "b" }, { id: "c" }],
    $transaction: async () => {
      txCalls++;
      throw Object.assign(new Error('column "bonusCredits" does not exist'), { code: "P2010", meta: { code: "42703" } });
    },
  };
  const wallet = createAiCreditWallet({ db, resolveAllowance: async () => ({ planCode: "basic", allowance: 20 }) });
  await assert.rejects(wallet.sweepMonthly({ loadPlans: async () => () => ({ planCode: "basic", allowance: 20 }) }), /does not exist/);
  assert.equal(txCalls, 1);
  let sweeps = 0;
  const s = createMonthlyGrantScheduler({ wallet: { sweepMonthly: async () => (sweeps++, wallet.sweepMonthly({})) }, isEnabled: () => true, logger: { info() {}, warn() {} } });
  await s.tick();
  await s.tick();
  assert.equal(sweeps, 1);
});

test("fără toleranță (implicit): operațiunea nouă începe doar dacă soldul liber acoperă tot costul", () => {
  assert.equal(DEFAULT_WALLET_LIMITS.allowOverdraft, false);
  assert.deepEqual(decideReservation({ wallet: { monthly: 1 }, cost: 5 }), { ok: false, reason: "operation_too_large", free: 1 });
  assert.deepEqual(decideReservation({ wallet: { monthly: 5 }, cost: 5 }), { ok: true, overdraft: false, covered: 5, expectedDeficit: 0 });
  // Adminul nu o poate reporni: limitele salvate (fără allowOverdraft) nu permit depășirea
  assert.equal(decideReservation({ wallet: { monthly: 1 }, cost: 2, limits: { maxDeficitCredits: 10000 } }).ok, false);
  // creditele ținute de alte operațiuni nu pot fi folosite
  assert.equal(decideReservation({ wallet: { monthly: 3 }, active: [{ credits: 2, overdraft: false }], cost: 2 }).reason, "operation_too_large");
  // deficitul istoric nu se modifică retroactiv: o finalizare a unei rezervări vechi rămâne plafonată ca înainte
  assert.equal(applyCharge({ monthly: 0, deficit: 8 }, 5, { maxDeficit: 10 }).deficitAdded, 2);
});
