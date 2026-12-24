// src/pages/Admin/AdminDesktop/tabs/AdminArtfestFairTab.jsx
//
// Admin -> Târg Artfest: înscrierile vendorilor (aprobare / respingere /
// retragere în numele vendorului / anularea participării aprobate + retur) și trimiterea MANUALĂ a invitației
// către toți vendorii activi. Invitația e idempotentă pe server
// (ArtfestBroadcastDelivery), deci butonul poate fi apăsat din nou fără să
// retrimită celor care au primit-o deja.

import { useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api } from "../../../../lib/api";
import shared from "../AdminDesktop.module.css";
import styles from "./AdminArtfestFairTab.module.css";
import AdminFairReceptionPanel from "./AdminFairReceptionPanel.jsx";
import AdminFairLabelsPanel from "./AdminFairLabelsPanel.jsx";
import ActivationInvitePanel from "./AdminFairActivationInvite.jsx";
import AdminFairPosPanel from "./AdminFairPosPanel.jsx";
import AdminFairSettlementsPanel from "./AdminFairSettlementsPanel.jsx";
import AdminFairDeliveryNotesPanel from "./AdminFairDeliveryNotesPanel.jsx";
import AdminFairCatalogPanel from "./AdminFairCatalogPanel.jsx";
import AdminFairReservationsPanel from "./AdminFairReservationsPanel.jsx";
import { CancelParticipationModal, Modal, RegistrationHistory, RegistrationReturns } from "./AdminFairCancellation.jsx";
import { CAUSE_LABEL } from "./adminFairCancellation.js";
import { TERMS_NOT_ACCEPTED_TEXT, termsAcceptanceView } from "./adminFairTerms.js";

const API = "/api/admin/artfest-fair";

const STATUS_LABEL = {
  SUBMITTED: "Trimisă",
  APPROVED: "Aprobată",
  REJECTED: "Respinsă",
  WITHDRAWN: "Retrasă",
  CANCELLED: "Anulată",
};

const STATUS_TONE = {
  SUBMITTED: styles.toneInfo,
  APPROVED: styles.toneSuccess,
  REJECTED: styles.toneDanger,
  WITHDRAWN: styles.toneMuted,
  CANCELLED: styles.toneDanger,
};

const TYPE_LABEL = {
  PARTICIPARE_FIZICA: "Fizic",
  PARTICIPARE_LA_DISTANTA: "La distanță",
};

const CONFIRM_TEXT = "Sigur vrei să trimiți invitația pentru Târgul Artfest tuturor vendorilor activi?";

function formatDate(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("ro-RO", { timeZone: "Europe/Bucharest" });
}

// starea magazinului ACUM (înscrierile existente nu se anulează automat); pauza e doar informativă
function StoreEligibility({ item }) {
  const e = item.storeEligibility;
  if (!e) return null;
  if (!e.eligible) return <span className={`${styles.badge} ${styles.toneDanger}`}>{e.label}</span>;
  if (e.storeState === "paused") return <span className={`${styles.badge} ${styles.toneMuted}`}>Magazin pe pauză</span>;
  return null;
}

function storeNames(item) {
  return item.stores?.map((s) => s.name).join(", ") || "—";
}

/* ===================== Invitație ===================== */

function InvitePanel() {
  const [preview, setPreview] = useState(null);
  const [status, setStatus] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const pollRef = useRef(null);

  const loadPreview = useCallback(async () => {
    try {
      const res = await api(`${API}/invite/preview`);
      setPreview(res);
      setStatus(res?.status || null);
      return res;
    } catch (e) {
      setError(e?.message || "Nu am putut calcula destinatarii.");
      return null;
    }
  }, []);

  const stopPolling = () => {
    if (pollRef.current) clearInterval(pollRef.current);
    pollRef.current = null;
  };

  const startPolling = useCallback(() => {
    stopPolling();
    pollRef.current = setInterval(async () => {
      try {
        const res = await api(`${API}/invite/status`);
        setStatus(res);
        if (!res?.running) {
          stopPolling();
          loadPreview();
        }
      } catch {
        stopPolling();
      }
    }, 1500);
  }, [loadPreview]);

  useEffect(() => {
    loadPreview().then((res) => {
      if (res?.status?.running) startPolling();
    });
    return stopPolling;
  }, [loadPreview, startPolling]);

  async function onSend() {
    if (busy || status?.running) return;
    setError("");
    setBusy(true);
    try {
      // numărul estimat e recalculat chiar înainte de confirmare
      const fresh = await loadPreview();
      if (!fresh) return;

      const toNotify = fresh.notifications?.toSend ?? 0;
      const toEmail = fresh.emails?.toSend ?? 0;

      if (!toNotify && !toEmail) {
        window.alert(
          `Toți cei ${fresh.eligibleVendors} vendori activi au primit deja invitația (sau nu au adresă de email). Nu este nimic de trimis.`
        );
        return;
      }

      const ok = window.confirm(
        `${CONFIRM_TEXT}\n\n` +
          `Vendori activi: ${fresh.eligibleVendors}\n` +
          `Notificări de trimis: ${toNotify}\n` +
          `Emailuri de trimis: ${toEmail}\n` +
          `Deja trimise (nu se retrimit): ${fresh.emails?.alreadySent ?? 0} emailuri, ${fresh.notifications?.alreadySent ?? 0} notificări`
      );
      if (!ok) return;

      const res = await api(`${API}/invite/send`, {
        method: "POST",
        body: { confirm: fresh.campaignKey },
      });
      setStatus(res?.status || null);
      startPolling();
    } catch (e) {
      if (e?.status === 409 && e?.data?.status) {
        setStatus(e.data.status);
        startPolling();
      }
      setError(e?.data?.message || e?.message || "Nu am putut porni trimiterea.");
    } finally {
      setBusy(false);
    }
  }

  const running = Boolean(status?.running);
  const progress = status?.current?.progress || null;
  const last = status?.last || null;
  const result = last?.result || null;

  return (
    <section className={styles.panel} aria-label="Invitația către vendori">
      <div className={styles.panelHead}>
        <div>
          <h3 className={styles.panelTitle}>Invitația către vendori</h3>
          <p className={shared.subtle}>
            Notificare în Artfest + email pentru fiecare vendor activ. Fiecare vendor primește cel mult o
            notificare și un email; la o nouă apăsare se trimite doar celor care nu au primit-o încă.
          </p>
        </div>
        <button type="button" className={styles.primaryBtn} onClick={onSend} disabled={busy || running}>
          {running ? "Se trimite…" : "Trimite invitația tuturor vendorilor"}
        </button>
      </div>

      {preview && (
        <ul className={styles.stats}>
          <li>
            <strong>{preview.eligibleVendors}</strong> vendori activi
          </li>
          <li>
            <strong>{preview.notifications?.toSend ?? 0}</strong> notificări de trimis
          </li>
          <li>
            <strong>{preview.emails?.toSend ?? 0}</strong> emailuri de trimis
            {preview.emails?.failedRetry ? ` (${preview.emails.failedRetry} reîncercări)` : ""}
          </li>
          <li>
            <strong>{preview.emails?.alreadySent ?? 0}</strong> emailuri deja trimise
          </li>
          {preview.emails?.unknown ? (
            <li title="Trimitere întreruptă - nu se retrimite automat">
              <strong>{preview.emails.unknown}</strong> emailuri cu status necunoscut
            </li>
          ) : null}
          {preview.emails?.noEmail ? (
            <li>
              <strong>{preview.emails.noEmail}</strong> vendori fără email
            </li>
          ) : null}
        </ul>
      )}

      {running && progress && (
        <p className={styles.progress} role="status">
          Se trimite: {progress.processed} / {progress.eligibleVendors} vendori procesați…
        </p>
      )}

      {!running && result && (
        <div className={styles.result} role="status">
          <strong>Rezultatul ultimei trimiteri ({formatDate(last.finishedAt)})</strong>
          <span>{result.notificationsSent} notificări trimise</span>
          <span>{result.emailsSent} emailuri trimise</span>
          <span>{result.skippedVendors} deja trimise / skip</span>
          <span>{result.errors} erori</span>
          {result.emailsUnknown ? <span>{result.emailsUnknown} emailuri cu status necunoscut (nu se retrimit)</span> : null}
          {result.emailsNoAddress ? <span>{result.emailsNoAddress} vendori fără email</span> : null}
          {last.error ? <span className={styles.errorText}>Oprită cu eroare: {last.error}</span> : null}
        </div>
      )}

      {error && <div className={shared.error}>{error}</div>}
    </section>
  );
}

/* ===================== Detalii / respingere ===================== */

function DetailRow({ label, children }) {
  return (
    <div className={styles.detailRow}>
      <dt>{label}</dt>
      <dd>{children || "—"}</dd>
    </div>
  );
}

// valorile salvate la înscriere; IP-ul și browserul sunt doar pentru Admin (vendorul nu le primește)
function TermsAcceptance({ item }) {
  const terms = termsAcceptanceView(item);
  return (
    <section className={styles.detailSection} aria-label="Acceptarea regulamentului">
      <h4>Acceptarea regulamentului</h4>
      <dl className={styles.details}>
        <DetailRow label="Versiune acceptată">
          {terms.accepted ? (
            terms.href ? (
              <a href={terms.href} target="_blank" rel="noopener noreferrer">
                {terms.version}
              </a>
            ) : (
              terms.version
            )
          ) : (
            TERMS_NOT_ACCEPTED_TEXT
          )}
        </DetailRow>
        <DetailRow label="Acceptat la">{terms.acceptedAt ? formatDate(terms.acceptedAt) : null}</DetailRow>
        <DetailRow label="IP">{terms.ip}</DetailRow>
        <DetailRow label="Browser / user agent">{terms.ua}</DetailRow>
      </dl>
    </section>
  );
}

const units = (n) => `${n} ${n === 1 ? "bucată" : "bucăți"}`;
const products = (n) => `${n} ${n === 1 ? "produs" : "produse"}`;

// inventarul participantului: trimise vs netrimise (linii + bucăți declarate)
function InventoryCell({ inventory }) {
  const inv = inventory || {};
  if (!inv.submittedLines && !inv.draftLines) return "—";
  return (
    <span className={styles.inventoryCell}>
      <span>Trimise: {inv.submittedLines} ({inv.submittedQty} buc.)</span>
      <span className={inv.draftLines ? styles.inventoryDraft : undefined}>
        Netrimise: {inv.draftLines} ({inv.draftQty} buc.)
      </span>
    </span>
  );
}

/*
 * Inventarul în detaliile înscrierii + trimiterea produselor netrimise de către Admin.
 * Backendul trimite DOAR liniile netrimise, cu aceleași validări și aceeași rezervare
 * a stocului online ca trimiterea vendorului; dacă lista s-a schimbat, refuză.
 */
function RegistrationInventory({ item, onChanged }) {
  const inv = item.inventory || {};
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [problems, setProblems] = useState([]);
  const [done, setDone] = useState("");

  async function submitDrafts() {
    const ok = window.confirm(
      `Trimiți în inventarul târgului ${products(inv.draftLines)} netrimise (${units(inv.draftQty)}) ale participantului „${item.vendorName || "—"}”?\n\n` +
        "Se aplică aceleași verificări ca la trimiterea făcută de participant, iar pentru produsele din catalog se rezervă stocul online. " +
        "Produsele deja trimise sau recepționate nu se modifică. Nu se emite niciun aviz, termenul nu se schimbă și participantul nu poate edita din nou inventarul."
    );
    if (!ok) return;
    setBusy(true);
    setError("");
    setProblems([]);
    setDone("");
    try {
      const res = await api(`${API}/registrations/${encodeURIComponent(item.id)}/inventory/submit-drafts`, {
        method: "POST",
        body: { expectedLines: inv.draftLines, expectedQty: inv.draftQty },
      });
      setDone(`Au fost trimise ${products(res.submitted)} (${units(res.submittedQty)}).`);
      if (res.item) onChanged?.(res.item);
    } catch (e) {
      setError(e?.data?.message || e?.message || "Trimiterea nu a reușit.");
      setProblems(Array.isArray(e?.data?.problems) ? e.data.problems : []);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={styles.detailSection} aria-label="Inventarul participantului">
      <h4>Inventar</h4>
      <dl className={styles.details}>
        <DetailRow label="Produse trimise">{String(inv.submittedLines ?? 0)}</DetailRow>
        <DetailRow label="Produse netrimise">{String(inv.draftLines ?? 0)}</DetailRow>
        <DetailRow label="Cantități trimise">{units(inv.submittedQty ?? 0)}</DetailRow>
        <DetailRow label="Cantități netrimise">{units(inv.draftQty ?? 0)}</DetailRow>
      </dl>
      {item.actions?.canSubmitDrafts && (
        <div className={styles.actions}>
          <button type="button" className={styles.successBtn} onClick={submitDrafts} disabled={busy}>
            {busy ? "Se trimite…" : "Trimite produsele netrimise"}
          </button>
        </div>
      )}
      {done && (
        <p className={shared.subtle} role="status">
          {done}
        </p>
      )}
      {error && (
        <div className={shared.error} role="alert">
          {error}
          {problems.length > 0 && (
            <ul>
              {problems.map((p) => (
                <li key={p.id || p.title}>{p.title || p.id}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

function RegistrationDetails({ item, onClose, onChanged }) {
  const cancellation = item.cancellation;
  return (
    <Modal title={`Înscriere - ${item.vendorName || "vendor"}`} onClose={onClose} wide>
      <dl className={styles.details}>
        <DetailRow label="Status">{statusLabel(item)}</DetailRow>
        <DetailRow label="Vendor">{item.vendorName}</DetailRow>
        <DetailRow label="Magazin">
          {storeNames(item)} <StoreEligibility item={item} />
        </DetailRow>
        {item.storeEligibility?.eligible === false && (
          <DetailRow label="Eligibilitate">
            Magazinul nu mai îndeplinește condițiile ({item.storeEligibility.label.toLowerCase()}). Înscrierea nu a fost
            anulată automat; nu poate fi aprobată cât timp situația rămâne așa.
          </DetailRow>
        )}
        <DetailRow label="Persoană de contact">{item.contactName}</DetailRow>
        <DetailRow label="Telefon">{item.contactPhone}</DetailRow>
        <DetailRow label="Email">{item.contactEmail}</DetailRow>
        <DetailRow label="Tip participare">{TYPE_LABEL[item.participationType] || item.participationType}</DetailRow>
        <DetailRow label="Tipuri de produse">{item.productTypes?.join(", ")}</DetailRow>
        <DetailRow label="Număr estimativ">{item.estimatedProductCount}</DetailRow>
        <DetailRow label="Observații">{item.notes}</DetailRow>
        <DetailRow label="Data înscrierii">{formatDate(item.submittedAt)}</DetailRow>
        <DetailRow label="Verificată la">{item.reviewedAt ? formatDate(item.reviewedAt) : null}</DetailRow>
        <DetailRow label="Motiv intern respingere">{item.rejectionReason}</DetailRow>
        <DetailRow label="Retrasă la">{item.withdrawnAt ? formatDate(item.withdrawnAt) : null}</DetailRow>
        {item.withdrawal && (
          <>
            <DetailRow label="Retrasă de">
              {item.withdrawal.byAdmin ? `admin${item.withdrawal.byName ? ` (${item.withdrawal.byName})` : ""}` : "vendor"}
            </DetailRow>
            <DetailRow label="Notă internă retragere">{item.withdrawal.note}</DetailRow>
          </>
        )}
        {cancellation && (
          <>
            <DetailRow label="Anulată la">{formatDate(cancellation.at)}</DetailRow>
            <DetailRow label="Cauza anulării">{CAUSE_LABEL[cancellation.cause] || cancellation.cause}</DetailRow>
            <DetailRow label="Motiv intern anulare">{cancellation.reason}</DetailRow>
            <DetailRow label="Mesaj pentru vendor">{cancellation.messageForVendor || "mesajul standard"}</DetailRow>
            <DetailRow label="Produse deja expediate la anulare">{cancellation.goodsShipped ? "da" : "nu"}</DetailRow>
            <DetailRow label="Taxa de participare">{cancellation.rules?.feeRuleText}</DetailRow>
            <DetailRow label="Costul returului">{cancellation.rules?.returnCostText}</DetailRow>
          </>
        )}
      </dl>

      <TermsAcceptance item={item} />

      {(item.status === "APPROVED" || item.inventory?.submittedLines > 0 || item.inventory?.draftLines > 0) && (
        <RegistrationInventory item={item} onChanged={onChanged} />
      )}

      <section className={styles.detailSection} aria-label="Istoricul deciziilor">
        <h4>Istoric</h4>
        <RegistrationHistory registrationId={item.id} />
      </section>

      {(item.status === "CANCELLED" || item.status === "APPROVED") && (
        <section className={styles.detailSection} aria-label="Retururi către vendor">
          <RegistrationReturns registration={item} />
        </section>
      )}
    </Modal>
  );
}

// eticheta statusului: o retragere făcută din Admin apare ca „Retrasă de admin”
function statusLabel(item) {
  if (item.status === "WITHDRAWN" && item.withdrawal?.byAdmin) return "Retrasă de admin";
  return STATUS_LABEL[item.status] || item.status;
}

/*
 * „Retrage înscrierea” din Admin (vendorul a anunțat că nu mai participă).
 * Înainte de confirmare reîncarcă înscrierea și arată situația ei; retragerea e
 * permisă doar când serverul o permite (aceleași reguli ca la vendor). Nu face
 * rambursări, nu anulează facturi, nu modifică inventarul și nu trimite emailuri.
 */
function WithdrawModal({ item: initial, fairTitle, onClose, onDone, onStale }) {
  const [item, setItem] = useState(initial);
  const [fresh, setFresh] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // un singur POST chiar și la dublu click (serverul oricum acceptă o singură retragere)
  const sending = useRef(false);

  useEffect(() => {
    let cancelled = false;
    api(`${API}/registrations/${encodeURIComponent(initial.id)}`)
      .then((res) => {
        if (cancelled || !res?.item) return;
        setItem(res.item);
        setFresh(true);
      })
      .catch((e) => {
        if (!cancelled) setError(e?.data?.message || e?.message || "Nu am putut reîncărca înscrierea.");
      });
    return () => {
      cancelled = true;
    };
  }, [initial.id]);

  const inv = item.inventory || {};
  const canWithdraw = Boolean(item.actions?.canWithdraw);

  async function confirm() {
    if (sending.current || !canWithdraw) return;
    sending.current = true;
    setBusy(true);
    setError("");
    try {
      const res = await api(`${API}/registrations/${encodeURIComponent(item.id)}/withdraw`, {
        method: "POST",
        body: { note: note.trim() || null },
      });
      onDone(res?.item || null);
    } catch (e) {
      setError(e?.data?.message || e?.message || "Retragerea nu a reușit.");
      sending.current = false;
      setBusy(false);
      // starea s-a schimbat între timp (ex. vendorul a retras singur) => reîncărcăm lista
      if (e?.status === 409) onStale();
    }
  }

  return (
    <Modal
      title={`Retrage înscrierea - ${item.vendorName || "vendor"}`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className={styles.ghostBtn} onClick={onClose} disabled={busy}>
            Renunță
          </button>
          <button
            type="button"
            className={styles.dangerBtn}
            onClick={confirm}
            disabled={busy || !fresh || !canWithdraw}
          >
            {busy ? "Se retrage…" : "Retrage înscrierea"}
          </button>
        </>
      }
    >
      <p>
        Retragi înscrierea vendorului <strong>„{item.vendorName || "—"}”</strong> la <strong>{fairTitle || "Târgul Artfest"}</strong>?
      </p>
      <dl className={styles.details}>
        <DetailRow label="Status actual">{statusLabel(item)}</DetailRow>
        <DetailRow label="Produse recepționate">
          {inv.receivedLines ? `${products(inv.receivedLines)} (${units(inv.receivedQty || 0)})` : "niciunul"}
        </DetailRow>
        <DetailRow label="Produse trimise, nerecepționate">
          {String(Math.max(0, (inv.activeLines || 0) - (inv.receivedLines || 0)))}
        </DetailRow>
        <DetailRow label="Produse netrimise (ciornă)">
          {inv.draftLines ? `${products(inv.draftLines)} - rămân neschimbate` : "niciunul"}
        </DetailRow>
        <DetailRow label="Taxa de participare">
          Plata taxei nu este înregistrată în aplicație. Verific-o separat; retragerea nu face nicio rambursare.
        </DetailRow>
      </dl>

      {fresh && !canWithdraw && (
        <div className={shared.error} role="alert">
          {inv.activeLines > 0
            ? "Participantul are produse trimise sau recepționate, așa că înscrierea nu poate fi retrasă. Folosește „Anulează participarea” cu cauza „La cererea vendorului” (include returul produselor)."
            : `Statusul înscrierii (${statusLabel(item).toLowerCase()}) nu mai permite retragerea.`}
        </div>
      )}

      <div className={styles.result} role="note">
        <strong>Ce se întâmplă</strong>
        <span>Înscrierea devine „Retrasă” și rămâne în istoric, cu data și autorul retragerii.</span>
        <span>Nu se fac rambursări, nu se anulează facturi, nu se modifică inventarul și nu se trimit emailuri.</span>
        <span className={shared.subtle}>Vendorul se poate înscrie din nou cât timp înscrierile sunt deschise.</span>
      </div>

      <label className={styles.field}>
        <span>Notă internă (opțional, nu este afișată vendorului)</span>
        <textarea
          rows={3}
          maxLength={2000}
          value={note}
          placeholder="Vânzătorul a confirmat că nu mai participă"
          onChange={(e) => setNote(e.target.value)}
          disabled={busy}
        />
      </label>

      {error && <div className={shared.error}>{error}</div>}
    </Modal>
  );
}

function RejectModal({ item, onClose, onConfirm, busy }) {
  const [reason, setReason] = useState("");
  return (
    <Modal
      title={`Respinge înscrierea - ${item.vendorName || "vendor"}`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className={styles.ghostBtn} onClick={onClose} disabled={busy}>
            Renunță
          </button>
          <button type="button" className={styles.dangerBtn} onClick={() => onConfirm(reason)} disabled={busy}>
            {busy ? "Se respinge…" : "Respinge"}
          </button>
        </>
      }
    >
      <label className={styles.field}>
        <span>Motiv intern (opțional, nu este afișat vendorului)</span>
        <textarea rows={4} maxLength={2000} value={reason} onChange={(e) => setReason(e.target.value)} />
      </label>
    </Modal>
  );
}

/* ===================== Tab ===================== */

function RegistrationsSection() {
  const [items, setItems] = useState([]);
  const [counts, setCounts] = useState({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [typeFilter, setTypeFilter] = useState("");
  const [details, setDetails] = useState(null);
  const [rejecting, setRejecting] = useState(null);
  const [cancelling, setCancelling] = useState(null);
  const [withdrawing, setWithdrawing] = useState(null);
  const [fairTitle, setFairTitle] = useState("");
  const [busyId, setBusyId] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const params = new URLSearchParams();
      if (statusFilter) params.set("status", statusFilter);
      if (typeFilter) params.set("participationType", typeFilter);
      const qs = params.toString();
      const res = await api(`${API}/registrations${qs ? `?${qs}` : ""}`);
      setItems(Array.isArray(res?.items) ? res.items : []);
      setCounts(res?.counts || {});
      setFairTitle(res?.fair?.title || "");
    } catch (e) {
      setError(e?.message || "Nu am putut încărca înscrierile.");
    } finally {
      setLoading(false);
    }
  }, [statusFilter, typeFilter]);

  useEffect(() => {
    load();
  }, [load]);

  // link direct din notificare: /admin?tab=artfestFair&registration=<id> => detaliile înscrierii
  const [searchParams, setSearchParams] = useSearchParams();
  const linkedRegistration = searchParams.get("registration");
  useEffect(() => {
    if (!linkedRegistration) return undefined;
    let cancelled = false;
    api(`${API}/registrations/${encodeURIComponent(linkedRegistration)}`)
      .then((res) => {
        if (!cancelled && res?.item) setDetails(res.item);
      })
      .catch((e) => {
        if (!cancelled) setError(e?.data?.message || e?.message || "Înscrierea din notificare nu a fost găsită.");
      });
    return () => {
      cancelled = true;
    };
  }, [linkedRegistration]);

  function closeDetails() {
    setDetails(null);
    if (linkedRegistration) {
      const next = new URLSearchParams(searchParams);
      next.delete("registration");
      setSearchParams(next, { replace: true });
    }
  }

  async function review(item, action, reason = null) {
    setBusyId(item.id);
    setError("");
    try {
      const res = await api(`${API}/registrations/${encodeURIComponent(item.id)}/${action}`, {
        method: "POST",
        body: action === "reject" ? { reason } : {},
      });
      setItems((prev) => prev.map((row) => (row.id === item.id ? res.item : row)));
      setRejecting(null);
      load();
    } catch (e) {
      setError(e?.data?.message || e?.message || "Acțiunea nu a reușit.");
    } finally {
      setBusyId(null);
    }
  }

  function onApprove(item) {
    if (!window.confirm(`Aprobi participarea vendorului „${item.vendorName || "—"}” la târg?`)) return;
    review(item, "approve");
  }

  const total = Object.values(counts).reduce((sum, n) => sum + n, 0);

  return (
    <>
      <InvitePanel />
      <ActivationInvitePanel />

      <div className={styles.toolbar}>
        <h3 className={styles.panelTitle}>
          Înscrieri ({total}
          {total
            ? `: ${Object.entries(STATUS_LABEL)
                .filter(([key]) => counts[key])
                .map(([key, label]) => `${counts[key]} ${label.toLowerCase()}`)
                .join(", ")}`
            : ""}
          )
        </h3>
        <div className={styles.filters}>
          <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} aria-label="Filtru status">
            <option value="">Toate statusurile</option>
            {Object.entries(STATUS_LABEL).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          <select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)} aria-label="Filtru tip participare">
            <option value="">Toate tipurile</option>
            {Object.entries(TYPE_LABEL).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </div>
      </div>

      {error && <div className={shared.error}>{error}</div>}

      {!items.length ? (
        <p className={shared.subtle}>{loading ? "Se încarcă…" : "Nu există înscrieri."}</p>
      ) : (
        <div className={shared.tableWrapper}>
          <table className={shared.table}>
            <thead>
              <tr>
                <th>Vendor</th>
                <th>Magazin</th>
                <th>Contact</th>
                <th>Telefon</th>
                <th>Email</th>
                <th>Tip participare</th>
                <th>Nr. estimat produse</th>
                <th>Data înscrierii</th>
                <th>Status</th>
                <th>Inventar</th>
                <th>Observații</th>
                <th>Acțiuni</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => {
                // REJECTED doar pentru înscrieri neaprobate; o participare aprobată se anulează separat
                const canApprove = item.actions?.canApprove ?? (item.status === "SUBMITTED" || item.status === "REJECTED");
                const canReject = item.actions?.canReject ?? item.status === "SUBMITTED";
                const canCancel = item.actions?.canCancel ?? item.status === "APPROVED";
                // butonul apare pe orice înscriere activă; fereastra arată situația și dacă retragerea e permisă
                const showWithdraw = item.status === "SUBMITTED" || item.status === "APPROVED";
                const busy = busyId === item.id;
                return (
                  <tr key={item.id}>
                    <td>{item.vendorName || "—"}</td>
                    <td>
                      {storeNames(item)} <StoreEligibility item={item} />
                    </td>
                    <td>{item.contactName}</td>
                    <td>{item.contactPhone}</td>
                    <td>{item.contactEmail}</td>
                    <td>{TYPE_LABEL[item.participationType] || item.participationType}</td>
                    <td>{item.estimatedProductCount ?? "—"}</td>
                    <td>{formatDate(item.submittedAt)}</td>
                    <td>
                      <span className={`${styles.badge} ${STATUS_TONE[item.status] || ""}`}>
                        {statusLabel(item)}
                      </span>
                    </td>
                    <td>
                      <InventoryCell inventory={item.inventory} />
                    </td>
                    <td className={styles.notes} title={item.notes || ""}>
                      {item.notes || "—"}
                    </td>
                    <td>
                      <div className={styles.actions}>
                        <button type="button" className={styles.ghostBtn} onClick={() => setDetails(item)}>
                          Vezi detalii
                        </button>
                        {item.status !== "CANCELLED" && (
                          <button
                            type="button"
                            className={styles.successBtn}
                            onClick={() => onApprove(item)}
                            disabled={!canApprove || busy}
                            title={item.storeEligibility?.eligible === false ? `Nu se poate aproba: ${item.storeEligibility.label}` : undefined}
                          >
                            Aprobă
                          </button>
                        )}
                        {canCancel ? (
                          <button
                            type="button"
                            className={styles.dangerBtn}
                            onClick={() => setCancelling(item)}
                            disabled={busy}
                          >
                            Anulează participarea
                          </button>
                        ) : (
                          item.status !== "CANCELLED" && (
                            <button
                              type="button"
                              className={styles.dangerBtn}
                              onClick={() => setRejecting(item)}
                              disabled={!canReject || busy}
                            >
                              Respinge
                            </button>
                          )
                        )}
                        {showWithdraw && (
                          <button
                            type="button"
                            className={styles.ghostBtn}
                            onClick={() => setWithdrawing(item)}
                            disabled={busy}
                            title={
                              item.actions?.canWithdraw === false
                                ? "Are produse trimise sau recepționate: folosește „Anulează participarea”"
                                : "Vendorul a anunțat că nu mai participă"
                            }
                          >
                            Retrage înscrierea
                          </button>
                        )}
                        {item.status === "CANCELLED" && (
                          <button type="button" className={styles.ghostBtn} onClick={() => setDetails(item)}>
                            Istoric și retur
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {details && (
        <RegistrationDetails
          item={details}
          onClose={closeDetails}
          onChanged={(next) => {
            setDetails(next);
            setItems((prev) => prev.map((row) => (row.id === next.id ? next : row)));
          }}
        />
      )}
      {rejecting && (
        <RejectModal
          item={rejecting}
          busy={busyId === rejecting.id}
          onClose={() => setRejecting(null)}
          onConfirm={(reason) => review(rejecting, "reject", reason)}
        />
      )}
      {withdrawing && (
        <WithdrawModal
          item={withdrawing}
          fairTitle={fairTitle}
          onClose={() => setWithdrawing(null)}
          onStale={load}
          onDone={(next) => {
            setWithdrawing(null);
            if (next) setItems((prev) => prev.map((row) => (row.id === next.id ? next : row)));
            load();
          }}
        />
      )}
      {cancelling && (
        <CancelParticipationModal
          item={cancelling}
          onClose={() => setCancelling(null)}
          onDone={(next) => {
            setCancelling(null);
            if (next) setItems((prev) => prev.map((row) => (row.id === next.id ? next : row)));
            load();
          }}
        />
      )}
    </>
  );
}

/* ===================== Tab: Înscrieri | Recepție produse ===================== */

const SECTIONS = [
  { id: "registrations", label: "Înscrieri și invitație" },
  { id: "reception", label: "Recepție produse" },
  { id: "delivery-notes", label: "Avize" },
  { id: "labels", label: "Etichete" },
  { id: "pos", label: "POS / Vânzare" },
  { id: "settlements", label: "Deconturi" },
  { id: "reservations", label: "Rezervări online" },
  { id: "catalog", label: "Catalog public" },
];

export default function AdminArtfestFairTab() {
  const [searchParams, setSearchParams] = useSearchParams();
  const section = SECTIONS.some((s) => s.id === searchParams.get("section")) ? searchParams.get("section") : "registrations";

  function select(id) {
    const next = new URLSearchParams(searchParams);
    if (id === "registrations") next.delete("section");
    else next.set("section", id);
    setSearchParams(next, { replace: true });
  }

  return (
    <>
      <div className={styles.sections} role="tablist" aria-label="Târg Artfest">
        {SECTIONS.map((s) => (
          <button
            key={s.id}
            type="button"
            role="tab"
            aria-selected={section === s.id}
            className={`${styles.sectionBtn} ${section === s.id ? styles.sectionBtnActive : ""}`}
            onClick={() => select(s.id)}
          >
            {s.label}
          </button>
        ))}
      </div>
      {section === "reception" ? (
        <AdminFairReceptionPanel />
      ) : section === "delivery-notes" ? (
        <AdminFairDeliveryNotesPanel />
      ) : section === "labels" ? (
        <AdminFairLabelsPanel />
      ) : section === "pos" ? (
        <AdminFairPosPanel />
      ) : section === "settlements" ? (
        <AdminFairSettlementsPanel />
      ) : section === "reservations" ? (
        <AdminFairReservationsPanel />
      ) : section === "catalog" ? (
        <AdminFairCatalogPanel />
      ) : (
        <RegistrationsSection />
      )}
    </>
  );
}
