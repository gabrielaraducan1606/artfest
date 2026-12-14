// src/pages/Admin/AdminDesktop/tabs/AdminFairCatalogPanel.jsx
//
// Admin -> Târg Artfest -> Catalog public (artfest.ro/cadou): activare (oprit implicit), texte,
// link + QR, produse (fotografii, categorii, recomandate, ascunse), categorii, ambalaje, campanii.
// Nu modifică inventarul, prețurile sau vânzările: doar setările catalogului.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, buildApiUrl } from "../../../../lib/api";
import { prepareAndUploadImage } from "../../../../lib/productImages/prepareAndUploadImage.js";
import { PRODUCT_IMAGE_ACCEPT } from "../../../../lib/productImages/productImageRules.js";
import { prepareReceptionPhoto } from "./fairReceptionPhoto.js";
import styles from "./AdminFairCatalog.module.css";
import AdminFairCatalogItemEditor from "./AdminFairCatalogItemEditor.jsx";
import {
  AI_CONFIDENCE_LABEL,
  AVAILABILITY_FILTERS,
  CATALOG_API,
  ITEM_FILTERS,
  aiReasonText,
  availabilityTone,
  chunk,
  dateTimeRo,
  errorText,
  fromLocalInput,
  lei,
  parseLeiToCents,
  percentToBps,
  tallyAi,
  toLocalInput,
  usd,
} from "./adminFairCatalog.js";

const PHOTO_ENDPOINT = "/api/admin/artfest-fair/inventory/photos";
const SUBTABS = [
  { id: "settings", label: "Setări și link" },
  { id: "items", label: "Produse" },
  { id: "categories", label: "Categorii" },
  { id: "packaging", label: "Ambalaje" },
  { id: "promos", label: "Reduceri" },
];

async function uploadPhoto(file) {
  return prepareAndUploadImage(file, { endpoint: PHOTO_ENDPOINT, fieldName: "files", prepare: prepareReceptionPhoto });
}

function PhotoButton({ onUploaded, label = "Încarcă fotografie" }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  return (
    <span className={styles.row}>
      <label className={styles.btn}>
        {busy ? "Se încarcă…" : label}
        <input
          type="file"
          accept={PRODUCT_IMAGE_ACCEPT}
          hidden
          disabled={busy}
          onChange={async (e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (!f) return;
            setBusy(true);
            setErr(null);
            try {
              await onUploaded(await uploadPhoto(f));
            } catch (x) {
              setErr(errorText(x, "Nu am putut încărca fotografia."));
            } finally {
              setBusy(false);
            }
          }}
        />
      </label>
      {err ? <span className={styles.error}>{err}</span> : null}
    </span>
  );
}

/* ===================== setări + link + QR ===================== */

/** QR-ul vine dintr-o rută Admin (autentificată): fetch cu credențiale, nu link direct. */
async function fetchQr(format) {
  const res = await fetch(buildApiUrl(`${CATALOG_API}/qr?format=${format}`), { credentials: "include" });
  if (!res.ok) throw new Error(`qr ${res.status}`);
  return res.blob();
}

async function downloadQr(format) {
  const blob = await fetchQr(format);
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `artfest-cadou-qr.${format}`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function QrPreview() {
  const [src, setSrc] = useState(null);
  useEffect(() => {
    let url = null;
    let alive = true;
    fetchQr("svg")
      .then((blob) => {
        if (!alive) return;
        url = URL.createObjectURL(blob);
        setSrc(url);
      })
      .catch(() => alive && setSrc(""));
    return () => {
      alive = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, []);
  if (src === null) return <div className={styles.qr} />;
  if (!src) return <p className={styles.muted}>Codul QR nu a putut fi afișat.</p>;
  return <img className={styles.qr} src={src} alt="Cod QR către pagina de cadouri" />;
}

function SettingsSection({ data, reload }) {
  const s = data.settings;
  const [form, setForm] = useState(() => ({
    heroTitle: s.heroTitle,
    heroMessage: s.heroMessage,
    bannerImageUrl: s.bannerImageUrl,
    locationText: s.locationText,
    periodText: s.periodText,
    directionsUrl: s.directionsUrl,
    pickupHours: String(s.pickupHours),
    reservationsCloseAt: toLocalInput(s.reservationsCloseAt),
    pickupSlots: (s.pickupSlots || []).join("\n"),
  }));
  const [msg, setMsg] = useState(null);
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const save = async (extra = {}) => {
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      await api(`${CATALOG_API}/settings`, { method: "PUT", body: extra });
      setMsg("Salvat.");
      await reload();
    } catch (x) {
      setErr(errorText(x, "Nu am putut salva."));
    } finally {
      setBusy(false);
    }
  };
  const saveTexts = () =>
    save({
      heroTitle: form.heroTitle,
      heroMessage: form.heroMessage,
      bannerImageUrl: form.bannerImageUrl,
      locationText: form.locationText,
      periodText: form.periodText,
      directionsUrl: form.directionsUrl,
      pickupHours: Number(form.pickupHours),
      reservationsCloseAt: form.reservationsCloseAt ? fromLocalInput(form.reservationsCloseAt) : null,
      pickupSlots: form.pickupSlots.split("\n").map((x) => x.trim()).filter(Boolean),
    });

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(data.publicUrl);
      setMsg("Linkul a fost copiat.");
    } catch {
      setMsg(data.publicUrl);
    }
  };

  return (
    <div className={styles.wrap}>
      <section className={styles.panel}>
        <div className={styles.head}>
          <div>
            <h3>Publicare</h3>
            <p className={styles.muted}>Implicit totul este oprit. Rezervările se închid automat la {dateTimeRo(s.effectiveCloseAt)}.</p>
          </div>
          <a className={styles.btn} href="/cadou" target="_blank" rel="noopener noreferrer">
            Deschide pagina publică
          </a>
        </div>
        <div className={styles.row}>
          <span className={s.catalogEnabled ? styles.pillOn : styles.pillOff}>Catalog {s.catalogEnabled ? "activ" : "oprit"}</span>
          <button type="button" className={s.catalogEnabled ? styles.btnDanger : styles.btnPrimary} disabled={busy} onClick={() => save({ catalogEnabled: !s.catalogEnabled, ...(s.catalogEnabled ? { reservationsEnabled: false } : {}) })}>
            {s.catalogEnabled ? "Oprește catalogul" : "Activează catalogul"}
          </button>
          <span className={s.reservationsOpenNow ? styles.pillOn : styles.pillOff}>Rezervări {s.reservationsOpenNow ? "deschise" : "închise"}</span>
          <button type="button" className={s.reservationsEnabled ? styles.btnDanger : styles.btnPrimary} disabled={busy || !s.catalogEnabled} onClick={() => save({ reservationsEnabled: !s.reservationsEnabled })}>
            {s.reservationsEnabled ? "Oprește rezervările" : "Activează rezervările"}
          </button>
        </div>
        <p className={styles.muted}>
          Solicitările noi de rezervare apar ca notificări în Admin (clopoțelul din bara de sus) și în secțiunea „Rezervări online”.
          {data.notifyEmailConfigured ? " Se trimite și un email către adresa configurată pe server." : ""}
        </p>
        <p className={styles.notice}>
          POS-ul nu protejează automat cantitățile rezervate. După confirmarea unei rezervări, produsele trebuie puse fizic deoparte.
        </p>
      </section>

      <section className={styles.panel}>
        <div className={styles.head}>
          <div>
            <h3>Link și cod QR</h3>
            <p className={styles.muted}>{data.publicUrl}</p>
          </div>
          <div className={styles.row}>
            <button type="button" className={styles.btn} onClick={copy}>
              Copiază linkul
            </button>
            <button type="button" className={styles.btn} onClick={() => downloadQr("png").catch(() => setErr("Nu am putut descărca codul QR."))}>
              Descarcă QR (PNG)
            </button>
            <button type="button" className={styles.btn} onClick={() => downloadQr("svg").catch(() => setErr("Nu am putut descărca codul QR."))}>
              QR (SVG, pentru tipar)
            </button>
          </div>
        </div>
        <QrPreview />
      </section>

      <section className={styles.panel}>
        <h3>Texte și ridicare</h3>
        <div className={styles.grid2}>
          <label className={styles.field}>
            Titlu
            <input value={form.heroTitle} onChange={set("heroTitle")} maxLength={160} />
          </label>
          <label className={styles.field}>
            Mesaj
            <input value={form.heroMessage} onChange={set("heroMessage")} maxLength={300} />
          </label>
          <label className={styles.field}>
            Locație
            <input value={form.locationText} onChange={set("locationText")} maxLength={200} />
          </label>
          <label className={styles.field}>
            Perioadă
            <input value={form.periodText} onChange={set("periodText")} maxLength={160} />
          </label>
          <label className={styles.field}>
            Link hartă (https://)
            <input value={form.directionsUrl} onChange={set("directionsUrl")} />
          </label>
          <div className={styles.field}>
            Fotografie banner
            <div className={styles.row}>
              {form.bannerImageUrl ? <img className={styles.thumb} src={form.bannerImageUrl} alt="" /> : null}
              <PhotoButton onUploaded={(url) => setForm((f) => ({ ...f, bannerImageUrl: url }))} />
              {form.bannerImageUrl ? (
                <button type="button" className={styles.btn} onClick={() => setForm((f) => ({ ...f, bannerImageUrl: "" }))}>
                  Elimină
                </button>
              ) : null}
            </div>
          </div>
          <label className={styles.field}>
            Termen implicit de ridicare după confirmare (ore)
            <input type="number" min={1} max={336} value={form.pickupHours} onChange={set("pickupHours")} />
          </label>
          <label className={styles.field}>
            Rezervări primite până la (gol = încheierea târgului)
            <input type="datetime-local" value={form.reservationsCloseAt} onChange={set("reservationsCloseAt")} />
          </label>
          <label className={styles.field}>
            Intervale orare (câte unul pe rând; opțional)
            <textarea rows={3} value={form.pickupSlots} onChange={set("pickupSlots")} placeholder={"10:00 – 14:00\n14:00 – 18:00"} />
          </label>
        </div>
        <div className={styles.row}>
          <button type="button" className={styles.btnPrimary} disabled={busy} onClick={saveTexts}>
            Salvează
          </button>
          {msg ? <span className={styles.muted}>{msg}</span> : null}
        </div>
      </section>
      {err ? <p className={styles.error}>{err}</p> : null}
    </div>
  );
}

/* ===================== sugestii AI ===================== */

/** Pornește / oprește clasificarea AI (doar Admin, efect imediat; cheia rămâne pe server). */
function AiSwitch({ status, busy, onChange }) {
  if (!status) return null;
  const on = Boolean(status.adminEnabled);
  const blocked = status.switchReady === false || status.killSwitch;
  return (
    <div className={styles.row}>
      <strong>Clasificare AI:</strong>
      <span className={on && !status.killSwitch ? styles.pillOn : styles.pillOff}>{on && !status.killSwitch ? "Pornită" : "Oprită"}</span>
      <button
        type="button"
        className={on ? styles.btn : styles.btnPrimary}
        disabled={busy || blocked}
        title={blocked ? aiReasonText(status.reason) : "Se aplică imediat, fără repornirea serverului"}
        onClick={() => {
          const msg = on
            ? "Oprești clasificarea AI? Sugestiile salvate rămân; nu se mai fac apeluri noi."
            : `Pornești clasificarea AI?
Folosește cheia OpenAI existentă de pe server. Limite: ${status.dailyLimit} analize / zi și ${usd(status.monthlyBudgetUsd)} / lună.
Se analizează doar produsele disponibile, neascunse, fără ambalaje, și doar la cererea ta.`;
          if (window.confirm(msg)) onChange(!on);
        }}
      >
        {on ? "Oprește AI" : "Pornește AI"}
      </button>
    </div>
  );
}

function AiStatusLine({ status }) {
  if (!status) return null;
  if (!status.enabled) return <p className={styles.muted}>Sugestii AI: {aiReasonText(status.reason)} Catalogul funcționează normal și fără AI.</p>;
  if (status.limitReached) return <p className={styles.error}>Sugestii AI: {aiReasonText(status.reason)} Clasificarea manuală funcționează în continuare.</p>;
  return (
    <p className={styles.muted}>
      Sugestii AI ({status.model}): azi {status.usedToday}/{status.dailyLimit} analize · luna aceasta {usd(status.monthSpentUsd)} din {usd(status.monthlyBudgetUsd)} · ~{usd(status.perItemEstimateUsd)} / produs (plafon). Sugestiile
      nu apar public până nu le accepți.
    </p>
  );
}

function AiProgress({ job, onStop }) {
  if (!job) return null;
  const pct = job.total ? Math.round((job.processed / job.total) * 100) : 100;
  const t = job.tally;
  return (
    <div className={styles.aiProgress} role="status">
      <div className={styles.row}>
        <strong>{job.running ? "Analiză AI în curs…" : "Analiză AI încheiată"}</strong>
        <span className={styles.muted}>
          {job.processed}/{job.total} · {t.done} analizate · {t.cached} deja analizate · {t.failed} eșuate{t.skipped ? ` · ${t.skipped} ambalaje` : ""}
        </span>
        {job.running ? (
          <button type="button" className={styles.btnDanger} onClick={onStop}>
            Oprește
          </button>
        ) : null}
      </div>
      <div className={styles.aiBar}>
        <span style={{ width: `${pct}%` }} />
      </div>
      {job.message ? <p className={styles.muted}>{job.message}</p> : null}
    </div>
  );
}

function AiSuggestion({ item, excluded, onToggle, onAccept, onReject, busy }) {
  const a = item.ai;
  if (!a) return null;
  if (a.status === "FAILED") return <div className={styles.muted}>AI: analiza a eșuat{a.error ? ` (${a.error})` : ""}. Poți reîncerca.</div>;
  if (a.status !== "PENDING") {
    return (
      <div className={styles.muted}>
        AI: {a.status === "ACCEPTED" ? "sugestie acceptată" : "sugestie respinsă"}
        {a.stale ? " · produsul s-a modificat, poți cere o nouă sugestie" : a.outdatedPrompt ? " · analizat cu instrucțiuni mai vechi (poți reanaliza)" : ""}
      </div>
    );
  }
  const fresh = a.suggestions.filter((s) => !s.assigned);
  const chosen = fresh.filter((s) => !excluded.includes(s.id));
  return (
    <div className={styles.aiBox}>
      <div className={styles.aiHead}>
        Sugestie AI {a.usedImage ? "(cu fotografie)" : "(fără fotografie)"}
        {a.stale ? " · produsul s-a modificat după analiză" : a.outdatedPrompt ? " · instrucțiuni mai vechi" : ""}
      </div>
      {a.purpose ? <div className={styles.muted}>Produs: {a.purpose}</div> : null}
      {a.packaging ? <div className={styles.warning}>AI: pare un accesoriu de ambalare, nu un cadou. Leagă-l în „Ambalaje” sau ascunde-l, dacă e cazul.</div> : null}
      {a.insufficientInfo ? <div className={styles.warning}>AI: informații insuficiente (adaugă o fotografie sau o descriere, apoi reanalizează).</div> : null}
      {!a.suggestions.length && !a.packaging && !a.insufficientInfo ? <div className={styles.muted}>Nicio categorie sugerată.</div> : null}
      <div className={styles.tags}>
        {a.suggestions.map((s) =>
          s.assigned ? (
            <span key={s.id} className={styles.tag} title="Deja atribuită">
              ✓ {s.name}
            </span>
          ) : (
            <button
              key={s.id}
              type="button"
              aria-pressed={!excluded.includes(s.id)}
              className={excluded.includes(s.id) ? styles.aiChipOff : styles.aiChip}
              title={`${AI_CONFIDENCE_LABEL[s.confidence] || ""} · apasă pentru a include / exclude`}
              onClick={() => onToggle(s.id)}
            >
              {excluded.includes(s.id) ? "" : "+ "}
              {s.name}
              <small> · {AI_CONFIDENCE_LABEL[s.confidence] || ""}</small>
            </button>
          )
        )}
      </div>
      {a.note ? <div className={styles.muted}>{a.note}</div> : null}
      <div className={styles.row}>
        <button type="button" className={styles.btnPrimary} disabled={busy || !chosen.length} onClick={() => onAccept(chosen.map((s) => s.id))}>
          Acceptă{chosen.length && chosen.length < fresh.length ? ` (${chosen.length})` : ""}
        </button>
        <button type="button" className={styles.btn} disabled={busy} onClick={onReject}>
          Respinge
        </button>
      </div>
    </div>
  );
}

/* ===================== produse ===================== */

function ItemsSection({ categories }) {
  const [filter, setFilter] = useState("all");
  const [q, setQ] = useState("");
  const [vendor, setVendor] = useState("");
  const [editId, setEditId] = useState(null);
  const [data, setData] = useState(null);
  const [selected, setSelected] = useState(() => new Set());
  const [bulkCat, setBulkCat] = useState("");
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const [aiStatus, setAiStatus] = useState(null);
  const [job, setJob] = useState(null);
  // itemId -> id-urile sugerate EXCLUSE de Admin înainte de acceptare
  const [excluded, setExcluded] = useState({});
  const stopRef = useRef(false);

  const loadAi = useCallback(async () => {
    try {
      setAiStatus(await api(`${CATALOG_API}/items/ai/status`));
    } catch {
      setAiStatus({ enabled: false, reason: "unavailable" });
    }
  }, []);
  useEffect(() => {
    loadAi();
  }, [loadAi]);

  const load = useCallback(async () => {
    setErr(null);
    try {
      setData(await api(`${CATALOG_API}/items?filter=${filter}&q=${encodeURIComponent(q)}&vendor=${encodeURIComponent(vendor)}`));
    } catch (x) {
      setErr(errorText(x, "Nu am putut încărca produsele."));
    }
  }, [filter, q, vendor]);
  useEffect(() => {
    const t = setTimeout(load, 200);
    return () => clearTimeout(t);
  }, [load]);

  const run = async (fn) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
      await load();
    } catch (x) {
      setErr(errorText(x));
    } finally {
      setBusy(false);
    }
  };
  const patch = (id, body) => run(() => api(`${CATALOG_API}/items/${id}`, { method: "PATCH", body }));
  // vizibilitate publică în bloc: NU modifică stocul, inventarul, participarea, POS-ul sau deconturile
  const setVisibility = (body) =>
    run(async () => {
      await api(`${CATALOG_API}/items/visibility`, { method: "POST", body });
      setSelected(new Set());
    });
  const setAiEnabled = async (enabled) => {
    setBusy(true);
    setErr(null);
    try {
      await api(`${CATALOG_API}/items/ai/switch`, { method: "PUT", body: { enabled } });
      await loadAi();
      await load();
    } catch (x) {
      setErr(errorText(x));
    } finally {
      setBusy(false);
    }
  };
  const bulk = (mode) =>
    run(async () => {
      await api(`${CATALOG_API}/items/categories`, { method: "POST", body: { itemIds: [...selected], categoryIds: [bulkCat], mode } });
      setSelected(new Set());
    });
  // clasificare în loturi mici; oprirea = nu se mai trimite lotul următor
  const runAi = async (ids, { single = false, force = false } = {}) => {
    if (!ids.length || job?.running) return;
    setErr(null);
    if (!single) {
      let est;
      try {
        est = await api(`${CATALOG_API}/items/ai/estimate`, { method: "POST", body: { itemIds: ids, force } });
      } catch (x) {
        setErr(errorText(x));
        return;
      }
      if (!est.toAnalyze) {
        setJob({ total: ids.length, processed: ids.length, tally: tallyAi([], { done: 0, cached: est.cached, skipped: est.skipped, failed: 0, limit: 0 }), running: false, message: "Produsele au deja sugestii pentru datele actuale: nu s-a făcut niciun apel AI." });
        return;
      }
      const msg = `${force ? "REANALIZARE: sugestiile în așteptare se înlocuiesc; categoriile deja aprobate și atribuirile manuale rămân.\n" : ""}Se vor analiza cu AI ${est.toAnalyze} produse${est.cached ? ` (${est.cached} au deja sugestii și nu se reanalizează)` : ""}.\nCost estimat: maximum ${usd(est.estimatedUsd)}.\nSugestiile nu se publică până nu le accepți.\n\nContinui?`;
      if (!window.confirm(msg)) return;
    }
    stopRef.current = false;
    let tally = tallyAi([]);
    let processed = 0;
    let message = null;
    setJob({ total: ids.length, processed, tally, running: true });
    for (const batch of chunk(ids, aiStatus?.batchSize || 4)) {
      if (stopRef.current) {
        message = "Analiza a fost oprită. Produsele rămase nu au fost trimise.";
        break;
      }
      try {
        const r = await api(`${CATALOG_API}/items/ai/classify`, { method: "POST", body: { itemIds: batch, force } });
        tally = tallyAi(r.results, tally);
        processed += batch.length;
        setJob({ total: ids.length, processed, tally, running: true });
        if (r.stoppedReason) {
          message = aiReasonText(r.stoppedReason);
          break;
        }
      } catch (x) {
        message = errorText(x, "Analiza AI a eșuat.");
        break;
      }
    }
    setJob({ total: ids.length, processed, tally, running: false, message });
    await load();
    loadAi();
  };
  const classifyFilter = async (name) => {
    try {
      const list = await api(`${CATALOG_API}/items?filter=${name}`);
      await runAi(list.items.map((i) => i.id));
    } catch (x) {
      setErr(errorText(x));
    }
  };
  const choicesFor = (ids) => Object.fromEntries(Object.entries(excluded).filter(([id, ex]) => ex.length && (!ids || ids.includes(id))).map(([id, ex]) => [id, (data?.items.find((i) => i.id === id)?.ai?.suggestions || []).map((s) => s.id).filter((sid) => !ex.includes(sid))]));
  const acceptAi = (itemIds, chosen = null) =>
    run(async () => {
      const choices = chosen && itemIds?.length === 1 ? { [itemIds[0]]: chosen } : choicesFor(itemIds);
      await api(`${CATALOG_API}/items/ai/accept`, { method: "POST", body: { ...(itemIds ? { itemIds } : {}), choices } });
      setExcluded((e) => {
        const n = { ...e };
        (itemIds || Object.keys(n)).forEach((id) => delete n[id]);
        return n;
      });
    });
  const rejectAi = (itemIds) => run(() => api(`${CATALOG_API}/items/ai/reject`, { method: "POST", body: { itemIds } }));
  const toggleExcluded = (itemId, catId) =>
    setExcluded((e) => {
      const cur = e[itemId] || [];
      return { ...e, [itemId]: cur.includes(catId) ? cur.filter((x) => x !== catId) : [...cur, catId] };
    });
  const aiOn = Boolean(aiStatus?.enabled && !aiStatus?.limitReached);

  const toggle = (id) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const sum = data?.summary;
  return (
    <section className={styles.panel}>
      <div className={styles.head}>
        <div>
          <h3>Produse în catalog</h3>
          <p className={styles.muted}>
            Sursa: inventarul târgului (aceleași reguli ca POS). Produsele vândute, returnate, retrase sau nerecepționate dispar automat. Aici setezi doar prezentarea: fotografie, categorii,
            recomandat, ascuns. Ascunderea nu modifică stocul și nu oprește vânzarea la POS.
          </p>
        </div>
        {sum ? (
          <ul className={styles.stats}>
            <li>
              <strong>{sum.visible}</strong> vizibile
            </li>
            <li>
              <strong>{sum.byAvailability?.available ?? 0}</strong> disponibile la căsuță
            </li>
            <li>
              <strong>{sum.byAvailability?.not_at_booth ?? 0}</strong> nu mai sunt la căsuță
            </li>
            <li>
              <strong>{sum.hidden ?? 0}</strong> ascunse manual
            </li>
            <li>
              <strong>{sum.missingPhotoVisible}</strong> vizibile fără foto
            </li>
            <li>
              <strong>{sum.uncategorized}</strong> fără categorie
            </li>
            <li>
              <strong>{sum.withSuggestions}</strong> cu sugestii
            </li>
            <li>
              <strong>{sum.noRecipient}</strong> fără destinatar
            </li>
            <li>
              <strong>{sum.aiPending}</strong> sugestii AI de verificat
            </li>
          </ul>
        ) : null}
      </div>
      {sum?.byAvailability?.in_custody ? (
        <p className={styles.warning}>
          {sum.byAvailability.in_custody} produse aparțin unor vânzători cu participarea retrasă / anulată și sunt încă în stocul Artfest (returul nu e înregistrat). Nu apar public și nu se pot
          vinde; verifică fizic la căsuță și fă returul din „Retururi”.{" "}
          <button type="button" className={styles.linkBtn} onClick={() => setFilter("in_custody")}>
            Vezi produsele
          </button>
        </p>
      ) : null}
      <div className={styles.tabs} aria-label="Disponibilitate">
        {AVAILABILITY_FILTERS.map((f) => (
          <button key={f.id} type="button" className={filter === f.id ? styles.tabActive : styles.tab} onClick={() => setFilter(f.id)}>
            {f.label}
            {f.id !== "all" && sum?.byAvailability?.[f.id] !== undefined ? ` (${sum.byAvailability[f.id]})` : ""}
          </button>
        ))}
      </div>
      <div className={styles.tabs} aria-label="Catalog">
        {ITEM_FILTERS.map((f) => (
          <button key={f.id} type="button" className={filter === f.id ? styles.tabActive : styles.tab} onClick={() => setFilter(f.id)}>
            {f.label}
          </button>
        ))}
      </div>
      <div className={styles.row}>
        <input className={styles.input} placeholder="Caută după denumire sau cod (AF…)" value={q} onChange={(e) => setQ(e.target.value)} />
        <select className={styles.input} value={vendor} onChange={(e) => setVendor(e.target.value)} aria-label="Vânzător">
          <option value="">Toți vânzătorii</option>
          {(data?.vendors || []).map((v) => (
            <option key={v.key} value={v.key}>
              {v.name} ({v.total}){v.inCustody ? " · retras, în custodie" : v.withdrawn ? " · retras" : ""}
            </option>
          ))}
        </select>
        <button type="button" className={styles.btn} disabled={busy || !sum?.withSuggestions} onClick={() => run(() => api(`${CATALOG_API}/items/suggestions/accept`, { method: "POST", body: {} }))}>
          Acceptă toate sugestiile
        </button>
      </div>
      {vendor
        ? (() => {
            const v = (data?.vendors || []).find((x) => x.key === vendor);
            if (!v) return null;
            return (
              <div className={styles.row}>
                <strong>{v.name}:</strong>
                <span className={styles.muted}>
                  {v.total} produse · {v.visible} vizibile · {v.hidden} ascunse manual{v.withdrawn ? ` · ${v.withdrawn} retrase` : ""}
                </span>
                <button
                  type="button"
                  className={styles.btnDanger}
                  disabled={busy}
                  onClick={() => window.confirm(`Ascunzi din catalog TOATE produsele „${v.name}” (${v.total})?\nStocul, inventarul, participarea, POS-ul și deconturile nu se modifică.`) && setVisibility({ vendorKey: v.key, hidden: true })}
                >
                  Ascunde toate produsele vânzătorului
                </button>
                <button type="button" className={styles.btn} disabled={busy || !v.hidden} onClick={() => setVisibility({ vendorKey: v.key, hidden: false })}>
                  Afișează toate (doar cele disponibile devin publice)
                </button>
              </div>
            );
          })()
        : null}
      <AiSwitch status={aiStatus} busy={busy || job?.running} onChange={setAiEnabled} />
      <AiStatusLine status={aiStatus} />
      <div className={styles.row}>
        <button
          type="button"
          className={styles.btnPrimary}
          disabled={!aiOn || busy || job?.running || !sum?.aiNeeded}
          title="Produsele încă neanalizate sau modificate după analiză (fotografie, denumire, descriere, preț); restul nu se reanalizează"
          onClick={() => classifyFilter("ai_needed")}
        >
          Analizează cu AI produsele noi sau modificate ({sum?.aiNeeded || 0})
        </button>
        <button type="button" className={styles.btn} disabled={!aiOn || busy || job?.running || !sum?.noRecipientAi} onClick={() => classifyFilter("no_recipient_ai")}>
          Clasifică cu AI produsele disponibile fără destinatar ({sum?.noRecipientAi || 0})
        </button>
        <button
          type="button"
          className={styles.btn}
          disabled={busy || !sum?.aiPending}
          onClick={() => window.confirm(`Accepți toate sugestiile AI în așteptare (${sum.aiPending} produse)? Se adaugă doar categoriile sugerate; atribuirile existente rămân.`) && acceptAi(null)}
        >
          Acceptă toate sugestiile AI ({sum?.aiPending || 0})
        </button>
      </div>
      <AiProgress job={job} onStop={() => (stopRef.current = true)} />
      {selected.size ? (
        <div className={styles.row}>
          <strong>{selected.size} selectate:</strong>
          <button type="button" className={styles.btnDanger} disabled={busy} onClick={() => setVisibility({ itemIds: [...selected], hidden: true })}>
            Ascunde din catalog
          </button>
          <button type="button" className={styles.btn} disabled={busy} onClick={() => setVisibility({ itemIds: [...selected], hidden: false })}>
            Afișează în catalog
          </button>
          <select className={styles.input} value={bulkCat} onChange={(e) => setBulkCat(e.target.value)}>
            <option value="">Alege categoria…</option>
            {categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.kind === "RECIPIENT" ? "Pentru: " : ""}
                {c.name}
              </option>
            ))}
          </select>
          <button type="button" className={styles.btnPrimary} disabled={!bulkCat || busy} onClick={() => bulk("add")}>
            Adaugă categoria
          </button>
          <button type="button" className={styles.btn} disabled={!bulkCat || busy} onClick={() => bulk("remove")}>
            Scoate categoria
          </button>
          <button type="button" className={styles.btn} disabled={!aiOn || busy || job?.running} onClick={() => runAi([...selected])}>
            Clasifică produsele selectate cu AI
          </button>
          <button type="button" className={styles.btn} disabled={!aiOn || busy || job?.running} onClick={() => runAi([...selected], { force: true })}>
            Reanalizează selectatele cu AI
          </button>
          <button type="button" className={styles.btn} disabled={busy} onClick={() => acceptAi([...selected])}>
            Acceptă sugestiile AI
          </button>
          <button type="button" className={styles.btn} disabled={busy} onClick={() => rejectAi([...selected])}>
            Respinge sugestiile AI
          </button>
          <button type="button" className={styles.btn} onClick={() => setSelected(new Set())}>
            Deselectează
          </button>
        </div>
      ) : null}
      {err ? <p className={styles.error}>{err}</p> : null}
      {!data ? (
        <p className={styles.muted}>Se încarcă…</p>
      ) : (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>
                  <input
                    type="checkbox"
                    aria-label="Selectează tot"
                    checked={data.items.length > 0 && data.items.every((i) => selected.has(i.id))}
                    onChange={(e) => setSelected(e.target.checked ? new Set(data.items.map((i) => i.id)) : new Set())}
                  />
                </th>
                <th>Foto</th>
                <th>Produs / cod / vânzător</th>
                <th>Preț / stoc fizic</th>
                <th>Disponibilitate</th>
                <th>Catalog</th>
                <th>Categorii</th>
                <th>Acțiuni</th>
              </tr>
            </thead>
            <tbody>
              {data.items.map((i) => (
                <tr key={i.id}>
                  <td>
                    <input type="checkbox" checked={selected.has(i.id)} onChange={() => toggle(i.id)} aria-label={`Selectează ${i.title}`} />
                  </td>
                  <td>{i.image ? <img className={styles.thumb} src={i.image} alt="" loading="lazy" /> : <div className={styles.thumbEmpty}>fără foto</div>}</td>
                  <td>
                    <strong>{i.title}</strong>
                    {i.customized ? (
                      <span className={styles.pillWarn} title={`Doar în catalog. Denumirea originală: ${i.originalTitle}`}>
                        Prezentare personalizată
                      </span>
                    ) : null}
                    <div className={styles.muted}>
                      <code>{i.code || "—"}</code> · {i.owner === "ARTFEST" ? "Artfest (stoc propriu)" : i.vendorName || i.creator || "—"}
                      {i.manual ? " · manual" : ""}
                    </div>
                    {i.possiblePackaging ? (
                      <span className={styles.pillWarn} title="Denumirea sau analiza AI indică un accesoriu de ambalare. Verifică: leagă-l în „Ambalaje” sau ascunde-l din catalog. Produsul NU este exclus automat.">
                        Posibil ambalaj – verifică
                      </span>
                    ) : null}
                  </td>
                  <td>
                    {lei(i.priceCents)}
                    <div className={styles.muted}>
                      <strong>{i.availableQty}</strong> buc. fizic
                      {i.soldQty ? ` · vândut ${i.soldQty}` : ""}
                      {i.returnedQty ? ` · returnat ${i.returnedQty}` : ""}
                      {i.heldQty ? ` · în retur ${i.heldQty}` : ""}
                      {i.reservedQty ? ` · rezervat ${i.reservedQty}` : ""}
                    </div>
                  </td>
                  <td>
                    <span className={availabilityTone(i.availability) === "on" ? styles.pillOn : availabilityTone(i.availability) === "off" ? styles.pillOff : styles.pillWarn}>{i.availabilityLabel}</span>
                    {i.stillInCustody ? <div className={styles.muted}>încă în stocul Artfest (retur neînregistrat)</div> : null}
                  </td>
                  <td>
                    {i.visible ? (
                      <span className={styles.pillOn}>Vizibil public</span>
                    ) : i.hidden ? (
                      <span className={styles.pillWarn}>Ascuns manual</span>
                    ) : (
                      <span className={styles.pillOff}>{i.reasonLabel || "Nepublic"}</span>
                    )}
                    {i.hidden && i.availability !== "available" ? <div className={styles.muted}>și indisponibil</div> : null}
                  </td>
                  <td>
                    <div className={styles.tags}>
                      {i.categories.map((c) => (
                        <span key={c.id} className={styles.tag}>
                          {c.name}
                        </span>
                      ))}
                      {i.suggestions.map((c) => (
                        <button key={c.id} type="button" className={styles.tagSuggest} title="Sugestie din categoria marketplace - apasă pentru a o accepta" onClick={() => run(() => api(`${CATALOG_API}/items/suggestions/accept`, { method: "POST", body: { itemIds: [i.id] } }))}>
                          + {c.name}
                        </button>
                      ))}
                    </div>
                    <AiSuggestion
                      item={i}
                      excluded={excluded[i.id] || []}
                      busy={busy}
                      onToggle={(catId) => toggleExcluded(i.id, catId)}
                      onAccept={(chosen) => acceptAi([i.id], chosen)}
                      onReject={() => rejectAi([i.id])}
                    />
                  </td>
                  <td>
                    <div className={styles.row}>
                      <button type="button" className={i.hidden ? styles.btnPrimary : styles.btnDanger} disabled={busy} onClick={() => setVisibility({ itemIds: [i.id], hidden: !i.hidden })}>
                        {i.hidden ? "Afișează în catalog" : "Ascunde din catalog"}
                      </button>
                      <button type="button" className={styles.btnPrimary} onClick={() => setEditId(i.id)}>
                        Editează prezentarea
                      </button>
                      {!i.isPackaging ? (
                        <button
                          type="button"
                          className={styles.btn}
                          disabled={!aiOn || busy || job?.running || !i.aiEligible}
                          title={!i.aiEligible ? "AI analizează doar produsele disponibile la căsuță și neascunse" : aiOn ? (i.ai ? "Analiză nouă, la cererea ta (sugestia în așteptare se înlocuiește; categoriile aprobate rămân)" : "O singură analiză per produs; se repetă doar dacă produsul se modifică") : aiReasonText(aiStatus?.reason)}
                          onClick={() => runAi([i.id], { single: true, force: Boolean(i.ai) })}
                        >
                          {i.ai ? "Reanalizează cu AI" : "Sugerează categorii cu AI"}
                        </button>
                      ) : null}
                      <button type="button" className={styles.btn} onClick={() => patch(i.id, { featured: !i.featured })}>
                        {i.featured ? "★ Recomandat" : "☆ Recomandă"}
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {!data.items.length ? <p className={styles.muted}>Niciun produs pentru filtrul ales.</p> : null}
        </div>
      )}
      {editId ? <AdminFairCatalogItemEditor itemId={editId} upload={uploadPhoto} onClose={() => setEditId(null)} onSaved={load} /> : null}
    </section>
  );
}

/* ===================== categorii ===================== */

function CategoriesSection({ categories, reload }) {
  const [name, setName] = useState("");
  const [kind, setKind] = useState("CATEGORY");
  const [err, setErr] = useState(null);
  const run = async (fn) => {
    setErr(null);
    try {
      await fn();
      await reload();
    } catch (x) {
      setErr(errorText(x));
    }
  };
  const move = (list, idx, dir) => {
    const ids = list.map((c) => c.id);
    const j = idx + dir;
    if (j < 0 || j >= ids.length) return;
    [ids[idx], ids[j]] = [ids[j], ids[idx]];
    run(() => api(`${CATALOG_API}/categories/reorder`, { method: "POST", body: { ids } }));
  };
  const groups = [
    { kind: "CATEGORY", title: "Categorii" },
    { kind: "RECIPIENT", title: "Pentru cine" },
  ];
  return (
    <section className={styles.panel}>
      <h3>Categorii (un produs poate fi în mai multe; categoriile goale nu apar public)</h3>
      <div className={styles.row}>
        <input className={styles.input} placeholder="Denumire nouă" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} />
        <select className={styles.input} value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="CATEGORY">Categorie</option>
          <option value="RECIPIENT">Pentru cine</option>
        </select>
        <button type="button" className={styles.btnPrimary} disabled={name.trim().length < 2} onClick={() => run(async () => (await api(`${CATALOG_API}/categories`, { method: "POST", body: { name, kind } }), setName("")))}>
          Adaugă
        </button>
      </div>
      {err ? <p className={styles.error}>{err}</p> : null}
      {groups.map((g) => {
        const list = categories.filter((c) => c.kind === g.kind);
        return (
          <div key={g.kind}>
            <h4>{g.title}</h4>
            <table className={styles.table}>
              <tbody>
                {list.map((c, idx) => (
                  <tr key={c.id}>
                    <td>{c.imageUrl ? <img className={styles.thumb} src={c.imageUrl} alt="" /> : <div className={styles.thumbEmpty}>—</div>}</td>
                    <td>
                      <input
                        className={styles.input}
                        defaultValue={c.name}
                        maxLength={80}
                        aria-label="Denumire"
                        onBlur={(e) => e.target.value.trim() !== c.name && run(() => api(`${CATALOG_API}/categories/${c.id}`, { method: "PATCH", body: { name: e.target.value } }))}
                      />
                    </td>
                    <td>{c.itemCount} produse</td>
                    <td>
                      <span className={c.isActive ? styles.pillOn : styles.pillOff}>{c.isActive ? "activă" : "inactivă"}</span>
                    </td>
                    <td>
                      <div className={styles.row}>
                        <button type="button" className={styles.btn} onClick={() => move(list, idx, -1)} disabled={idx === 0} aria-label="Mută mai sus">
                          ↑
                        </button>
                        <button type="button" className={styles.btn} onClick={() => move(list, idx, 1)} disabled={idx === list.length - 1} aria-label="Mută mai jos">
                          ↓
                        </button>
                        <PhotoButton label="Imagine" onUploaded={(url) => run(() => api(`${CATALOG_API}/categories/${c.id}`, { method: "PATCH", body: { imageUrl: url } }))} />
                        <button type="button" className={styles.btn} onClick={() => run(() => api(`${CATALOG_API}/categories/${c.id}`, { method: "PATCH", body: { isActive: !c.isActive } }))}>
                          {c.isActive ? "Dezactivează" : "Activează"}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      })}
    </section>
  );
}

/* ===================== ambalaje ===================== */

function PackagingSection() {
  const [data, setData] = useState(null);
  const [err, setErr] = useState(null);
  const [draft, setDraft] = useState({ name: "", kind: "BAG", price: "" });
  const load = useCallback(async () => {
    try {
      setData(await api(`${CATALOG_API}/packaging`));
    } catch (x) {
      setErr(errorText(x));
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  const run = async (fn) => {
    setErr(null);
    try {
      setData(await fn());
    } catch (x) {
      setErr(errorText(x));
    }
  };
  const patch = (id, body) => run(() => api(`${CATALOG_API}/packaging/${id}`, { method: "PATCH", body }));
  if (!data) return <section className={styles.panel}>{err ? <p className={styles.error}>{err}</p> : <p className={styles.muted}>Se încarcă…</p>}</section>;
  return (
    <section className={styles.panel}>
      <div>
        <h3>Ambalaje („Îți pregătim cadourile?”)</h3>
        <p className={styles.muted}>
          Fiecare opțiune se leagă de un produs Artfest – stoc propriu din inventarul târgului (adăugat din POS → „Adaugă produs”). Prețul, stocul și încasarea vin de acolo; venitul este al
          Artfest. Opțiunile nelegate nu apar public. Nimic nu se creează automat în inventar.
        </p>
      </div>
      {err ? <p className={styles.error}>{err}</p> : null}
      <div className={styles.tableWrap}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th>Foto</th>
              <th>Opțiune</th>
              <th>Produs din inventar</th>
              <th>Preț</th>
              <th>Public</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data.options.map((p) => (
              <tr key={p.id}>
                <td>{p.imageUrl ? <img className={styles.thumb} src={p.imageUrl} alt="" /> : <div className={styles.thumbEmpty}>—</div>}</td>
                <td>
                  <input className={styles.input} defaultValue={p.name} maxLength={80} aria-label="Denumire" onBlur={(e) => e.target.value !== p.name && patch(p.id, { name: e.target.value })} />
                  <input
                    className={styles.input}
                    defaultValue={p.description || ""}
                    maxLength={300}
                    placeholder="Descriere"
                    aria-label="Descriere"
                    onBlur={(e) => e.target.value !== (p.description || "") && patch(p.id, { description: e.target.value })}
                  />
                  <div className={styles.muted}>{p.kind === "WRAP" ? "Ambalare (per cadou)" : "Pungă"}</div>
                </td>
                <td>
                  <select className={styles.input} value={p.inventoryItemId || ""} onChange={(e) => patch(p.id, { inventoryItemId: e.target.value || null })}>
                    <option value="">— nelegat —</option>
                    {p.inventory ? <option value={p.inventory.id}>{p.inventory.title}</option> : null}
                    {data.candidates.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.title} ({lei(c.priceCents)}, stoc {c.availableQty})
                      </option>
                    ))}
                  </select>
                  {p.inventory ? (
                    <div className={styles.muted}>
                      stoc {p.inventory.availableQty} · disponibil public {p.inventory.publicAvailable}
                    </div>
                  ) : null}
                  {p.warnings.map((w) => (
                    <div key={w} className={styles.pillWarn}>
                      {w}
                    </div>
                  ))}
                </td>
                <td>
                  {lei(p.inventory?.priceCents ?? null)}
                  <div className={styles.muted}>configurat {lei(p.displayPriceCents)}</div>
                </td>
                <td>
                  <span className={p.publicVisible ? styles.pillOn : styles.pillOff}>{p.publicVisible ? "afișat" : "neafișat"}</span>
                </td>
                <td>
                  <div className={styles.row}>
                    <PhotoButton label="Foto" onUploaded={(url) => patch(p.id, { imageUrl: url })} />
                    <button type="button" className={styles.btn} onClick={() => patch(p.id, { isActive: !p.isActive })}>
                      {p.isActive ? "Dezactivează" : "Activează"}
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className={styles.row}>
        <input className={styles.input} placeholder="Opțiune nouă" value={draft.name} onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))} />
        <select className={styles.input} value={draft.kind} onChange={(e) => setDraft((d) => ({ ...d, kind: e.target.value }))}>
          <option value="BAG">Pungă</option>
          <option value="WRAP">Ambalare</option>
        </select>
        <input className={styles.input} placeholder="Preț (lei)" value={draft.price} onChange={(e) => setDraft((d) => ({ ...d, price: e.target.value }))} inputMode="decimal" />
        <button
          type="button"
          className={styles.btnPrimary}
          disabled={draft.name.trim().length < 2 || parseLeiToCents(draft.price) === null}
          onClick={() =>
            run(async () => {
              const r = await api(`${CATALOG_API}/packaging`, { method: "POST", body: { name: draft.name, kind: draft.kind, displayPriceCents: parseLeiToCents(draft.price) } });
              setDraft({ name: "", kind: "BAG", price: "" });
              return r;
            })
          }
        >
          Adaugă opțiune
        </button>
      </div>
    </section>
  );
}

/* ===================== campanii de reducere ===================== */

const SCOPE_LABEL = { ALL: "Toate produsele", VENDOR: "Un vânzător", CATEGORY: "O categorie", ITEMS: "Produse alese", ARTFEST_OWN: "Doar produse Artfest" };

function PromosSection({ categories }) {
  const [data, setData] = useState(null);
  const [err, setErr] = useState(null);
  const [preview, setPreview] = useState(null);
  const [form, setForm] = useState({ name: "", percent: "10", scope: "ALL", funding: "ARTFEST", categoryId: "", vendorId: "" });
  const load = useCallback(async () => {
    try {
      setData(await api(`${CATALOG_API}/promos`));
    } catch (x) {
      setErr(errorText(x));
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  const run = async (fn) => {
    setErr(null);
    try {
      const r = await fn();
      if (r?.promos) setData(r);
    } catch (x) {
      setErr(errorText(x));
    }
  };
  const create = () =>
    run(() =>
      api(`${CATALOG_API}/promos`, {
        method: "POST",
        body: { name: form.name, percentBps: percentToBps(form.percent), scope: form.scope, funding: form.funding, categoryId: form.categoryId || null, vendorId: form.vendorId || null },
      })
    );
  const showPreview = (id) => run(async () => setPreview(await api(`${CATALOG_API}/promos/${id}/preview`)));

  return (
    <section className={styles.panel}>
      <div>
        <h3>Reduceri (campanii)</h3>
        <p className={styles.warning}>
          Catalogul pornește cu prețurile normale. Activarea oricărei campanii este blocată până la aprobarea mecanismului financiar și juridic
          {data?.activationApproved ? " (aprobare setată pe server)" : " (FAIR_CATALOG_PROMOS_ACTIVATION nesetat)"}. Poți pregăti și simula campanii; nu se aplică nicăieri cât timp sunt în ciornă.
          Reducerea nu se cumulează cu alte reduceri și nu se aplică ambalajelor.
        </p>
      </div>
      {err ? <p className={styles.error}>{err}</p> : null}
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
            ID vânzător
            <input value={form.vendorId} onChange={(e) => setForm((f) => ({ ...f, vendorId: e.target.value }))} />
          </label>
        ) : null}
        <label className={styles.field}>
          Cine suportă reducerea
          <select value={form.funding} onChange={(e) => setForm((f) => ({ ...f, funding: e.target.value }))} disabled={form.scope === "ARTFEST_OWN"}>
            <option value="ARTFEST">Artfest (vânzătorul primește suma întreagă)</option>
            <option value="VENDOR">Vânzătorul (doar cu acordul înregistrat)</option>
          </select>
        </label>
      </div>
      <div className={styles.row}>
        <button type="button" className={styles.btnPrimary} disabled={form.name.trim().length < 2 || percentToBps(form.percent) === null} onClick={create}>
          Creează ciornă
        </button>
      </div>
      {data?.promos?.length ? (
        <table className={styles.table}>
          <thead>
            <tr>
              <th>Campanie</th>
              <th>Procent</th>
              <th>Vizate</th>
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
                <td>{SCOPE_LABEL[p.scope]}</td>
                <td>
                  {p.funding === "ARTFEST" ? "Artfest" : "Vânzător"}
                  {p.funding === "VENDOR" ? <div className={styles.muted}>{(p.vendorConsents || []).length} acorduri</div> : null}
                </td>
                <td>
                  <span className={p.status === "ACTIVE" ? styles.pillOn : styles.pillOff}>{p.status === "ACTIVE" ? "activă" : p.status === "PAUSED" ? "oprită" : "ciornă"}</span>
                </td>
                <td>
                  <div className={styles.row}>
                    <button type="button" className={styles.btn} onClick={() => showPreview(p.id)}>
                      Simulare financiară
                    </button>
                    {p.status === "ACTIVE" ? (
                      <button type="button" className={styles.btnDanger} onClick={() => run(() => api(`${CATALOG_API}/promos/${p.id}/status`, { method: "POST", body: { status: "PAUSED" } }))}>
                        Oprește
                      </button>
                    ) : (
                      <button
                        type="button"
                        className={styles.btn}
                        disabled={!data.activationApproved}
                        title={data.activationApproved ? "" : "Blocat până la aprobare"}
                        onClick={() =>
                          window.confirm("Ai verificat simularea financiară și confirmi activarea campaniei?") &&
                          run(() => api(`${CATALOG_API}/promos/${p.id}/status`, { method: "POST", body: { status: "ACTIVE", previewAcknowledged: true } }))
                        }
                      >
                        Activează
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {preview ? (
        <div className={styles.panel}>
          <div className={styles.head}>
            <h3>Simulare: {preview.promo.name} (pe {preview.unit})</h3>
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
                {preview.rows.map((r) => (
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
                      {r.artfestNegative ? <span className={styles.pillWarn}>{lei(r.artfestCents)}</span> : lei(r.artfestCents)}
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
    </section>
  );
}

/* ===================== panoul ===================== */

/** Marginea implicită a <body> (8px, din CSS global) dă scroll orizontal în Admin; anulată DOAR cât timp e deschisă această secțiune. */
function useNoBodyMargin() {
  useEffect(() => {
    const prev = document.body.style.margin;
    document.body.style.margin = "0";
    return () => {
      document.body.style.margin = prev;
    };
  }, []);
}

export default function AdminFairCatalogPanel() {
  useNoBodyMargin();
  const [sub, setSub] = useState("settings");
  const [data, setData] = useState(null);
  const [categories, setCategories] = useState([]);
  const [err, setErr] = useState(null);

  const reload = useCallback(async () => {
    setErr(null);
    try {
      const [settings, cats] = await Promise.all([api(`${CATALOG_API}/settings`), api(`${CATALOG_API}/categories`)]);
      setData(settings);
      setCategories(cats.categories || []);
    } catch (x) {
      setErr(errorText(x, "Nu am putut încărca setările catalogului."));
    }
  }, []);
  useEffect(() => {
    reload();
  }, [reload]);

  const activeCats = useMemo(() => categories, [categories]);
  if (err && !data) return <p className={styles.error}>{err}</p>;
  if (!data) return <p className={styles.muted}>Se încarcă…</p>;
  return (
    <div className={styles.wrap}>
      <div className={styles.tabs} role="tablist" aria-label="Catalog public">
        {SUBTABS.map((t) => (
          <button key={t.id} type="button" role="tab" aria-selected={sub === t.id} className={sub === t.id ? styles.tabActive : styles.tab} onClick={() => setSub(t.id)}>
            {t.label}
          </button>
        ))}
      </div>
      {sub === "settings" ? <SettingsSection key={data.settings.updatedAt} data={data} reload={reload} /> : null}
      {sub === "items" ? <ItemsSection categories={activeCats} /> : null}
      {sub === "categories" ? <CategoriesSection categories={categories} reload={reload} /> : null}
      {sub === "packaging" ? <PackagingSection /> : null}
      {sub === "promos" ? <PromosSection categories={activeCats} /> : null}
    </div>
  );
}
