// backend/src/services/ai/aiCreditPacks.js
//
// Pachetele de credite AI (docs/credite-ai-analiza.md §15.4), administrate din Admin: denumire, credite,
// preț, ordine de afișare, activ/inactiv. Create INACTIVE implicit; cumpărarea nu e posibilă încă
// (AI_CREDIT_PURCHASE_AVAILABLE = false, plata neconectată, Stripe neatins). Tabelul: migrația 20261212120000.

import crypto from "node:crypto";

const P = `"AiCreditPack"`;
const toInt = (v) => (typeof v === "bigint" ? Number(v) : Math.trunc(Number(v) || 0));

export function packFromRow(r) {
  return {
    id: r.id,
    name: r.name,
    credits: toInt(r.credits),
    priceCents: toInt(r.priceCents),
    currency: r.currency || "RON",
    sortOrder: toInt(r.sortOrder),
    isActive: Boolean(r.isActive),
    updatedAt: r.updatedAt ? new Date(r.updatedAt).toISOString() : null,
  };
}

function intIn(value, [min, max]) {
  const n = Number(value);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

/** Validarea unui pachet din Admin. partial = la modificare (doar câmpurile trimise). */
export function sanitizePack(input = {}, { partial = false } = {}) {
  const value = {};
  const errors = [];
  const has = (k) => input[k] !== undefined;

  if (has("name") || !partial) {
    const name = String(input.name ?? "").trim().replace(/\s+/g, " ");
    if (name.length < 2 || name.length > 80) errors.push("name");
    else value.name = name;
  }
  if (has("credits") || !partial) {
    const n = intIn(input.credits, [1, 100000]);
    if (n === null) errors.push("credits");
    else value.credits = n;
  }
  if (has("priceCents") || !partial) {
    const n = intIn(input.priceCents, [0, 10_000_000]);
    if (n === null) errors.push("priceCents");
    else value.priceCents = n;
  }
  if (has("sortOrder")) {
    const n = intIn(input.sortOrder, [-1000, 1000]);
    if (n === null) errors.push("sortOrder");
    else value.sortOrder = n;
  }
  if (has("isActive")) {
    if (typeof input.isActive !== "boolean") errors.push("isActive");
    else value.isActive = input.isActive;
  }
  return { value, errors };
}

export function createAiCreditPacks({ db } = {}) {
  async function list({ activeOnly = false } = {}) {
    const rows = await db.$queryRawUnsafe(
      `SELECT * FROM ${P} ${activeOnly ? `WHERE "isActive" = true` : ""} ORDER BY "sortOrder" ASC, "credits" ASC, "createdAt" ASC`
    );
    return rows.map(packFromRow);
  }

  async function get(id) {
    const rows = await db.$queryRawUnsafe(`SELECT * FROM ${P} WHERE "id" = $1`, String(id));
    return rows[0] ? packFromRow(rows[0]) : null;
  }

  async function create(input, { userId = null } = {}) {
    const { value, errors } = sanitizePack(input);
    if (errors.length) return { ok: false, errors };
    const id = crypto.randomUUID();
    await db.$executeRawUnsafe(
      `INSERT INTO ${P} ("id", "name", "credits", "priceCents", "sortOrder", "isActive", "createdByUserId", "updatedByUserId")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7)`,
      id,
      value.name,
      value.credits,
      value.priceCents,
      value.sortOrder ?? 0,
      value.isActive ?? false,
      userId
    );
    return { ok: true, pack: await get(id) };
  }

  async function update(id, input, { userId = null } = {}) {
    const { value, errors } = sanitizePack(input, { partial: true });
    if (errors.length) return { ok: false, errors };
    const keys = Object.keys(value);
    if (!keys.length) return { ok: false, errors: ["empty"] };
    const sets = keys.map((k, i) => `"${k}" = $${i + 2}`);
    const n = await db.$executeRawUnsafe(
      `UPDATE ${P} SET ${sets.join(", ")}, "updatedByUserId" = $${keys.length + 2}, "updatedAt" = NOW() WHERE "id" = $1`,
      String(id),
      ...keys.map((k) => value[k]),
      userId
    );
    if (!toInt(n)) return { ok: false, errors: ["not_found"] };
    return { ok: true, pack: await get(id) };
  }

  return { list, get, create, update };
}
