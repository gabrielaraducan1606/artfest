// src/pages/Admin/AdminAiUsagePage/AdminAiUsagePage.jsx
//
// Admin „Consum AI”: costuri estimate, apeluri, tokeni, consum pe funcționalitate / model /
// furnizor / cumpărător, asistentul gratuit, operațiunile interne, eșecuri, limite anti-abuz,
// starea protecțiilor; deficitul de credite și compensările; configurarea AI din Admin (fără deploy).
// Datele: GET /api/admin/ai-usage, /report, /settings (backend/src/routes/adminAiUsageRoutes.js).
// Costurile sunt ESTIMATE, nu facturi OpenAI (afișat pe pagină).

import { useCallback, useEffect, useMemo, useState } from "react";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { api } from "../../../lib/api";
import styles from "./AdminAiUsagePage.module.css";
import { BonusSection, CreditsFinanceSection, CreditsOverviewSection, PacksSection, PurchasesSection } from "./AdminAiCreditsTools.jsx";
import {
  CATEGORY_LABELS,
  ESTIMATE_NOTE,
  WALLET_LIMIT_FIELDS,
  creditKindLabel,
  creditsSummary,
  LIMIT_MODE_LABELS,
  PERIOD_PRESETS,
  PLAN_LABELS,
  ROLE_LABELS,
  barPercent,
  buildReportQuery,
  formatDateTime,
  formatDay,
  formatInt,
  formatTokens,
  formatUsd,
  guardLabel,
  limitLabel,
  parseNumberInput,
  recentFailures,
  settingsPatch,
  settingsToForm,
  statusItems,
} from "./aiUsageView.js";

function Kpi({ title, data }) {
  return (
    <div className={styles.kpi}>
      <span className={styles.kpiTitle}>{title}</span>
      <strong className={styles.kpiValue}>{formatUsd(data?.costUsd)}</strong>
      <span className={styles.kpiSub}>
        {formatInt(data?.requests)} apeluri · {formatTokens(data?.tokens)} tokeni
      </span>
    </div>
  );
}

function Stat({ label, value, hint }) {
  return (
    <div className={styles.stat}>
      <span className={styles.statLabel}>{label}</span>
      <strong className={styles.statValue}>{value}</strong>
      {hint ? <span className={styles.statHint}>{hint}</span> : null}
    </div>
  );
}

/** Listă cu bare orizontale (o singură serie: magnitudinea costului), cu valoarea scrisă lângă. */
function BarList({ rows, labelOf, empty = "Fără date în perioada aleasă." }) {
  const max = Math.max(0, ...rows.map((r) => r.costUsd));
  if (!rows.length) return <p className={styles.muted}>{empty}</p>;
  return (
    <ul className={styles.barList}>
      {rows.map((r) => (
        <li key={labelOf(r)} className={styles.barRow} title={`${labelOf(r)}: ${formatUsd(r.costUsd)}, ${formatInt(r.requests)} apeluri`}>
          <div className={styles.barHead}>
            <span className={styles.barLabel}>{labelOf(r)}</span>
            <span className={styles.barValue}>
              {formatUsd(r.costUsd)} · {formatInt(r.requests)} apeluri
            </span>
          </div>
          <div className={styles.barTrack} aria-hidden="true">
            <div className={styles.barFill} style={{ width: `${barPercent(r.costUsd, max)}%` }} />
          </div>
        </li>
      ))}
    </ul>
  );
}

function UsageTable({ rows, first, firstLabel, showCredits = false }) {
  if (!rows.length) return <p className={styles.muted}>Fără date în perioada aleasă.</p>;
  return (
    <div className={styles.tableWrap}>
      <table className={styles.table}>
        <thead>
          <tr>
            <th>{firstLabel}</th>
            <th>Cost estimat</th>
            <th>Apeluri</th>
            <th>Eșuate</th>
            <th>Tokeni (intrare / ieșire)</th>
            <th>Durată medie</th>
            {showCredits ? <th>Credite calculate</th> : null}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={`${first(r)}-${i}`}>
              <td>{first(r)}</td>
              <td>{formatUsd(r.costUsd)}</td>
              <td>{formatInt(r.requests)}</td>
              <td>{formatInt(r.failures)}</td>
              <td>
                {formatTokens(r.inputTokens)} / {formatTokens(r.outputTokens)}
              </td>
              <td>{r.avgDurationMs ? `${(r.avgDurationMs / 1000).toLocaleString("ro-RO", { maximumFractionDigits: 1 })} s` : "-"}</td>
              {showCredits ? <td>{formatInt(r.shadowCredits)}</td> : null}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function DailyChart({ series }) {
  const data = series.map((d) => ({ ...d, label: formatDay(d.day) }));
  const [showTable, setShowTable] = useState(false);
  return (
    <div>
      <div className={styles.chart} role="img" aria-label="Costul estimat pe zile">
        <ResponsiveContainer width="100%" height={220}>
          <BarChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: 0 }} barCategoryGap={2}>
            <CartesianGrid vertical={false} stroke="var(--color-border)" />
            <XAxis dataKey="label" tickLine={false} axisLine={false} interval="preserveStartEnd" minTickGap={16} tick={{ fontSize: 11, fill: "var(--color-muted)" }} />
            <YAxis width={56} tickLine={false} axisLine={false} tick={{ fontSize: 11, fill: "var(--color-muted)" }} tickFormatter={(v) => `${v} $`} />
            <Tooltip
              cursor={{ fill: "var(--color-border)", opacity: 0.4 }}
              content={({ active, payload }) => {
                if (!active || !payload?.length) return null;
                const d = payload[0].payload;
                return (
                  <div className={styles.tooltip}>
                    <strong>{d.day}</strong>
                    <span>Cost estimat: {formatUsd(d.costUsd)}</span>
                    <span>Apeluri: {formatInt(d.requests)}</span>
                    <span>Eșuate: {formatInt(d.failures)}</span>
                  </div>
                );
              }}
            />
            <Bar dataKey="costUsd" fill="var(--ai-usage-bar)" radius={[4, 4, 0, 0]} maxBarSize={28} />
          </BarChart>
        </ResponsiveContainer>
      </div>
      <button type="button" className={styles.linkBtn} onClick={() => setShowTable((v) => !v)}>
        {showTable ? "Ascunde tabelul" : "Vezi valorile pe zile"}
      </button>
      {showTable ? (
        <UsageTable rows={[...series].reverse()} first={(r) => r.day} firstLabel="Ziua" />
      ) : null}
    </div>
  );
}

/* ====================== Consum ====================== */

function UsageTab({ status, reloadStatus }) {
  const [filters, setFilters] = useState({ period: "30", from: "", to: "", category: "", role: "", feature: "" });
  const [report, setReport] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const query = useMemo(() => buildReportQuery(filters), [filters]);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      setReport(await api(`/api/admin/ai-usage/report?${query}`));
    } catch (e) {
      setError(e?.message || "Raportul nu a putut fi încărcat.");
    } finally {
      setLoading(false);
    }
  }, [query]);

  useEffect(() => {
    load();
  }, [load]);

  const set = (key) => (e) => setFilters((f) => ({ ...f, [key]: e.target.value }));
  const features = status?.features || [];
  const t = report?.totals;
  const byCat = (cat) => report?.byCategory?.find((c) => c.category === cat);

  return (
    <div className={styles.stack}>
      <div className={styles.filters} role="group" aria-label="Filtre">
        <div className={styles.presets}>
          {PERIOD_PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              className={`${styles.preset} ${filters.period === p.id ? styles.presetActive : ""}`}
              aria-pressed={filters.period === p.id}
              onClick={() => setFilters((f) => ({ ...f, period: p.id }))}
            >
              {p.label}
            </button>
          ))}
        </div>
        {filters.period === "custom" ? (
          <div className={styles.dates}>
            <label>
              De la
              <input type="date" value={filters.from} onChange={set("from")} />
            </label>
            <label>
              Până la
              <input type="date" value={filters.to} onChange={set("to")} />
            </label>
          </div>
        ) : null}
        <div className={styles.selects}>
          <label>
            Categorie
            <select value={filters.category} onChange={set("category")}>
              <option value="">Toate</option>
              {Object.entries(CATEGORY_LABELS).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          <label>
            Rol
            <select value={filters.role} onChange={set("role")}>
              <option value="">Toate</option>
              {Object.entries(ROLE_LABELS).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          <label>
            Funcționalitate
            <select value={filters.feature} onChange={set("feature")}>
              <option value="">Toate</option>
              {features
                .filter((f) => f.feature !== "unattributed")
                .map((f) => (
                  <option key={f.feature} value={f.feature}>
                    {f.label}
                  </option>
                ))}
            </select>
          </label>
          <button type="button" className={styles.secondaryBtn} onClick={() => { load(); reloadStatus(); }} disabled={loading}>
            {loading ? "Se încarcă…" : "Reîncarcă"}
          </button>
        </div>
      </div>

      {error ? <p className={styles.error}>{error}</p> : null}

      {report ? (
        <>
          {report.source === "memory" ? (
            <p className={styles.warning}>
              Statisticile vin doar din memoria serverului (de la {formatDateTime(report.memorySince)}) și se pierd la restart sau
              deploy. Devin persistente după aplicarea migrației pentru statisticile AI.
            </p>
          ) : null}

          <section className={styles.kpis} aria-label="Cost estimat">
            <Kpi title="Azi" data={report.kpis?.today} />
            <Kpi title="Ultimele 7 zile" data={report.kpis?.last7} />
            <Kpi title="Luna curentă" data={report.kpis?.month} />
          </section>

          <section className={styles.card}>
            <h2 className={styles.h2}>
              Perioada {report.range?.from} – {report.range?.to}
            </h2>
            <div className={styles.stats}>
              <Stat label="Cost total estimat" value={formatUsd(t?.costUsd)} />
              <Stat label="Apeluri AI" value={formatInt(t?.requests)} />
              <Stat label="Tokeni" value={formatTokens(t?.tokens)} hint={`${formatTokens(t?.inputTokens)} intrare / ${formatTokens(t?.outputTokens)} ieșire`} />
              <Stat
                label="Solicitări eșuate"
                value={formatInt(t?.failures)}
                hint={t?.billableFailures ? `${formatInt(t.billableFailures)} posibil facturate (timeout / 5xx)` : null}
              />
              <Stat label="Asistent gratuit" value={formatUsd(byCat("assistant_info")?.costUsd)} hint={`${formatInt(byCat("assistant_info")?.requests)} apeluri`} />
              <Stat label="Moderare și operațiuni interne" value={formatUsd(byCat("platform_internal")?.costUsd)} hint={`${formatInt(byCat("platform_internal")?.requests)} apeluri`} />
              <Stat label="Depășiri ale limitelor anti-abuz" value={formatInt(t?.limitHits)} />
              <Stat label="Cereri taxabile în asistentul gratuit" value={formatInt(t?.guardHits)} hint="doar numărate, nu blocate" />
              <Stat label="Credite calculate (neconsumate)" value={formatInt(t?.shadowCredits)} hint="doar dacă AI_CREDITS_MODE e pornit" />
            </div>
          </section>

          <section className={styles.card}>
            <h2 className={styles.h2}>Cost estimat pe zile</h2>
            <DailyChart series={report.series || []} />
          </section>

          <div className={styles.twoCols}>
            <section className={styles.card}>
              <h2 className={styles.h2}>Pe categorie</h2>
              <BarList rows={report.byCategory || []} labelOf={(r) => CATEGORY_LABELS[r.category] || r.category} />
            </section>
            <section className={styles.card}>
              <h2 className={styles.h2}>Pe model AI</h2>
              <BarList rows={report.byModel || []} labelOf={(r) => r.model} />
            </section>
          </div>

          <section className={styles.card}>
            <h2 className={styles.h2}>Pe funcționalitate</h2>
            <UsageTable
              rows={report.byFeature || []}
              first={(r) => `${r.label} (${CATEGORY_LABELS[r.category] || r.category})`}
              firstLabel="Funcționalitate"
              showCredits
            />
          </section>

          <section className={styles.card}>
            <h2 className={styles.h2}>Consumul furnizorilor</h2>
            <p className={styles.muted}>Primii 50 după cost. Include asistentul gratuit și acțiunile taxabile ale fiecărui furnizor.</p>
            <UsageTable rows={report.vendors || []} first={(r) => r.name || r.userId} firstLabel="Furnizor" showCredits />
          </section>

          <section className={styles.card}>
            <h2 className={styles.h2}>Consumul cumpărătorilor</h2>
            <p className={styles.muted}>Doar cumpărătorii autentificați. Vizitatorii apar doar în totaluri.</p>
            <UsageTable rows={report.buyers || []} first={(r) => r.name || r.userId} firstLabel="Cumpărător" />
          </section>

          <div className={styles.twoCols}>
            <section className={styles.card}>
              <h2 className={styles.h2}>Depășiri ale limitelor anti-abuz</h2>
              {report.limitHits?.length ? (
                <ul className={styles.plainList}>
                  {report.limitHits.map((h) => (
                    <li key={`${h.name}-${h.mode}`}>
                      <span>
                        {limitLabel(h)} <em className={styles.muted}>({LIMIT_MODE_LABELS[h.mode] || h.mode})</em>
                      </span>
                      <strong>{formatInt(h.count)}</strong>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className={styles.muted}>Nicio depășire în perioada aleasă.</p>
              )}
            </section>
            <section className={styles.card}>
              <h2 className={styles.h2}>Cereri taxabile trimise asistentului gratuit</h2>
              {report.guardHits?.length ? (
                <ul className={styles.plainList}>
                  {report.guardHits.map((h) => (
                    <li key={`${h.name}-${h.mode}`}>
                      <span>{guardLabel(h)}</span>
                      <strong>{formatInt(h.count)}</strong>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className={styles.muted}>Nicio cerere în perioada aleasă.</p>
              )}
            </section>
          </div>
        </>
      ) : loading ? (
        <p className={styles.muted}>Se încarcă raportul…</p>
      ) : null}

      <div className={styles.twoCols}>
        <section className={styles.card}>
          <h2 className={styles.h2}>Statusul protecțiilor și monitorizării</h2>
          <ul className={styles.statusList}>
            {statusItems(status, report).map((s) => (
              <li key={s.label} className={styles[`tone_${s.tone}`]}>
                <span className={styles.statusLabel}>{s.label}</span>
                <span>{s.value}</span>
              </li>
            ))}
          </ul>
        </section>
        <section className={styles.card}>
          <h2 className={styles.h2}>Ultimele solicitări eșuate</h2>
          <p className={styles.muted}>Din memoria serverului, de la ultima pornire.</p>
          {recentFailures(status).length ? (
            <ul className={styles.plainList}>
              {recentFailures(status).map((e, i) => (
                <li key={`${e.at}-${i}`}>
                  <span>
                    {formatDateTime(e.at)} · {features.find((f) => f.feature === e.feature)?.label || e.feature}
                  </span>
                  <strong>
                    {e.errorStatus ? `HTTP ${e.errorStatus}` : "timeout / conexiune"}
                    {e.mayBeBilled ? " · posibil facturat" : ""}
                  </strong>
                </li>
              ))}
            </ul>
          ) : (
            <p className={styles.muted}>Nicio solicitare eșuată.</p>
          )}
        </section>
      </div>
    </div>
  );
}

/* ====================== Credite (portofel) ====================== */

function CreditsTab() {
  const [data, setData] = useState(null);
  const [financeVendor, setFinanceVendor] = useState("");
  const [kinds, setKinds] = useState("deficit,compensation,purchase,bonus");
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setError("");
    try {
      setData(await api(`/api/admin/ai-usage/credits?kinds=${encodeURIComponent(kinds)}`));
    } catch (e) {
      setError(e?.message || "Datele portofelului nu au putut fi încărcate.");
    }
  }, [kinds]);

  useEffect(() => {
    load();
  }, [load]);

  if (error) return <p className={styles.error}>{error}</p>;
  if (!data) return <p className={styles.muted}>Se încarcă…</p>;
  const summary = creditsSummary(data);
  const vendors = data.deficits?.vendors || [];

  return (
    <div className={styles.stack}>
      <p className={styles.estimate} role="note">
        {data.debitActive
          ? "Debitarea creditelor este activă."
          : "Debitarea creditelor nu este activă încă: deficitele și compensările vor apărea după lansarea portofelului."}{" "}
        Deficitul e intern, în credite: furnizorul vede minimum 0 credite, nu plătește automat și nu are datorii.
        Se compensează doar dintr-un pachet cumpărat voluntar; alocarea lunară nu e diminuată.
      </p>

      <section className={styles.card}>
        <h2 className={styles.h2}>Deficit de credite</h2>
        <ul className={styles.statusList}>
          <li className={styles[`tone_${summary.tone}`]}>
            <span className={styles.statusLabel}>Situație</span>
            <span>{summary.text}</span>
          </li>
          <li className={styles.tone_neutral}>
            <span className={styles.statusLabel}>Protecții</span>
            <span>
              operațiunile noi pornesc doar cu sold suficient (fără deficit) · {formatInt(data.limits?.maxConcurrentOperations)} operațiuni
              simultane · plafon {formatInt(data.limits?.maxDeficitCredits)} credite doar pentru finalizarea operațiunilor pornite anterior
            </span>
          </li>
        </ul>
        {vendors.length ? (
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Furnizor</th>
                  <th>Deficit</th>
                  <th>Credite disponibile</th>
                  <th>Abonament</th>
                  <th>Actualizat</th>
                </tr>
              </thead>
              <tbody>
                {vendors.map((v) => (
                  <tr key={v.vendorId}>
                    <td>{v.name || v.vendorId}</td>
                    <td>{formatInt(v.deficit)} credite</td>
                    <td>{formatInt(v.available)}</td>
                    <td>{PLAN_LABELS[v.planCode] || v.planCode || "-"}</td>
                    <td>{formatDateTime(v.updatedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </section>

      <section className={styles.card}>
        <h2 className={styles.h2}>Istoricul deficitelor, compensărilor și bonusurilor</h2>
        <div className={styles.selects}>
          <label>
            Afișează
            <select value={kinds} onChange={(e) => setKinds(e.target.value)}>
              <option value="deficit,compensation,purchase,bonus">Deficite, compensări, pachete și bonusuri</option>
              <option value="compensation">Doar compensări</option>
              <option value="deficit,deficit_waived">Doar deficite</option>
              <option value="bonus">Doar bonusuri</option>
              <option value="deficit,deficit_waived,compensation,purchase,bonus,debit,monthly_grant,monthly_topup,monthly_carry,monthly_expired,admin_adjust">
                Tot istoricul
              </option>
            </select>
          </label>
        </div>
        {data.history?.length ? (
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Data</th>
                  <th>Furnizor</th>
                  <th>Tip</th>
                  <th>Credite</th>
                  <th>Deficit după</th>
                  <th>Motiv / referință</th>
                </tr>
              </thead>
              <tbody>
                {data.history.map((h) => (
                  <tr key={h.id}>
                    <td>{formatDateTime(h.createdAt)}</td>
                    <td>{h.name || h.vendorId}</td>
                    <td>{creditKindLabel(h.kind)}</td>
                    <td>{formatInt(h.credits)}</td>
                    <td>{formatInt(h.deficitAfter)}</td>
                    <td>{h.note || h.reference || h.feature || "-"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className={styles.muted}>Nicio înregistrare.</p>
        )}
      </section>

      <BonusSection onGranted={load} />
      <CreditsFinanceSection vendorId={financeVendor} onVendorChange={setFinanceVendor} />
      <CreditsOverviewSection onOpenVendor={(id) => (setFinanceVendor(id), document.getElementById("evidenta-credite")?.scrollIntoView({ behavior: "smooth" }))} />
      <PacksSection />
      <PurchasesSection />
    </div>
  );
}

/* ====================== Configurare ====================== */

function NumberField({ label, value, onChange, integer = true, suffix }) {
  return (
    <label className={styles.field}>
      <span>{label}</span>
      <span className={styles.inputWrap}>
        <input
          type="text"
          inputMode={integer ? "numeric" : "decimal"}
          value={value ?? ""}
          onChange={(e) => onChange(e.target.value)}
        />
        {suffix ? <span className={styles.suffix}>{suffix}</span> : null}
      </span>
    </label>
  );
}

function SettingsTab({ status, onSaved }) {
  const [data, setData] = useState(null);
  const [form, setForm] = useState(null);
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setError("");
    try {
      const d = await api("/api/admin/ai-usage/settings");
      setData(d);
      setForm(settingsToForm(d.settings));
    } catch (e) {
      setError(e?.message || "Configurarea nu a putut fi încărcată.");
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  if (error && !form) return <p className={styles.error}>{error}</p>;
  if (!form) return <p className={styles.muted}>Se încarcă configurarea…</p>;

  const features = status?.features || [];
  const available = data?.status?.available === true;
  // câmpurile text: păstrăm textul introdus; la salvare îl transformăm în număr
  const setPath = (path, value) =>
    setForm((f) => {
      const next = settingsToForm(f);
      let o = next;
      for (const k of path.slice(0, -1)) o = o[k] ||= {};
      o[path[path.length - 1]] = value;
      return next;
    });

  const numeric = (raw, integer = true) => (typeof raw === "number" ? raw : parseNumberInput(raw, { integer }));

  function normalizedForm() {
    const out = settingsToForm(form);
    const bad = [];
    const fix = (obj, key, label, integer = true) => {
      const n = numeric(obj[key], integer);
      if (n === null) bad.push(label);
      else obj[key] = n;
    };
    for (const p of Object.keys(out.planMonthlyCredits || {})) fix(out.planMonthlyCredits, p, `Credite ${PLAN_LABELS[p] || p}`);
    for (const k of Object.keys(out.featureCredits || {})) fix(out.featureCredits, k, `Preț ${k}`);
    for (const g of ["assistant", "search"]) for (const k of ["burst", "daily"]) fix(out.limits[g], k, `Limită ${g} ${k}`);
    fix(out.costAlerts, "dailyUsd", "Prag zilnic", false);
    fix(out.costAlerts, "monthlyUsd", "Prag lunar", false);
    for (const f of WALLET_LIMIT_FIELDS) if (out.wallet) fix(out.wallet, f.key, f.label);
    return { out, bad };
  }

  async function save() {
    setMessage("");
    setError("");
    const { out, bad } = normalizedForm();
    if (bad.length) {
      setError(`Completează valori numerice valide: ${bad.join(", ")}.`);
      return;
    }
    const patch = settingsPatch(out, data.settings);
    if (!Object.keys(patch).length) {
      setMessage("Nicio modificare de salvat.");
      return;
    }
    setSaving(true);
    try {
      await api("/api/admin/ai-usage/settings", {
        method: "PUT",
        body: { patch, baseRevision: data.status?.revision || 0, note: note.trim() || null },
      });
      setNote("");
      setMessage("Configurarea a fost salvată. Se aplică pe toate serverele în cel mult 30 de secunde.");
      await load();
      onSaved?.();
    } catch (e) {
      const details = e?.data?.errors?.length ? ` (${e.data.errors.join(", ")})` : "";
      setError(`${e?.message || "Salvarea a eșuat."}${details}`);
    } finally {
      setSaving(false);
    }
  }

  const metered = features.filter((f) => f.metered);
  const toggleable = features.filter((f) => f.toggleable);

  return (
    <div className={styles.stack}>
      {!available ? (
        <p className={styles.warning}>
          Se afișează valorile implicite. Salvarea din Admin devine posibilă după aplicarea migrației pentru configurarea AI.
        </p>
      ) : null}

      <section className={styles.card}>
        <h2 className={styles.h2}>Credite AI lunare incluse în abonament</h2>
        <p className={styles.muted}>Se vor aplica la lansarea portofelului de credite. Acum nu au efect asupra furnizorilor.</p>
        <div className={styles.fields}>
          {Object.keys(form.planMonthlyCredits || {}).map((p) => (
            <NumberField key={p} label={PLAN_LABELS[p] || p} value={form.planMonthlyCredits[p]} suffix="credite" onChange={(v) => setPath(["planMonthlyCredits", p], v)} />
          ))}
        </div>
      </section>

      <section className={styles.card}>
        <h2 className={styles.h2}>Costul în credite al fiecărei acțiuni</h2>
        <p className={styles.muted}>
          Doar acțiunile furnizorului consumă credite. Asistentul gratuit, cumpărătorii și operațiunile interne nu consumă niciodată. La gruparea
          fotografiilor valoarea înseamnă credite la fiecare 4 fotografii.
        </p>
        <div className={styles.fields}>
          {metered.map((f) => (
            <NumberField key={f.feature} label={f.label} value={form.featureCredits?.[f.feature]} suffix="credite" onChange={(v) => setPath(["featureCredits", f.feature], v)} />
          ))}
        </div>
      </section>

      <section className={styles.card}>
        <h2 className={styles.h2}>Funcționalități AI</h2>
        <p className={styles.muted}>
          O funcționalitate oprită răspunde imediat „oprită temporar”, fără apel AI. Moderarea și verificările interne nu se pot opri de aici.
        </p>
        <ul className={styles.toggles}>
          {toggleable.map((f) => (
            <li key={f.feature}>
              <label className={styles.toggle}>
                <input
                  type="checkbox"
                  checked={form.featureEnabled?.[f.feature] !== false}
                  onChange={(e) => setPath(["featureEnabled", f.feature], e.target.checked)}
                />
                <span>
                  {f.label} <em className={styles.muted}>({CATEGORY_LABELS[f.category] || f.category})</em>
                </span>
                <strong className={form.featureEnabled?.[f.feature] !== false ? styles.on : styles.off}>
                  {form.featureEnabled?.[f.feature] !== false ? "Pornită" : "Oprită"}
                </strong>
              </label>
            </li>
          ))}
        </ul>
      </section>

      <section className={styles.card}>
        <h2 className={styles.h2}>Limite anti-abuz (pe IP)</h2>
        <p className={styles.muted}>Pentru asistentul gratuit și căutările AI publice. „Doar observare” numără depășirile fără să blocheze pe nimeni.</p>
        <label className={styles.field}>
          <span>Mod</span>
          <select value={form.limits?.mode} onChange={(e) => setPath(["limits", "mode"], e.target.value)}>
            {Object.entries(LIMIT_MODE_LABELS).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <div className={styles.fields}>
          <NumberField label="Asistent: mesaje la 10 minute" value={form.limits?.assistant?.burst} onChange={(v) => setPath(["limits", "assistant", "burst"], v)} />
          <NumberField label="Asistent: mesaje pe zi" value={form.limits?.assistant?.daily} onChange={(v) => setPath(["limits", "assistant", "daily"], v)} />
          <NumberField label="Căutări AI la 10 minute" value={form.limits?.search?.burst} onChange={(v) => setPath(["limits", "search", "burst"], v)} />
          <NumberField label="Căutări AI pe zi" value={form.limits?.search?.daily} onChange={(v) => setPath(["limits", "search", "daily"], v)} />
        </div>
      </section>

      <section className={styles.card}>
        <h2 className={styles.h2}>Praguri de alertă pentru cost</h2>
        <p className={styles.muted}>Costul estimat se verifică la 5 minute, doar când există activitate AI. 0 = prag oprit.</p>
        <div className={styles.fields}>
          <NumberField label="Cost zilnic" integer={false} value={form.costAlerts?.dailyUsd} suffix="USD" onChange={(v) => setPath(["costAlerts", "dailyUsd"], v)} />
          <NumberField label="Cost lunar" integer={false} value={form.costAlerts?.monthlyUsd} suffix="USD" onChange={(v) => setPath(["costAlerts", "monthlyUsd"], v)} />
        </div>
      </section>

      {form.wallet ? (
        <section className={styles.card}>
          <h2 className={styles.h2}>Portofel: protecție împotriva deficitului</h2>
          <p className={styles.muted}>
            O operațiune începută cu credite disponibile se finalizează integral; ce depășește soldul devine deficit intern, compensat doar din
            pachetele cumpărate. Limitele de mai jos împiedică un deficit necontrolat. Se aplică la lansarea portofelului.
          </p>
          <div className={styles.fields}>
            {WALLET_LIMIT_FIELDS.map((f) => (
              <NumberField key={f.key} label={f.label} value={form.wallet[f.key]} suffix={f.suffix} onChange={(v) => setPath(["wallet", f.key], v)} />
            ))}
          </div>
        </section>
      ) : null}

      <section className={styles.card}>
        <label className={styles.field}>
          <span>Notă pentru istoric (opțional)</span>
          <input type="text" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} />
        </label>
        <div className={styles.actions}>
          <button type="button" className={styles.primaryBtn} onClick={save} disabled={saving || !available}>
            {saving ? "Se salvează…" : "Salvează configurarea"}
          </button>
          <button type="button" className={styles.secondaryBtn} onClick={() => setForm(settingsToForm(data.settings))} disabled={saving}>
            Renunță la modificări
          </button>
        </div>
        {message ? <p className={styles.success}>{message}</p> : null}
        {error ? <p className={styles.error}>{error}</p> : null}
        {data?.history?.length ? (
          <>
            <h3 className={styles.h3}>Istoric</h3>
            <ul className={styles.plainList}>
              {data.history.map((h) => (
                <li key={h.revision}>
                  <span>
                    Revizia {h.revision} · {formatDateTime(h.createdAt)}
                    {h.note ? ` · ${h.note}` : ""}
                  </span>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </section>
    </div>
  );
}

/* ====================== Pagina ====================== */

export default function AdminAiUsagePage() {
  const [tab, setTab] = useState("usage");
  const [status, setStatus] = useState(null);
  const [error, setError] = useState("");

  const loadStatus = useCallback(async () => {
    try {
      setStatus(await api("/api/admin/ai-usage"));
      setError("");
    } catch (e) {
      setError(e?.message || "Starea nu a putut fi încărcată.");
    }
  }, []);

  useEffect(() => {
    loadStatus();
  }, [loadStatus]);

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <h1 className={styles.h1}>Consum AI</h1>
        <p className={styles.estimate} role="note">
          {ESTIMATE_NOTE}
        </p>
      </header>

      <div className={styles.tabs} role="tablist">
        <button type="button" role="tab" aria-selected={tab === "usage"} className={`${styles.tab} ${tab === "usage" ? styles.tabActive : ""}`} onClick={() => setTab("usage")}>
          Consum și costuri
        </button>
        <button type="button" role="tab" aria-selected={tab === "credits"} className={`${styles.tab} ${tab === "credits" ? styles.tabActive : ""}`} onClick={() => setTab("credits")}>
          Credite
        </button>
        <button type="button" role="tab" aria-selected={tab === "settings"} className={`${styles.tab} ${tab === "settings" ? styles.tabActive : ""}`} onClick={() => setTab("settings")}>
          Configurare
        </button>
      </div>

      {error ? <p className={styles.error}>{error}</p> : null}

      {tab === "usage" ? (
        <UsageTab status={status} reloadStatus={loadStatus} />
      ) : tab === "credits" ? (
        <CreditsTab />
      ) : (
        <SettingsTab status={status} onSaved={loadStatus} />
      )}
    </div>
  );
}
