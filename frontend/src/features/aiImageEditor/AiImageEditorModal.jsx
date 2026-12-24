// src/features/aiImageEditor/AiImageEditorModal.jsx
//
// „Editează cu AI”: fotografie -> stil (+ temă / format / instrucțiuni) -> cost -> confirmare -> progres ->
// înainte / după -> Adaugă în galerie / Setează ca principală / Regenerează / Respinge.
// Nimic nu se înlocuiește automat: originalul rămâne în galerie; rezultatul intră doar la confirmare.
import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";

import { api } from "../../lib/api";
import Modal from "../../pages/Vendor/ProfilMagazin/ui/Modal";
import AiCreditCostNote from "../aiCredits/AiCreditCostNote.jsx";
import styles from "./AiImageEditor.module.css";
import {
  IMAGE_EDIT_API,
  IMAGE_EDIT_CREDIT_FEATURE,
  addEditedImage,
  imageEditErrorText,
  imageEditMissing,
  imageEditRequestBody,
  newImageEditRequestId,
  progressText,
} from "./aiImageEditorLogic.js";

const STYLE_HINTS = {
  catalog_white: "Fundal alb curat, umbră discretă",
  transparent: "Doar produsul, fără fundal",
  studio: "Fundal neutru de studio, lumină difuză",
  light_clarity: "Aceeași fotografie, mai luminoasă și mai clară",
  elegant_decor: "Suprafață elegantă, lumină naturală",
  themed_decor: "Crăciun, Paște, aniversare…",
  promo: "Compoziție pentru rețele sociale",
  custom: "Descrii tu ce vrei",
};

export default function AiImageEditorModal({ open, onClose, images = [], initialIndex = 0, resolveUrl = (u) => u, onApply, zIndex = 1100 }) {
  const [options, setOptions] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [choice, setChoice] = useState({ index: initialIndex, operation: "catalog_white", theme: "", customTheme: "", format: "original", quality: "standard", instructions: "" });
  const [phase, setPhase] = useState("setup"); // setup | confirm | working | result
  const [requestId, setRequestId] = useState("");
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");
  const [needsCredits, setNeedsCredits] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [compare, setCompare] = useState(50);
  const [applying, setApplying] = useState(false);
  const resultRef = useRef(null);
  resultRef.current = result;

  const list = useMemo(() => (Array.isArray(images) ? images.filter(Boolean) : []), [images]);
  const imageUrl = list[choice.index] ? resolveUrl(list[choice.index]) : "";
  const full = { ...choice, imageUrl };
  const missing = options ? imageEditMissing(full, options) : "Se încarcă opțiunile…";
  const op = options?.operations.find((o) => o.key === choice.operation);

  useEffect(() => {
    if (!open) return undefined;
    let alive = true;
    setChoice((c) => ({ ...c, index: Math.min(initialIndex, Math.max(0, list.length - 1)) }));
    setPhase("setup");
    setResult(null);
    setError("");
    api(`${IMAGE_EDIT_API}/options`)
      .then((d) => alive && setOptions(d))
      .catch((e) => alive && setLoadError(e?.data?.message || "Editorul nu este disponibil momentan."));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (phase !== "working") return undefined;
    setSeconds(0);
    const t = setInterval(() => setSeconds((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [phase]);

  // rezultatul neacceptat se șterge la închidere / respingere (originalul nu e atins)
  const discard = (r = resultRef.current) => {
    if (r?.resultKey) api(`${IMAGE_EDIT_API}/discard`, { method: "POST", body: { resultKey: r.resultKey } }).catch(() => {});
  };

  const close = () => {
    if (phase === "working") return; // generarea în curs nu se abandonează din greșeală
    discard();
    setResult(null);
    onClose?.();
  };

  async function generate(id) {
    setPhase("working");
    setError("");
    setNeedsCredits(false);
    try {
      const r = await api(IMAGE_EDIT_API, { method: "POST", body: imageEditRequestBody(full, id), headers: { "Idempotency-Key": id } });
      setResult(r);
      setCompare(50);
      setPhase("result");
    } catch (e) {
      setError(imageEditErrorText(e));
      setNeedsCredits(String(e?.data?.error || "").startsWith("ai_credits"));
      setPhase("confirm");
      setRequestId(""); // o reîncercare explicită = cerere nouă (rezervarea eșuată a fost restituită)
    }
  }

  const confirmGenerate = () => {
    const id = requestId || newImageEditRequestId();
    setRequestId(id);
    generate(id);
  };

  const regenerate = () => {
    discard();
    setResult(null);
    setRequestId("");
    setPhase("confirm"); // costul se confirmă din nou: nicio regenerare automată
  };

  async function apply(asMain) {
    if (!result) return;
    const check = addEditedImage(list, "pending", { asMain });
    if (check.error) {
      setError(check.error);
      return;
    }
    setApplying(true);
    setError("");
    try {
      const a = await api(`${IMAGE_EDIT_API}/accept`, { method: "POST", body: { resultKey: result.resultKey } });
      const next = addEditedImage(list, a.url, { asMain });
      if (next.error) throw new Error(next.error);
      onApply?.(next.images, { url: a.url, asMain, operation: result.operation, decor: result.decor });
      setResult(null);
      onClose?.();
    } catch (e) {
      setError(imageEditErrorText(e));
    } finally {
      setApplying(false);
    }
  }

  if (!open) return null;

  return (
    <Modal open={open} onClose={close} maxWidth={760} zIndex={zIndex}>
      <div className={styles.editor} aria-label="Editează cu AI">
        <header className={styles.head}>
          <h3 className={styles.title}>Editează cu AI</h3>
          <p className={styles.sub}>Fotografia originală rămâne în galerie. Rezultatul se adaugă doar dacă îl confirmi.</p>
          {options?.mock ? <p className={styles.mock}>Simulare locală: fără AI real, fără credite reale.</p> : null}
        </header>

        {loadError ? <p className={styles.error} role="alert">{loadError}</p> : null}

        {(phase === "setup" || phase === "confirm") && options ? (
          <div className={styles.body}>
            <section>
              <h4 className={styles.h4}>1. Fotografia</h4>
              <div className={styles.thumbs} role="radiogroup" aria-label="Fotografia de editat">
                {list.map((u, i) => (
                  <button key={`${u}-${i}`} type="button" role="radio" aria-checked={choice.index === i} className={`${styles.thumb} ${choice.index === i ? styles.on : ""}`} onClick={() => setChoice({ ...choice, index: i })}>
                    <img src={resolveUrl(u)} alt={`Fotografia ${i + 1}`} />
                  </button>
                ))}
              </div>
            </section>

            <section>
              <h4 className={styles.h4}>2. Stilul</h4>
              <div className={styles.styles} role="radiogroup" aria-label="Stilul editării">
                {options.operations.map((o) => (
                  <button key={o.key} type="button" role="radio" aria-checked={choice.operation === o.key} className={`${styles.style} ${choice.operation === o.key ? styles.on : ""}`} onClick={() => setChoice({ ...choice, operation: o.key })}>
                    <strong>{o.label}</strong>
                    <small>{STYLE_HINTS[o.key] || ""}</small>
                  </button>
                ))}
              </div>
              {op?.needsTheme ? (
                <div className={styles.chips} role="radiogroup" aria-label="Tema">
                  {options.themes.map((t) => (
                    <button key={t.key} type="button" role="radio" aria-checked={choice.theme === t.key} className={`${styles.chip} ${choice.theme === t.key ? styles.on : ""}`} onClick={() => setChoice({ ...choice, theme: t.key })}>
                      {t.label}
                    </button>
                  ))}
                  <button type="button" role="radio" aria-checked={choice.theme === "custom"} className={`${styles.chip} ${choice.theme === "custom" ? styles.on : ""}`} onClick={() => setChoice({ ...choice, theme: "custom" })}>
                    Altă ocazie…
                  </button>
                  {choice.theme === "custom" ? (
                    <input className={styles.input} maxLength={80} placeholder="Ex: Ziua Îndrăgostiților, 1 Iunie" value={choice.customTheme} onChange={(e) => setChoice({ ...choice, customTheme: e.target.value })} />
                  ) : null}
                </div>
              ) : null}
              {op?.decor ? <p className={styles.note}>Decorul rămâne în fundal și nu este inclus în vânzare. Produsul nu se modifică.</p> : null}
            </section>

            <section className={styles.row}>
              <label className={styles.field}>
                <span className={styles.h4}>3. Format</span>
                <select className={styles.input} value={choice.format} onChange={(e) => setChoice({ ...choice, format: e.target.value })}>
                  {options.formats.map((f) => (
                    <option key={f.key} value={f.key}>{f.label}</option>
                  ))}
                </select>
              </label>
              <label className={styles.field}>
                <span className={styles.h4}>Calitate</span>
                <select className={styles.input} value={choice.quality} onChange={(e) => setChoice({ ...choice, quality: e.target.value })}>
                  {options.qualities.map((q) => (
                    <option key={q.key} value={q.key} disabled={!q.available}>
                      {q.label}
                      {q.available ? "" : " (în curând)"}
                    </option>
                  ))}
                </select>
              </label>
            </section>

            <label className={styles.field}>
              <span className={styles.h4}>4. Instrucțiuni {op?.needsInstructions ? "" : "(opțional)"}</span>
              <textarea className={styles.input} rows={2} maxLength={400} placeholder="Ex: lumină caldă de dimineață, suprafață din lemn deschis" value={choice.instructions} onChange={(e) => setChoice({ ...choice, instructions: e.target.value })} />
            </label>

            {error ? (
              <p className={styles.error} role="alert">
                {error}
                {needsCredits ? (
                  <>
                    {" "}
                    <Link className={styles.buyLink} to="/desktop#credite-ai" target="_blank" rel="noopener">
                      Cumpără credite AI
                    </Link>
                  </>
                ) : null}
              </p>
            ) : null}

            <footer className={styles.foot}>
              <AiCreditCostNote
                feature={IMAGE_EDIT_CREDIT_FEATURE}
                style={{ textAlign: "left" }}
                tail="Creditele se consumă doar dacă rezultatul este generat."
                buyHref="/desktop#credite-ai"
              />
              {phase === "setup" ? (
                <button type="button" className={styles.primary} disabled={!!missing} title={missing || undefined} onClick={() => setPhase("confirm")}>
                  Continuă
                </button>
              ) : (
                <div className={styles.confirm}>
                  <span>Confirmi editarea fotografiei {choice.index + 1} cu stilul „{op?.label}”?</span>
                  <button type="button" className={styles.secondary} onClick={() => setPhase("setup")}>Înapoi</button>
                  <button type="button" className={styles.primary} disabled={!!missing} onClick={confirmGenerate}>
                    Confirmă și generează
                  </button>
                </div>
              )}
            </footer>
          </div>
        ) : null}

        {phase === "working" ? (
          <div className={styles.working} role="status" aria-live="polite">
            <div className={styles.spinner} aria-hidden="true" />
            <p>{progressText(seconds)}</p>
            <small>{seconds}s</small>
          </div>
        ) : null}

        {phase === "result" && result ? (
          <div className={styles.body}>
            <div className={styles.compare} style={{ "--pos": `${compare}%` }}>
              <img className={styles.before} src={imageUrl} alt="Înainte (originalul)" />
              <img className={`${styles.after} ${result.transparent ? styles.checker : ""}`} src={result.resultUrl} alt="După (editată cu AI)" />
              <span className={styles.tagBefore}>Înainte</span>
              <span className={styles.tagAfter}>După</span>
            </div>
            <input type="range" min={0} max={100} value={compare} onChange={(e) => setCompare(Number(e.target.value))} aria-label="Compară înainte și după" className={styles.slider} />
            <p className={styles.note}>
              Verifică atent forma, culorile, inscripțiile și detaliile produsului. Dacă ceva diferă de produsul real, respinge rezultatul.
              {result.decor ? " Decorul nu este inclus în vânzare." : ""}
            </p>
            {error ? <p className={styles.error} role="alert">{error}</p> : null}
            <footer className={styles.actions}>
              <button type="button" className={styles.primary} disabled={applying} onClick={() => apply(false)}>Adaugă în galerie</button>
              <button type="button" className={styles.secondary} disabled={applying} onClick={() => apply(true)}>Setează ca imagine principală</button>
              <button type="button" className={styles.secondary} disabled={applying} onClick={regenerate}>Regenerează…</button>
              <button
                type="button"
                className={styles.danger}
                disabled={applying}
                onClick={() => {
                  discard();
                  setResult(null);
                  setPhase("setup");
                }}
              >
                Respinge
              </button>
            </footer>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}
