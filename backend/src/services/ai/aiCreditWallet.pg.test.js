// Portofelul de credite AI pe Postgres REAL (tranzacții, blocări, operațiuni simultane, alocări lunare).
// OPȚIONAL: rulează doar cu o bază de TEST goală (niciodată DEV / producție), altfel e sărit:
//   AI_WALLET_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55441/aitest node --test src/services/ai/aiCreditWallet.pg.test.js
// Creează tabelele din migrațiile 20261211120000 + 20261212120000 dacă lipsesc (și un tabel "Vendor" minim
// pentru trecerea lunară) și folosește furnizori cu id aleator.
// Merge și pe o bază de test cu schema COMPLETĂ: furnizorii de test se inserează cu toate coloanele obligatorii
// ale tabelului "Vendor" existent (insertTestVendor) și se șterg la final, împreună cu portofelele lor.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const URL_ = process.env.AI_WALLET_TEST_DATABASE_URL;
const skip = !URL_ && "AI_WALLET_TEST_DATABASE_URL nesetat";
const MIGRATIONS = ["20261211120000_ai_credit_wallet", "20261212120000_ai_credit_bonus_packs"];

let db;
let mod;
const plans = new Map(); // vendorId -> { planCode, allowance }
let clock = new Date("2026-12-10T10:00:00Z");
// Comportamentul ISTORIC (toleranța de 10 credite, eliminată 2026-12-22 pentru operațiunile noi): testele vechi îl
// păstrează ca să verifice că deficitele și operațiunile pornite înainte se finalizează ca atunci.
const LIMITS = { allowOverdraft: true, maxDeficitCredits: 10, maxConcurrentOperations: 3, reservationMinutes: 15 };

async function setup() {
  if (mod) return;
  const { PrismaClient } = await import("@prisma/client");
  db ||= new PrismaClient({ datasources: { db: { url: URL_ } } });
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../prisma/migrations");
  const has = async (sql) => (await db.$queryRawUnsafe(sql))[0]?.t;
  for (const m of MIGRATIONS) {
    const marker = m.endsWith("wallet")
      ? `SELECT to_regclass('"AiCreditWallet"')::text AS t`
      : `SELECT to_regclass('"AiCreditPack"')::text AS t`;
    if (await has(marker)) continue;
    const sql = fs.readFileSync(path.join(dir, m, "migration.sql"), "utf8").replace(/--.*$/gm, "");
    for (const stmt of sql.split(";").map((x) => x.trim()).filter(Boolean)) await db.$executeRawUnsafe(stmt);
  }
  await db.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "Vendor" ("id" TEXT PRIMARY KEY)`);
  mod = await import("./aiCreditWallet.js");
}

function makeWallet(limits = LIMITS) {
  return mod.createAiCreditWallet({
    db,
    now: () => clock,
    limits: () => limits,
    resolveAllowance: async (id) => plans.get(id) || { planCode: "basic", allowance: 20 },
  });
}

const vendor = (plan = { planCode: "basic", allowance: 3 }) => {
  const id = `test-${crypto.randomUUID()}`;
  plans.set(id, plan);
  return id;
};
const key = () => crypto.randomUUID();

/**
 * Inserează un furnizor de test în tabelul "Vendor" EXISTENT, oricare ar fi schema: completează fiecare coloană
 * text obligatorie fără valoare implicită (pe schema completă: "displayName"). O coloană obligatorie de alt tip
 * oprește testul cu un mesaj clar (fixture de actualizat), nu cu o eroare a portofelului.
 */
async function insertTestVendor(id) {
  const required = await db.$queryRawUnsafe(
    `SELECT column_name AS "name", data_type AS "type" FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'Vendor' AND is_nullable = 'NO'
       AND column_default IS NULL AND column_name <> 'id'`
  );
  const other = required.filter((c) => !["text", "character varying"].includes(c.type));
  if (other.length) throw new Error(`fixture: coloane obligatorii netratate în "Vendor": ${other.map((c) => c.name).join(", ")}`);
  const cols = ["id", ...required.map((c) => c.name)];
  await db.$executeRawUnsafe(
    `INSERT INTO "Vendor" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")})`,
    id,
    ...required.map(() => "Furnizor test portofel AI")
  );
}

test("PG: 10 operațiuni pornite simultan cu sold 3 -> doar 2 încep, deficit 1, sold afișat 0", { skip }, async () => {
  await setup();
  clock = new Date("2026-12-10T10:00:00Z");
  const wallet = makeWallet();
  const v = vendor();
  const results = await Promise.all(Array.from({ length: 10 }, () => wallet.reserve({ vendorId: v, feature: "product_analyze", credits: 2, idempotencyKey: key() })));
  const started = results.filter((r) => r.ok);
  assert.equal(started.length, 2);
  assert.equal(started.filter((r) => r.overdraft).length, 1);
  const commits = await Promise.all(started.map((r) => wallet.commit({ reservationId: r.reservationId })));
  assert.deepEqual(commits.map((c) => c.charged), [2, 2]);
  const view = await wallet.vendorView(v);
  assert.equal(view.available, 0);
  assert.equal("deficit" in view, false); // furnizorul nu vede deficitul
  assert.equal((await wallet.adminWallet(v)).deficit, 1);
  assert.equal((await wallet.commit({ reservationId: started[0].reservationId })).alreadySettled, "committed");
  assert.equal((await wallet.reserve({ vendorId: v, feature: "product_analyze", credits: 1, idempotencyKey: key() })).reason, "no_credits");
});

test("PG: eșecul nu debitează; cumpărarea compensează o singură dată; bonusul cu motiv, fără dublare", { skip }, async () => {
  await setup();
  clock = new Date("2026-11-20T10:00:00Z");
  const wallet = makeWallet();
  const v = vendor({ planCode: "pro", allowance: 1 });
  const failed = await wallet.reserve({ vendorId: v, feature: "product_analyze", credits: 2, idempotencyKey: key() });
  await wallet.release({ reservationId: failed.reservationId });
  assert.equal((await wallet.vendorView(v)).available, 1);
  const r = await wallet.reserve({ vendorId: v, feature: "product_analyze", credits: 5, idempotencyKey: key() });
  await wallet.commit({ reservationId: r.reservationId });
  assert.equal((await wallet.quote({ vendorId: v, packCredits: 50 })).willBecomeAvailable, 46);
  const [p1, p2] = await Promise.all([
    wallet.purchase({ vendorId: v, packCredits: 50, reference: "plata-1" }),
    wallet.purchase({ vendorId: v, packCredits: 50, reference: "plata-1" }),
  ]);
  assert.equal([p1, p2].filter((p) => p.repeated).length, 1);
  assert.equal((await wallet.vendorView(v)).available, 46);

  const req = key();
  const [b1, b2] = await Promise.all([
    wallet.grantBonus({ vendorId: v, credits: 7, reason: "compensare eroare upload", requestId: req, userId: "admin-1" }),
    wallet.grantBonus({ vendorId: v, credits: 7, reason: "compensare eroare upload", requestId: req, userId: "admin-1" }),
  ]);
  assert.equal([b1, b2].filter((b) => b.repeated).length, 1);
  assert.equal((await wallet.vendorView(v)).available, 53);
  const bonus = (await wallet.adminHistory({ kinds: ["bonus"], vendorId: v }))[0];
  assert.deepEqual([bonus.credits, bonus.note, bonus.createdByUserId], [7, "compensare eroare upload", "admin-1"]);
  const kinds = (await wallet.adminHistory({ kinds: wallet.HISTORY_KINDS, vendorId: v })).map((h) => h.kind).sort();
  assert.deepEqual(kinds, ["bonus", "compensation", "debit", "deficit", "monthly_grant", "purchase"]);
  // istoricul furnizorului: consum + credite primite, fără deficit/compensare/motiv
  const vh = await wallet.vendorHistory(v);
  // „released” = restituirea operațiunii eșuate (afișată furnizorului din 2026-12-22)
  assert.deepEqual(vh.map((h) => h.kind).sort(), ["bonus", "monthly_grant", "purchase", "released", "usage"]);
  assert.equal(vh.find((h) => h.kind === "usage").credits, 5);
});

test("PG: lună nouă (Europe/Bucharest), upgrade, reactivare, operațiune peste granița lunii, finalizare întârziată", { skip }, async () => {
  await setup();
  const wallet = makeWallet();
  const v = vendor({ planCode: "basic", allowance: 20 });
  clock = new Date("2026-11-30T21:58:00Z"); // 23:58 pe 30 noiembrie, ora României
  assert.equal((await wallet.vendorView(v)).monthly, 20);
  const r = await wallet.reserve({ vendorId: v, feature: "product_analyze", credits: 2, idempotencyKey: key() });

  clock = new Date("2026-11-30T22:05:00Z"); // 00:05 pe 1 decembrie
  await wallet.grantBonus({ vendorId: v, credits: 1, reason: "test bonus", requestId: key() });
  const dec = await wallet.vendorView(v);
  assert.equal(dec.period, "2026-12");
  assert.equal(dec.monthly, 22); // 20 noi + 2 ținute de operațiunea începută în noiembrie
  await wallet.commit({ reservationId: r.reservationId });
  assert.equal((await wallet.vendorView(v)).monthly, 20); // alocarea lui decembrie neatinsă
  // aceeași lună, de mai multe ori: fără alocare dublă
  await Promise.all([wallet.ensureMonthlyGrant({ vendorId: v }), wallet.ensureMonthlyGrant({ vendorId: v })]);
  assert.equal((await wallet.vendorView(v)).monthly, 20);

  // upgrade Pro: doar diferența; downgrade + reactivare: nimic în plus
  plans.set(v, { planCode: "pro", allowance: 100 });
  assert.equal((await wallet.vendorView(v)).monthly, 100);
  plans.set(v, { planCode: "basic", allowance: 20 });
  assert.equal((await wallet.vendorView(v)).monthly, 100);
  plans.set(v, { planCode: "pro", allowance: 100 });
  assert.equal((await wallet.vendorView(v)).monthly, 100);

  // finalizare după expirarea rezervării (operațiune lentă): se debitează, deficitul rămâne plafonat
  const w2 = vendor({ planCode: "basic", allowance: 1 });
  const slow = await wallet.reserve({ vendorId: w2, feature: "product_batch_group", credits: 11, idempotencyKey: key() });
  assert.equal(slow.ok, true);
  clock = new Date(clock.getTime() + 20 * 60_000);
  const other = await wallet.reserve({ vendorId: w2, feature: "product_analyze", credits: 1, idempotencyKey: key() });
  assert.equal(other.ok, true); // rezervarea expirată nu mai ține credite
  await wallet.commit({ reservationId: other.reservationId });
  const late = await wallet.commit({ reservationId: slow.reservationId });
  assert.equal(late.ok, true);
  const aw = await wallet.adminWallet(w2);
  assert.equal(aw.deficit, 10); // niciodată peste plafon
  const waived = await wallet.adminHistory({ kinds: ["deficit_waived"], vendorId: w2 });
  assert.equal(waived[0].credits, 1);
  // eliberarea unei rezervări deja debitate nu restituie nimic
  assert.equal((await wallet.release({ reservationId: slow.reservationId })).released, false);
});

test("PG: trecerea lunară acordă tuturor furnizorilor o singură dată (recuperare după oprire)", { skip }, async () => {
  await setup();
  clock = new Date("2027-02-01T08:00:00Z");
  const wallet = makeWallet();
  const ids = [vendor({ planCode: "basic", allowance: 20 }), vendor({ planCode: "business", allowance: 300 })];
  for (const id of ids) await insertTestVendor(id);
  try {
    const loadPlans = async () => (id) => plans.get(id) || { planCode: "basic", allowance: 20 };
    const a = await wallet.sweepMonthly({ loadPlans });
    assert.ok(a.granted >= 2);
    assert.equal(a.failed, 0);
    assert.equal((await wallet.sweepMonthly({ loadPlans })).granted, 0); // a doua trecere: nimic
    assert.equal((await wallet.adminWallet(ids[1])).monthly, 300);
  } finally {
    // baza de test rămâne cum era: furnizorii de test și portofelele lor dispar
    for (const t of ["AiCreditLedger", "AiCreditReservation", "AiCreditWallet"]) {
      await db.$executeRawUnsafe(`DELETE FROM "${t}" WHERE "vendorId" = ANY($1::text[])`, ids);
    }
    await db.$executeRawUnsafe(`DELETE FROM "Vendor" WHERE "id" = ANY($1::text[])`, ids);
  }
});

test("PG: pachete - create inactive, ordonate, modificabile", { skip }, async () => {
  await setup();
  const { createAiCreditPacks } = await import("./aiCreditPacks.js");
  const packs = createAiCreditPacks({ db });
  const a = await packs.create({ name: `Test mare ${key().slice(0, 6)}`, credits: 300, priceCents: 19900, sortOrder: 20 }, { userId: "admin" });
  const b = await packs.create({ name: `Test mic ${key().slice(0, 6)}`, credits: 50, priceCents: 4900, sortOrder: 10 });
  assert.equal(a.pack.isActive, false);
  const ids = (await packs.list()).map((p) => p.id);
  assert.ok(ids.indexOf(b.pack.id) < ids.indexOf(a.pack.id));
  assert.equal((await packs.list({ activeOnly: true })).some((p) => p.id === b.pack.id), false);
  const u = await packs.update(b.pack.id, { isActive: true, priceCents: 3900 });
  assert.deepEqual([u.pack.isActive, u.pack.priceCents], [true, 3900]);
  assert.equal((await packs.update("nu-exista", { isActive: true })).errors[0], "not_found");
  await packs.update(b.pack.id, { isActive: false });
});

/* ---------- regula actuală: limitele implicite (fără toleranță de deficit) ---------- */

const currentWallet = async () => makeWallet((await import("./aiCreditWalletRules.js")).DEFAULT_WALLET_LIMITS);

test("PG (implicit): fără deficit - 10 operațiuni simultane cu sold 3 -> una singură pornește; operațiunea prea mare e refuzată", { skip }, async () => {
  await setup();
  clock = new Date("2026-12-10T10:00:00Z");
  const wallet = await currentWallet();
  const v = vendor();
  const results = await Promise.all(Array.from({ length: 10 }, () => wallet.reserve({ vendorId: v, feature: "product_analyze", credits: 2, idempotencyKey: key() })));
  const started = results.filter((r) => r.ok);
  assert.equal(started.length, 1);
  assert.equal(started.filter((r) => r.overdraft).length, 0);
  // soldul rămas (1) nu acoperă 2 credite: refuz, fără deficit
  const big = await wallet.reserve({ vendorId: v, feature: "product_analyze", credits: 2, idempotencyKey: key() });
  assert.deepEqual([big.ok, big.reason], [false, "operation_too_large"]);
  await wallet.commit({ reservationId: started[0].reservationId });
  assert.equal((await wallet.adminWallet(v)).deficit, 0);
  assert.equal((await wallet.vendorView(v)).available, 1);
  assert.equal((await wallet.adminHistory({ kinds: ["deficit"], vendorId: v })).length, 0);
});

test("PG (implicit): consumul duplicat - aceeași cheie = aceeași rezervare; finalizări repetate/simultane debitează o dată", { skip }, async () => {
  await setup();
  clock = new Date("2026-12-10T10:00:00Z");
  const wallet = await currentWallet();
  const v = vendor({ planCode: "pro", allowance: 10 });
  const k = key();
  const [a, b] = await Promise.all([1, 2].map(() => wallet.reserve({ vendorId: v, feature: "product_analyze", credits: 2, idempotencyKey: k })));
  assert.equal(a.reservationId, b.reservationId);
  const commits = await Promise.all([1, 2, 3].map(() => wallet.commit({ reservationId: a.reservationId })));
  assert.equal(commits.filter((c) => c.charged === 2).length, 1);
  assert.equal((await wallet.vendorView(v)).available, 8);
  assert.equal((await wallet.adminHistory({ kinds: ["debit"], vendorId: v })).length, 1);
  // eliberarea după debitare nu restituie
  assert.equal((await wallet.release({ reservationId: a.reservationId })).released, false);
  assert.equal((await wallet.vendorView(v)).available, 8);
});

test("PG (implicit): rambursări parțiale - doar creditele neconsumate, o dată pe referință; istoricul vechi rămâne neschimbat", { skip }, async () => {
  await setup();
  clock = new Date("2026-12-10T10:00:00Z");
  const wallet = await currentWallet();
  const v = vendor({ planCode: "basic", allowance: 0 });
  await wallet.purchase({ vendorId: v, packCredits: 100, reference: "plata-r" });
  const r = await wallet.reserve({ vendorId: v, feature: "product_analyze", credits: 30, idempotencyKey: key() });
  assert.equal(r.ok, true);
  await wallet.commit({ reservationId: r.reservationId });
  const before = await db.$queryRawUnsafe(`SELECT * FROM "AiCreditLedger" WHERE "vendorId" = $1 ORDER BY "id"`, v);
  // prima rambursare parțială: 50 de credite, toate încă neconsumate
  const [r1, r1again] = await Promise.all([1, 2].map(() => wallet.refundPurchase({ vendorId: v, credits: 50, reference: "pi_r:2450", note: "Rambursare" })));
  // aceeași referință de două ori simultan: o singură scădere; apelul repetat raportează aceeași valoare
  assert.equal([r1, r1again].filter((x) => x.repeated).length, 1);
  assert.deepEqual([r1.removed, r1again.removed], [50, 50]);
  assert.equal((await wallet.vendorView(v)).available, 20);
  // a doua rambursare cere 40, dar doar 20 au rămas neconsumate: se scot 20, diferența e semnalată
  const r2 = await wallet.refundPurchase({ vendorId: v, credits: 40, reference: "pi_r:4900", note: "Rambursare" });
  assert.deepEqual([r2.removed, r2.shortfall], [20, 20]);
  assert.equal((await wallet.vendorView(v)).available, 0);
  assert.equal((await wallet.adminWallet(v)).deficit, 0); // fără deficit din rambursare
  // istoricul: rândurile vechi identice, cele noi adăugate
  const after = await db.$queryRawUnsafe(`SELECT * FROM "AiCreditLedger" WHERE "vendorId" = $1 ORDER BY "id"`, v);
  const j = (x) => JSON.stringify(x, (_k, val) => (typeof val === "bigint" ? String(val) : val));
  assert.equal(j(after.slice(0, before.length)), j(before));
  assert.deepEqual(after.slice(before.length).map((x) => [x.kind, x.credits]), [["purchase_refund", 50], ["purchase_refund", 20]]);
  const vh = (await wallet.vendorHistory(v)).map((h) => h.kind);
  assert.ok(vh.includes("purchase_refund"));
});

test("PG (implicit): portofel indisponibil -> eroare (nu trece gratuit); ruta o transformă în 503", { skip }, async () => {
  const { PrismaClient } = await import("@prisma/client");
  const down = new PrismaClient({ datasources: { db: { url: "postgresql://postgres@127.0.0.1:1/none?connect_timeout=2" } } });
  const wallet = mod.createAiCreditWallet({ db: down, now: () => clock, limits: () => ({ maxDeficitCredits: 10, maxConcurrentOperations: 3, reservationMinutes: 15 }), resolveAllowance: async () => ({ planCode: "basic", allowance: 20 }) });
  await assert.rejects(wallet.reserve({ vendorId: vendor(), feature: "product_analyze", credits: 2, idempotencyKey: key() }));
  await down.$disconnect();
  // transformarea în 503 fără apel AI: aiCreditActivation.test.js („portofel indisponibil (bază căzută)”)
});

test("PG: închide conexiunea", { skip }, async () => {
  await db?.$disconnect();
});
