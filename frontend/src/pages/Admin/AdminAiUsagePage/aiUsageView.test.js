// node --test src/pages/Admin/AdminAiUsagePage/aiUsageView.test.js
// Admin „Consum AI”: formatare, filtre, starea protecțiilor, modificările de configurare.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  ESTIMATE_NOTE,
  barPercent,
  buildReportQuery,
  formatTokens,
  formatUsd,
  guardLabel,
  limitLabel,
  parseNumberInput,
  recentFailures,
  settingsPatch,
  statusItems,
} from "./aiUsageView.js";

test("costurile sunt marcate ca estimate, cu zecimale potrivite", () => {
  assert.match(ESTIMATE_NOTE, /estimate/);
  assert.match(ESTIMATE_NOTE, /Nu sunt facturi confirmate de OpenAI/);
  assert.match(formatUsd(1.5), /^≈ 1,50 \$$/);
  assert.match(formatUsd(0.0042), /^≈ 0,0042 \$$/);
  assert.match(formatUsd(0), /^≈ 0,00 \$$/);
  assert.equal(formatTokens(950), "950");
  assert.equal(formatTokens(12_300), "12,3 mii");
  assert.equal(formatTokens(4_500_000), "4,5 mil.");
});

test("filtrele produc parametrii raportului (zi București pentru „azi” / „luna curentă”)", () => {
  const now = new Date("2026-12-31T23:30:00Z"); // deja 1 ianuarie în București
  assert.equal(buildReportQuery({ period: "today" }, now), "from=2027-01-01&to=2027-01-01");
  assert.equal(buildReportQuery({ period: "month" }, now), "from=2027-01-01&to=2027-01-01");
  assert.equal(buildReportQuery({ period: "7", category: "assistant_info", role: "VENDOR" }, now), "days=7&category=assistant_info&role=VENDOR");
  assert.equal(buildReportQuery({ period: "custom", from: "2026-12-01", to: "2026-12-10" }, now), "from=2026-12-01&to=2026-12-10");
  assert.equal(buildReportQuery({ period: "custom", from: "2026-12-01" }, now), "days=30"); // interval incomplet
  assert.equal(buildReportQuery({ period: "abc" }, now), "days=30");
});

test("barele: proporționale, minim vizibil, zero fără date", () => {
  assert.equal(barPercent(5, 10), 50);
  assert.equal(barPercent(0.001, 10), 2);
  assert.equal(barPercent(0, 10), 0);
  assert.equal(barPercent(3, 0), 0);
});

test("starea protecțiilor: text clar pentru fiecare rând (nu doar culoare)", () => {
  const base = {
    persistence: { enabled: true, available: false, lastError: "table_missing", droppedEvents: 0 },
    limits: { mode: "observe" },
    creditsDebiting: false,
    creditConfirmation: false,
    settings: { available: false, revision: 0 },
    features: [{ feature: "buyer_image_search", label: "Căutare după fotografie", toggleable: true, enabled: false }],
    inFlight: { current: 1, peak: 3 },
    unattributed: 0,
    costAlerts: { active: [{ type: "daily", actualUsd: 12, thresholdUsd: 10 }] },
  };
  const items = Object.fromEntries(statusItems(base).map((i) => [i.label, i]));
  assert.match(items["Salvarea statisticilor"].value, /migrației/);
  assert.equal(items["Salvarea statisticilor"].tone, "warning");
  assert.match(items["Limite anti-abuz"].value, /nu blochează/);
  assert.match(items["Debitarea creditelor"].value, /Neactivată/);
  assert.match(items["Confirmarea costului în asistent"].value, /Oprită/);
  assert.equal(items["Funcționalități AI oprite"].value, "Căutare după fotografie");
  assert.match(items["Alerte de cost"].value, /azi: ≈ 12,00 \$ peste ≈ 10,00 \$/);
  assert.match(items["Apeluri AI în desfășurare"].value, /1 acum, maximum 3/);

  const ok = statusItems({ ...base, persistence: { enabled: true, available: true, lastFlushAt: "2026-12-10T10:00:00Z" }, features: [], costAlerts: { active: [] } });
  assert.equal(ok.find((i) => i.label === "Salvarea statisticilor").tone, "good");
  assert.equal(ok.find((i) => i.label === "Funcționalități AI oprite").value, "Niciuna");
  assert.deepEqual(statusItems(null), []);
});

test("etichete pentru limite și cereri taxabile; eșecurile recente", () => {
  assert.equal(limitLabel({ name: "ai_assistant_day" }), "Asistent: limită zilnică");
  assert.equal(guardLabel({ name: "vendor_platform", mode: "generation" }), "Cerere de generare în asistentul gratuit al furnizorului");
  assert.equal(guardLabel({ name: "nou", mode: "x" }), "nou:x");
  assert.deepEqual(recentFailures({ recent: [{ ok: true }, { ok: false, feature: "a" }] }), [{ ok: false, feature: "a" }]);
});

test("configurare: se trimit doar valorile schimbate; câmpurile goale nu devin 0", () => {
  const current = {
    planMonthlyCredits: { basic: 20, pro: 100, business: 300 },
    featureEnabled: { buyer_image_search: true, product_analyze: true },
    limits: { mode: "observe", assistant: { burst: 40, daily: 300 } },
  };
  const form = {
    planMonthlyCredits: { basic: 20, pro: 120, business: 300 },
    featureEnabled: { buyer_image_search: false, product_analyze: true },
    limits: { mode: "observe", assistant: { burst: 40, daily: 300 } },
  };
  assert.deepEqual(settingsPatch(form, current), { planMonthlyCredits: { pro: 120 }, featureEnabled: { buyer_image_search: false } });
  assert.deepEqual(settingsPatch(current, current), {});
  assert.equal(parseNumberInput(""), null);
  assert.equal(parseNumberInput("12"), 12);
  assert.equal(parseNumberInput("1,5"), null); // întreg cerut
  assert.equal(parseNumberInput("1,5", { integer: false }), 1.5);
  assert.equal(parseNumberInput("-3"), null);
});

test("credite: rezumatul deficitului și etichetele istoricului", async () => {
  const { creditsSummary, creditKindLabel } = await import("./aiUsageView.js");
  assert.match(creditsSummary({ available: false, reason: "table_missing" }).text, /migrația portofelului neaplicată/);
  assert.equal(creditsSummary({ available: true, deficits: { totals: { vendors: 0, credits: 0 } } }).text, "Niciun furnizor nu are deficit de credite.");
  const s = creditsSummary({ available: true, deficits: { totals: { vendors: 2, credits: 7 } } });
  assert.equal(s.text, "2 furnizori au în total 7 credite în deficit.");
  assert.equal(s.tone, "warning");
  assert.equal(creditsSummary({ available: true, deficits: { totals: { vendors: 1, credits: 3 } } }).text, "1 furnizor are în total 3 credite în deficit.");
  assert.equal(creditKindLabel("compensation"), "Compensare din pachet cumpărat");
  assert.equal(creditKindLabel("nou"), "nou");
});

test("pachete: prețul în lei se trimite în bani; validare; tipurile noi din istoric", async () => {
  const { packToForm, formToPack, packFormErrors, creditKindLabel } = await import("./aiUsageView.js");
  const form = packToForm({ name: "Pachet 50", credits: 50, priceCents: 4990, sortOrder: 2, isActive: false });
  assert.deepEqual(form, { name: "Pachet 50", credits: "50", price: "49,90", sortOrder: "2", isActive: false });
  assert.deepEqual(formToPack({ ...form, price: "49,90" }), { name: "Pachet 50", credits: 50, priceCents: 4990, sortOrder: 2, isActive: false });
  assert.deepEqual(packFormErrors({ name: "x", credits: "0", price: "", sortOrder: "0" }), ["name", "credits", "price"]);
  assert.deepEqual(packFormErrors(form), []);
  assert.equal(creditKindLabel("bonus"), "Credite bonus (Admin)");
  assert.equal(creditKindLabel("deficit_waived"), "Peste plafonul de deficit (iertat)");
});
