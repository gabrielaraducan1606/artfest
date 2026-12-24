// „Am deja un domeniu”: furnizorul (Pro / Business) indică domeniul pe care îl deține și magazinul.
// Se trimite DOAR o solicitare (POST /api/vendors/me/plan-services/existing-domain): echipa Artfest verifică
// titularul și conectează domeniul. Nimic nu se cumpără, nimic nu se modifică automat în DNS.
import { useState } from "react";
import { api } from "../../lib/api.js";
import styles from "./PlanServices.module.css";

export default function ExistingDomainForm({ stores = [], onDone, initialServiceId = null, initialOpen = false }) {
  const [open, setOpen] = useState(Boolean(initialOpen));
  // „Conectează domeniul” de pe fișa unui magazin (Setări / Store Builder) preselectează magazinul
  const preselected = stores.some((s) => String(s.id) === String(initialServiceId)) ? String(initialServiceId) : stores[0]?.id || "";
  const [form, setForm] = useState({ hostname: "", serviceId: preselected });
  const [state, setState] = useState({ busy: false, error: "", done: "" });
  if (!stores.length) return null;

  const submit = async (e) => {
    e.preventDefault();
    setState({ busy: true, error: "", done: "" });
    try {
      const res = await api("/api/vendors/me/plan-services/existing-domain", { method: "POST", body: form });
      setState({ busy: false, error: "", done: `Am primit solicitarea pentru ${res.request.preferredDomain}. Te contactăm pentru verificare.` });
      setOpen(false);
      onDone?.();
    } catch (err) {
      setState({ busy: false, error: err?.message || "Solicitarea nu a putut fi trimisă.", done: "" });
    }
  };

  return (
    <div data-testid="existing-domain">
      {state.done && <p role="status">{state.done}</p>}
      {!open ? (
        <button type="button" className={styles.secondary || undefined} onClick={() => setOpen(true)}>
          Am deja un domeniu
        </button>
      ) : (
        <form onSubmit={submit} aria-label="Conectează un domeniu pe care îl deții">
          <p className={styles.muted}>
            Indică domeniul pe care îl deții deja. Echipa Artfest verifică titularul și îți trimite instrucțiunile DNS. Nu schimbăm
            nimic automat: înregistrările pentru email și celelalte servicii rămân neatinse. Reînnoirea domeniului rămâne la tine.
          </p>
          <label>
            Domeniul{" "}
            <input value={form.hostname} onChange={(e) => setForm((f) => ({ ...f, hostname: e.target.value }))} placeholder="atelierulmeu.ro" autoComplete="off" required />
          </label>{" "}
          <label>
            Magazinul{" "}
            <select value={form.serviceId} onChange={(e) => setForm((f) => ({ ...f, serviceId: e.target.value }))}>
              {stores.map((s) => (
                <option key={s.id} value={s.id}>{s.name}</option>
              ))}
            </select>
          </label>
          {state.error && <p role="alert">{state.error}</p>}
          <div className={styles.actions}>
            <button type="submit" className={styles.primary} disabled={state.busy || !form.hostname || !form.serviceId}>
              {state.busy ? "Se trimite…" : "Trimite solicitarea"}
            </button>
            <button type="button" onClick={() => setOpen(false)} disabled={state.busy}>
              Renunță
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
