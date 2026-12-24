// backend/src/services/ai/aiSettings.js
//
// Configurarea AI din Admin, fără deploy (docs/credite-ai-analiza.md §11):
//  - creditele lunare pe abonament (20 / 100 / 300 implicit);
//  - prețul în credite al fiecărei acțiuni a furnizorului;
//  - oprirea individuală a funcționalităților AI (nu și a operațiunilor interne);
//  - limitele anti-abuz ale asistentului gratuit și ale căutărilor AI;
//  - pragurile de alertă pentru costul zilnic și lunar;
//  - limitele portofelului (deficit maxim, operațiuni simultane, durata rezervării) - aiCreditWalletRules.js.
//
// Stocare: tabelul append-only "AiConfigRevision" (istoric complet, cine și când a schimbat).
// Ultima revizie e configurarea activă; ea conține DOAR valorile schimbate din Admin,
// restul vin din cod și din variabilele de mediu. Fără tabel (migrația neaplicată) sau
// cu baza indisponibilă se folosesc valorile implicite - comportamentul de azi.
//
// Citirea e sincronă (cache în memorie, reîmprospătat în fundal la 30 s), deci nu adaugă
// nicio interogare pe drumul cererilor AI. Cu mai multe instanțe, o modificare din Admin
// ajunge peste tot în cel mult 30 s.

import {
  AI_FEATURES,
  DEFAULT_PLAN_MONTHLY_CREDITS,
  defaultFeatureCredits,
  isAdminToggleableFeature,
  isMeteredFeature,
} from "../../config/aiFeatures.js";
import { DEFAULT_WALLET_LIMITS } from "./aiCreditWalletRules.js";

export const AI_CONFIG_TABLE = "AiConfigRevision";

const LIMIT_MODES = ["observe", "enforce", "off"];

function positiveInt(value, fallback) {
  const n = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function nonNegativeNumber(value, fallback) {
  const n = Number.parseFloat(String(value ?? "").replace(",", "."));
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** Limitele anti-abuz din mediu (valorile de bază, înainte de Admin). */
export function resolveEnvAiLimits(env = process.env) {
  const mode = String(env.AI_ASSISTANT_LIMIT_MODE || "").trim().toLowerCase();
  return {
    mode: LIMIT_MODES.includes(mode) ? mode : "observe",
    assistant: {
      burst: positiveInt(env.RATE_AI_ASSISTANT_10MIN_MAX, 40),
      daily: positiveInt(env.RATE_AI_ASSISTANT_DAILY_MAX, 300),
    },
    search: {
      burst: positiveInt(env.RATE_AI_SEARCH_10MIN_MAX, 60),
      daily: positiveInt(env.RATE_AI_SEARCH_DAILY_MAX, 400),
    },
  };
}

/** Configurarea de bază (cod + mediu), fără nimic din Admin. */
export function defaultAiSettings(env = process.env) {
  return {
    planMonthlyCredits: { ...DEFAULT_PLAN_MONTHLY_CREDITS },
    featureCredits: defaultFeatureCredits(),
    featureEnabled: Object.fromEntries(Object.keys(AI_FEATURES).filter(isAdminToggleableFeature).map((k) => [k, true])),
    limits: resolveEnvAiLimits(env),
    costAlerts: {
      dailyUsd: nonNegativeNumber(env.AI_COST_ALERT_DAILY_USD, 10),
      monthlyUsd: nonNegativeNumber(env.AI_COST_ALERT_MONTHLY_USD, 150),
    },
    wallet: { ...DEFAULT_WALLET_LIMITS },
  };
}

/* ---------------- validare ---------------- */

const BOUNDS = {
  planCredits: [0, 100000],
  featureCredits: [0, 1000],
  burst: [1, 10000],
  daily: [1, 1000000],
  usd: [0, 100000],
  maxDeficitCredits: [0, 10000],
  maxConcurrentOperations: [1, 20],
  reservationMinutes: [1, 120],
};

function intIn(value, [min, max]) {
  const n = Number(value);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

function numIn(value, [min, max]) {
  const n = Number(value);
  return Number.isFinite(n) && n >= min && n <= max ? Math.round(n * 100) / 100 : null;
}

/**
 * Validează o modificare din Admin. Întoarce { value, errors }; value conține doar câmpurile valide.
 * Cheile necunoscute sunt erori (nu se ignoră pe tăcute).
 */
export function sanitizeAiSettingsPatch(patch) {
  const errors = [];
  const value = {};
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return { value, errors: ["patch_invalid"] };

  for (const key of Object.keys(patch)) {
    if (!["planMonthlyCredits", "featureCredits", "featureEnabled", "limits", "costAlerts", "wallet"].includes(key)) errors.push(`unknown:${key}`);
  }

  if (patch.planMonthlyCredits !== undefined) {
    value.planMonthlyCredits = {};
    for (const [plan, credits] of Object.entries(patch.planMonthlyCredits || {})) {
      if (!Object.prototype.hasOwnProperty.call(DEFAULT_PLAN_MONTHLY_CREDITS, plan)) errors.push(`planMonthlyCredits.${plan}:unknown`);
      else if (intIn(credits, BOUNDS.planCredits) === null) errors.push(`planMonthlyCredits.${plan}:invalid`);
      else value.planMonthlyCredits[plan] = Number(credits);
    }
  }

  if (patch.featureCredits !== undefined) {
    value.featureCredits = {};
    for (const [feature, credits] of Object.entries(patch.featureCredits || {})) {
      if (!isMeteredFeature(feature)) errors.push(`featureCredits.${feature}:not_metered`);
      else if (intIn(credits, BOUNDS.featureCredits) === null) errors.push(`featureCredits.${feature}:invalid`);
      else value.featureCredits[feature] = Number(credits);
    }
  }

  if (patch.featureEnabled !== undefined) {
    value.featureEnabled = {};
    for (const [feature, enabled] of Object.entries(patch.featureEnabled || {})) {
      if (!isAdminToggleableFeature(feature)) errors.push(`featureEnabled.${feature}:not_toggleable`);
      else if (typeof enabled !== "boolean") errors.push(`featureEnabled.${feature}:invalid`);
      else value.featureEnabled[feature] = enabled;
    }
  }

  if (patch.limits !== undefined) {
    const l = patch.limits || {};
    value.limits = {};
    if (l.mode !== undefined) {
      if (LIMIT_MODES.includes(l.mode)) value.limits.mode = l.mode;
      else errors.push("limits.mode:invalid");
    }
    for (const group of ["assistant", "search"]) {
      if (l[group] === undefined) continue;
      value.limits[group] = {};
      for (const k of ["burst", "daily"]) {
        if (l[group]?.[k] === undefined) continue;
        const n = intIn(l[group][k], BOUNDS[k]);
        if (n === null) errors.push(`limits.${group}.${k}:invalid`);
        else value.limits[group][k] = n;
      }
    }
  }

  if (patch.costAlerts !== undefined) {
    value.costAlerts = {};
    for (const k of ["dailyUsd", "monthlyUsd"]) {
      if (patch.costAlerts?.[k] === undefined) continue;
      const n = numIn(patch.costAlerts[k], BOUNDS.usd);
      if (n === null) errors.push(`costAlerts.${k}:invalid`);
      else value.costAlerts[k] = n;
    }
  }

  if (patch.wallet !== undefined) {
    value.wallet = {};
    for (const k of Object.keys(DEFAULT_WALLET_LIMITS)) {
      // toleranța de deficit e eliminată pentru operațiunile noi: nu se poate reporni din Admin
      if (k === "allowOverdraft") {
        if (patch.wallet?.[k] !== undefined) errors.push("wallet.allowOverdraft:not_configurable");
        continue;
      }
      if (patch.wallet?.[k] === undefined) continue;
      const n = intIn(patch.wallet[k], BOUNDS[k]);
      if (n === null) errors.push(`wallet.${k}:invalid`);
      else value.wallet[k] = n;
    }
  }

  return { value, errors };
}

function isPlainObject(v) {
  return v && typeof v === "object" && !Array.isArray(v);
}

/** Îmbinare adâncă (obiecte simple); b câștigă. */
export function deepMerge(a, b) {
  if (!isPlainObject(b)) return b === undefined ? a : b;
  const out = isPlainObject(a) ? { ...a } : {};
  for (const [k, v] of Object.entries(b)) out[k] = isPlainObject(v) ? deepMerge(out[k], v) : v;
  return out;
}

/** Configurarea efectivă = bază + valorile din Admin (re-validate: o revizie veche cu chei dispărute nu strică nimic). */
export function effectiveAiSettings(overrides, env = process.env) {
  const { value } = sanitizeAiSettingsPatch(isPlainObject(overrides) ? overrides : {});
  return deepMerge(defaultAiSettings(env), value);
}

/* ---------------- stocare ---------------- */

/** Tabelul lipsește (migrația neaplicată) - nu e o eroare de semnalat repetat. */
export function isMissingTableError(error) {
  const text = `${error?.code || ""} ${error?.meta?.code || ""} ${error?.message || ""}`;
  return /42P01|P2021|does not exist|nu există/i.test(text);
}

/**
 * @param {{ db?: object|function, env?, now?, ttlMs?, logger? }} deps
 */
export function createAiSettingsStore({ db = null, env = process.env, now = () => Date.now(), ttlMs = 30_000, logger = console } = {}) {
  let getDb = typeof db === "function" ? db : () => db;
  const state = {
    overrides: {},
    revision: 0,
    updatedAt: null,
    updatedBy: null,
    loadedAt: 0,
    available: null, // null = încă neverificat
    error: null,
  };
  let inflight = null;
  let warned = false;

  function setDb(next) {
    getDb = typeof next === "function" ? next : () => next;
    state.loadedAt = 0;
  }

  async function refresh() {
    if (inflight) return inflight;
    inflight = (async () => {
      const client = getDb();
      try {
        if (!client?.$queryRawUnsafe) throw new Error("ai_settings_db_unavailable");
        const rows = await client.$queryRawUnsafe(
          `SELECT "id", "config", "createdAt", "createdByUserId" FROM "${AI_CONFIG_TABLE}" ORDER BY "id" DESC LIMIT 1`
        );
        const row = rows?.[0] || null;
        state.overrides = isPlainObject(row?.config) ? row.config : {};
        state.revision = row ? Number(row.id) : 0;
        state.updatedAt = row?.createdAt ? new Date(row.createdAt).toISOString() : null;
        state.updatedBy = row?.createdByUserId || null;
        state.available = true;
        state.error = null;
      } catch (error) {
        state.available = false;
        state.error = isMissingTableError(error) ? "table_missing" : String(error?.message || error).slice(0, 200);
        if (!warned && state.error !== "table_missing") {
          warned = true;
          logger.warn?.("[ai-settings] configurarea din Admin nu a putut fi citită (se folosesc valorile implicite):", state.error);
        }
      } finally {
        state.loadedAt = now();
        inflight = null;
      }
      return state;
    })();
    return inflight;
  }

  /** Configurarea efectivă, SINCRON. Dacă e veche, pornește reîmprospătarea în fundal. */
  function get() {
    if (now() - state.loadedAt > ttlMs && !inflight && getDb()) refresh().catch(() => {});
    return effectiveAiSettings(state.overrides, env);
  }

  function status() {
    return {
      available: state.available,
      revision: state.revision,
      updatedAt: state.updatedAt,
      updatedBy: state.updatedBy,
      error: state.error,
      overrides: state.overrides,
    };
  }

  /**
   * Salvează o modificare (o revizie nouă). baseRevision = revizia pe care a văzut-o Admin:
   * dacă între timp altcineva a salvat, întoarce conflict (nu suprascrie pe tăcute).
   */
  async function save({ patch, baseRevision, userId = null, note = null }) {
    const { value, errors } = sanitizeAiSettingsPatch(patch);
    if (errors.length) return { ok: false, error: "invalid", errors };
    const client = getDb();
    if (!client?.$queryRawUnsafe) return { ok: false, error: "db_unavailable" };

    await refresh();
    if (state.available === false) return { ok: false, error: state.error === "table_missing" ? "table_missing" : "db_unavailable" };
    if (Number(baseRevision) !== state.revision) return { ok: false, error: "conflict", revision: state.revision };

    const next = deepMerge(state.overrides, value);
    const rows = await client.$queryRawUnsafe(
      `INSERT INTO "${AI_CONFIG_TABLE}" ("config", "createdByUserId", "note")
       SELECT $1::jsonb, $2, $3
       WHERE COALESCE((SELECT MAX("id") FROM "${AI_CONFIG_TABLE}"), 0) = $4
       RETURNING "id"`,
      JSON.stringify(next),
      userId ? String(userId).slice(0, 64) : null,
      note ? String(note).slice(0, 200) : null,
      state.revision
    );
    if (!rows?.length) {
      await refresh();
      return { ok: false, error: "conflict", revision: state.revision };
    }
    state.loadedAt = 0;
    await refresh();
    return { ok: true, revision: state.revision, settings: get() };
  }

  async function history(limit = 20) {
    const client = getDb();
    if (!client?.$queryRawUnsafe) return [];
    const rows = await client.$queryRawUnsafe(
      `SELECT "id", "config", "createdAt", "createdByUserId", "note" FROM "${AI_CONFIG_TABLE}" ORDER BY "id" DESC LIMIT $1`,
      Math.min(100, Math.max(1, Number(limit) || 20))
    );
    return (rows || []).map((r) => ({
      revision: Number(r.id),
      config: r.config,
      createdAt: r.createdAt ? new Date(r.createdAt).toISOString() : null,
      createdByUserId: r.createdByUserId || null,
      note: r.note || null,
    }));
  }

  return { get, refresh, save, status, history, setDb };
}

/* instanța procesului (server.js leagă baza de date cu setDb) */
export const aiSettings = createAiSettingsStore();

/** Funcționalitatea e pornită? (operațiunile interne sunt mereu pornite) */
export function isAiFeatureEnabled(feature, settings = aiSettings.get()) {
  if (!isAdminToggleableFeature(feature)) return true;
  return settings?.featureEnabled?.[feature] !== false;
}
