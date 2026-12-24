// backend/src/services/ai/aiUsageReport.js
//
// Raportul de consum AI pentru Admin și alertele de cost (docs/credite-ai-analiza.md §11-12).
// Toate costurile sunt ESTIMĂRI din tokenii raportați de OpenAI și prețurile din
// aiUsageMonitor.js (AI_MODEL_PRICES) - nu facturi confirmate de OpenAI.

import { AI_FEATURES } from "../../config/aiFeatures.js";
import { bucharestDayKey } from "../collectionAiQuery.js";
import { addCounters, emptyCounters, NON_CALL_CATEGORIES } from "./aiUsageStore.js";

const DAY_MS = 86_400_000;
export const MAX_REPORT_DAYS = 366;

const isDay = (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);

/** Zilele (București) dintre două chei YYYY-MM-DD, inclusiv. */
export function dayRange(from, to) {
  const out = [];
  let t = Date.parse(`${from}T12:00:00Z`);
  const end = Date.parse(`${to}T12:00:00Z`);
  while (t <= end && out.length <= MAX_REPORT_DAYS) {
    out.push(new Date(t).toISOString().slice(0, 10));
    t += DAY_MS;
  }
  return out;
}

/** Intervalul cerut, validat: implicit ultimele 30 de zile; maximum 366 de zile. */
export function resolveReportRange({ from, to, days } = {}, now = new Date()) {
  const today = bucharestDayKey(now);
  let end = isDay(to) && to <= today ? to : today;
  let start;
  if (isDay(from)) start = from;
  else {
    const n = Math.min(MAX_REPORT_DAYS, Math.max(1, Number.parseInt(String(days || "30"), 10) || 30));
    start = new Date(Date.parse(`${end}T12:00:00Z`) - (n - 1) * DAY_MS).toISOString().slice(0, 10);
  }
  if (start > end) [start, end] = [end, start];
  const spanDays = Math.round((Date.parse(`${end}T12:00:00Z`) - Date.parse(`${start}T12:00:00Z`)) / DAY_MS) + 1;
  if (spanDays > MAX_REPORT_DAYS) {
    start = new Date(Date.parse(`${end}T12:00:00Z`) - (MAX_REPORT_DAYS - 1) * DAY_MS).toISOString().slice(0, 10);
  }
  return { from: start, to: end, today };
}

/** Intervalele pentru indicatorii fixi: azi, ultimele 7 zile, luna curentă. */
export function kpiRanges(now = new Date()) {
  const today = bucharestDayKey(now);
  const last7From = new Date(Date.parse(`${today}T12:00:00Z`) - 6 * DAY_MS).toISOString().slice(0, 10);
  const monthFrom = `${today.slice(0, 8)}01`;
  return { today, last7From, monthFrom, from: last7From < monthFrom ? last7From : monthFrom };
}

const usd = (micro) => Math.round((Number(micro) || 0)) / 1e6;

function finalize(agg) {
  return {
    requests: agg.requests,
    failures: agg.failures,
    billableFailures: agg.billableFailures,
    inputTokens: agg.inputTokens,
    outputTokens: agg.outputTokens,
    tokens: agg.inputTokens + agg.outputTokens,
    costUsd: usd(agg.costMicroUsd),
    shadowCredits: agg.shadowCredits,
    avgDurationMs: agg.requests ? Math.round(agg.durationMs / agg.requests) : 0,
  };
}

function groupBy(rows, keyFn, extra = () => ({})) {
  const map = new Map();
  for (const r of rows) {
    const key = keyFn(r);
    if (!map.has(key)) map.set(key, { key, ...extra(r), ...emptyCounters() });
    addCounters(map.get(key), r);
  }
  return [...map.values()].map(({ key, ...rest }) => ({ key, ...rest, ...finalize(rest) })).sort((a, b) => b.costUsd - a.costUsd || b.requests - a.requests);
}

export const isCallRow = (r) => !NON_CALL_CATEGORIES.includes(r.category);

function matches(r, { category, feature, role }) {
  return (!category || r.category === category) && (!feature || r.feature === feature) && (!role || r.role === role);
}

/**
 * Raportul din rânduri agregate (fără utilizator).
 * @param {{ rows, kpiRows, range, filters, subjects?: { vendors, buyers } }} input
 */
export function buildAiUsageReport({ rows, kpiRows, range, filters = {}, subjects = { vendors: [], buyers: [] }, now = new Date() }) {
  const inRange = rows.filter((r) => r.day >= range.from && r.day <= range.to);
  const calls = inRange.filter((r) => isCallRow(r) && matches(r, filters));
  const totals = finalize(calls.reduce((acc, r) => addCounters(acc, r), emptyCounters()));

  const byDay = new Map(dayRange(range.from, range.to).map((d) => [d, emptyCounters()]));
  for (const r of calls) if (byDay.has(r.day)) addCounters(byDay.get(r.day), r);
  const series = [...byDay.entries()].map(([day, agg]) => ({ day, ...finalize(agg) }));

  const events = (category) =>
    groupBy(inRange.filter((r) => r.category === category), (r) => r.feature).map((g) => {
      const [, name = "", mode = ""] = g.key.split(":");
      return { name, mode, count: g.requests };
    });
  const limitHits = events("limit");
  const guardHits = events("guard");

  const k = kpiRanges(now);
  const kpiCalls = kpiRows.filter(isCallRow);
  const sumFrom = (from) => finalize(kpiCalls.filter((r) => r.day >= from && r.day <= k.today).reduce((a, r) => addCounters(a, r), emptyCounters()));

  return {
    estimatedOnly: true,
    range: { ...range, days: dayRange(range.from, range.to).length },
    filters,
    kpis: { today: sumFrom(k.today), last7: sumFrom(k.last7From), month: sumFrom(k.monthFrom) },
    totals: {
      ...totals,
      limitHits: limitHits.reduce((n, h) => n + h.count, 0),
      guardHits: guardHits.reduce((n, h) => n + h.count, 0),
    },
    series,
    byCategory: groupBy(calls, (r) => r.category).map(({ key, ...g }) => ({ category: key, ...g })),
    byFeature: groupBy(calls, (r) => r.feature, (r) => ({ category: r.category })).map(({ key, ...g }) => ({
      feature: key,
      label: AI_FEATURES[key]?.label || key,
      ...g,
    })),
    byModel: groupBy(calls, (r) => r.model || "(necunoscut)").map(({ key, ...g }) => ({ model: key, ...g })),
    byRole: groupBy(calls, (r) => r.role).map(({ key, ...g }) => ({ role: key, ...g })),
    limitHits,
    guardHits,
    vendors: subjects.vendors.map((s) => ({ userId: s.subjectId, name: s.name || null, ...finalize(s) })),
    buyers: subjects.buyers.map((s) => ({ userId: s.subjectId, name: s.name || null, ...finalize(s) })),
  };
}

/** Consumul pe utilizator din rândurile din memorie (când tabelul lipsește). */
export function subjectsFromMemory(rows, { from, to, role, category, feature, limit = 50 }) {
  const map = new Map();
  for (const r of rows) {
    if (r.day < from || r.day > to || !isCallRow(r)) continue;
    if (role && r.role !== role) continue;
    if (category && r.category !== category) continue;
    if (feature && r.feature !== feature) continue;
    if (!map.has(r.subjectId)) map.set(r.subjectId, { subjectId: r.subjectId, role: r.role, ...emptyCounters() });
    addCounters(map.get(r.subjectId), r);
  }
  return [...map.values()].sort((a, b) => b.costMicroUsd - a.costMicroUsd).slice(0, limit);
}

/* ---------------- alerte de cost ---------------- */

/** Pragurile depășite (0 = prag oprit). */
export function evaluateCostAlerts({ todayUsd, monthUsd, thresholds }) {
  const alerts = [];
  const daily = Number(thresholds?.dailyUsd) || 0;
  const monthly = Number(thresholds?.monthlyUsd) || 0;
  if (daily > 0 && todayUsd >= daily) alerts.push({ type: "daily", thresholdUsd: daily, actualUsd: todayUsd });
  if (monthly > 0 && monthUsd >= monthly) alerts.push({ type: "monthly", thresholdUsd: monthly, actualUsd: monthUsd });
  return alerts;
}

/**
 * Verificarea periodică a costului (implicit la 5 min, DOAR dacă a existat activitate AI de la
 * ultima verificare: fără activitate nu se interoghează baza - Neon poate intra în repaus).
 * O alertă se jurnalizează o singură dată pe zi / lună. Viitor: email / incident Admin.
 */
export function createAiCostAlerts({ monitor, settings, logger = console, now = () => new Date(), intervalMs = 5 * 60_000 }) {
  const state = { lastCheckAt: 0, todayUsd: 0, monthUsd: 0, source: null, active: [], notified: new Set(), error: null };
  let timer = null;

  async function totals() {
    const k = kpiRanges(now());
    const store = monitor.store;
    if (store?.status?.().available) {
      try {
        const [today, month] = await Promise.all([
          store.sumCost({ from: k.today, to: k.today }),
          store.sumCost({ from: k.monthFrom, to: k.today }),
        ]);
        return { todayUsd: usd(today), monthUsd: usd(month), source: "db" };
      } catch (error) {
        state.error = String(error?.message || error).slice(0, 200);
      }
    }
    const rows = monitor.memoryRows().aggregate.filter(isCallRow);
    const sum = (from) => usd(rows.filter((r) => r.day >= from && r.day <= k.today).reduce((n, r) => n + r.costMicroUsd, 0));
    return { todayUsd: sum(k.today), monthUsd: sum(k.monthFrom), source: "memory" };
  }

  async function check({ force = false } = {}) {
    const last = monitor.lastEventAt?.() || 0;
    if (!force && last <= state.lastCheckAt) return state;
    state.lastCheckAt = now().getTime();
    Object.assign(state, await totals());
    const active = evaluateCostAlerts({ ...state, thresholds: settings.get().costAlerts });
    state.active = active;
    const k = kpiRanges(now());
    for (const a of active) {
      const key = `${a.type}:${a.type === "daily" ? k.today : k.monthFrom}`;
      if (state.notified.has(key)) continue;
      state.notified.add(key);
      logger.warn?.(`[ai-cost-alert] costul AI estimat ${a.type === "daily" ? "de azi" : "al lunii"} a depășit pragul:`, {
        actualUsd: a.actualUsd,
        thresholdUsd: a.thresholdUsd,
        source: state.source,
      });
    }
    return state;
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => check().catch(() => {}), intervalMs);
    timer.unref?.();
  }

  function status() {
    return {
      lastCheckAt: state.lastCheckAt ? new Date(state.lastCheckAt).toISOString() : null,
      todayUsd: state.todayUsd,
      monthUsd: state.monthUsd,
      source: state.source,
      active: state.active,
      thresholds: settings.get().costAlerts,
    };
  }

  return { check, start, status, stop: () => timer && clearInterval(timer) };
}
