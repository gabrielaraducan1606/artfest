// backend/src/services/ai/aiUsageStore.js
//
// Stocarea PERSISTENTĂ a monitorizării AI (tabelul "AiUsageStat", separat de AiUsageDaily,
// care rămâne doar pentru cotele colecțiilor - docs/credite-ai-analiza.md §11).
//
// Cum scrie:
//  - evenimentele se adună în memorie pe chei (zi, funcționalitate, model, rol, utilizator);
//  - la fiecare flushMs (implicit 15 s), DOAR dacă a existat activitate, totul se scrie cu O SINGURĂ
//    instrucțiune "INSERT ... ON CONFLICT DO UPDATE SET x = x + EXCLUDED.x" (blocuri de 100 de rânduri):
//    incrementare atomică, fără citire înainte, fără dubluri (cheie primară), corectă cu mai multe
//    instanțe și cu scrieri simultane;
//  - la eroare rândurile revin în tampon și se reîncearcă cu pauză crescătoare (max 5 min);
//    tamponul e plafonat (maxKeys) - peste plafon evenimentele se numără ca „pierdute”, nu cresc memoria;
//  - la oprirea procesului (SIGTERM la deploy / restart Render) se face o ultimă scriere, cu timeout;
//  - fără tabel (migrația neaplicată) persistența se oprește singură și se reverifică la 10 min;
//    monitorizarea continuă în memorie.
// Nimic de aici nu e pe drumul apelului AI: record() doar adaugă în tampon.

import { isMissingTableError } from "./aiSettings.js";

export const AI_USAGE_TABLE = "AiUsageStat";

const COUNTERS = [
  "requests",
  "failures",
  "billableFailures",
  "inputTokens",
  "outputTokens",
  "costMicroUsd",
  "shadowCredits",
  "durationMs",
];
const DIMENSIONS = ["day", "feature", "category", "model", "role", "subjectId"];
/* coloana modelului AI se numește "aiModel" în tabel (evită orice conflict cu cuvântul „model” în Prisma) */
const col = (name) => (name === "model" ? "aiModel" : name);
const CHUNK = 100;

/* categorii care nu sunt apeluri AI (evenimente de protecție) */
export const NON_CALL_CATEGORIES = Object.freeze(["limit", "guard"]);

export function usageRowKey(row) {
  return `${row.day}|${row.feature}|${row.model}|${row.role}|${row.subjectId}`;
}

export function emptyCounters() {
  return Object.fromEntries(COUNTERS.map((k) => [k, 0]));
}

export function addCounters(target, source) {
  for (const k of COUNTERS) target[k] = (Number(target[k]) || 0) + (Number(source[k]) || 0);
  return target;
}

function toNumber(v) {
  return typeof v === "bigint" ? Number(v) : Number(v) || 0;
}

/** Rând citit din DB (BigInt -> Number). */
function normalizeRow(r) {
  const out = {};
  for (const k of DIMENSIONS) if (r[k] !== undefined) out[k] = r[k] === null ? "" : String(r[k]);
  for (const k of COUNTERS) if (r[k] !== undefined) out[k] = toNumber(r[k]);
  return out;
}

function buildUpsert(rows) {
  const cols = [...DIMENSIONS, ...COUNTERS];
  const params = [];
  const values = rows.map((row) => {
    const ph = cols.map((c) => {
      params.push(DIMENSIONS.includes(c) ? String(row[c] ?? "") : Math.round(Number(row[c]) || 0));
      return `$${params.length}`;
    });
    return `(${ph.join(", ")}, NOW())`;
  });
  const quoted = cols.map((c) => `"${col(c)}"`).join(", ");
  const updates = COUNTERS.map((c) => `"${c}" = "${AI_USAGE_TABLE}"."${c}" + EXCLUDED."${c}"`).join(", ");
  const sql =
    `INSERT INTO "${AI_USAGE_TABLE}" (${quoted}, "updatedAt") VALUES ${values.join(", ")} ` +
    `ON CONFLICT ("day", "feature", "aiModel", "role", "subjectId") DO UPDATE SET ${updates}, "updatedAt" = NOW()`;
  return { sql, params };
}

/**
 * @param {{ db?, logger?, now?, flushMs?, maxKeys?, retryMissingMs? }} deps
 */
export function createAiUsageStore({
  db = null,
  logger = console,
  now = () => Date.now(),
  flushMs = 15_000,
  maxKeys = 5000,
  retryMissingMs = 10 * 60_000,
} = {}) {
  let getDb = typeof db === "function" ? db : () => db;
  let buffer = new Map();
  let timer = null;
  let flushing = null;
  let warned = false;
  const state = {
    available: null,
    lastFlushAt: null,
    lastError: null,
    flushedRows: 0,
    droppedEvents: 0,
    consecutiveFailures: 0,
    nextAttemptAt: 0,
    disabledUntil: 0,
  };

  function setDb(next) {
    getDb = typeof next === "function" ? next : () => next;
  }

  function merge(row) {
    const key = usageRowKey(row);
    const existing = buffer.get(key);
    if (existing) {
      addCounters(existing, row);
      return true;
    }
    if (buffer.size >= maxKeys) {
      state.droppedEvents += 1;
      return false;
    }
    const fresh = {};
    for (const k of DIMENSIONS) fresh[k] = String(row[k] ?? "");
    buffer.set(key, addCounters(Object.assign(fresh, emptyCounters()), row));
    return true;
  }

  /** Adaugă rânduri în tampon (sincron, ieftin). Fără tabel, nu reține nimic până la reverificare. */
  function add(rows) {
    if (state.disabledUntil && now() < state.disabledUntil) return;
    for (const row of rows) merge(row);
  }

  async function flush() {
    if (flushing) return flushing;
    if (!buffer.size) return { written: 0 };
    if (now() < state.nextAttemptAt) return { written: 0, waiting: true };
    const client = getDb();
    if (!client?.$executeRawUnsafe) return { written: 0, noDb: true };

    const batch = [...buffer.values()];
    buffer = new Map();
    flushing = (async () => {
      let written = 0;
      try {
        for (let i = 0; i < batch.length; i += CHUNK) {
          const { sql, params } = buildUpsert(batch.slice(i, i + CHUNK));
          await client.$executeRawUnsafe(sql, ...params);
          written += Math.min(CHUNK, batch.length - i);
        }
        state.available = true;
        state.lastFlushAt = new Date(now()).toISOString();
        state.lastError = null;
        state.flushedRows += written;
        state.consecutiveFailures = 0;
        state.nextAttemptAt = 0;
        state.disabledUntil = 0;
      } catch (error) {
        const rest = batch.slice(written);
        if (isMissingTableError(error)) {
          state.available = false;
          state.lastError = "table_missing";
          state.disabledUntil = now() + retryMissingMs;
          state.droppedEvents += rest.length;
          buffer = new Map();
        } else {
          state.lastError = String(error?.message || error).slice(0, 200);
          state.consecutiveFailures += 1;
          state.nextAttemptAt = now() + Math.min(5 * 60_000, flushMs * 2 ** Math.min(5, state.consecutiveFailures));
          for (const row of rest) merge(row); // revin în tampon (plafonat)
          if (!warned) {
            warned = true;
            logger.warn?.("[ai-usage] scrierea statisticilor AI a eșuat; se reîncearcă:", state.lastError);
          }
        }
      } finally {
        flushing = null;
      }
      return { written };
    })();
    return flushing;
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => {
      flush().catch(() => {});
    }, flushMs);
    timer.unref?.();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  /** Ultima scriere la oprire (deploy / restart). Nu așteaptă mai mult de timeoutMs. */
  async function flushOnShutdown(timeoutMs = 3000) {
    stop();
    state.nextAttemptAt = 0;
    let t;
    try {
      await Promise.race([flush(), new Promise((r) => { t = setTimeout(r, timeoutMs); t.unref?.(); })]);
    } catch {
      /* nimic: oprirea nu se blochează */
    } finally {
      clearTimeout(t);
    }
  }

  function status() {
    return { ...state, pendingRows: buffer.size, flushMs, maxKeys };
  }

  /* ---------------- citiri pentru Admin ---------------- */

  function requireDb() {
    const client = getDb();
    if (!client?.$queryRawUnsafe) throw Object.assign(new Error("ai_usage_db_unavailable"), { code: "no_db" });
    return client;
  }

  /** Rândurile agregate (fără utilizator) între două zile (inclusiv). */
  async function queryAggregateRows({ from, to }) {
    const client = requireDb();
    const rows = await client.$queryRawUnsafe(
      `SELECT "day", "feature", "category", "aiModel" AS "model", "role", ${COUNTERS.map((c) => `"${c}"`).join(", ")}
       FROM "${AI_USAGE_TABLE}" WHERE "subjectId" = '' AND "day" >= $1 AND "day" <= $2
       ORDER BY "day" ASC LIMIT 20000`,
      from,
      to
    );
    return (rows || []).map(normalizeRow);
  }

  /** Consumul pe utilizator (top după cost), cu filtre opționale. */
  async function querySubjects({ from, to, role = null, category = null, feature = null, limit = 50 }) {
    const client = requireDb();
    const params = [from, to];
    let where = `"subjectId" <> '' AND "day" >= $1 AND "day" <= $2 AND "category" NOT IN ('limit', 'guard')`;
    if (role) {
      params.push(role);
      where += ` AND "role" = $${params.length}`;
    }
    if (category) {
      params.push(category);
      where += ` AND "category" = $${params.length}`;
    }
    if (feature) {
      params.push(feature);
      where += ` AND "feature" = $${params.length}`;
    }
    params.push(Math.min(200, Math.max(1, Number(limit) || 50)));
    const rows = await client.$queryRawUnsafe(
      `SELECT "subjectId", MAX("role") AS "role", ${COUNTERS.map((c) => `SUM("${c}") AS "${c}"`).join(", ")}
       FROM "${AI_USAGE_TABLE}" WHERE ${where}
       GROUP BY "subjectId" ORDER BY SUM("costMicroUsd") DESC LIMIT $${params.length}`,
      ...params
    );
    return (rows || []).map(normalizeRow);
  }

  /** Costul total (micro-USD) al apelurilor AI între două zile. */
  async function sumCost({ from, to }) {
    const client = requireDb();
    const rows = await client.$queryRawUnsafe(
      `SELECT COALESCE(SUM("costMicroUsd"), 0) AS "cost" FROM "${AI_USAGE_TABLE}"
       WHERE "subjectId" = '' AND "day" >= $1 AND "day" <= $2 AND "category" NOT IN ('limit', 'guard')`,
      from,
      to
    );
    return toNumber(rows?.[0]?.cost);
  }

  return { add, flush, start, stop, flushOnShutdown, status, setDb, queryAggregateRows, querySubjects, sumCost };
}
