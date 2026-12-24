// src/features/planServices/IndependentStoreDomainCard.jsx
//
// Dashboard: secțiunea „Magazin independent și domeniu” (#magazin-independent).
//  - Basic: ce include Pro / Business și linkul spre fluxul unic de abonare;
//  - Pro / Business (plată confirmată de Stripe): bun venit, beneficiile EFECTIV disponibile,
//    editorul (doar dacă e pornit), starea domeniului, discuția telefonică opțională.
// Publicarea independentă NU se oferă aici: rămâne „în pregătire” până la infrastructura ei.

import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { CalendarClock, Globe, Store } from "lucide-react";
import { api } from "../../lib/api";
import { VENDOR_STORE_BUILDER_URL, VENDOR_SUBSCRIPTION_URL } from "../../config/vendorNavigation.js";
import styles from "./PlanServices.module.css";
import MeetingScheduler from "./MeetingScheduler.jsx";
import { CONTACT_TEXT, DOMAIN_TONES, MEETING_STATUS_LABELS, describeSection, errorMessage, formatMeetingWhen } from "./planServicesView.js";
import VendorDomainStatus from "./VendorDomainStatus.jsx";
import ExistingDomainForm from "./ExistingDomainForm.jsx";

const BASE = "/api/vendors/me/plan-services";

export default function IndependentStoreDomainCard() {
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(false);
  const [form, setForm] = useState(null); // null | "book" | "reschedule"
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);

  const load = useCallback(async () => {
    try {
      setData(await api(BASE));
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // linkul din email / după plată (#magazin-independent) aduce secțiunea în ecran
  useEffect(() => {
    if (data && window.location.hash === "#magazin-independent") {
      document.getElementById("magazin-independent")?.scrollIntoView({ block: "start" });
    }
  }, [data]);

  if (failed || !data) return null; // secțiunea nu blochează dashboardul
  const view = describeSection(data);

  if (view.mode === "basic") {
    return (
      <section id="magazin-independent" className={styles.card} aria-labelledby="independent-store-title">
        <div className={styles.head}>
          <div>
            <p className={styles.eyebrow}>Pro și Business</p>
            <h2 id="independent-store-title" className={styles.title}>Magazin independent și domeniu propriu</h2>
            <p className={styles.muted}>
              Abonamentele Pro și Business includ un domeniu propriu .ro, configurat împreună cu echipa Artfest, conform
              condițiilor planului.
            </p>
          </div>
          <Link className={styles.secondary} to={VENDOR_SUBSCRIPTION_URL}>
            Vezi abonamentele
          </Link>
        </div>
      </section>
    );
  }

  async function cancelMeeting() {
    setBusy(true);
    setMessage(null);
    try {
      await api(`${BASE}/meetings/${encodeURIComponent(data.meeting.id)}/cancel`, { method: "POST" });
      setConfirmCancel(false);
      setMessage({ ok: true, text: "Discuția a fost anulată. Echipa Artfest te va contacta în programul de lucru." });
      await load();
    } catch (e) {
      setMessage({ ok: false, text: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  }

  const onDone = async (meeting, kind) => {
    setForm(null);
    setMessage({ ok: true, text: `${kind === "rescheduled" ? "Discuția a fost reprogramată" : "Discuția este programată"}: ${formatMeetingWhen(meeting.startsAt)}. Ți-am trimis confirmarea pe email.` });
    await load();
  };

  const { domain, meeting } = view;
  // după configurare (un domeniu conectat), mesajul de bun venit nu mai are rost; acțiunile rămân
  const configured = (data.domains || []).some((d) => d.connection?.status === "CONNECTED");

  return (
    <section id="magazin-independent" className={styles.card} aria-labelledby="independent-store-title">
      <div className={styles.head}>
        <div>
          <p className={styles.eyebrow}>Abonament {view.planName}</p>
          <h2 id="independent-store-title" className={styles.title}>{configured ? "Domenii și servicii incluse" : view.welcome}</h2>
          {!configured && <p className={styles.muted}>Magazinul independent și domeniul tău propriu, configurate împreună cu echipa Artfest.</p>}
        </div>
      </div>

      {view.mode === "unavailable" ? (
        <p className={styles.notice}>{CONTACT_TEXT}</p>
      ) : (
        <>
          {message && (
            <p className={message.ok ? styles.ok : styles.error} role={message.ok ? "status" : "alert"}>
              {message.text}
            </p>
          )}

          <div className={styles.grid}>
            <div className={styles.box}>
              <h3 className={styles.boxTitle}>
                <Globe size={16} aria-hidden="true" /> Domeniul tău
              </h3>
              {domain ? (
                <>
                  <span className={styles.status}>
                    <span className={styles.dot} data-tone={DOMAIN_TONES[domain.status]} aria-hidden="true" />
                    {domain.statusLabel}
                  </span>
                  <dl className={styles.facts}>
                    {domain.configuredDomain && (
                      <>
                        <dt>Domeniu</dt>
                        <dd>{domain.configuredDomain}</dd>
                      </>
                    )}
                    {!domain.configuredDomain && domain.preferredDomain && (
                      <>
                        <dt>Preferința ta</dt>
                        <dd>{domain.preferredDomain}</dd>
                      </>
                    )}
                    <dt>Magazin</dt>
                    <dd>{domain.store?.name || "Îl asociem după ce îți creezi magazinul"}</dd>
                  </dl>
                  {view.extraDomains.length > 0 && (
                    <p className={styles.muted}>
                      Alte domenii: {view.extraDomains.map((d) => `${d.store?.name || "magazin neasociat"} (${d.statusLabel.toLowerCase()})`).join(", ")}.
                    </p>
                  )}
                  {view.showContactText && <p className={styles.muted}>{CONTACT_TEXT}</p>}
                </>
              ) : (
                <p className={styles.muted}>{CONTACT_TEXT}</p>
              )}
            </div>

            <div className={styles.box}>
              <h3 className={styles.boxTitle}>
                <CalendarClock size={16} aria-hidden="true" /> Discuția cu echipa Artfest
              </h3>
              {meeting ? (
                <>
                  <span className={styles.status}>
                    <span className={styles.dot} data-tone="info" aria-hidden="true" />
                    {view.meetingIsPast ? "Discuția programată a trecut" : MEETING_STATUS_LABELS[meeting.status]}
                  </span>
                  <dl className={styles.facts}>
                    <dt>Data și ora</dt>
                    <dd>{formatMeetingWhen(meeting.startsAt)}</dd>
                    <dt>Telefon</dt>
                    <dd>{meeting.phone}</dd>
                    {meeting.preferredDomain && (
                      <>
                        <dt>Domeniul preferat</dt>
                        <dd>{meeting.preferredDomain}</dd>
                      </>
                    )}
                  </dl>
                  {view.meetingIsPast ? (
                    <p className={styles.muted}>Echipa Artfest actualizează în curând rezultatul discuției.</p>
                  ) : form !== "reschedule" && (
                    <div className={styles.actions}>
                      <button type="button" className={styles.secondary} disabled={busy} onClick={() => setForm("reschedule")}>
                        Reprogramează
                      </button>
                      {confirmCancel ? (
                        <>
                          <button type="button" className={styles.danger} disabled={busy} onClick={cancelMeeting}>
                            {busy ? "Se anulează…" : "Da, anulează discuția"}
                          </button>
                          <button type="button" className={styles.secondary} disabled={busy} onClick={() => setConfirmCancel(false)}>
                            Păstrează
                          </button>
                        </>
                      ) : (
                        <button type="button" className={styles.danger} disabled={busy} onClick={() => setConfirmCancel(true)}>
                          Anulează
                        </button>
                      )}
                    </div>
                  )}
                </>
              ) : (
                <>
                  <p className={styles.muted}>Opțional: alege tu ziua și ora la care te sunăm.</p>
                  {view.canSchedule && form !== "book" && (
                    <div className={styles.actions}>
                      <button type="button" className={styles.primary} onClick={() => setForm("book")}>
                        Programează o discuție
                      </button>
                    </div>
                  )}
                </>
              )}
              <VendorDomainStatus domains={data.domains} onChanged={load} />
              <ExistingDomainForm stores={data.existingDomainStores} onDone={load} />
              {data.history?.length > 0 && (
                <ul className={styles.history} aria-label="Discuții anterioare">
                  {data.history.map((h) => (
                    <li key={h.id}>
                      {formatMeetingWhen(h.startsAt)}: {MEETING_STATUS_LABELS[h.status]}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className={styles.box}>
              <h3 className={styles.boxTitle}>
                <Store size={16} aria-hidden="true" /> Beneficiile planului
              </h3>
              <ul className={styles.list}>
                {data.benefits?.available.map((b) => (
                  <li key={b}>{b}</li>
                ))}
                {data.benefits?.preparing.map((b) => (
                  <li key={b}>
                    {b}
                    <span className={styles.soon}>În pregătire</span>
                  </li>
                ))}
              </ul>
              {data.storeBuilder?.enabled && (
                <div className={styles.actions}>
                  <Link className={styles.secondary} to={VENDOR_STORE_BUILDER_URL}>
                    Deschide editorul magazinului
                  </Link>
                </div>
              )}
            </div>
          </div>

          {form && (
            <MeetingScheduler
              meeting={form === "reschedule" ? meeting : null}
              defaultPhone={data.defaultPhone}
              defaultDomain={domain?.preferredDomain || ""}
              onDone={onDone}
              onClose={() => setForm(null)}
            />
          )}
        </>
      )}
    </section>
  );
}
