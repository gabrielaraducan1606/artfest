// src/features/planServices/MeetingScheduler.jsx
//
// Formularul opțional de programare a discuției telefonice: ziua, ora disponibilă, telefonul
// (precompletat, editabil) și domeniul preferat (opțional). Intervalele vin de la server și sunt
// doar cele libere și viitoare; serverul verifică din nou disponibilitatea la confirmare.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../lib/api";
import styles from "./PlanServices.module.css";
import { MEETING_NOTE, dayOptions, errorMessage, slotsForDay, validatePhone } from "./planServicesView.js";

const BASE = "/api/vendors/me/plan-services";

export default function MeetingScheduler({ meeting = null, defaultPhone = "", defaultDomain = "", onDone, onClose }) {
  const reschedule = Boolean(meeting);
  const [data, setData] = useState(null);
  const [day, setDay] = useState("");
  const [startsAt, setStartsAt] = useState("");
  const [phone, setPhone] = useState(meeting?.phone || defaultPhone || "");
  const [domain, setDomain] = useState(meeting?.preferredDomain || defaultDomain || "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const formRef = useRef(null);

  // formularul se deschide sub carduri: pe ecrane mici îl aducem în vedere
  useEffect(() => {
    formRef.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }, []);

  const load = useCallback(async () => {
    setError("");
    try {
      const query = reschedule ? `?excludeMeetingId=${encodeURIComponent(meeting.id)}` : "";
      const result = await api(`${BASE}/slots${query}`);
      setData(result);
      setDay((current) => (result.days?.some((d) => d.date === current) ? current : result.days?.[0]?.date || ""));
    } catch (e) {
      setData({ days: [] });
      setError(errorMessage(e, "Nu am putut încărca intervalele disponibile."));
    }
  }, [meeting?.id, reschedule]);

  useEffect(() => {
    load();
  }, [load]);

  const days = useMemo(() => dayOptions(data?.days), [data]);
  const slots = slotsForDay(data?.days, day);

  async function submit(event) {
    event.preventDefault();
    const phoneError = validatePhone(phone);
    if (!startsAt) return setError("Alege ora discuției.");
    if (phoneError) return setError(phoneError);
    setBusy(true);
    setError("");
    try {
      const path = reschedule ? `${BASE}/meetings/${encodeURIComponent(meeting.id)}/reschedule` : `${BASE}/meetings`;
      const body = { startsAt, phone, preferredDomain: domain.trim() || null };
      const result = await api(path, { method: "POST", body });
      onDone?.(result.meeting, reschedule ? "rescheduled" : "booked");
    } catch (e) {
      setError(errorMessage(e));
      if (e?.code === "slot_unavailable") {
        setStartsAt("");
        load();
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <form ref={formRef} className={styles.form} onSubmit={submit} aria-labelledby="meeting-form-title" noValidate>
      <h3 id="meeting-form-title" className={styles.formTitle}>
        {reschedule ? "Reprogramează discuția" : "Programează o discuție telefonică"}
      </h3>
      <p className={styles.muted}>
        {MEETING_NOTE} Durata: {data?.durationMinutes || 30} de minute. Orele sunt afișate în ora României.
      </p>

      {!data ? (
        <p className={styles.muted} role="status">Se încarcă intervalele disponibile…</p>
      ) : days.length === 0 ? (
        <p className={styles.notice} role="status">
          Momentan nu există intervale disponibile. Echipa Artfest te va contacta de luni până vineri, între orele 08:00 și 16:00.
        </p>
      ) : (
        <>
          <label className={styles.field}>
            Ziua
            <select
              value={day}
              onChange={(e) => {
                setDay(e.target.value);
                setStartsAt("");
              }}
            >
              {days.map((d) => (
                <option key={d.value} value={d.value}>
                  {d.label}
                </option>
              ))}
            </select>
          </label>

          <fieldset className={styles.times}>
            <legend>Ora disponibilă</legend>
            <div className={styles.timeGrid}>
              {slots.map((slot) => (
                <label key={slot.startsAt} className={styles.time}>
                  <input type="radio" name="meeting-time" value={slot.startsAt} checked={startsAt === slot.startsAt} onChange={() => setStartsAt(slot.startsAt)} />
                  <span>{slot.time}</span>
                </label>
              ))}
            </div>
          </fieldset>
        </>
      )}

      <label className={styles.field}>
        Numărul de telefon
        <input type="tel" inputMode="tel" autoComplete="tel" value={phone} maxLength={32} onChange={(e) => setPhone(e.target.value)} required />
        <span className={styles.hint}>Te sunăm la acest număr. Îl poți modifica.</span>
      </label>

      <label className={styles.field}>
        Domeniul preferat (opțional)
        <input type="text" value={domain} maxLength={253} placeholder="ex. atelierul-meu.ro" autoCapitalize="none" spellCheck={false} onChange={(e) => setDomain(e.target.value)} />
        <span className={styles.hint}>Verificăm disponibilitatea împreună. Programarea nu rezervă domeniul.</span>
      </label>

      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}

      <div className={styles.actions}>
        <button type="submit" className={styles.primary} disabled={busy || !days.length}>
          {busy ? "Se salvează…" : reschedule ? "Confirmă noua oră" : "Confirmă programarea"}
        </button>
        <button type="button" className={styles.secondary} disabled={busy} onClick={onClose}>
          Renunță
        </button>
      </div>
    </form>
  );
}
