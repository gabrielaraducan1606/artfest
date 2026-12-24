// backend/src/services/ai/aiUsageMonitor.js
//
// Monitorizarea CENTRALĂ a consumului AI. Fiecare apel făcut prin clientul din lib/openai.js
// trece pe aici: funcționalitate, categorie, actor, model, tokeni reali (response.usage),
// cost estimat, durată, rezultat și - pentru acțiunile furnizorului - creditele care AR FI
// fost consumate („în umbră”; nimic nu se scade și nimic nu se blochează).
//
// Garanții:
//  - nu aruncă niciodată și nu întârzie apelul AI (scrierea în DB e „fire and forget”);
//  - nu păstrează conținutul cererilor sau răspunsurilor, doar contoare;
//  - AI_USAGE_MONITOR=off oprește complet înregistrarea.
//
// Persistența (AI_USAGE_MONITOR=auto implicit, sau db): rândurile zilnice ajung în tabelul
// "AiUsageStat" prin aiUsageStore.js (scriere în bloc, la 15 s). Fără tabel, totul rămâne în memorie.

import {
  AI_CATEGORIES,
  creditCostFor,
  getAiFeature,
  resolveAiCreditsMode,
  resolveAiUsageMonitorMode,
} from "../../config/aiFeatures.js";
import { bucharestDayKey } from "../collectionAiQuery.js";
import { aiSettings as defaultSettings } from "./aiSettings.js";
import { addCounters, createAiUsageStore, emptyCounters, usageRowKey } from "./aiUsageStore.js";

/*
 * Prețuri orientative, USD per 1M tokeni (de verificat la tariful curent OpenAI).
 * Doar pentru estimarea costului în monitorizare; nu decid nimic comercial.
 */
export const AI_MODEL_PRICES = Object.freeze({
  "gpt-4.1": { inputPerM: 2, outputPerM: 8 },
  "gpt-4.1-mini": { inputPerM: 0.4, outputPerM: 1.6 },
  "gpt-4.1-nano": { inputPerM: 0.1, outputPerM: 0.4 },
  "gpt-image-1": { inputPerM: 10, outputPerM: 40 },
  // editorul de imagini (developers.openai.com/api/docs/pricing, 22.12.2026): imagine intrare $8, ieșire $30
  // (textul de intrare e $5 - estimat aici la tariful imaginii, conservator)
  "gpt-image-2.6-sunburst": { inputPerM: 8, outputPerM: 30 },
  "gpt-image-2.6-flare": { inputPerM: 8, outputPerM: 30 },
  "gpt-image-2.5-sunburst": { inputPerM: 8, outputPerM: 30 },
  "gpt-image-2.5-flare": { inputPerM: 8, outputPerM: 30 },
});

/** Cost estimat în micro-USD; modelele necunoscute sunt estimate la prețul gpt-4.1 (conservator). */
export function estimateCostMicroUsd({ model, inputTokens = 0, outputTokens = 0 }) {
  const key = Object.keys(AI_MODEL_PRICES).find((m) => String(model || "") === m || String(model || "").startsWith(`${m}-20`));
  const price = AI_MODEL_PRICES[key] || AI_MODEL_PRICES["gpt-4.1"];
  return Math.ceil(Number(inputTokens || 0) * price.inputPerM + Number(outputTokens || 0) * price.outputPerM);
}

/** Tokenii din răspunsul OpenAI (Responses API și Images API). */
export function usageFromResponse(response) {
  const u = response?.usage || {};
  return {
    inputTokens: Number(u.input_tokens ?? u.prompt_tokens ?? 0) || 0,
    outputTokens: Number(u.output_tokens ?? u.completion_tokens ?? 0) || 0,
  };
}

/** Eroare OpenAI care POATE fi facturată (timeout, 5xx, conexiune). 4xx = refuzată, nefacturată. */
export function failureMayBeBilled(error) {
  const status = Number(error?.status);
  return !(Number.isFinite(status) && status >= 400 && status < 500);
}

const MAX_RECENT = 200;
const MAX_SUBJECTS = 2000;
const MEMORY_DAYS = 40;

/**
 * Monitorul (o instanță per proces; createAiUsageMonitor pentru teste).
 * @param {{ env?, db?, logger?, now?, store?, settings? }} deps
 */
export function createAiUsageMonitor({
  env = process.env,
  db = null,
  logger = console,
  now = () => new Date(),
  store = null,
  settings = defaultSettings,
} = {}) {
  const startedAt = now();
  const usageStore = store || createAiUsageStore({ db, logger, now: () => now().getTime() });
  const aggregate = new Map(); // rânduri fără utilizator (zi, funcționalitate, model, rol)
  const subjects = new Map(); // rânduri per utilizator (plafonate)
  const recent = [];
  const inFlight = { current: 0, peak: 0, byFeature: {} };
  let lastEventAt = 0;
  let lastPrunedDay = "";

  function setDb(next) {
    usageStore.setDb(next);
  }

  function persistenceOn() {
    const mode = resolveAiUsageMonitorMode(env);
    return mode === "auto" || mode === "db";
  }

  function pruneOldDays(day) {
    if (day === lastPrunedDay) return;
    lastPrunedDay = day;
    const cutoff = bucharestDayKey(new Date(now().getTime() - MEMORY_DAYS * 86_400_000));
    for (const [k, row] of aggregate) if (row.day < cutoff) aggregate.delete(k);
    for (const [k, row] of subjects) if (row.day < cutoff) subjects.delete(k);
  }

  /** Adaugă rândurile unui eveniment în memorie și (dacă e pornită) în tamponul persistent. */
  function addRows(dims, counters, userId) {
    pruneOldDays(dims.day);
    const rows = [{ ...dims, subjectId: "", ...counters }];
    if (userId) rows.push({ ...dims, subjectId: String(userId).slice(0, 64), ...counters });
    for (const row of rows) {
      const map = row.subjectId ? subjects : aggregate;
      const key = usageRowKey(row);
      if (!map.has(key)) {
        if (map === subjects && subjects.size >= MAX_SUBJECTS) subjects.delete(subjects.keys().next().value);
        map.set(key, { day: row.day, feature: row.feature, category: row.category, model: row.model, role: row.role, subjectId: row.subjectId, ...emptyCounters() });
      }
      addCounters(map.get(key), row);
    }
    if (persistenceOn()) usageStore.add(rows);
    lastEventAt = now().getTime();
  }

  function featureCredits() {
    try {
      return settings?.get?.()?.featureCredits || null;
    } catch {
      return null;
    }
  }

  function buildEvent({ feature, actor, model, response, error, durationMs, input }) {
    const def = getAiFeature(feature) || getAiFeature("unattributed");
    const featureKey = getAiFeature(feature) ? feature : "unattributed";
    const ok = !error;
    const { inputTokens, outputTokens } = ok ? usageFromResponse(response) : { inputTokens: 0, outputTokens: 0 };
    const creditsMode = resolveAiCreditsMode(env);
    // creditele „în umbră”: doar acțiuni reușite ale furnizorului, doar în modurile observe/shadow
    const shadowCredits = ok && creditsMode !== "off" && def.category === AI_CATEGORIES.VENDOR_ACTION
      ? creditCostFor(featureKey, input || {}, featureCredits())
      : 0;
    return {
      at: now().toISOString(),
      day: bucharestDayKey(now()),
      feature: featureKey,
      category: def.category,
      role: actor?.role || "GUEST",
      userId: actor?.userId || null,
      model: String(model || "").slice(0, 48),
      ok,
      errorStatus: ok ? null : Number(error?.status) || null,
      mayBeBilled: ok ? true : failureMayBeBilled(error),
      inputTokens,
      outputTokens,
      costMicroUsd: estimateCostMicroUsd({ model, inputTokens, outputTokens }),
      durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
      shadowCredits,
    };
  }

  /** Înregistrează un apel. Nu aruncă niciodată. Întoarce evenimentul (sau null dacă monitorul e oprit). */
  function record(args) {
    try {
      const mode = resolveAiUsageMonitorMode(env);
      if (mode === "off") return null;
      const e = buildEvent(args);
      addRows(
        { day: e.day, feature: e.feature, category: e.category, model: e.model, role: e.role },
        {
          requests: 1,
          failures: e.ok ? 0 : 1,
          billableFailures: !e.ok && e.mayBeBilled ? 1 : 0,
          inputTokens: e.inputTokens,
          outputTokens: e.outputTokens,
          costMicroUsd: e.costMicroUsd,
          shadowCredits: e.shadowCredits,
          durationMs: e.durationMs,
        },
        e.userId
      );
      recent.push(e);
      if (recent.length > MAX_RECENT) recent.shift();
      if (mode === "log") logger.info?.("[ai-usage]", JSON.stringify(e));
      return e;
    } catch (err) {
      try {
        logger.warn?.("[ai-usage] înregistrare ignorată:", err?.message || err);
      } catch {
        /* nimic */
      }
      return null;
    }
  }

  /**
   * Eveniment de protecție (nu e apel AI): limită anti-abuz depășită ("limit") sau
   * cerere taxabilă detectată în asistentul gratuit ("guard"). Fără IP și fără conținut.
   */
  function recordEvent({ kind, name, role = "GUEST", userId = null }) {
    try {
      if (resolveAiUsageMonitorMode(env) === "off") return null;
      const category = kind === "guard" ? "guard" : "limit";
      const day = bucharestDayKey(now());
      addRows({ day, feature: `${category}:${String(name).slice(0, 40)}`, category, model: "", role: String(role || "GUEST") }, { ...emptyCounters(), requests: 1 }, userId);
      return { day, category, name };
    } catch {
      return null;
    }
  }

  /* apeluri AI simultane în desfășurare (pentru limitele propuse în §12) */
  function begin(feature) {
    inFlight.current += 1;
    inFlight.peak = Math.max(inFlight.peak, inFlight.current);
    inFlight.byFeature[feature] = (inFlight.byFeature[feature] || 0) + 1;
  }

  function end(feature) {
    inFlight.current = Math.max(0, inFlight.current - 1);
    if (inFlight.byFeature[feature]) inFlight.byFeature[feature] -= 1;
    if (!inFlight.byFeature[feature]) delete inFlight.byFeature[feature];
  }

  /** Rândurile din memorie (de la pornirea procesului), pentru raport când tabelul lipsește. */
  function memoryRows() {
    return { aggregate: [...aggregate.values()], subjects: [...subjects.values()] };
  }

  /** Rezumatul din memorie, pentru Admin. */
  function snapshot({ topSubjects = 20 } = {}) {
    const calls = [...aggregate.values()].filter((r) => r.category !== "limit" && r.category !== "guard");
    const totals = {};
    for (const r of calls) addCounters((totals[r.category] ||= emptyCounters()), r);
    const bySubject = new Map();
    for (const r of subjects.values()) {
      if (r.category === "limit" || r.category === "guard") continue;
      const k = `${r.day}|${r.subjectId}`;
      if (!bySubject.has(k)) bySubject.set(k, { day: r.day, userId: r.subjectId, role: r.role, ...emptyCounters() });
      addCounters(bySubject.get(k), r);
    }
    return {
      startedAt: startedAt.toISOString(),
      monitorMode: resolveAiUsageMonitorMode(env),
      creditsMode: resolveAiCreditsMode(env),
      totalsByCategory: totals,
      topSubjects: [...bySubject.values()].sort((a, b) => b.costMicroUsd - a.costMicroUsd).slice(0, topSubjects),
      unattributed: calls.filter((r) => r.feature === "unattributed").reduce((n, r) => n + r.requests, 0),
      inFlight: { current: inFlight.current, peak: inFlight.peak, byFeature: { ...inFlight.byFeature } },
      lastEventAt: lastEventAt ? new Date(lastEventAt).toISOString() : null,
      persistence: { enabled: persistenceOn(), ...usageStore.status() },
      recent: recent.slice(-50).reverse(),
    };
  }

  return {
    record,
    recordEvent,
    begin,
    end,
    snapshot,
    memoryRows,
    setDb,
    store: usageStore,
    lastEventAt: () => lastEventAt,
    startPersistence: () => usageStore.start(),
    flushOnShutdown: (ms) => usageStore.flushOnShutdown(ms),
  };
}

/* instanța procesului */
export const aiUsageMonitor = createAiUsageMonitor();
