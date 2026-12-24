// src/pages/Admin/AdminPlanServices/AdminMeetingsPage.jsx
//
// Admin „Întâlniri și programări”: calendar zi / săptămână, listă cu filtre, „Furnizori de contactat”,
// programare manuală, anulare / reprogramare / rezultat / notițe și disponibilitatea echipei
// (editabilă fără deploy). Toate orele sunt în ora României.
// Backend: backend/src/routes/adminPlanServicesRoutes.js (doar ADMIN; suprapunerile sunt blocate atomic).

import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { X } from "lucide-react";
import { api } from "../../../lib/api";
import styles from "./AdminPlanServices.module.css";
import {
  MEETING_STATUS_LABELS,
  MEETING_STATUS_OPTIONS,
  WEEKDAYS,
  addDays,
  availabilityToForm,
  buildQuery,
  calendarRange,
  datetimeLocalToIso,
  dayHeading,
  errorMessage,
  formToAvailability,
  formatDate,
  formatDateTime,
  formatTime,
  groupByDay,
  localParts,
} from "./adminPlanServicesView.js";

const BASE = "/api/admin/meetings";
const TONES = { SCHEDULED: "info", COMPLETED: "ok", NO_ANSWER: "warn", CANCELLED: "" };
const today = () => localParts(Date.now()).ymd;

export default function AdminMeetingsPage() {
  const [params] = useSearchParams();
  const vendorFilter = params.get("vendorId") || "";
  const [tab, setTab] = useState(vendorFilter ? "list" : "calendar");
  const [queueCount, setQueueCount] = useState(null);
  const [selected, setSelected] = useState(null);
  const [creating, setCreating] = useState(null); // null | {} | { vendor, domainRequestId }
  const [version, setVersion] = useState(0);
  const refresh = () => setVersion((v) => v + 1);

  useEffect(() => {
    api(`${BASE}/contact-queue`)
      .then((r) => setQueueCount(r.items.length))
      .catch(() => setQueueCount(null));
  }, [version]);

  const TABS = [
    ["calendar", "Calendar"],
    ["list", "Listă"],
    ["queue", "Furnizori de contactat"],
    ["availability", "Disponibilitate"],
  ];

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <div>
          <h1 className={styles.h1}>Întâlniri și programări</h1>
          <p className={styles.muted}>Discuții telefonice pentru domeniu și magazinul independent. Orele sunt în ora României.</p>
        </div>
        <button type="button" className={styles.primary} onClick={() => setCreating({})}>
          Programare nouă
        </button>
      </header>

      <div className={styles.tabs} role="tablist">
        {TABS.map(([key, label]) => (
          <button key={key} type="button" role="tab" aria-selected={tab === key} onClick={() => setTab(key)}>
            {label}
            {key === "queue" && queueCount ? <span className={styles.badge}>{queueCount}</span> : null}
          </button>
        ))}
      </div>

      {tab === "calendar" && <CalendarView version={version} onOpen={setSelected} />}
      {tab === "list" && <ListView version={version} vendorId={vendorFilter} onOpen={setSelected} />}
      {tab === "queue" && <ContactQueue version={version} onSchedule={(row) => setCreating(row)} onOpen={setSelected} />}
      {tab === "availability" && <AvailabilityEditor />}

      {selected && (
        <MeetingPanel
          meeting={selected}
          onClose={() => setSelected(null)}
          onChanged={(m) => {
            refresh();
            if (m) setSelected(m);
          }}
        />
      )}
      {creating && (
        <CreateMeeting
          preset={creating}
          onClose={() => setCreating(null)}
          onCreated={() => {
            setCreating(null);
            refresh();
          }}
        />
      )}
    </div>
  );
}

/* ---------- calendar ---------- */

function useMeetings(query, version) {
  const [state, setState] = useState({ loading: true, items: [] });
  const key = buildQuery(query);
  useEffect(() => {
    let alive = true;
    setState((s) => ({ ...s, loading: true }));
    api(`${BASE}?${key}`)
      .then((r) => alive && setState({ items: r.items }))
      .catch((e) => alive && setState({ items: [], error: errorMessage(e, "Nu am putut încărca programările.") }));
    return () => {
      alive = false;
    };
  }, [key, version]);
  return state;
}

function MeetingButton({ m, onOpen, withDay = false }) {
  return (
    <button type="button" className={styles.event} data-status={m.status} onClick={() => onOpen(m)}>
      <span className={styles.eventTime}>
        {withDay ? `${formatDate(m.startsAt)}, ` : ""}
        {formatTime(m.startsAt)}–{formatTime(m.endsAt)}
      </span>
      <span>{m.vendor.name}</span>
      <span className={styles.sub}>
        {MEETING_STATUS_LABELS[m.status]} · {m.plan.name}
      </span>
    </button>
  );
}

function CalendarView({ version, onOpen }) {
  const [view, setView] = useState("week");
  const [anchor, setAnchor] = useState(today);
  const [showCancelled, setShowCancelled] = useState(false);
  const range = useMemo(() => calendarRange(view, anchor), [view, anchor]);
  const { items, loading, error } = useMeetings({ from: range.from, to: range.to }, version);
  const visible = showCancelled ? items : items.filter((m) => m.status !== "CANCELLED");
  const grouped = groupByDay(visible, range.days);
  const step = view === "day" ? 1 : 7;
  const now = today();

  return (
    <section className={styles.card} aria-label="Calendar">
      <div className={styles.cardHead}>
        <div className={styles.actions}>
          <button type="button" className={styles.btn} onClick={() => setAnchor((a) => addDays(a, -step))} aria-label="Perioada anterioară">
            ←
          </button>
          <button type="button" className={styles.btn} onClick={() => setAnchor(today())}>
            Azi
          </button>
          <button type="button" className={styles.btn} onClick={() => setAnchor((a) => addDays(a, step))} aria-label="Perioada următoare">
            →
          </button>
          <input type="date" className={styles.btn} value={anchor} onChange={(e) => e.target.value && setAnchor(e.target.value)} aria-label="Alege data" />
        </div>
        <div className={styles.actions}>
          <label className={styles.check}>
            <input type="checkbox" checked={showCancelled} onChange={(e) => setShowCancelled(e.target.checked)} />
            Arată anulate
          </label>
          <div className={styles.seg}>
            <button type="button" aria-pressed={view === "day"} onClick={() => setView("day")}>
              Zi
            </button>
            <button type="button" aria-pressed={view === "week"} onClick={() => setView("week")}>
              Săptămână
            </button>
          </div>
        </div>
      </div>
      {error && <p className={styles.error} role="alert">{error}</p>}
      {loading && <p className={styles.muted}>Se încarcă…</p>}
      <div className={styles.week} data-view={view} style={view === "day" ? { gridTemplateColumns: "minmax(0, 1fr)" } : undefined}>
        {range.days.map((d) => (
          <div key={d} className={`${styles.day} ${d === now ? styles.dayToday : ""}`}>
            <span className={styles.dayHead}>{dayHeading(d)}</span>
            {grouped[d].length === 0 ? <span className={styles.sub}>—</span> : grouped[d].map((m) => <MeetingButton key={m.id} m={m} onOpen={onOpen} />)}
          </div>
        ))}
      </div>
    </section>
  );
}

/* ---------- listă ---------- */

function ListView({ version, vendorId, onOpen }) {
  const [filters, setFilters] = useState(() => ({ from: addDays(today(), -30), to: addDays(today(), 60), status: "" }));
  const query = {
    from: datetimeLocalToIso(`${filters.from}T00:00`),
    to: datetimeLocalToIso(`${addDays(filters.to, 1)}T00:00`),
    status: filters.status,
    vendorId,
  };
  const { items, loading, error } = useMeetings(query, version);

  return (
    <section className={styles.card} aria-label="Lista programărilor">
      <div className={styles.filters}>
        <label className={styles.field}>
          De la
          <input type="date" value={filters.from} onChange={(e) => e.target.value && setFilters((f) => ({ ...f, from: e.target.value }))} />
        </label>
        <label className={styles.field}>
          Până la
          <input type="date" value={filters.to} onChange={(e) => e.target.value && setFilters((f) => ({ ...f, to: e.target.value }))} />
        </label>
        <label className={styles.field}>
          Status
          <select value={filters.status} onChange={(e) => setFilters((f) => ({ ...f, status: e.target.value }))}>
            <option value="">Toate</option>
            {MEETING_STATUS_OPTIONS.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
        </label>
      </div>
      {vendorId && <p className={styles.muted}>Filtrat pe un singur furnizor.</p>}
      {error && <p className={styles.error} role="alert">{error}</p>}
      {loading ? (
        <p className={styles.muted}>Se încarcă…</p>
      ) : items.length === 0 ? (
        <p className={styles.muted}>Nicio programare în perioada aleasă.</p>
      ) : (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Data și ora</th>
                <th>Furnizor</th>
                <th>Telefon</th>
                <th>Plan</th>
                <th>Domeniu preferat</th>
                <th>Solicitare</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {items.map((m) => (
                <tr key={m.id}>
                  <td data-label="Data și ora">
                    <button type="button" className={styles.link} onClick={() => onOpen(m)}>
                      {formatDateTime(m.startsAt)}
                    </button>
                    <span className={styles.sub}>{m.durationMinutes} min</span>
                  </td>
                  <td data-label="Furnizor">
                    {m.vendor.name}
                    <span className={styles.sub}>{m.vendor.email}</span>
                  </td>
                  <td data-label="Telefon">{m.phone}</td>
                  <td data-label="Plan">{m.plan.name}</td>
                  <td data-label="Domeniu preferat">{m.preferredDomain || "—"}</td>
                  <td data-label="Solicitare">{m.domainRequest ? `${m.domainRequest.statusLabel}${m.domainRequest.store ? ` · ${m.domainRequest.store}` : ""}` : "—"}</td>
                  <td data-label="Status">
                    <span className={styles.pill} data-tone={TONES[m.status]}>{MEETING_STATUS_LABELS[m.status]}</span>
                    {m.notes || m.internalNotes ? <span className={styles.sub}>are notițe</span> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/* ---------- furnizori de contactat ---------- */

function ContactQueue({ version, onSchedule, onOpen }) {
  const [state, setState] = useState({ loading: true, items: [] });
  useEffect(() => {
    api(`${BASE}/contact-queue`)
      .then((r) => setState({ items: r.items }))
      .catch((e) => setState({ items: [], error: errorMessage(e) }));
  }, [version]);

  async function openLast(row) {
    const from = new Date(new Date(row.lastMeeting.startsAt).getTime() - 864e5).toISOString();
    const to = new Date(new Date(row.lastMeeting.startsAt).getTime() + 864e5).toISOString();
    const { items } = await api(`${BASE}?${buildQuery({ from, to, vendorId: row.vendorId })}`);
    const m = items.find((x) => x.id === row.lastMeeting.id);
    if (m) onOpen(m);
  }

  return (
    <section className={styles.card} aria-label="Furnizori de contactat">
      <p className={styles.muted}>
        Abonați Pro/Business cu domeniul neconfigurat și fără o discuție viitoare. Un furnizor apare o singură dată pe solicitare și revine aici dacă își anulează discuția.
      </p>
      {state.error && <p className={styles.error} role="alert">{state.error}</p>}
      {state.loading ? (
        <p className={styles.muted}>Se încarcă…</p>
      ) : state.items.length === 0 ? (
        <p className={styles.muted}>Nu este niciun furnizor de contactat.</p>
      ) : (
        <ul className={styles.list}>
          {state.items.map((r) => (
            <li key={r.domainRequestId}>
              <span>
                <strong>{r.vendorName}</strong> · {r.planName} · domeniul {r.slot} · solicitare din {formatDate(r.createdAt)}
              </span>
              <span className={styles.sub}>
                {r.phone || "fără telefon"} · {r.email || "fără email"} · magazin: {r.store?.name || "neasociat"}
                {r.preferredDomain ? ` · preferă ${r.preferredDomain}` : ""}
              </span>
              {r.lastMeeting && (
                <span className={styles.sub}>
                  Ultima discuție: {formatDateTime(r.lastMeeting.startsAt)} ({MEETING_STATUS_LABELS[r.lastMeeting.status]})
                </span>
              )}
              {r.needsOutcome && <span className={styles.pill} data-tone="warn">Discuție trecută fără rezultat: marchează-l</span>}
              <div className={styles.actions}>
                {r.needsOutcome ? (
                  <button type="button" className={styles.btn} onClick={() => openLast(r)}>
                    Deschide discuția
                  </button>
                ) : (
                  <button
                    type="button"
                    className={styles.primary}
                    onClick={() => onSchedule({ vendor: { id: r.vendorId, name: r.vendorName, phone: r.phone || "" }, domainRequestId: r.domainRequestId, preferredDomain: r.preferredDomain || "" })}
                  >
                    Programează
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/* ---------- alegerea orei (intervale libere sau în afara programului) ---------- */

function SlotPicker({ excludeMeetingId, value, onChange }) {
  const [days, setDays] = useState(null);
  const [day, setDay] = useState("");
  const [manual, setManual] = useState(false);
  const [manualValue, setManualValue] = useState("");

  useEffect(() => {
    api(`${BASE}/slots?${buildQuery({ excludeMeetingId })}`)
      .then((r) => {
        const withSlots = r.days.filter((d) => d.slots.length);
        setDays(withSlots);
        setDay(withSlots[0]?.date || "");
      })
      .catch(() => setDays([]));
  }, [excludeMeetingId]);

  const slots = days?.find((d) => d.date === day)?.slots || [];

  return (
    <div className={styles.rows}>
      <label className={styles.check}>
        <input
          type="checkbox"
          checked={manual}
          onChange={(e) => {
            setManual(e.target.checked);
            onChange({ startsAt: "", outsideHours: e.target.checked });
          }}
        />
        În afara programului (se verifică doar suprapunerile)
      </label>
      {manual ? (
        <label className={styles.field}>
          Data și ora (ora României)
          <input
            type="datetime-local"
            value={manualValue}
            onChange={(e) => {
              setManualValue(e.target.value);
              onChange({ startsAt: datetimeLocalToIso(e.target.value) || "", outsideHours: true });
            }}
          />
        </label>
      ) : !days ? (
        <p className={styles.muted}>Se încarcă intervalele…</p>
      ) : days.length === 0 ? (
        <p className={styles.muted}>Nu există intervale libere în fereastra de programare.</p>
      ) : (
        <div className={styles.row}>
          <label className={styles.field}>
            Ziua
            <select
              value={day}
              onChange={(e) => {
                setDay(e.target.value);
                onChange({ startsAt: "", outsideHours: false });
              }}
            >
              {days.map((d) => (
                <option key={d.date} value={d.date}>
                  {dayHeading(d.date)} ({d.slots.length})
                </option>
              ))}
            </select>
          </label>
          <label className={styles.field}>
            Ora
            <select value={value} onChange={(e) => onChange({ startsAt: e.target.value, outsideHours: false })}>
              <option value="">Alege ora</option>
              {slots.map((s) => (
                <option key={s.startsAt} value={s.startsAt}>
                  {s.time}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}
    </div>
  );
}

function Modal({ title, onClose, children }) {
  useEffect(() => {
    const onKey = (e) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className={styles.backdrop} onClick={(e) => e.target === e.currentTarget && onClose()}>
      <aside className={styles.drawer} role="dialog" aria-modal="true" aria-label={title}>
        <div className={styles.drawerHead}>
          <h2 className={styles.h1}>{title}</h2>
          <button type="button" className={styles.btn} onClick={onClose} aria-label="Închide">
            <X size={18} aria-hidden="true" />
          </button>
        </div>
        {children}
      </aside>
    </div>
  );
}

/* ---------- programare nouă ---------- */

function CreateMeeting({ preset, onClose, onCreated }) {
  const [vendor, setVendor] = useState(preset.vendor || null);
  const [term, setTerm] = useState("");
  const [results, setResults] = useState([]);
  const [domainRequestId, setDomainRequestId] = useState(preset.domainRequestId || "");
  const [slot, setSlot] = useState({ startsAt: "", outsideHours: false });
  const [phone, setPhone] = useState(preset.vendor?.phone || "");
  const [domain, setDomain] = useState(preset.preferredDomain || "");
  const [notes, setNotes] = useState("");
  const [notify, setNotify] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (vendor || term.trim().length < 2) return setResults([]);
    const t = setTimeout(() => {
      api(`${BASE}/vendors?${buildQuery({ q: term.trim() })}`)
        .then((r) => setResults(r.items))
        .catch(() => setResults([]));
    }, 250);
    return () => clearTimeout(t);
  }, [term, vendor]);

  async function submit(e) {
    e.preventDefault();
    if (!slot.startsAt) return setError("Alege ziua și ora.");
    setBusy(true);
    setError("");
    try {
      await api(BASE, {
        method: "POST",
        body: {
          vendorId: vendor.id,
          domainRequestId: domainRequestId || null,
          startsAt: slot.startsAt,
          outsideHours: slot.outsideHours,
          phone,
          preferredDomain: domain.trim() || null,
          internalNotes: notes.trim() || null,
          notifyVendor: notify,
        },
      });
      onCreated();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title="Programare nouă" onClose={onClose}>
      <form className={styles.rows} onSubmit={submit}>
        {vendor ? (
          <div className={styles.card}>
            <strong>{vendor.name}</strong>
            {vendor.plan && <span className={styles.sub}>Plan: {vendor.plan.name}</span>}
            {!preset.vendor && (
              <button type="button" className={styles.link} onClick={() => setVendor(null)}>
                Alege alt furnizor
              </button>
            )}
          </div>
        ) : (
          <>
            <label className={styles.field}>
              Furnizor
              <input type="search" value={term} placeholder="Nume, magazin sau email (min. 2 caractere)" onChange={(e) => setTerm(e.target.value)} autoFocus />
            </label>
            {results.length > 0 && (
              <ul className={styles.list}>
                {results.map((v) => (
                  <li key={v.id}>
                    <button
                      type="button"
                      className={styles.link}
                      onClick={() => {
                        setVendor(v);
                        setPhone(v.phone || "");
                        const open = v.domainRequests.find((r) => r.status === "OPEN" || r.status === "IN_PROGRESS");
                        setDomainRequestId(open?.id || "");
                      }}
                    >
                      {v.name}
                    </button>
                    <span className={styles.sub}>
                      {v.email} · {v.plan.name}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}

        {vendor && (
          <>
            {vendor.domainRequests?.length > 0 && (
              <label className={styles.field}>
                Solicitare de domeniu
                <select value={domainRequestId} onChange={(e) => setDomainRequestId(e.target.value)}>
                  <option value="">Fără legătură</option>
                  {vendor.domainRequests.map((r) => (
                    <option key={r.id} value={r.id}>
                      Domeniul {r.slot} · {r.statusLabel}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <SlotPicker value={slot.startsAt} onChange={setSlot} />
            <label className={styles.field}>
              Telefon
              <input type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} required />
            </label>
            <label className={styles.field}>
              Domeniu preferat (opțional)
              <input value={domain} onChange={(e) => setDomain(e.target.value)} />
            </label>
            <label className={styles.field}>
              Notițe interne (opțional)
              <textarea value={notes} onChange={(e) => setNotes(e.target.value)} />
            </label>
            <label className={styles.check}>
              <input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} />
              Trimite confirmarea furnizorului (email și notificare)
            </label>
          </>
        )}

        {error && <p className={styles.error} role="alert">{error}</p>}
        <div className={styles.actions}>
          <button type="submit" className={styles.primary} disabled={busy || !vendor}>
            {busy ? "Se salvează…" : "Programează"}
          </button>
          <button type="button" className={styles.btn} onClick={onClose}>
            Renunță
          </button>
        </div>
      </form>
    </Modal>
  );
}

/* ---------- detaliul unei programări ---------- */

function MeetingPanel({ meeting, onClose, onChanged }) {
  const [mode, setMode] = useState(null); // null | "reschedule" | "cancel"
  const [slot, setSlot] = useState({ startsAt: "", outsideHours: false });
  const [reason, setReason] = useState("");
  const [notify, setNotify] = useState(true);
  const [notes, setNotes] = useState(meeting.internalNotes || "");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const m = meeting;
  const scheduled = m.status === "SCHEDULED";
  const past = new Date(m.startsAt) <= new Date();

  useEffect(() => {
    setNotes(meeting.internalNotes || "");
    setMode(null);
  }, [meeting.id]); // eslint-disable-line react-hooks/exhaustive-deps

  async function act(path, body, okText) {
    setBusy(true);
    setMessage(null);
    try {
      const r = await api(`${BASE}/${encodeURIComponent(m.id)}${path}`, { method: path === "/notes" ? "PATCH" : "POST", body });
      setMessage({ ok: true, text: okText });
      setMode(null);
      onChanged(r.meeting ? { ...m, ...r.meeting, vendor: m.vendor, plan: m.plan, domainRequest: m.domainRequest } : null);
    } catch (e) {
      setMessage({ ok: false, text: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title="Discuție telefonică" onClose={onClose}>
      {message && <p className={message.ok ? styles.ok : styles.error} role={message.ok ? "status" : "alert"}>{message.text}</p>}
      <section className={styles.card}>
        <dl className={styles.facts}>
          <dt>Status</dt>
          <dd>
            <span className={styles.pill} data-tone={TONES[m.status]}>{MEETING_STATUS_LABELS[m.status]}</span>
          </dd>
          <dt>Data și ora</dt>
          <dd>
            {formatDateTime(m.startsAt)} – {formatTime(m.endsAt)} ({m.durationMinutes} min)
          </dd>
          <dt>Furnizor</dt>
          <dd>
            {m.vendor.name} · {m.vendor.email || "—"}
          </dd>
          <dt>Telefon</dt>
          <dd>
            <a href={`tel:${m.phone}`}>{m.phone}</a>
          </dd>
          <dt>Plan</dt>
          <dd>{m.plan.name}</dd>
          <dt>Domeniu preferat</dt>
          <dd>{m.preferredDomain || "—"}</dd>
          <dt>Solicitare de domeniu</dt>
          <dd>{m.domainRequest ? `Domeniul ${m.domainRequest.slot} · ${m.domainRequest.statusLabel}${m.domainRequest.store ? ` · ${m.domainRequest.store}` : ""}` : "—"}</dd>
          <dt>Creată de</dt>
          <dd>{m.createdByRole === "ADMIN" ? "Echipa Artfest" : "Furnizor"}</dd>
          {m.cancelledAt && (
            <>
              <dt>Anulată</dt>
              <dd>
                {formatDateTime(m.cancelledAt)} de {m.cancelledByRole === "VENDOR" ? "furnizor" : m.cancelledByRole === "ADMIN" ? "echipa Artfest" : "sistem"}
                {m.cancelReason ? ` · ${m.cancelReason}` : ""}
              </dd>
            </>
          )}
        </dl>
      </section>

      {scheduled && (
        <div className={styles.actions}>
          {past && (
            <>
              <button type="button" className={styles.primary} disabled={busy} onClick={() => act("/outcome", { status: "COMPLETED" }, "Discuția a fost marcată ca finalizată.")}>
                Finalizată
              </button>
              <button type="button" className={styles.btn} disabled={busy} onClick={() => act("/outcome", { status: "NO_ANSWER" }, "Marcată: furnizorul nu a răspuns. Revine în „Furnizori de contactat”.")}>
                Furnizorul nu a răspuns
              </button>
            </>
          )}
          <button type="button" className={styles.btn} disabled={busy} onClick={() => setMode(mode === "reschedule" ? null : "reschedule")}>
            Reprogramează
          </button>
          <button type="button" className={styles.danger} disabled={busy} onClick={() => setMode(mode === "cancel" ? null : "cancel")}>
            Anulează
          </button>
        </div>
      )}

      {mode === "reschedule" && (
        <section className={styles.card}>
          <h3 className={styles.h3}>Noua oră</h3>
          <SlotPicker excludeMeetingId={m.id} value={slot.startsAt} onChange={setSlot} />
          <label className={styles.check}>
            <input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} />
            Anunță furnizorul
          </label>
          <div className={styles.actions}>
            <button
              type="button"
              className={styles.primary}
              disabled={busy || !slot.startsAt}
              onClick={() => act("/reschedule", { startsAt: slot.startsAt, outsideHours: slot.outsideHours, notifyVendor: notify }, "Discuția a fost reprogramată.")}
            >
              Confirmă reprogramarea
            </button>
          </div>
        </section>
      )}

      {mode === "cancel" && (
        <section className={styles.card}>
          <label className={styles.field}>
            Motiv (opțional, intern)
            <input value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
          </label>
          <label className={styles.check}>
            <input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} />
            Anunță furnizorul
          </label>
          <div className={styles.actions}>
            <button type="button" className={styles.danger} disabled={busy} onClick={() => act("/cancel", { reason: reason.trim() || undefined, notifyVendor: notify }, "Discuția a fost anulată.")}>
              Confirmă anularea
            </button>
          </div>
        </section>
      )}

      <section className={styles.card}>
        <label className={styles.field}>
          Notițe interne (nu sunt vizibile furnizorului)
          <textarea value={notes} maxLength={5000} onChange={(e) => setNotes(e.target.value)} />
        </label>
        <div className={styles.actions}>
          <button type="button" className={styles.btn} disabled={busy || notes === (m.internalNotes || "")} onClick={() => act("/notes", { notes: notes.trim() || null }, "Notițele au fost salvate.")}>
            Salvează notițele
          </button>
        </div>
      </section>
    </Modal>
  );
}

/* ---------- disponibilitatea echipei ---------- */

function TimeRanges({ label, rows, onChange }) {
  return (
    <fieldset className={styles.card}>
      <legend className={styles.h3}>{label}</legend>
      {rows.map((r, i) => (
        <div key={i} className={styles.row}>
          <label className={styles.field}>
            De la
            <input type="time" step={300} value={r.start} onChange={(e) => onChange(rows.map((x, j) => (j === i ? { ...x, start: e.target.value } : x)))} />
          </label>
          <label className={styles.field}>
            Până la
            <input type="time" step={300} value={r.end} onChange={(e) => onChange(rows.map((x, j) => (j === i ? { ...x, end: e.target.value } : x)))} />
          </label>
          <button type="button" className={styles.btn} onClick={() => onChange(rows.filter((_, j) => j !== i))}>
            Șterge
          </button>
        </div>
      ))}
      <div className={styles.actions}>
        <button type="button" className={styles.btn} onClick={() => onChange([...rows, { start: "", end: "" }])}>
          Adaugă interval
        </button>
      </div>
    </fieldset>
  );
}

function AvailabilityEditor() {
  const [calendar, setCalendar] = useState(null);
  const [form, setForm] = useState(null);
  const [isActive, setIsActive] = useState(true);
  const [newDayOff, setNewDayOff] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);

  const load = useCallback(async () => {
    try {
      const { calendar: c } = await api(`${BASE}/availability`);
      setCalendar(c);
      setForm(availabilityToForm(c.availability));
      setIsActive(c.isActive);
    } catch (e) {
      setMessage({ ok: false, text: errorMessage(e) });
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  if (!form) return message ? <p className={styles.error}>{message.text}</p> : <p className={styles.muted}>Se încarcă…</p>;
  const set = (patch) => setForm((f) => ({ ...f, ...patch }));

  async function save() {
    setBusy(true);
    setMessage(null);
    try {
      const { calendar: c } = await api(`${BASE}/availability`, {
        method: "PUT",
        body: { revision: calendar.revision, availability: formToAvailability(form), isActive },
      });
      setCalendar(c);
      setForm(availabilityToForm(c.availability));
      setMessage({ ok: true, text: "Disponibilitatea a fost salvată. Se aplică imediat programărilor noi." });
    } catch (e) {
      setMessage({ ok: false, text: errorMessage(e) });
      if (e?.code === "availability_conflict") load();
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={styles.rows} aria-label="Disponibilitate">
      <p className={styles.muted}>
        Calendar: {calendar.name} · fus orar {calendar.timezone}. Modificările nu afectează discuțiile deja programate.
      </p>
      {message && <p className={message.ok ? styles.ok : styles.error} role={message.ok ? "status" : "alert"}>{message.text}</p>}

      <fieldset className={styles.card}>
        <legend className={styles.h3}>Zile lucrătoare</legend>
        <div className={styles.actions}>
          {WEEKDAYS.map(([n, label]) => (
            <label key={n} className={styles.check}>
              <input
                type="checkbox"
                checked={form.workingDays.includes(n)}
                onChange={(e) => set({ workingDays: e.target.checked ? [...form.workingDays, n] : form.workingDays.filter((d) => d !== n) })}
              />
              {label}
            </label>
          ))}
        </div>
        <label className={styles.check}>
          <input type="checkbox" checked={isActive} onChange={(e) => setIsActive(e.target.checked)} />
          Programările de către furnizori sunt deschise
        </label>
      </fieldset>

      <div className={styles.two}>
        <TimeRanges label="Program" rows={form.hours} onChange={(hours) => set({ hours })} />
        <TimeRanges label="Pauze" rows={form.breaks} onChange={(breaks) => set({ breaks })} />
      </div>

      <fieldset className={styles.card}>
        <legend className={styles.h3}>Reguli</legend>
        <div className={styles.row}>
          <label className={styles.field}>
            Durata discuției (minute)
            <input type="number" min={10} max={240} step={5} value={form.durationMinutes} onChange={(e) => set({ durationMinutes: e.target.value })} />
          </label>
          <label className={styles.field}>
            Fereastra de programare (zile)
            <input type="number" min={1} max={180} value={form.bookingWindowDays} onChange={(e) => set({ bookingWindowDays: e.target.value })} />
          </label>
          <label className={styles.field}>
            Anunț minim (minute)
            <input type="number" min={0} max={10080} step={15} value={form.minNoticeMinutes} onChange={(e) => set({ minNoticeMinutes: e.target.value })} />
          </label>
        </div>
      </fieldset>

      <fieldset className={styles.card}>
        <legend className={styles.h3}>Zile libere</legend>
        <div className={styles.row}>
          <label className={styles.field}>
            Zi
            <input type="date" value={newDayOff} onChange={(e) => setNewDayOff(e.target.value)} />
          </label>
          <button
            type="button"
            className={styles.btn}
            disabled={!newDayOff}
            onClick={() => {
              set({ daysOff: [...new Set([...form.daysOff, newDayOff])].sort() });
              setNewDayOff("");
            }}
          >
            Adaugă
          </button>
        </div>
        {form.daysOff.length > 0 && (
          <ul className={styles.list}>
            {form.daysOff.map((d) => (
              <li key={d} className={styles.row} style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                <span>{dayHeading(d)} {d.slice(0, 4)}</span>
                <button type="button" className={styles.btn} onClick={() => set({ daysOff: form.daysOff.filter((x) => x !== d) })}>
                  Șterge
                </button>
              </li>
            ))}
          </ul>
        )}
      </fieldset>

      <BlockedIntervals rows={form.blocked} onChange={(blocked) => set({ blocked })} />

      <div className={styles.actions}>
        <button type="button" className={styles.primary} disabled={busy} onClick={save}>
          {busy ? "Se salvează…" : "Salvează disponibilitatea"}
        </button>
        <button type="button" className={styles.btn} disabled={busy} onClick={load}>
          Renunță la modificări
        </button>
      </div>
    </section>
  );
}

const isoToLocalInput = (iso) => {
  if (!iso) return "";
  const { ymd, hm } = localParts(iso);
  return `${ymd}T${hm}`;
};

function BlockedIntervals({ rows, onChange }) {
  const update = (i, patch) => onChange(rows.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  return (
    <fieldset className={styles.card}>
      <legend className={styles.h3}>Intervale blocate</legend>
      <p className={styles.muted}>Ex. ședințe interne sau concedii parțiale. Ora României.</p>
      {rows.map((r, i) => (
        <div key={i} className={styles.row}>
          <label className={styles.field}>
            De la
            <input type="datetime-local" value={isoToLocalInput(r.start)} onChange={(e) => update(i, { start: datetimeLocalToIso(e.target.value) || "" })} />
          </label>
          <label className={styles.field}>
            Până la
            <input type="datetime-local" value={isoToLocalInput(r.end)} onChange={(e) => update(i, { end: datetimeLocalToIso(e.target.value) || "" })} />
          </label>
          <label className={styles.field}>
            Motiv
            <input value={r.reason} maxLength={200} onChange={(e) => update(i, { reason: e.target.value })} />
          </label>
          <button type="button" className={styles.btn} onClick={() => onChange(rows.filter((_, j) => j !== i))}>
            Șterge
          </button>
        </div>
      ))}
      <div className={styles.actions}>
        <button type="button" className={styles.btn} onClick={() => onChange([...rows, { start: "", end: "", reason: "" }])}>
          Adaugă interval blocat
        </button>
      </div>
    </fieldset>
  );
}
