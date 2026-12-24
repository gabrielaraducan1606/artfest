// src/features/creators/collabs/CollabViews.jsx
//
// Artfest Creators 2a - componentele comune ale colaborărilor:
//   <CollabList>    listă cu filtre + paginare pe server (vânzător / influencer / Admin)
//   <CollabDetail>  detaliu: rezumat, produse, dovadă, clarificări, istoric, acțiuni permise,
//                   probleme raportate Adminului (părțile: doar ale lor; Adminul: toate + rezolvare)
// Acțiunile vin DOAR din `collaboration.actions` (calculate pe server) și trimit versiunea
// văzută; statusul nu se setează niciodată direct din interfață.

import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ChevronLeft, ChevronRight, ExternalLink, Flag, Info, MessageCircle, Package, UserRound } from "lucide-react";

import { api } from "../../../lib/api";
import { fieldErrors, formatLei, friendlyError } from "../creatorsLogic.js";
import { ConfirmDialog } from "../creatorsShared.jsx";
import {
  COLLAB_FILTERS,
  REPORT_BLOCKED_TEXT,
  formatDateTime,
  formatDay,
  issueCategoriesFor,
  listQuery,
  newRequestKey,
  nextStepText,
  statusView,
  validateIssue,
  validateProof,
} from "./collabLogic.js";
import styles from "./Collabs.module.css";

const cx = (...xs) => xs.filter(Boolean).join(" ");

export function StatusBadge({ status, label }) {
  const view = statusView(status);
  return <span className={cx(styles.badge, styles[`tone_${view.tone}`])}>{label || view.label}</span>;
}

function Avatar({ url, size = 44 }) {
  return url ? (
    <img className={styles.avatar} src={url} alt="" width={size} height={size} style={{ width: size, height: size }} loading="lazy" />
  ) : (
    <span className={cx(styles.avatar, styles.avatarPlaceholder)} style={{ width: size, height: size }} aria-hidden="true">
      <UserRound size={size / 2} />
    </span>
  );
}

/* ============================== listă ============================== */

export function CollabList({ role, apiBase, detailPath, empty, pageSize = 10 }) {
  const [status, setStatus] = useState("");
  const [issues, setIssues] = useState(""); // doar Admin: "open" = cu probleme raportate deschise
  const [page, setPage] = useState(1);
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError("");
    api(`${apiBase}?${listQuery({ status, page, pageSize, issues })}`)
      .then((res) => alive && setData(res))
      .catch((e) => alive && setError(friendlyError(e, "Nu am putut încărca colaborările.")))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [apiBase, status, page, pageSize, issues]);

  const choose = (value) => {
    setStatus(value);
    setPage(1);
  };
  const items = data?.items || [];
  const counterpart = (c) => (role === "INFLUENCER" ? { name: c.store.name, avatar: c.store.logoUrl } : { name: c.creator.displayName, avatar: c.creator.avatarUrl });

  return (
    <section aria-label="Colaborări" data-collab-list>
      <div className={styles.filters} role="group" aria-label="Filtrează după status">
        {COLLAB_FILTERS.map((f) => (
          <button key={f.value || "all"} type="button" className={cx(styles.filter, status === f.value && styles.filterActive)} aria-pressed={status === f.value} onClick={() => choose(f.value)}>
            {f.label}
          </button>
        ))}
        {role === "ADMIN" ? (
          <button
            type="button"
            className={cx(styles.filter, issues && styles.filterActive)}
            aria-pressed={Boolean(issues)}
            data-filter-issues
            onClick={() => {
              setIssues((v) => (v ? "" : "open"));
              setPage(1);
            }}
          >
            <Flag size={13} aria-hidden="true" style={{ verticalAlign: -2 }} /> Probleme raportate{data?.counts?.openIssues ? ` (${data.counts.openIssues})` : ""}
          </button>
        ) : null}
      </div>

      {error && (
        <p className={styles.alert} role="alert">
          {error}
        </p>
      )}

      {loading && !data ? (
        <div className={styles.list} aria-busy="true">
          <div className={styles.skeleton} />
          <div className={styles.skeleton} />
        </div>
      ) : items.length === 0 && !error ? (
        <div className={styles.empty}>{issues ? <span>Nicio problemă raportată deschisă.</span> : status ? <span>Nicio colaborare cu acest status.</span> : empty}</div>
      ) : (
        <ul className={styles.list} aria-busy={loading}>
          {items.map((c) => {
            const other = counterpart(c);
            return (
              <li key={c.id}>
                <Link className={styles.row} to={detailPath(c.id)} data-collab-row={c.id}>
                  <Avatar url={other.avatar} />
                  <span className={styles.rowMain}>
                    <span className={styles.rowTitle}>
                      {c.awaitingMe ? <span className={styles.dot} title="Așteaptă răspunsul tău" style={{ marginRight: 6 }} /> : null}
                      {role === "ADMIN" ? `${c.store.name} → ${c.creator.displayName}` : other.name}
                    </span>
                    <span className={cx(styles.small, styles.muted)}>
                      {c.products.length === 1 ? c.products[0].title : `${c.products.length} produse: ${c.products.map((p) => p.title).join(", ")}`}
                    </span>
                    <span className={cx(styles.small, styles.muted)}>
                      {c.formats.map((f) => f.label).join(" · ")}
                      {c.publishBy ? ` · publicare până la ${formatDay(c.publishBy)}` : ""}
                    </span>
                  </span>
                  <span className={styles.rowSide}>
                    <StatusBadge status={c.status} />
                    {c.openIssues ? (
                      <span className={cx(styles.badge, styles.tone_danger)} data-row-issue>
                        Problemă raportată
                      </span>
                    ) : null}
                    <span className={cx(styles.small, styles.muted)}>Trimisă {formatDay(c.createdAt)}</span>
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}

      {data && data.pages > 1 ? (
        <nav className={styles.pager} aria-label="Pagini">
          <button type="button" className={styles.btn} onClick={() => setPage((p) => Math.max(1, p - 1))} disabled={page <= 1 || loading}>
            <ChevronLeft size={16} aria-hidden="true" /> Înapoi
          </button>
          <span>
            Pagina {data.page} din {data.pages}
          </span>
          <button type="button" className={styles.btn} onClick={() => setPage((p) => p + 1)} disabled={page >= data.pages || loading}>
            Înainte <ChevronRight size={16} aria-hidden="true" />
          </button>
        </nav>
      ) : null}
    </section>
  );
}

/* ============================== detaliu ============================== */

// acțiunile cu confirmare: [cheia din actions, ruta, textele dialogului]
const DIALOGS = {
  accept: {
    allowed: "canAccept",
    label: "Acceptă colaborarea",
    title: "Accepți colaborarea?",
    confirm: "Acceptă",
    text: "Te angajezi să promovezi produsele în formatele cerute, până la termenul orientativ. Colaborarea este în schimbul produselor: nu se creează comenzi, facturi sau plăți.",
  },
  reject: { allowed: "canReject", label: "Refuză", title: "Refuzi cererea?", confirm: "Refuză", danger: true, reason: "optional", text: "Vânzătorul va fi notificat. Poți explica pe scurt motivul (opțional)." },
  start: {
    allowed: "canMarkStarted",
    label: "Am trimis produsele",
    title: "Confirmi că ai trimis produsele?",
    confirm: "Confirm",
    text: "Influencerul va fi notificat. Transportul este suportat de tine; Artfest nu generează AWB pentru colaborări în această etapă.",
  },
  complete: { allowed: "canComplete", label: "Confirmă finalizarea", title: "Confirmi finalizarea colaborării?", confirm: "Confirmă", text: "Colaborarea se va închide. Nu există comision Artfest pentru colaborările în schimbul produselor." },
  "request-revision": { allowed: "canRequestRevision", label: "Solicită completări", title: "Ce trebuie completat?", confirm: "Trimite", reason: "required", text: "Influencerul va primi mesajul tău și poate trimite din nou dovada." },
  cancel: { allowed: "canCancel", label: "Anulează colaborarea", title: "Anulezi colaborarea?", confirm: "Anulează colaborarea", danger: true, reason: "required", text: "Cealaltă parte va fi notificată. Acțiunea nu poate fi anulată." },
};

const ACTION_ORDER = {
  INFLUENCER: ["accept", "reject", "cancel"],
  VENDOR: ["start", "complete", "request-revision", "cancel"],
  ADMIN: ["cancel"],
};

export function CollabDetail({ role, apiBase, id, back }) {
  const [collab, setCollab] = useState(null);
  const [error, setError] = useState("");
  const [notFound, setNotFound] = useState(false);
  const [notice, setNotice] = useState("");
  const [dialog, setDialog] = useState(null); // cheia din DIALOGS
  const [reason, setReason] = useState("");
  const [dialogError, setDialogError] = useState("");
  const [busy, setBusy] = useState(false);
  const [proofOpen, setProofOpen] = useState(false);

  const load = useCallback(() => {
    return api(`${apiBase}/${encodeURIComponent(id)}`)
      .then((res) => {
        setCollab(res.collaboration);
        setNotFound(false);
      })
      .catch((e) => {
        if (e?.status === 404 || e?.status === 403) setNotFound(true);
        else setError(friendlyError(e, "Nu am putut încărca colaborarea."));
      });
  }, [apiBase, id]);

  useEffect(() => {
    load();
  }, [load]);

  const handleError = (e, setter = setError) => {
    const code = e?.data?.error;
    setter(friendlyError(e, "Acțiunea nu a reușit. Încearcă din nou."));
    // altcineva a acționat între timp: arătăm starea reală
    if (code === "version_conflict" || code === "invalid_transition") load();
  };

  async function runAction(key, extra = {}) {
    if (busy) return false;
    setBusy(true);
    setError("");
    setDialogError("");
    setNotice("");
    try {
      const url = role === "ADMIN" ? `${apiBase}/${encodeURIComponent(id)}/cancel` : `${apiBase}/${encodeURIComponent(id)}/${key}`;
      const res = await api(url, { method: "POST", body: { expectedVersion: collab.version, ...extra } });
      setCollab(res.collaboration);
      setNotice(`${statusView(res.collaboration.status).label}. Cealaltă parte a fost notificată.`);
      return true;
    } catch (e) {
      const fields = fieldErrors(e);
      if (fields.reason) setDialogError(fields.reason);
      else handleError(e, dialog ? setDialogError : setError);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function confirmDialog() {
    const spec = DIALOGS[dialog];
    const ok = await runAction(dialog, spec.reason ? { reason: reason.trim() || null } : {});
    if (ok) setDialog(null);
  }

  if (notFound) {
    return (
      <div className={styles.empty} style={{ marginTop: 12 }}>
        <strong>Colaborarea nu există sau nu ai acces la ea.</strong>
        {back}
      </div>
    );
  }
  if (!collab) {
    return error ? (
      <p className={styles.alert} role="alert" style={{ marginTop: 12 }}>
        {error}
      </p>
    ) : (
      <div className={styles.stack} aria-busy="true" style={{ marginTop: 12 }}>
        <div className={styles.skeleton} style={{ height: 120 }} />
        <div className={styles.skeleton} style={{ height: 220 }} />
      </div>
    );
  }

  const a = collab.actions || {};
  const spec = dialog ? DIALOGS[dialog] : null;
  const reasonRequired = spec?.reason === "required" && !(dialog === "cancel" && role === "VENDOR" && collab.status === "PENDING");
  const other = role === "INFLUENCER" ? { label: "Magazin", name: collab.store.name, avatar: collab.store.logoUrl } : { label: "Influencer", name: collab.creator.displayName, avatar: collab.creator.avatarUrl };
  const clarifications = (collab.events || []).filter((e) => e.type === "CLARIFICATION");
  const history = (collab.events || []).filter((e) => e.type !== "CLARIFICATION");
  const buttons = (ACTION_ORDER[role] || []).filter((key) => a[DIALOGS[key].allowed]);

  return (
    <div className={styles.stack} data-collab-detail={collab.status} style={{ marginTop: 10 }}>
      <section className={styles.panel} aria-labelledby="collab-title">
        <div className={styles.headRow}>
          <div className={styles.party}>
            <Avatar url={other.avatar} size={52} />
            <div style={{ minWidth: 0 }}>
              <span className={cx(styles.small, styles.muted)}>{role === "ADMIN" ? `${collab.store.name} → influencer` : other.label}</span>
              <h1 id="collab-title" className={styles.title} style={{ margin: 0, fontSize: 22 }}>
                {role === "ADMIN" ? collab.creator.displayName : other.name}
              </h1>
            </div>
          </div>
          <StatusBadge status={collab.status} />
        </div>
        <p className={styles.notice} data-next-step>
          <Info size={16} aria-hidden="true" style={{ flex: "0 0 auto", marginTop: 1 }} />
          <span>{role === "ADMIN" ? `Status: ${collab.statusLabel}.` : nextStepText(collab, role)}</span>
        </p>
        {notice && (
          <p className={styles.success} role="status">
            {notice}
          </p>
        )}
        {error && (
          <p className={styles.alert} role="alert">
            {error}
          </p>
        )}
        {buttons.length || a.canSubmitContent ? (
          <div className={styles.actions}>
            {a.canSubmitContent && (
              <button type="button" className={styles.btnPrimary} onClick={() => setProofOpen(true)} disabled={busy}>
                <ExternalLink size={16} aria-hidden="true" /> Adaugă dovada promovării
              </button>
            )}
            {buttons.map((key) => {
              const d = DIALOGS[key];
              const primary = key === "accept" || key === "start" || key === "complete";
              const label = key === "cancel" && role === "VENDOR" && collab.status === "PENDING" ? "Retrage cererea" : d.label;
              return (
                <button
                  key={key}
                  type="button"
                  className={primary ? styles.btnPrimary : d.danger ? styles.btnDanger : styles.btn}
                  disabled={busy}
                  data-collab-action={key}
                  onClick={() => {
                    setReason("");
                    setDialogError("");
                    setDialog(key);
                  }}
                >
                  {label}
                </button>
              );
            })}
          </div>
        ) : null}
      </section>

      {proofOpen && a.canSubmitContent ? (
        <ProofForm
          collab={collab}
          busy={busy}
          onCancel={() => setProofOpen(false)}
          onSubmit={async (values, setFields) => {
            if (busy) return;
            setBusy(true);
            setError("");
            try {
              const res = await api(`${apiBase}/${encodeURIComponent(id)}/submit-content`, { method: "POST", body: { expectedVersion: collab.version, ...values } });
              setCollab(res.collaboration);
              setProofOpen(false);
              setNotice("Dovada a fost trimisă. Vânzătorul a fost notificat.");
            } catch (e) {
              const fields = fieldErrors(e);
              if (Object.keys(fields).length) setFields(fields);
              else handleError(e);
            } finally {
              setBusy(false);
            }
          }}
        />
      ) : null}

      <div className={styles.layout}>
        <div className={styles.stack}>
          <section className={styles.panel} aria-labelledby="collab-brief">
            <h2 id="collab-brief" className={styles.panelTitle}>
              Detaliile colaborării
            </h2>
            <dl className={styles.dl}>
              <div>
                <dt>Tip</dt>
                <dd>În schimbul produselor (fără plată)</dd>
              </div>
              <div>
                <dt>Promovare dorită</dt>
                <dd>{collab.formats.map((f) => f.label).join(", ")}</dd>
              </div>
              <div>
                <dt>Termen orientativ</dt>
                <dd>{collab.publishBy ? formatDay(collab.publishBy) : "-"}</dd>
              </div>
              <div>
                <dt>Trimisă</dt>
                <dd>{formatDateTime(collab.createdAt)}</dd>
              </div>
            </dl>
            <div>
              <p className={styles.label} style={{ margin: "4px 0" }}>
                Descriere și așteptări
              </p>
              <p className={styles.text}>{collab.brief}</p>
            </div>
            {collab.notes ? (
              <div>
                <p className={styles.label} style={{ margin: "4px 0" }}>
                  Observații
                </p>
                <p className={styles.text}>{collab.notes}</p>
              </div>
            ) : null}
            {collab.closeReason ? (
              <p className={styles.message}>
                <strong>{collab.status === "REJECTED" ? "Motivul refuzului: " : "Motivul anulării: "}</strong>
                {collab.closeReason}
              </p>
            ) : null}
          </section>

          <section className={styles.panel} aria-labelledby="collab-products">
            <h2 id="collab-products" className={styles.panelTitle}>
              <Package size={16} aria-hidden="true" style={{ verticalAlign: -2 }} /> Produse propuse ({collab.products.length})
            </h2>
            <div className={styles.products}>
              {collab.products.map((p) => (
                <article key={p.productId} className={styles.product}>
                  {p.imageUrl ? <img className={styles.productImg} src={p.imageUrl} alt="" loading="lazy" /> : <span className={styles.productImg} aria-hidden="true" />}
                  <span className={styles.productTitle}>{p.title}</span>
                  {p.priceCents != null ? <span className={styles.muted}>{formatLei(p.priceCents)}</span> : null}
                  <Link to={`/produs/${encodeURIComponent(p.productId)}`} target="_blank" rel="noopener noreferrer" className={styles.small}>
                    Vezi produsul
                  </Link>
                </article>
              ))}
            </div>
            <span className={cx(styles.small, styles.muted)}>Produsele sunt cele din momentul trimiterii cererii. Transportul este suportat de vânzător.</span>
          </section>

          {collab.content ? (
            <section className={styles.panel} aria-labelledby="collab-proof">
              <h2 id="collab-proof" className={styles.panelTitle}>
                Dovada promovării
              </h2>
              <a href={collab.content.url} target="_blank" rel="noopener noreferrer nofollow" className={styles.btn} style={{ justifySelf: "start", maxWidth: "100%" }}>
                <ExternalLink size={16} aria-hidden="true" /> Deschide pe {collab.content.platformLabel}
              </a>
              <span className={cx(styles.small, styles.muted)} style={{ overflowWrap: "anywhere" }}>
                {collab.content.url}
              </span>
              {collab.content.note ? <p className={styles.text}>{collab.content.note}</p> : null}
              <span className={cx(styles.small, styles.muted)}>Trimisă {formatDateTime(collab.content.submittedAt)}. Linkul nu este verificat automat pe platformă.</span>
            </section>
          ) : null}
        </div>

        <div className={styles.stack}>
          <Clarifications role={role} collab={collab} items={clarifications} apiBase={apiBase} id={id} onUpdated={setCollab} onConflict={load} />

          <section className={styles.panel} aria-labelledby="collab-history">
            <h2 id="collab-history" className={styles.panelTitle}>
              Istoric
            </h2>
            <ol className={styles.timeline}>
              {history.map((e) => (
                <li key={e.id}>
                  <strong className={styles.small}>{e.label}</strong>
                  <span className={cx(styles.small, styles.muted)}>
                    {e.actorLabel} · {formatDateTime(e.createdAt)}
                  </span>
                  {e.message ? <p className={styles.message}>{e.message}</p> : null}
                </li>
              ))}
            </ol>
          </section>

          <IssuesPanel role={role} collab={collab} apiBase={apiBase} id={id} onUpdated={setCollab} />
        </div>
      </div>

      {spec ? (
        <ConfirmDialog
          title={spec.title}
          confirmLabel={spec.confirm}
          danger={spec.danger}
          busy={busy}
          confirmDisabled={reasonRequired && !reason.trim()}
          onConfirm={confirmDialog}
          onCancel={() => !busy && setDialog(null)}
        >
          <p style={{ margin: "0 0 10px" }}>{dialog === "cancel" && role === "VENDOR" && collab.status === "PENDING" ? "Influencerul va fi notificat că ai retras cererea." : spec.text}</p>
          {spec.reason ? (
            <div className={styles.field}>
              <label className={styles.label} htmlFor="collab-reason">
                {reasonRequired ? "Motiv" : "Motiv (opțional)"}
              </label>
              <textarea id="collab-reason" className={cx(styles.textarea, dialogError && styles.invalid)} maxLength={1000} value={reason} onChange={(e) => setReason(e.target.value)} aria-invalid={Boolean(dialogError)} />
            </div>
          ) : null}
          {dialogError ? (
            <p className={styles.fieldError} role="alert">
              {dialogError}
            </p>
          ) : null}
        </ConfirmDialog>
      ) : null}
    </div>
  );
}

function Clarifications({ role, collab, items, apiBase, id, onUpdated, onConflict }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const sending = useRef(false);
  const canWrite = role !== "ADMIN" && collab.actions?.canMessage;

  async function send(e) {
    e.preventDefault();
    if (sending.current) return;
    if (!text.trim()) {
      setError("Scrie mesajul.");
      return;
    }
    sending.current = true;
    setBusy(true);
    setError("");
    try {
      const res = await api(`${apiBase}/${encodeURIComponent(id)}/messages`, { method: "POST", body: { message: text.trim() } });
      onUpdated(res.collaboration);
      setText("");
    } catch (err) {
      setError(fieldErrors(err).message || friendlyError(err, "Mesajul nu a fost trimis."));
      if (err?.data?.error === "invalid_transition") onConflict();
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  if (!items.length && !canWrite) return null;
  return (
    <section className={styles.panel} aria-labelledby="collab-clarifications" data-clarifications>
      <h2 id="collab-clarifications" className={styles.panelTitle}>
        <MessageCircle size={16} aria-hidden="true" style={{ verticalAlign: -2 }} /> Clarificări
      </h2>
      {role === "INFLUENCER" && collab.status === "PENDING" ? (
        <span className={cx(styles.small, styles.muted)}>Poți pune întrebări înainte să decizi. Întrebarea nu înseamnă acceptarea colaborării.</span>
      ) : null}
      {items.length ? (
        <ol className={styles.timeline}>
          {items.map((m) => (
            <li key={m.id}>
              <span className={cx(styles.small, styles.muted)}>
                <strong>{m.actorLabel}</strong> · {formatDateTime(m.createdAt)}
              </span>
              <p className={styles.message}>{m.message}</p>
            </li>
          ))}
        </ol>
      ) : (
        <span className={cx(styles.small, styles.muted)}>Niciun mesaj încă.</span>
      )}
      {canWrite ? (
        <form className={styles.field} onSubmit={send}>
          <label className={styles.label} htmlFor="collab-message">
            Mesaj
          </label>
          <textarea
            id="collab-message"
            className={cx(styles.textarea, error && styles.invalid)}
            style={{ minHeight: 80 }}
            maxLength={1000}
            value={text}
            onChange={(e) => setText(e.target.value)}
            aria-invalid={Boolean(error)}
            aria-describedby="collab-message-hint"
          />
          <span id="collab-message-hint" className={styles.hint}>
            Nu trimite adresa, telefonul sau alte date personale în mesaje.
          </span>
          {error ? (
            <p className={styles.fieldError} role="alert">
              {error}
            </p>
          ) : null}
          <div className={styles.actions}>
            <button type="submit" className={styles.btn} disabled={busy}>
              {busy ? "Se trimite…" : "Trimite mesajul"}
            </button>
          </div>
        </form>
      ) : null}
    </section>
  );
}

/* ============================== probleme raportate ============================== */

function IssuesPanel({ role, collab, apiBase, id, onUpdated }) {
  const issues = collab.issues || [];
  const [open, setOpen] = useState(false);
  const canReport = role !== "ADMIN" && collab.actions?.canReport;
  // nimic de arătat: fără rapoarte proprii și fără posibilitatea de a raporta (ex. fereastra închisă)
  if (!issues.length && !canReport) return null;

  return (
    <section className={styles.panel} aria-labelledby="collab-issues" data-issues>
      <h2 id="collab-issues" className={styles.panelTitle}>
        <Flag size={16} aria-hidden="true" style={{ verticalAlign: -2 }} /> {role === "ADMIN" ? "Probleme raportate" : "Ai o problemă cu această colaborare?"}
      </h2>
      {role !== "ADMIN" ? (
        <span className={cx(styles.small, styles.muted)}>
          Dacă cealaltă parte nu își respectă angajamentul, anunță echipa Artfest. Raportul este văzut doar de echipă; cealaltă parte nu este notificată automat și nu se aplică
          penalizări automate.
        </span>
      ) : null}

      {issues.length ? (
        <ol className={styles.timeline}>
          {issues.map((i) => (
            <IssueItem key={i.id} issue={i} role={role} apiBase={apiBase} id={id} onUpdated={onUpdated} />
          ))}
        </ol>
      ) : null}

      {role !== "ADMIN" && !canReport && collab.reportBlockedReason ? <span className={cx(styles.small, styles.muted)}>{REPORT_BLOCKED_TEXT[collab.reportBlockedReason]}</span> : null}

      {canReport && !open ? (
        <div className={styles.actions}>
          <button type="button" className={styles.btn} onClick={() => setOpen(true)} data-report-open>
            <Flag size={15} aria-hidden="true" /> Raportează o problemă
          </button>
        </div>
      ) : null}
      {canReport && open ? (
        <ReportForm
          role={role}
          apiBase={apiBase}
          id={id}
          onCancel={() => setOpen(false)}
          onDone={(c) => {
            onUpdated(c);
            setOpen(false);
          }}
        />
      ) : null}
    </section>
  );
}

function IssueItem({ issue, role, apiBase, id, onUpdated }) {
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);

  async function resolve() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const res = await api(`${apiBase}/${encodeURIComponent(id)}/issues/${encodeURIComponent(issue.id)}/resolve`, { method: "POST", body: { resolution: text.trim() } });
      setConfirm(false);
      onUpdated(res.collaboration);
    } catch (e) {
      setConfirm(false);
      setError(fieldErrors(e).resolution || friendlyError(e, "Nu am putut salva răspunsul."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <li data-issue={issue.status}>
      <strong className={styles.small}>{issue.categoryLabel}</strong>
      <span className={cx(styles.small, styles.muted)}>
        {issue.reporterLabel} · {formatDateTime(issue.createdAt)} ·{" "}
        <span className={cx(styles.badge, issue.status === "OPEN" ? styles.tone_warning : styles.tone_success)}>{issue.statusLabel}</span>
      </span>
      <p className={styles.message}>{issue.description}</p>
      {issue.resolution ? (
        <p className={styles.text} style={{ margin: 0 }}>
          <strong>Răspunsul echipei Artfest: </strong>
          {issue.resolution}
        </p>
      ) : null}
      {role === "ADMIN" && issue.status === "OPEN" ? (
        <div className={styles.field} style={{ marginTop: 6 }}>
          <label className={styles.label} htmlFor={`resolve-${issue.id}`}>
            Răspuns pentru cel care a raportat
          </label>
          <textarea
            id={`resolve-${issue.id}`}
            className={cx(styles.textarea, error && styles.invalid)}
            style={{ minHeight: 70 }}
            maxLength={2000}
            value={text}
            onChange={(e) => setText(e.target.value)}
            aria-invalid={Boolean(error)}
          />
          <span className={styles.hint}>Fără penalizări automate. Dacă e nevoie, anulează colaborarea separat (cu motiv).</span>
          {error ? (
            <p className={styles.fieldError} role="alert">
              {error}
            </p>
          ) : null}
          <div className={styles.actions}>
            <button
              type="button"
              className={styles.btn}
              disabled={busy}
              data-issue-resolve
              onClick={() => {
                if (!text.trim()) return setError("Scrie răspunsul pentru cel care a raportat.");
                setError("");
                setConfirm(true);
              }}
            >
              Marchează ca analizată
            </button>
          </div>
        </div>
      ) : null}
      {confirm ? (
        <ConfirmDialog title="Închizi problema raportată?" confirmLabel="Închide problema" busy={busy} onConfirm={resolve} onCancel={() => !busy && setConfirm(false)}>
          Cel care a raportat va primi răspunsul tău ca notificare. Colaborarea nu se modifică.
        </ConfirmDialog>
      ) : null}
    </li>
  );
}

function ReportForm({ role, apiBase, id, onCancel, onDone }) {
  const [values, setValues] = useState({ category: "", description: "" });
  const [errors, setErrors] = useState({});
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  // aceeași cheie pentru retrimiterea aceluiași formular => fără rapoarte duplicate
  const [requestKey] = useState(newRequestKey);
  const sending = useRef(false);
  const categories = issueCategoriesFor(role);

  function review(e) {
    e.preventDefault();
    const local = validateIssue(values, role);
    setErrors(local);
    if (!Object.keys(local).length) setConfirm(true);
  }

  async function submit() {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    try {
      const res = await api(`${apiBase}/${encodeURIComponent(id)}/issues`, { method: "POST", body: { requestKey, category: values.category, description: values.description.trim() } });
      onDone(res.collaboration);
    } catch (e) {
      const fields = fieldErrors(e);
      setErrors(Object.keys(fields).length ? fields : { form: friendlyError(e, "Raportul nu a fost trimis. Încearcă din nou.") });
      setConfirm(false);
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return (
    <form className={styles.form} onSubmit={review} noValidate data-report-form>
      <div className={styles.field}>
        <label className={styles.label} htmlFor="issue-category">
          Ce s-a întâmplat?
        </label>
        <select
          id="issue-category"
          className={cx(styles.select, errors.category && styles.invalid)}
          value={values.category}
          onChange={(e) => setValues((v) => ({ ...v, category: e.target.value }))}
          aria-invalid={Boolean(errors.category)}
        >
          <option value="">Alege tipul problemei</option>
          {categories.map((c) => (
            <option key={c.value} value={c.value}>
              {c.label}
            </option>
          ))}
        </select>
        {errors.category ? <p className={styles.fieldError}>{errors.category}</p> : null}
      </div>
      <div className={styles.field}>
        <label className={styles.label} htmlFor="issue-description">
          Descriere
        </label>
        <textarea
          id="issue-description"
          className={cx(styles.textarea, errors.description && styles.invalid)}
          style={{ minHeight: 90 }}
          maxLength={2000}
          value={values.description}
          onChange={(e) => setValues((v) => ({ ...v, description: e.target.value }))}
          aria-invalid={Boolean(errors.description)}
          aria-describedby="issue-description-hint"
        />
        <span id="issue-description-hint" className={styles.hint}>
          Spune ce s-a convenit și ce nu s-a respectat. Nu include adrese, telefoane sau alte date personale.
        </span>
        {errors.description ? <p className={styles.fieldError}>{errors.description}</p> : null}
      </div>
      {errors.form ? (
        <p className={styles.alert} role="alert">
          {errors.form}
        </p>
      ) : null}
      <div className={styles.formFooter}>
        <button type="button" className={styles.btnGhost} onClick={onCancel} disabled={busy}>
          Renunță
        </button>
        <button type="submit" className={styles.btnPrimary} disabled={busy}>
          Trimite raportul
        </button>
      </div>
      {confirm ? (
        <ConfirmDialog title="Trimiți raportul către echipa Artfest?" confirmLabel="Trimite raportul" busy={busy} onConfirm={submit} onCancel={() => !busy && setConfirm(false)}>
          Echipa Artfest va analiza situația și îți va răspunde în această pagină. Colaborarea nu se modifică automat.
        </ConfirmDialog>
      ) : null}
    </form>
  );
}

const PROOF_PLATFORMS = [
  { value: "INSTAGRAM", label: "Instagram" },
  { value: "TIKTOK", label: "TikTok" },
  { value: "FACEBOOK", label: "Facebook" },
  { value: "YOUTUBE", label: "YouTube" },
  { value: "OTHER", label: "Altă platformă" },
];

function ProofForm({ collab, busy, onCancel, onSubmit }) {
  const [values, setValues] = useState({ contentUrl: collab.content?.url || "", contentPlatform: collab.content?.platform || "", contentNote: "" });
  const [errors, setErrors] = useState({});
  const set = (key) => (e) => setValues((v) => ({ ...v, [key]: e.target.value }));

  function submit(e) {
    e.preventDefault();
    const local = validateProof(values);
    setErrors(local);
    if (Object.keys(local).length) return;
    onSubmit({ contentUrl: values.contentUrl.trim(), contentPlatform: values.contentPlatform, contentNote: values.contentNote.trim() || null }, setErrors);
  }

  return (
    <form className={cx(styles.panel, styles.form)} onSubmit={submit} aria-labelledby="proof-title" noValidate data-proof-form>
      <h2 id="proof-title" className={styles.panelTitle}>
        Dovada promovării
      </h2>
      <div className={styles.field}>
        <label className={styles.label} htmlFor="proof-url">
          Link către postare, Reel, Story sau videoclip
        </label>
        <input id="proof-url" type="url" inputMode="url" className={cx(styles.input, errors.contentUrl && styles.invalid)} placeholder="https://" value={values.contentUrl} onChange={set("contentUrl")} aria-invalid={Boolean(errors.contentUrl)} />
        {errors.contentUrl ? <p className={styles.fieldError}>{errors.contentUrl}</p> : null}
      </div>
      <div className={styles.field}>
        <label className={styles.label} htmlFor="proof-platform">
          Platforma
        </label>
        <select id="proof-platform" className={cx(styles.select, errors.contentPlatform && styles.invalid)} value={values.contentPlatform} onChange={set("contentPlatform")} aria-invalid={Boolean(errors.contentPlatform)}>
          <option value="">Alege platforma</option>
          {PROOF_PLATFORMS.map((p) => (
            <option key={p.value} value={p.value}>
              {p.label}
            </option>
          ))}
        </select>
        {errors.contentPlatform ? <p className={styles.fieldError}>{errors.contentPlatform}</p> : null}
      </div>
      <div className={styles.field}>
        <label className={styles.label} htmlFor="proof-note">
          Descriere scurtă (opțional)
        </label>
        <textarea id="proof-note" className={cx(styles.textarea, errors.contentNote && styles.invalid)} style={{ minHeight: 80 }} maxLength={1000} value={values.contentNote} onChange={set("contentNote")} />
        {errors.contentNote ? <p className={styles.fieldError}>{errors.contentNote}</p> : null}
      </div>
      <div className={styles.formFooter}>
        <button type="button" className={styles.btnGhost} onClick={onCancel} disabled={busy}>
          Renunță
        </button>
        <button type="submit" className={styles.btnPrimary} disabled={busy}>
          {busy ? "Se trimite…" : "Trimite dovada"}
        </button>
      </div>
    </form>
  );
}
