// Starea domeniilor proprii, pentru furnizor (doar citire): conectarea, certificatul SSL, expirarea, erorile
// și, până la conectare, înregistrările DNS de adăugat la furnizorul lui DNS. Datele vin din
// GET /api/vendors/me/plan-services (câmpul `domains`, backend: domainService.vendorDomainsView).
// Artfest nu modifică DNS-ul furnizorului; textul o spune explicit.
import { useState } from "react";
import { api } from "../../lib/api.js";
import styles from "./PlanServices.module.css";

const STATE_TEXT = {
  live: "Magazinul este public pe acest domeniu.",
  suspended: "Magazinul este temporar indisponibil pe domeniu. Configurația, produsele și comenzile sunt păstrate.",
  not_live: "Magazinul nu este încă public pe acest domeniu.",
};
const SUSPENDED_TEXT = {
  plan: "Abonamentul activ nu include publicarea pe domeniu propriu. Revine automat odată cu abonamentul Pro sau Business.",
  plan_store_limit: "Planul actual include mai puține magazine pe domeniu propriu. Revine automat la trecerea pe Business.",
};
const day = (d) => (d ? new Date(d).toLocaleDateString("ro-RO") : "-");

export default function VendorDomainStatus({ domains, onChanged }) {
  const [keep, setKeep] = useState({ busy: null, error: "", done: "" });
  if (!domains?.length) return null;
  // alegerea are sens doar când planul permite mai puține magazine decât domeniile aprobate
  const limited = domains.some((d) => d.suspendedReason === "plan_store_limit");
  const keepActive = async (d) => {
    setKeep({ busy: d.id, error: "", done: "" });
    try {
      await api(`/api/vendors/me/plan-services/domains/${encodeURIComponent(d.id)}/keep-active`, { method: "POST" });
      setKeep({ busy: null, error: "", done: `${d.hostname} rămâne magazinul activ. Celelalte sunt suspendate, fără pierderea datelor.` });
      onChanged?.();
    } catch (err) {
      setKeep({ busy: null, error: err?.message || "Alegerea nu a putut fi salvată.", done: "" });
    }
  };
  return (
    <div aria-label="Domeniile tale" data-testid="vendor-domains">
      <h3>Domeniile tale</h3>
      {limited && (
        <p className={styles.muted} role="status">
          Planul tău include mai puține magazine pe domeniu propriu. Alege mai jos ce magazin rămâne public; dacă nu alegi, rămâne
          primul aprobat. Celelalte se păstrează integral și revin automat la un plan cu mai multe magazine.
        </p>
      )}
      {keep.done && <p role="status">{keep.done}</p>}
      {keep.error && <p role="alert">{keep.error}</p>}
      {domains.map((d) => (
        <div key={d.id} style={{ borderTop: "1px solid #e5e7eb", paddingTop: 8, marginTop: 8 }}>
          <p>
            <strong>{d.hostname}</strong>
            {d.store ? ` · ${d.store.name}` : ""} · {d.stageLabel}
            {d.simulated ? " · domeniu de test" : ""}
          </p>
          <p className={styles.muted} role="status">
            {STATE_TEXT[d.state]} {d.state === "suspended" ? SUSPENDED_TEXT[d.suspendedReason] || "" : ""}
          </p>
          <ul className={styles.muted}>
            <li>Conectare: {d.connection.label}</li>
            <li>Certificat SSL: {d.connection.ssl === "issued" && d.connection.https === "ok" ? "valid" : "în așteptare"}</li>
            <li>
              Expiră la: {day(d.expiresAt)}
              {d.expiresInDays != null && d.expiresInDays <= 30 ? ` (în ${Math.max(0, d.expiresInDays)} zile)` : ""}
            </li>
            {d.connection.checkedAt && <li>Ultima verificare: {new Date(d.connection.checkedAt).toLocaleString("ro-RO")}</li>}
          </ul>
          {d.error && <p role="alert">{d.error}</p>}
          {d.ownedByVendor && <p className={styles.muted}>Domeniu deținut de tine: reînnoirea lui rămâne la registrarul tău.</p>}
          {limited && d.canKeepActive && d.state !== "live" && (
            <button type="button" className={styles.primary} disabled={keep.busy !== null} onClick={() => keepActive(d)}>
              {keep.busy === d.id ? "Se salvează…" : "Păstrează acest magazin activ"}
            </button>
          )}
          {d.state !== "live" && d.pending?.length > 0 && (
            <details>
              <summary>Ce mai lipsește</summary>
              <ul>
                {d.pending.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
            </details>
          )}
          {d.dns && (
            <details>
              <summary>Instrucțiuni DNS pentru acest domeniu</summary>
              {d.dns.mode === "vercel_nameservers" ? (
                <>
                  <p>Nameserverele de setat la RoTLD:</p>
                  <ul>
                    {d.dns.nameservers.map((n) => (
                      <li key={n}><code>{n}</code></li>
                    ))}
                  </ul>
                </>
              ) : (
                <>
                  <p>Înregistrările de adăugat la furnizorul tău DNS actual (nameserverele nu se schimbă):</p>
                  <ul>
                    {[...(d.dns.records || []), ...(d.dns.verification || [])].map((r, i) => (
                      <li key={i}>
                        <code>{r.type} {r.name || r.domain || "@"} → {r.value}</code>
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {d.dns.preserve?.length > 0 && (
                <p className={styles.muted}>
                  Păstrează neschimbate înregistrările existente pentru email și alte servicii ({[...new Set(d.dns.preserve.map((p) => p.type))].join(", ")}).
                </p>
              )}
              <ol className={styles.muted}>
                {d.dns.steps.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ol>
              <p className={styles.muted}>Artfest nu modifică DNS-ul tău. După ce adaugi înregistrările, echipa Artfest verifică și finalizează conectarea.</p>
            </details>
          )}
        </div>
      ))}
    </div>
  );
}
