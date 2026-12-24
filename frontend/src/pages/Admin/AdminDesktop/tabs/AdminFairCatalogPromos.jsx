// src/pages/Admin/AdminDesktop/tabs/AdminFairCatalogPromos.jsx
//
// Admin -> Catalog public /cadou -> Reduceri (campanii procentuale).
//  - aprobarea campaniilor se dă din Admin (fără variabilă de mediu), cu confirmări explicite; retragerea
//    oprește imediat aplicarea oricărei campanii (rezervările trimise își păstrează prețul promis);
//  - campaniile se aplică DOAR rezervărilor online din catalog, nu automat vânzărilor directe din POS;
//  - activarea cere simularea financiară; dacă Artfest ar pierde bani, cere confirmarea EXACTĂ a sumei;
//  - campaniile suportate de vânzători cer acordul înregistrat al fiecărui vânzător; fără cumul.

import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../../../../lib/api";
import styles from "./AdminFairCatalog.module.css";
import { CATALOG_API, dateTimeRo, errorText, fromLocalInput, lei, percentToBps, toLocalInput } from "./adminFairCatalog.js";
import { PREVIOUS_PRICE_CHECKLIST, promoPeriodText } from "./adminFairCatalogPromos.js";

const SCOPE_LABEL = { ALL: "Toate produsele eligibile", VENDOR: "Produsele unui vânzător", CATEGORY: "O categorie", ITEMS: "Produse alese", ARTFEST_OWN: "Doar produse Artfest" };
const STATUS_TEXT = { ACTIVE: "activă", PAUSED: "oprită", DRAFT: "ciornă" };
const EMPTY_FORM = { name: "", percent: "10", scope: "ALL", funding: "ARTFEST", categoryId: "", vendorId: "", itemIds: [], startsAt: "", endsAt: "" };

function ApprovalBox({ approval, onChange, busy }) {
  const [prev, setPrev] = useState(false);
  const [fin, setFin] = useState(false);
  const [note, setNote] = useState("");
  if (!approval) return null;
  if (approval.approved) {
    return (
      <div className={styles.notice}>
        <strong>Campanii aprobate</strong> din Admin la {dateTimeRo(approval.approvedAt)}
        {approval.note ? ` - ${approval.note}` : ""}.{" "}
        {approval.killSwitch ? <strong>Oprire de urgență activă pe server (FAIR_CATALOG_PROMOS_ACTIVATION=off): nicio campanie nu se aplică.</strong> : null}
        <div className={styles.row}>
          <button
            type="button"
            className={styles.btnDanger}
            disabled={busy}
            onClick={() => window.confirm("Retragi aprobarea? Nicio campanie nu se mai aplică în catalog (rezervările deja trimise își păstrează prețul).") && onChange({ approved: false })}
          >
            Retrage aprobarea
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className={styles.warning}>
      <strong>Campaniile sunt blocate</strong> până la aprobarea din Admin. Poți pregăti și simula campanii; nu se aplică nicăieri.
      <label className={styles.check}>
        <input type="checkbox" checked={prev} onChange={(e) => setPrev(e.target.checked)} /> Regulile privind afișarea prețului anterior au fost verificate (vezi lista de mai jos).
      </label>
      <label className={styles.check}>
        <input type="checkbox" checked={fin} onChange={(e) => setFin(e.target.checked)} /> Mecanismul financiar (cine suportă reducerea, deconturi) a fost verificat.
      </label>
      <label className={styles.field}>
        Cine aprobă și pe ce bază
        <input value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} placeholder="ex. aprobat de … după verificarea cu consultantul juridic, 15.12" />
      </label>
      <div className={styles.row}>
        <button
          type="button"
          className={styles.btnPrimary}
          disabled={busy || !prev || !fin || note.trim().length < 5}
          onClick={() => onChange({ approved: true, previousPriceRulesReviewed: prev, financialRulesReviewed: fin, note: note.trim() })}
        >
          Aprobă campaniile (nu activează nicio campanie)
        </button>
      </div>
    </div>
  );
}

function PreviousPriceInfo() {
  return (
    <details className={styles.panel}>
      <summary>
        <strong>Înainte de publicarea reducerilor: ce trebuie configurat pentru prețul anterior</strong>
      </summary>
      <p className={styles.muted}>
        Listă de lucru, nu o interpretare juridică: regulile aplicabile se confirmă cu un consultant juridic înainte de aprobare.
      </p>
      <ul>
        {PREVIOUS_PRICE_CHECKLIST.map((x) => (
          <li key={x}>{x}</li>
        ))}
      </ul>
    </details>
  );
}

function ItemPicker({ selected, onChange }) {
  const [q, setQ] = useState("");
  const [items, setItems] = useState(null);
  const [err, setErr] = useState(null);
  useEffect(() => {
    let off = false;
    const t = setTimeout(async () => {
      try {
        const d = await api(`${CATALOG_API}/items?filter=visible&q=${encodeURIComponent(q)}`);
        if (!off) setItems(d.items || []);
      } catch (x) {
        if (!off) setErr(errorText(x));
      }
    }, 250);
    return () => {
      off = true;
      clearTimeout(t);
    };
  }, [q]);
  const set = new Set(selected);
  const toggle = (id) => onChange(set.has(id) ? selected.filter((x) => x !== id) : [...selected, id]);
  return (
    <div className={styles.field}>
      Produse alese ({selected.length})
      <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Caută după nume, creator sau cod" />
      {err ? <span className={styles.error}>{err}</span> : null}
      <div className={styles.pickList}>
        {(items || []).slice(0, 60).map((i) => (
          <label key={i.id} className={styles.check}>
            <input type="checkbox" checked={set.has(i.id)} onChange={() => toggle(i.id)} /> {i.title}
            <span className={styles.muted}> · {i.owner === "ARTFEST" ? "Artfest" : i.vendorName || i.creator || "—"} · {lei(i.priceCents)}</span>
          </label>
        ))}
        {items && !items.length ? <span className={styles.muted}>Niciun produs vizibil găsit.</span> : null}
      </div>
    </div>
  );
}

function ConsentForm({ promo, vendors, onSave, busy }) {
  const [vendorId, setVendorId] = useState(promo.vendorId || "");
  const [note, setNote] = useState("");
  return (
    <div className={styles.row}>
      {promo.scope === "VENDOR" ? null : (
        <select value={vendorId} onChange={(e) => setVendorId(e.target.value)} aria-label="Vânzător">
          <option value="">Vânzător…</option>
          {vendors.map((v) => (
            <option key={v.key} value={v.key}>
              {v.name}
            </option>
          ))}
        </select>
      )}
      <input value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} placeholder="Dovada acordului (ex. email 15.12, ora 10:20)" aria-label="Dovada acordului" />
      <button type="button" className={styles.btn} disabled={busy || !vendorId || note.trim().length < 5} onClick={() => onSave({ vendorId, note: note.trim() }).then(() => setNote(""))}>
        Înregistrează acordul
      </button>
    </div>
  );
}

export default function AdminFairCatalogPromos({ categories }) {
  const [data, setData] = useState(null);
  const [vendors, setVendors] = useState([]);
  const [err, setErr] = useState(null);
  const [loss, setLoss] = useState(null);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState(null);
  const [previewed, setPreviewed] = useState(() => new Set());
  const [form, setForm] = useState(EMPTY_FORM);

  const load = useCallback(async () => {
    try {
      setData(await api(`${CATALOG_API}/promos`));
      const items = await api(`${CATALOG_API}/items?filter=all`);
      setVendors((items.vendors || []).filter((v) => v.key && v.key !== "ARTFEST"));
    } catch (x) {
      setErr(errorText(x));
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  const run = async (fn) => {
    setErr(null);
    setBusy(true);
    try {
      const r = await fn();
      if (r?.promos) setData(r);
      return r;
    } catch (x) {
      if (x?.data?.error === "artfest_loss") setLoss(x.data);
      setErr(errorText(x));
      return null;
    } finally {
      setBusy(false);
    }
  };

  const formProblem = useMemo(() => {
    if (form.name.trim().length < 2) return "Scrie denumirea.";
    if (percentToBps(form.percent) === null) return "Procent între 1% și 90%.";
    if (form.scope === "VENDOR" && !form.vendorId) return "Alege vânzătorul.";
    if (form.scope === "CATEGORY" && !form.categoryId) return "Alege categoria.";
    if (form.scope === "ITEMS" && !form.itemIds.length) return "Alege cel puțin un produs.";
    if (form.startsAt && form.endsAt && fromLocalInput(form.endsAt) <= fromLocalInput(form.startsAt)) return "Sfârșitul trebuie să fie după început.";
    return null;
  }, [form]);

  const create = () =>
    run(() =>
      api(`${CATALOG_API}/promos`, {
        method: "POST",
        body: {
          name: form.name,
          percentBps: percentToBps(form.percent),
          scope: form.scope,
          funding: form.funding,
          categoryId: form.scope === "CATEGORY" ? form.categoryId : null,
          vendorId: form.scope === "VENDOR" ? form.vendorId : null,
          itemIds: form.scope === "ITEMS" ? form.itemIds : [],
          startsAt: form.startsAt ? fromLocalInput(form.startsAt) : null,
          endsAt: form.endsAt ? fromLocalInput(form.endsAt) : null,
        },
      })
    ).then((r) => r && setForm(EMPTY_FORM));

  const showPreview = (id) =>
    run(async () => {
      const p = await api(`${CATALOG_API}/promos/${id}/preview`);
      setPreview(p);
      setPreviewed((s) => new Set(s).add(id));
      return null;
    });

  const activate = (p, extra = {}) => {
    if (!window.confirm(`Activezi „${p.name}” (−${p.percentBps / 100}%)? Se aplică doar rezervărilor online din catalog, în perioada setată.`)) return;
    setLoss(null);
    run(() => api(`${CATALOG_API}/promos/${p.id}/status`, { method: "POST", body: { status: "ACTIVE", previewAcknowledged: true, ...extra } }));
  };

  const approval = data?.approval;
  const vendorName = (id) => vendors.find((v) => v.key === id)?.name || id;

  return (
    <section className={styles.panel}>
      <div>
        <h3>Reduceri (campanii)</h3>
        <p className={styles.notice}>
          Reducerile se aplică <strong>doar rezervărilor online</strong> din catalogul /cadou, nu automat vânzărilor directe din POS. Prețul și reducerea se
          salvează în rezervare: clientul primește prețul promis chiar dacă între timp campania se încheie. Fără cumul cu alte reduceri; ambalajele și
          accesoriile sunt excluse.
        </p>
      </div>
      <ApprovalBox approval={approval} busy={busy} onChange={(body) => run(() => api(`${CATALOG_API}/promos/approval`, { method: "POST", body }))} />
      <PreviousPriceInfo />
      {err ? <p className={styles.error}>{err}</p> : null}
      {loss ? (
        <div className={styles.error}>
          Artfest ar pierde bani la {loss.artfestLossCount} produse (în total {lei(loss.artfestLossCents)} pentru câte o bucată din fiecare):
          <ul>
            {(loss.rows || []).map((r) => (
              <li key={r.id}>
                {r.title}: rămâne Artfest {lei(r.artfestCents)}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <h4>Campanie nouă (ciornă)</h4>
      <div className={styles.grid2}>
        <label className={styles.field}>
          Denumire
          <input value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} />
        </label>
        <label className={styles.field}>
          Procent (%)
          <input value={form.percent} onChange={(e) => setForm((f) => ({ ...f, percent: e.target.value }))} inputMode="decimal" />
        </label>
        <label className={styles.field}>
          Produse vizate
          <select value={form.scope} onChange={(e) => setForm((f) => ({ ...f, scope: e.target.value, funding: e.target.value === "ARTFEST_OWN" ? "ARTFEST" : f.funding }))}>
            {Object.entries(SCOPE_LABEL).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <label className={styles.field}>
          Cine suportă reducerea
          <select value={form.funding} onChange={(e) => setForm((f) => ({ ...f, funding: e.target.value }))} disabled={form.scope === "ARTFEST_OWN"}>
            <option value="ARTFEST">Artfest (vânzătorul primește suma întreagă)</option>
            <option value="VENDOR">Vânzătorul (doar cu acordul înregistrat)</option>
          </select>
        </label>
        {form.scope === "CATEGORY" ? (
          <label className={styles.field}>
            Categoria
            <select value={form.categoryId} onChange={(e) => setForm((f) => ({ ...f, categoryId: e.target.value }))}>
              <option value="">Alege…</option>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {form.scope === "VENDOR" ? (
          <label className={styles.field}>
            Vânzătorul
            <select value={form.vendorId} onChange={(e) => setForm((f) => ({ ...f, vendorId: e.target.value }))}>
              <option value="">Alege…</option>
              {vendors.map((v) => (
                <option key={v.key} value={v.key}>
                  {v.name}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <label className={styles.field}>
          Începe (opțional)
          <input type="datetime-local" value={form.startsAt} onChange={(e) => setForm((f) => ({ ...f, startsAt: e.target.value }))} />
        </label>
        <label className={styles.field}>
          Se încheie (opțional)
          <input type="datetime-local" value={form.endsAt} onChange={(e) => setForm((f) => ({ ...f, endsAt: e.target.value }))} />
        </label>
      </div>
      {form.scope === "ITEMS" ? <ItemPicker selected={form.itemIds} onChange={(itemIds) => setForm((f) => ({ ...f, itemIds }))} /> : null}
      <div className={styles.row}>
        <button type="button" className={styles.btnPrimary} disabled={busy || Boolean(formProblem)} onClick={create}>
          Creează ciornă
        </button>
        {formProblem ? <span className={styles.muted}>{formProblem}</span> : null}
      </div>

      {data?.promos?.length ? (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Campanie</th>
                <th>Procent</th>
                <th>Vizate</th>
                <th>Perioadă</th>
                <th>Suportată de</th>
                <th>Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {data.promos.map((p) => (
                <tr key={p.id}>
                  <td>{p.name}</td>
                  <td>{p.percentBps / 100}%</td>
                  <td>
                    {SCOPE_LABEL[p.scope]}
                    {p.scope === "VENDOR" ? <div className={styles.muted}>{vendorName(p.vendorId)}</div> : null}
                    {p.scope === "ITEMS" ? <div className={styles.muted}>{(p.itemIds || []).length} produse</div> : null}
                    {p.scope === "CATEGORY" ? <div className={styles.muted}>{categories.find((c) => c.id === p.categoryId)?.name || "—"}</div> : null}
                  </td>
                  <td>{promoPeriodText(p, dateTimeRo)}</td>
                  <td>
                    {p.funding === "ARTFEST" ? "Artfest" : "Vânzător"}
                    {p.funding === "VENDOR" ? (
                      <div className={styles.muted}>
                        {(p.vendorConsents || []).length} acorduri: {(p.vendorConsents || []).map((c) => vendorName(c.vendorId)).join(", ") || "niciunul"}
                      </div>
                    ) : null}
                    {p.funding === "VENDOR" && p.status !== "ACTIVE" ? (
                      <ConsentForm promo={p} vendors={vendors} busy={busy} onSave={(body) => run(() => api(`${CATALOG_API}/promos/${p.id}/consents`, { method: "POST", body }))} />
                    ) : null}
                  </td>
                  <td>
                    <span className={p.status === "ACTIVE" ? styles.pillOn : styles.pillOff}>{STATUS_TEXT[p.status] || p.status}</span>
                  </td>
                  <td>
                    <div className={styles.row}>
                      <button type="button" className={styles.btn} onClick={() => showPreview(p.id)} disabled={busy}>
                        Simulare financiară
                      </button>
                      {p.status === "ACTIVE" ? (
                        <button type="button" className={styles.btnDanger} disabled={busy} onClick={() => run(() => api(`${CATALOG_API}/promos/${p.id}/status`, { method: "POST", body: { status: "PAUSED" } }))}>
                          Oprește
                        </button>
                      ) : (
                        <button
                          type="button"
                          className={styles.btn}
                          disabled={busy || !data.activationApproved || !previewed.has(p.id)}
                          title={!data.activationApproved ? "Blocat până la aprobarea din Admin" : !previewed.has(p.id) ? "Deschide întâi simularea financiară" : ""}
                          onClick={() => activate(p)}
                        >
                          Activează
                        </button>
                      )}
                      {loss && preview?.promo?.id === p.id && p.status !== "ACTIVE" ? (
                        <button
                          type="button"
                          className={styles.btnDanger}
                          disabled={busy}
                          onClick={() => activate(p, { artfestLossAcknowledgedCents: loss.artfestLossCents })}
                        >
                          Activează acceptând pierderea de {lei(loss.artfestLossCents)}
                        </button>
                      ) : null}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {preview ? (
        <div className={styles.panel}>
          <div className={styles.head}>
            <h3>
              Simulare: {preview.promo.name} (pe {preview.unit})
            </h3>
            <button type="button" className={styles.btn} onClick={() => setPreview(null)}>
              Închide
            </button>
          </div>
          {preview.warnings.map((w) => (
            <p key={w} className={styles.warning}>
              {w}
            </p>
          ))}
          <ul className={styles.stats}>
            <li>
              <strong>{lei(preview.totals.normalCents)}</strong> preț normal
            </li>
            <li>
              <strong>{lei(preview.totals.discountedCents)}</strong> preț redus
            </li>
            <li>
              <strong>{lei(preview.totals.vendorCents)}</strong> vânzători (față de {lei(preview.totals.vendorNormalCents)})
            </li>
            <li>
              <strong>{lei(preview.totals.artfestCents)}</strong> rămâne Artfest (față de {lei(preview.totals.artfestNormalCents)})
            </li>
            <li>
              <strong>{lei(preview.totals.artfestCostCents)}</strong> cost reducere Artfest
            </li>
            <li>
              <strong>{preview.totals.artfestLossCount || 0}</strong> produse cu pierdere Artfest ({lei(preview.totals.artfestLossCents || 0)})
            </li>
          </ul>
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Produs</th>
                  <th>Normal</th>
                  <th>Redus</th>
                  <th>Vânzător</th>
                  <th>Artfest</th>
                  <th>Observații</th>
                </tr>
              </thead>
              <tbody>
                {[...preview.rows]
                  .sort((a, b) => Number(b.artfestNegative) - Number(a.artfestNegative))
                  .map((r) => (
                    <tr key={r.id}>
                      <td>
                        {r.title}
                        <div className={styles.muted}>{r.creator || (r.owner === "ARTFEST" ? "Artfest" : "")}</div>
                      </td>
                      <td>{lei(r.normalPriceCents)}</td>
                      <td>{lei(r.discountedPriceCents)}</td>
                      <td>
                        {lei(r.vendorCents)}
                        <div className={styles.muted}>din {lei(r.vendorNormalCents)}</div>
                      </td>
                      <td>
                        {r.artfestNegative ? <span className={styles.pillWarn}>pierdere: {lei(r.artfestCents)}</span> : lei(r.artfestCents)}
                        {r.revenueIsNotProfit ? <div className={styles.muted}>încasare, nu profit</div> : null}
                      </td>
                      <td>{r.skipped || ""}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}
      <p className={styles.muted}>Ora afișată: ora României. Ultima actualizare a listei: {toLocalInput(new Date()).replace("T", " ")}.</p>
    </section>
  );
}
