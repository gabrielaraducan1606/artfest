// src/pages/Cadou/CadouPage.jsx
//
// artfest.ro/cadou - catalogul public al târgului de Crăciun (fără cont). Mobil întâi.
// /cadou            catalogul
// /cadou/p/:id      același catalog + detaliile produsului (link individual, distribuibil)
// Coșul: localStorage (doar id-uri + cantități). Solicitarea de rezervare NU este o confirmare.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { ShoppingBag, MapPin, Search, X, Minus, Plus, Share2, Gift, ChevronLeft, ChevronRight, Trash2, Check, Loader2 } from "lucide-react";
import logo from "../../assets/LogoArtfest.png";
// logo decupat (fără marginea transparentă a originalului 1024 px) și redus la 3x din 56 px: doar pentru bara /cadou
import headerLogo from "./artfestLogoCadou.png";
import styles from "./Cadou.module.css";
import { accessoryOptions, cartTotalsView, wrapOptions } from "./cadouExtras.js";

// plata se face DOAR la căsuța Artfest (fără plată online, fără date de card)
const PAY_AT_PICKUP_TEXT = "Rezervă cadourile online și achită la ridicare, la căsuța Artfest, numerar sau cu cardul.";
import {
  BUDGETS,
  PAGE_SIZE,
  PAYMENT_LABELS,
  SORTS,
  cartBody,
  cartCount,
  catalogUrl,
  clearCart,
  fetchCatalog,
  fetchItem,
  fetchQuote,
  formatLei,
  inBudget,
  loadCart,
  matches,
  recipientShortName,
  resetSubmitKey,
  saveCart,
  sendReservation,
  shareLink,
  sortItems,
  submitKey,
} from "./cadouStore.js";

const SHARE_TEXT = "Descoperă cadourile de la Târgul de Crăciun din Buzău. Alege, rezervă și ridică de la căsuța Artfest!";

function useDocumentMeta(title) {
  useEffect(() => {
    const prev = document.title;
    // marginea implicită a <body> (8px) produce scroll orizontal; anulată DOAR pe această pagină
    const prevMargin = document.body.style.margin;
    document.title = title;
    document.body.style.margin = "0";
    return () => {
      document.title = prev;
      document.body.style.margin = prevMargin;
    };
  }, [title]);
}

function Photo({ src, alt, className = "", eager = false }) {
  const [broken, setBroken] = useState(false);
  if (!src || broken) {
    return (
      <div className={`${styles.photoFallback} ${className}`} role="img" aria-label={alt || "Fără fotografie"}>
        <Gift size={34} strokeWidth={1.4} aria-hidden="true" />
        <span>Fotografie în curând</span>
      </div>
    );
  }
  return <img src={src} alt={alt || ""} className={`${styles.photo} ${className}`} loading={eager ? "eager" : "lazy"} decoding="async" onError={() => setBroken(true)} />;
}

function Price({ item, large = false }) {
  return (
    <div className={`${styles.price} ${large ? styles.priceLarge : ""}`}>
      <strong>{formatLei(item.priceCents)}</strong>
      {item.onOffer && item.listPriceCents ? (
        <>
          <s aria-label={`Preț înainte de reducere ${formatLei(item.listPriceCents)}`}>{formatLei(item.listPriceCents)}</s>
          <span className={styles.offerBadge}>−{item.discountPercent}%</span>
        </>
      ) : null}
    </div>
  );
}

function Qty({ value, min = 1, max, onChange, label }) {
  return (
    <div className={styles.qty} role="group" aria-label={label || "Cantitate"}>
      <button type="button" onClick={() => onChange(Math.max(min, value - 1))} disabled={value <= min} aria-label="Scade cantitatea">
        <Minus size={16} />
      </button>
      <span aria-live="polite">{value}</span>
      <button type="button" onClick={() => onChange(Math.min(max, value + 1))} disabled={value >= max} aria-label="Crește cantitatea">
        <Plus size={16} />
      </button>
    </div>
  );
}

/* ===================== card produs ===================== */

/** „Pentru cine cauți un cadou?” - doar destinatarii cu produse disponibile (filtrați pe server). */
function RecipientStrip({ recipients, value, onChange }) {
  if (!recipients.length) return null;
  return (
    <section className={styles.recipients} aria-labelledby="recipients-title">
      <h2 id="recipients-title">Pentru cine cauți un cadou?</h2>
      <div className={styles.recipientRow}>
        {recipients.map((r) => {
          const active = value === r.slug;
          return (
            <button
              key={r.slug}
              type="button"
              className={active ? styles.recipientActive : styles.recipient}
              aria-pressed={active}
              aria-label={`${r.name} (${r.count === 1 ? "1 cadou" : `${r.count} cadouri`})`}
              onClick={() => onChange(active ? "" : r.slug)}
            >
              <span className={styles.recipientImg}>
                {r.image ? <img src={r.image} alt="" loading="lazy" decoding="async" /> : <Gift size={24} strokeWidth={1.4} aria-hidden="true" />}
              </span>
              <span className={styles.recipientName}>{recipientShortName(r.name)}</span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

function ProductCard({ item, inCart, onOpen, onReserve }) {
  return (
    <article className={styles.card}>
      <button type="button" className={styles.cardMedia} onClick={() => onOpen(item.id)} aria-label={`Detalii: ${item.title}`}>
        {item.image ? <img src={item.image} alt="" aria-hidden="true" className={styles.cardBackdrop} loading="lazy" decoding="async" /> : null}
        <Photo src={item.image} alt={item.title} />
        {item.onOffer ? <span className={styles.cardOffer}>−{item.discountPercent}%</span> : null}
        {item.reserved ? (
          <span className={styles.cardReserved}>Rezervat temporar</span>
        ) : item.availability === "low" ? (
          <span className={styles.cardLow}>Ultimele bucăți</span>
        ) : null}
      </button>
      <div className={styles.cardBody}>
        <button type="button" className={styles.cardTitle} onClick={() => onOpen(item.id)}>
          {item.title}
        </button>
        <Price item={item} />
        <div className={styles.cardActions}>
          <button type="button" className={styles.reserveBtn} onClick={() => onReserve(item)} disabled={Boolean(item.reserved) && !inCart}>
            {item.reserved && !inCart ? (
              "Rezervat temporar"
            ) : inCart ? (
              <>
                <Check size={16} /> În coș ({inCart})
              </>
            ) : (
              <>
                <ShoppingBag size={16} /> Adaugă în coș
              </>
            )}
          </button>
        </div>
      </div>
    </article>
  );
}

/* ===================== detalii produs ===================== */

function Lightbox({ images, index, onClose, onIndex, title }) {
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape") onClose();
      if (e.key === "ArrowRight") onIndex((index + 1) % images.length);
      if (e.key === "ArrowLeft") onIndex((index - 1 + images.length) % images.length);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [index, images.length, onClose, onIndex]);
  return (
    <div className={styles.lightbox} role="dialog" aria-modal="true" aria-label={`Fotografii: ${title}`} onClick={onClose}>
      <button type="button" className={styles.lightboxClose} onClick={onClose} aria-label="Închide">
        <X size={26} />
      </button>
      <img src={images[index]} alt={title} onClick={(e) => e.stopPropagation()} />
      {images.length > 1 ? (
        <>
          <button type="button" className={`${styles.lightboxNav} ${styles.lightboxPrev}`} onClick={(e) => (e.stopPropagation(), onIndex((index - 1 + images.length) % images.length))} aria-label="Fotografia anterioară">
            <ChevronLeft size={30} />
          </button>
          <button type="button" className={`${styles.lightboxNav} ${styles.lightboxNext}`} onClick={(e) => (e.stopPropagation(), onIndex((index + 1) % images.length))} aria-label="Fotografia următoare">
            <ChevronRight size={30} />
          </button>
        </>
      ) : null}
    </div>
  );
}

function ProductSheet({ id, fallback, inCart, onClose, onAdd, onToast }) {
  const [state, setState] = useState({ loading: true, item: null, error: null });
  const [qty, setQty] = useState(1);
  const [photo, setPhoto] = useState(0);
  const [zoom, setZoom] = useState(false);

  useEffect(() => {
    let alive = true;
    setState({ loading: true, item: null, error: null });
    setPhoto(0);
    setQty(1);
    fetchItem(id)
      .then((r) => alive && setState({ loading: false, item: r.item, error: null }))
      .catch((e) => alive && setState({ loading: false, item: null, error: e.status === 404 ? "Produsul nu mai este disponibil." : "Nu am putut încărca produsul." }));
    return () => {
      alive = false;
    };
  }, [id]);

  useEffect(() => {
    const onKey = (e) => e.key === "Escape" && !zoom && onClose();
    window.addEventListener("keydown", onKey);
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = "";
    };
  }, [onClose, zoom]);

  const item = state.item || fallback;
  const images = item?.images?.length ? item.images : item?.image ? [item.image] : [];
  const max = Math.max(1, (item?.maxQty || 1) - (inCart || 0));

  const share = async () => {
    const r = await shareLink({ url: catalogUrl(`/p/${id}`), title: item?.title || "Cadou Artfest", text: SHARE_TEXT });
    if (r === "copied") onToast("Linkul a fost copiat.");
    else if (r === "failed") onToast("Nu am putut copia linkul.");
  };

  return (
    <div className={styles.sheetBackdrop} onClick={onClose}>
      <section className={styles.sheet} role="dialog" aria-modal="true" aria-label={item?.title || "Produs"} onClick={(e) => e.stopPropagation()}>
        <button type="button" className={styles.sheetClose} onClick={onClose} aria-label="Închide">
          <X size={22} />
        </button>
        {state.loading && !item ? (
          <div className={styles.center}>
            <Loader2 className={styles.spin} /> Se încarcă…
          </div>
        ) : !item ? (
          <div className={styles.center}>{state.error}</div>
        ) : (
          <div className={styles.sheetGrid}>
            <div className={styles.gallery}>
              <button type="button" className={styles.galleryMain} onClick={() => images.length && setZoom(true)} aria-label="Mărește fotografia">
                <Photo src={images[photo]} alt={item.title} eager />
              </button>
              {images.length > 1 ? (
                <div className={styles.thumbs}>
                  {images.map((src, i) => (
                    <button key={src + i} type="button" className={i === photo ? styles.thumbActive : styles.thumb} onClick={() => setPhoto(i)} aria-label={`Fotografia ${i + 1}`}>
                      <img src={src} alt="" loading="lazy" />
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
            <div className={styles.sheetInfo}>
              <h2>{item.title}</h2>
              <Price item={item} large />
              {state.error ? <p className={styles.warn}>{state.error}</p> : null}
              {item.reserved ? (
                <p className={styles.reservedNote}>
                  Rezervat temporar de un alt client. Dacă rezervarea nu este ridicată, produsul redevine disponibil aici.
                </p>
              ) : item.availability === "low" ? (
                <p className={styles.low}>Ultimele bucăți disponibile</p>
              ) : null}
              {item.includes?.length ? <p className={styles.includes}>Include: {item.includes.join(", ")}</p> : null}
              {item.description ? <p className={styles.description}>{item.description}</p> : null}
              {!state.error && item.reserved ? (
                <div className={styles.sheetActions}>
                  <button type="button" className={`${styles.primaryBtn} ${styles.reservedBtn}`} disabled>
                    Rezervat temporar
                  </button>
                </div>
              ) : !state.error ? (
                <div className={styles.sheetActions}>
                  <Qty value={Math.min(qty, max)} max={max} onChange={setQty} />
                  <button type="button" className={styles.primaryBtn} onClick={() => onAdd(item, Math.min(qty, max))} disabled={(inCart || 0) >= (item.maxQty || 1)}>
                    <ShoppingBag size={18} /> {(inCart || 0) >= (item.maxQty || 1) ? "Toate bucățile sunt în coș" : "Adaugă în coș"}
                  </button>
                </div>
              ) : null}
              <button type="button" className={styles.shareBtn} onClick={share}>
                <Share2 size={16} /> Distribuie
              </button>
              <p className={styles.note}>Adăugarea în coș nu rezervă produsul. Disponibilitatea se confirmă de echipa Artfest.</p>
              <p className={styles.note}>{PAY_AT_PICKUP_TEXT}</p>
              {item.creator ? <p className={styles.productInfo}>Produs oferit de: {item.creator}</p> : null}
            </div>
          </div>
        )}
        {zoom && images.length ? <Lightbox images={images} index={photo} onIndex={setPhoto} onClose={() => setZoom(false)} title={item.title} /> : null}
      </section>
    </div>
  );
}

/* ===================== coș + formular ===================== */

const PROBLEM_TEXT = {
  unavailable: "nu mai este disponibil",
  insufficient_stock: "disponibil doar în cantitate mai mică",
  reserved: "este rezervat temporar de alt client",
};

function Totals({ totals }) {
  if (!totals) return null;
  const t = cartTotalsView(totals);
  return (
    <dl className={styles.totals}>
      <div>
        <dt>Subtotal cadouri</dt>
        <dd>{formatLei(t.giftsCents)}</dd>
      </div>
      {t.extrasCents > 0 ? (
        <div>
          <dt>Subtotal accesorii</dt>
          <dd>{formatLei(t.extrasCents)}</dd>
        </div>
      ) : null}
      {t.discountCents > 0 ? (
        <div className={styles.savings}>
          <dt>Reducere</dt>
          <dd>−{formatLei(t.discountCents)}</dd>
        </div>
      ) : null}
      <div className={styles.grandTotal}>
        <dt>Total la ridicare</dt>
        <dd>{formatLei(t.totalCents)}</dd>
      </div>
    </dl>
  );
}

/**
 * „Completează cadoul tău”: accesorii opționale (pungi, scrisori, felicitări, seturi), câte un rând, fără
 * fotografii; nimic preselectat. Lista, prețurile și stocul vin din Admin / inventar (nimic fix aici).
 * Secțiunea lipsește dacă nu există accesorii active și disponibile.
 */
function AccessoriesPicker({ options, cart, setPackaging }) {
  const list = accessoryOptions(options);
  if (!list.length) return null;
  return (
    <section className={styles.extras} aria-labelledby="extras-title">
      <h3 id="extras-title">Completează cadoul tău 🎁</h3>
      <p>Adaugă un ambalaj festiv sau câteva cuvinte pentru cei dragi.</p>
      <ul className={styles.extrasList}>
        {list.map((p) => {
          const q = cart.packaging[p.id] || 0;
          const max = Math.max(0, p.maxQty || 0);
          return (
            <li key={p.id} className={styles.extrasRow}>
              <span className={styles.extrasName}>{p.name}</span>
              <span className={styles.extrasPrice}>{formatLei(p.priceCents)}</span>
              {q ? (
                <span className={styles.extrasQty}>
                  <button type="button" className={styles.roundBtn} onClick={() => setPackaging(p.id, q - 1)} aria-label={`Scade ${p.name}`}>
                    <Minus size={16} />
                  </button>
                  <span aria-live="polite" aria-label={`Cantitate ${p.name}`}>{q}</span>
                  <button type="button" className={styles.roundBtn} onClick={() => setPackaging(p.id, Math.min(max, q + 1))} disabled={q >= max} aria-label={`Adaugă încă ${p.name}`}>
                    <Plus size={16} />
                  </button>
                </span>
              ) : (
                <button type="button" className={styles.roundBtn} onClick={() => setPackaging(p.id, 1)} disabled={max < 1} aria-label={`Adaugă ${p.name}`}>
                  <Plus size={16} />
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function PackagingPicker({ options, cart, setPackaging }) {
  // doar serviciul de împachetare (WRAP); pungile și accesoriile sunt în „Completează cadoul tău”
  options = wrapOptions(options);
  if (!options?.length) return null;
  return (
    <section className={styles.packaging} aria-labelledby="pk-title">
      <h3 id="pk-title">Îți pregătim cadourile?</h3>
      <p>Alege ambalajul potrivit și ridică produsele gata pregătite pentru a fi dăruite!</p>
      <div className={styles.packagingList}>
        {options.map((p) => {
          const q = cart.packaging[p.id] || 0;
          return (
            <div key={p.id} className={styles.packagingItem}>
              <Photo src={p.image} alt={p.name} className={styles.packagingPhoto} />
              <div className={styles.packagingInfo}>
                <strong>{p.name}</strong>
                {p.description ? <span>{p.description}</span> : null}
                <span className={styles.packagingPrice}>
                  {formatLei(p.priceCents)}
                  {p.kind === "WRAP" ? " / cadou" : " / buc."}
                  {p.availability === "low" ? <em> · stoc limitat</em> : null}
                </span>
              </div>
              {q ? (
                <Qty value={q} min={0} max={p.maxQty} onChange={(v) => setPackaging(p.id, v)} label={`Cantitate ${p.name}`} />
              ) : (
                <button type="button" className={styles.addSmall} onClick={() => setPackaging(p.id, 1)} aria-label={`Adaugă ${p.name}`}>
                  <Plus size={16} /> Adaugă
                </button>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function todayInBucharest() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Bucharest" }).format(new Date());
}

function ReservationForm({ catalog, quote, onSubmit, submitting, errors, generalError }) {
  const r = catalog.reservations;
  const firstDate = r.firstPickupDate > todayInBucharest() ? r.firstPickupDate : todayInBucharest();
  const [form, setForm] = useState({ name: "", phone: "", pickupDate: "", pickupSlot: "", paymentMethod: "", notes: "", wrapNotes: "", website: "" });
  const startedAt = useRef(Date.now());
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const hasWrap = quote?.lines?.some((l) => l.kind === "PACKAGING" && l.packagingKind === "WRAP");

  const submit = (e) => {
    e.preventDefault();
    if (submitting) return;
    onSubmit({ ...form, formStartedAt: startedAt.current });
  };

  const err = (k) => (errors?.[k] ? <span className={styles.fieldError} id={`err-${k}`}>{errors[k]}</span> : null);

  return (
    <form className={styles.form} onSubmit={submit} noValidate>
      <h3>Datele pentru rezervare</h3>
      <label>
        Nume și prenume *
        <input value={form.name} onChange={set("name")} autoComplete="name" maxLength={120} required aria-invalid={Boolean(errors?.name)} aria-describedby={errors?.name ? "err-name" : undefined} />
        {err("name")}
      </label>
      <label>
        Telefon *
        <input value={form.phone} onChange={set("phone")} type="tel" inputMode="tel" autoComplete="tel" maxLength={20} placeholder="07xx xxx xxx" required aria-invalid={Boolean(errors?.phone)} aria-describedby={errors?.phone ? "err-phone" : undefined} />
        {err("phone")}
      </label>
      <div className={styles.formRow}>
        <label>
          Data ridicării *
          <input type="date" value={form.pickupDate} onChange={set("pickupDate")} min={firstDate} max={r.lastPickupDate || undefined} required aria-invalid={Boolean(errors?.pickupDate)} />
          {err("pickupDate")}
        </label>
        {r.pickupSlots?.length ? (
          <label>
            Interval orar
            <select value={form.pickupSlot} onChange={set("pickupSlot")}>
              <option value="">Oricând</option>
              {r.pickupSlots.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
            {err("pickupSlot")}
          </label>
        ) : null}
      </div>
      <fieldset className={styles.payment}>
        <legend>Cum plătești la ridicare? *</legend>
        {r.paymentMethods.map((m) => (
          <label key={m} className={form.paymentMethod === m ? styles.radioActive : styles.radio}>
            <input type="radio" name="paymentMethod" value={m} checked={form.paymentMethod === m} onChange={set("paymentMethod")} />
            {PAYMENT_LABELS[m] || m}
          </label>
        ))}
        {err("paymentMethod")}
        <small>{PAY_AT_PICKUP_TEXT} Nu plătești nimic acum și nu îți cerem datele cardului.</small>
      </fieldset>
      {hasWrap ? (
        <label>
          Instrucțiuni pentru ambalare
          <textarea value={form.wrapNotes} onChange={set("wrapNotes")} rows={2} maxLength={1000} placeholder="Ex.: fiecare produs ambalat separat, fundă roșie" />
          {err("wrapNotes")}
        </label>
      ) : null}
      <label>
        Observații
        <textarea value={form.notes} onChange={set("notes")} rows={2} maxLength={1000} />
        {err("notes")}
      </label>
      {/* câmp-capcană pentru roboți: ascuns vizual și pentru cititoarele de ecran */}
      <div className={styles.hp} aria-hidden="true">
        <label>
          Website
          <input tabIndex={-1} autoComplete="off" value={form.website} onChange={set("website")} />
        </label>
      </div>
      <p className={styles.privacy}>
        Folosim numele și telefonul doar pentru a te contacta despre această rezervare (confirmare, modificări, ridicare). Nu le folosim pentru marketing.{" "}
        <a href="/confidentialitate" target="_blank" rel="noopener noreferrer">
          Politica de confidențialitate
        </a>
      </p>
      {generalError ? (
        <p className={styles.formError} role="alert">
          {generalError}
        </p>
      ) : null}
      <button type="submit" className={styles.primaryBtn} disabled={submitting || !quote?.ok}>
        {submitting ? (
          <>
            <Loader2 className={styles.spin} size={18} /> Se trimite…
          </>
        ) : (
          "Trimite solicitarea de rezervare"
        )}
      </button>
      <p className={styles.note}>Aceasta este o solicitare. Rezervarea devine fermă doar după ce te contactăm și o confirmăm.</p>
    </form>
  );
}

function Success({ result, catalog, onClose }) {
  const card = result.paymentMethod === "CARD_ON_PICKUP";
  return (
    <div className={styles.success} role="status">
      <div className={styles.successIcon}>
        <Check size={30} />
      </div>
      <h3>Solicitarea ta de rezervare a fost înregistrată!</h3>
      <p className={styles.reference}>
        Număr de referință: <strong>{result.reference}</strong>
      </p>
      <p>Echipa Artfest va verifica disponibilitatea produselor și te va contacta pentru confirmare.</p>
      <p>
        Te așteptăm la căsuța Artfest, nr. 36, Piața Daciei, Buzău. {card ? "Poți plăti cu cardul la ridicare." : "Plata se face în numerar, la ridicare."}
      </p>
      <Totals totals={result.totals} />
      <p className={styles.note}>Păstrează numărul de referință. Produsele sunt rezervate doar după confirmarea noastră.</p>
      {catalog?.texts?.directionsUrl ? (
        <a className={styles.secondaryBtn} href={catalog.texts.directionsUrl} target="_blank" rel="noopener noreferrer">
          <MapPin size={16} /> Vezi pe hartă
        </a>
      ) : null}
      <button type="button" className={styles.primaryBtn} onClick={onClose}>
        Înapoi la cadouri
      </button>
    </div>
  );
}

function CartDrawer({ catalog, cart, setItem, setPackaging, onClose, onSuccess }) {
  const [quote, setQuote] = useState(null);
  const [loading, setLoading] = useState(false);
  const [step, setStep] = useState("cart");
  const [submitting, setSubmitting] = useState(false);
  const [errors, setErrors] = useState(null);
  const [generalError, setGeneralError] = useState(null);
  const [changed, setChanged] = useState(false);
  // ce s-a schimbat la trimitere (produs vândut / retras / ascuns / cantitate mai mică), afișat clientului
  const [changedProblems, setChangedProblems] = useState([]);
  const [result, setResult] = useState(null);
  const seq = useRef(0);
  const count = cartCount(cart);
  const reservationsOn = catalog.reservations.enabled;
  const body = JSON.stringify(cartBody(cart));

  useEffect(() => {
    if (result) return undefined;
    if (!count) {
      setQuote(null);
      return undefined;
    }
    const my = ++seq.current;
    setLoading(true);
    const t = setTimeout(() => {
      fetchQuote(cart)
        .then((q) => my === seq.current && setQuote(q))
        .catch(() => my === seq.current && setQuote({ ok: false, problems: [{ reason: "network" }], lines: [], totals: null }))
        .finally(() => my === seq.current && setLoading(false));
    }, 250);
    return () => clearTimeout(t);
    // body = serializarea coșului; cart e citit în efect
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [body, count, result]);

  useEffect(() => {
    const onKey = (e) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = "";
    };
  }, [onClose]);

  /** Ajustează coșul la cotația serverului (cantități disponibile / produse indisponibile). */
  const applyServerQuote = (q) => {
    for (const p of q.problems || []) {
      const setter = p.kind === "packaging" ? setPackaging : setItem;
      if (p.id) setter(p.id, p.reason === "insufficient_stock" ? p.available : 0);
    }
  };

  const submit = async (form) => {
    setSubmitting(true);
    setErrors(null);
    setGeneralError(null);
    try {
      const r = await sendReservation({ ...form, ...cartBody(cart), quoteHash: quote?.quoteHash }, submitKey());
      resetSubmitKey();
      clearCart();
      setResult(r.reservation);
      onSuccess();
    } catch (e) {
      const d = e.data || {};
      if (d.error === "invalid_fields") {
        setErrors(d.fields || {});
        setGeneralError(d.message || "Verifică datele completate.");
      } else if (d.error === "quote_changed" || d.error === "cart_changed") {
        // prețuri / stoc schimbate: clientul vede noul coș și reconfirmă explicit
        resetSubmitKey();
        if (d.quote) {
          setQuote(d.quote);
          applyServerQuote(d.quote);
        }
        setChangedProblems((d.quote?.problems || []).filter((p) => p.reason !== "network"));
        setChanged(true);
        setStep("cart");
      } else if (e.status === 429) {
        setGeneralError(d.message || "Prea multe solicitări. Încearcă din nou în câteva minute.");
      } else if (d.error === "idempotency_conflict") {
        resetSubmitKey();
        setGeneralError("Coșul s-a modificat. Apasă din nou „Trimite solicitarea”.");
      } else if (d.message && e.status && e.status < 500) {
        setGeneralError(d.message);
      } else {
        // eroare de rețea / server: aceeași cheie => reîncercarea nu creează o a doua solicitare
        setGeneralError("Nu am putut trimite solicitarea. Verifică conexiunea și încearcă din nou.");
      }
    } finally {
      setSubmitting(false);
    }
  };

  const lineByKey = new Map((quote?.lines || []).map((l) => [`${l.kind}:${l.id}`, l]));
  const itemsInfo = new Map(catalog.items.map((i) => [i.id, i]));

  return (
    <div className={styles.sheetBackdrop} onClick={onClose}>
      <aside className={styles.drawer} role="dialog" aria-modal="true" aria-label="Coșul tău" onClick={(e) => e.stopPropagation()}>
        <header className={styles.drawerHead}>
          {step === "form" && !result ? (
            <button type="button" className={styles.iconBtn} onClick={() => setStep("cart")} aria-label="Înapoi la coș">
              <ChevronLeft size={22} />
            </button>
          ) : null}
          <h2>{result ? "Solicitare trimisă" : step === "form" ? "Finalizează solicitarea" : "Coșul tău"}</h2>
          <button type="button" className={styles.iconBtn} onClick={onClose} aria-label="Închide coșul">
            <X size={22} />
          </button>
        </header>
        <div className={styles.drawerBody}>
          {result ? (
            <Success result={result} catalog={catalog} onClose={onClose} />
          ) : !count ? (
            <div className={styles.empty}>
              <ShoppingBag size={36} strokeWidth={1.3} />
              <p>Coșul este gol.</p>
              <button type="button" className={styles.primaryBtn} onClick={onClose}>
                Descoperă cadourile
              </button>
            </div>
          ) : step === "cart" ? (
            <>
              {changed ? (
                <p className={styles.changed} role="alert">
                  Prețurile sau disponibilitatea s-au actualizat. Am ajustat coșul — verifică-l și confirmă din nou.
                  {changedProblems.map((p, i) => (
                    <span key={i} className={styles.changedLine}>
                      {p.reason === "insufficient_stock"
                        ? `„${p.title || "Produs"}”: mai sunt disponibile doar ${p.available} buc.; am redus cantitatea.`
                        : p.reason === "reserved"
                          ? `„${p.title || "Produs"}” a fost rezervat temporar de alt client și a fost scos din coș.`
                          : `„${p.title || "Produs"}” nu mai este disponibil și a fost scos din coș.`}
                    </span>
                  ))}
                </p>
              ) : null}
              {quote?.problems?.length && !changed ? (
                <div className={styles.changed} role="alert">
                  {quote.problems.map((p, i) => (
                    <div key={i}>
                      {p.reason === "network" ? "Nu am putut verifica prețurile. Verifică conexiunea." : `„${p.title || "Produs"}” ${PROBLEM_TEXT[p.reason] || "nu este disponibil"}${p.reason === "insufficient_stock" ? ` (maxim ${p.available})` : ""}.`}
                    </div>
                  ))}
                  {quote.problems.some((p) => p.id) ? (
                    <button type="button" className={styles.linkBtn} onClick={() => applyServerQuote(quote)}>
                      Ajustează coșul
                    </button>
                  ) : null}
                </div>
              ) : null}
              <ul className={styles.cartList}>
                {Object.entries(cart.items).map(([id, q]) => {
                  const l = lineByKey.get(`PRODUCT:${id}`);
                  const info = itemsInfo.get(id);
                  const title = l?.title || info?.title || "Produs";
                  return (
                    <li key={id} className={styles.cartLine}>
                      <Photo src={l?.image || info?.image} alt={title} className={styles.cartPhoto} />
                      <div className={styles.cartInfo}>
                        <strong>{title}</strong>
                        <span className={styles.cartPrice}>
                          {l ? formatLei(l.lineTotalCents) : "—"}
                          {l?.lineDiscountCents ? <s>{formatLei(l.lineListCents)}</s> : null}
                        </span>
                        <div className={styles.cartControls}>
                          <Qty value={q} max={Math.max(q, Math.min(info?.maxQty || l?.available || q, 20))} onChange={(v) => setItem(id, v)} label={`Cantitate ${title}`} />
                          <button type="button" className={styles.iconBtn} onClick={() => setItem(id, 0)} aria-label={`Elimină ${title}`}>
                            <Trash2 size={18} />
                          </button>
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
              {reservationsOn ? (
                <PackagingPicker options={catalog.packaging} cart={cart} setPackaging={setPackaging} />
              ) : null}
              {reservationsOn ? <AccessoriesPicker options={catalog.packaging} cart={cart} setPackaging={setPackaging} /> : null}
              {loading && !quote ? (
                <div className={styles.center}>
                  <Loader2 className={styles.spin} /> Verificăm prețurile…
                </div>
              ) : (
                <Totals totals={quote?.totals} />
              )}
              {reservationsOn ? <p className={styles.payNote}>{PAY_AT_PICKUP_TEXT}</p> : null}
              {reservationsOn ? (
                <button
                  type="button"
                  className={styles.primaryBtn}
                  disabled={!quote?.ok || loading}
                  onClick={() => {
                    setChanged(false);
                    setChangedProblems([]);
                    setStep("form");
                  }}
                >
                  {changed ? "Am verificat, continuă" : "Continuă spre rezervare"}
                </button>
              ) : (
                <p className={styles.changed}>Rezervările online nu sunt disponibile acum. Te așteptăm direct la căsuța Artfest!</p>
              )}
              <p className={styles.note}>Adăugarea în coș nu rezervă produsele.</p>
            </>
          ) : (
            <>
              <Totals totals={quote?.totals} />
              <ReservationForm catalog={catalog} quote={quote} onSubmit={submit} submitting={submitting} errors={errors} generalError={generalError} />
            </>
          )}
        </div>
      </aside>
    </div>
  );
}

/* ===================== pagina ===================== */

export default function CadouPage() {
  const { id: openId } = useParams();
  const navigate = useNavigate();
  const [catalog, setCatalog] = useState(null);
  const [error, setError] = useState(null);
  const [cart, setCart] = useState(() => (typeof window === "undefined" ? { items: {}, packaging: {} } : loadCart()));
  const [cartOpen, setCartOpen] = useState(false);
  const [q, setQ] = useState("");
  const [category, setCategory] = useState("");
  const [recipient, setRecipient] = useState("");
  const [budget, setBudget] = useState("");
  const [offers, setOffers] = useState(false);
  const [sort, setSort] = useState("recommended");
  const [shown, setShown] = useState(PAGE_SIZE);
  const [toast, setToast] = useState(null);
  const productsRef = useRef(null);
  const howRef = useRef(null);

  useDocumentMeta("Cadouri cu suflet, de la creatori români | Târgul de Crăciun Artfest Buzău");

  // /cadou nu are navbarul fix al marketplace-ului: anulăm DOAR aici offsetul global body { padding-top: var(--appbar-h) }
  useEffect(() => {
    document.body.classList.add("cadou-page");
    return () => document.body.classList.remove("cadou-page");
  }, []);

  const load = useCallback(() => {
    setError(null);
    fetchCatalog()
      .then(setCatalog)
      .catch(() => setError("Nu am putut încărca catalogul. Verifică conexiunea și încearcă din nou."));
  }, []);
  useEffect(load, [load]);

  useEffect(() => saveCart(cart), [cart]);
  useEffect(() => {
    // același coș în mai multe taburi
    const onStorage = (e) => e.key === "artfest_cadou_cart_v1" && setCart(loadCart());
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
  useEffect(() => {
    if (!toast) return undefined;
    const t = setTimeout(() => setToast(null), 2600);
    return () => clearTimeout(t);
  }, [toast]);
  useEffect(() => setShown(PAGE_SIZE), [q, category, recipient, budget, offers, sort]);

  const setItem = useCallback((id, qty) => {
    setCart((c) => {
      const items = { ...c.items };
      if (qty > 0) items[id] = qty;
      else delete items[id];
      // fără produse => fără ambalaje
      return { items, packaging: Object.keys(items).length ? c.packaging : {} };
    });
  }, []);
  const setPackaging = useCallback((id, qty) => {
    setCart((c) => {
      const packaging = { ...c.packaging };
      if (qty > 0) packaging[id] = qty;
      else delete packaging[id];
      return { ...c, packaging };
    });
  }, []);

  const addToCart = useCallback(
    (item, qty = 1) => {
      if (item.reserved) return;
      setCart((c) => {
        const next = Math.min((c.items[item.id] || 0) + qty, item.maxQty || 1);
        return { ...c, items: { ...c.items, [item.id]: next } };
      });
      setToast(`„${item.title}” a fost adăugat în coș.`);
    },
    []
  );

  const categories = useMemo(() => (catalog?.categories || []).filter((c) => c.kind === "CATEGORY"), [catalog]);
  const recipients = useMemo(() => (catalog?.categories || []).filter((c) => c.kind === "RECIPIENT"), [catalog]);
  const activeRecipient = recipient ? recipients.find((r) => r.slug === recipient) || null : null;
  const filtered = useMemo(() => {
    if (!catalog?.items) return [];
    const list = catalog.items.filter(
      (i) => matches(i, q) && (!category || i.categories.includes(category)) && (!recipient || i.categories.includes(recipient)) && inBudget(i, budget) && (!offers || i.onOffer)
    );
    return sortItems(list, sort);
  }, [catalog, q, category, recipient, budget, offers, sort]);

  const openItem = (id) => navigate(`/cadou/p/${encodeURIComponent(id)}`);
  const closeItem = useCallback(() => navigate("/cadou", { replace: false }), [navigate]);
  const count = cartCount(cart);
  const anyFilter = q || category || recipient || budget || offers;

  const shareCatalog = async () => {
    const r = await shareLink({ url: catalogUrl(), title: "Cadouri cu suflet | Artfest Buzău", text: SHARE_TEXT });
    if (r === "copied") setToast("Linkul a fost copiat.");
  };

  if (error && !catalog) {
    return (
      <div className={styles.page}>
        <div className={styles.center}>
          <p>{error}</p>
          <button type="button" className={styles.primaryBtn} onClick={load}>
            Încearcă din nou
          </button>
        </div>
      </div>
    );
  }
  if (!catalog) {
    return (
      <div className={styles.page}>
        <div className={styles.center}>
          <Loader2 className={styles.spin} /> Se încarcă cadourile…
        </div>
      </div>
    );
  }
  if (!catalog.enabled) {
    return (
      <div className={styles.page}>
        <header className={styles.topbar}>
          <a href="/" className={styles.brand}>
            <img src={headerLogo} alt="Artfest" width="171" height="168" />
          </a>
        </header>
        <div className={styles.center}>
          <Gift size={40} strokeWidth={1.3} />
          <h1 className={styles.closedTitle}>Catalogul de cadouri nu este disponibil momentan</h1>
          <p>Revino în curând sau vizitează-ne la căsuța Artfest din Piața Daciei, Buzău.</p>
        </div>
      </div>
    );
  }

  const t = catalog.texts;
  const openFallback = openId ? catalog.items.find((i) => i.id === openId) : null;

  return (
    <div className={styles.page}>
      <header className={styles.topbar}>
        <a href="/cadou" className={styles.brand} onClick={(e) => (e.preventDefault(), window.scrollTo({ top: 0, behavior: "smooth" }))}>
          <img src={headerLogo} alt="Artfest" width="171" height="168" />
        </a>
        <nav className={styles.menu} aria-label="Meniu">
          <button type="button" onClick={() => productsRef.current?.scrollIntoView({ behavior: "smooth" })}>
            Cadouri
          </button>
          <button type="button" onClick={() => howRef.current?.scrollIntoView({ behavior: "smooth" })}>
            Cum ajung
          </button>
          <button type="button" onClick={shareCatalog} aria-label="Distribuie catalogul">
            <Share2 size={18} />
          </button>
        </nav>
        <button type="button" className={styles.cartBtn} onClick={() => setCartOpen(true)} aria-label={`Coș, ${count} produse`}>
          <ShoppingBag size={22} />
          {count ? <span className={styles.cartBadge}>{count}</span> : null}
        </button>
      </header>

      <section className={styles.hero} style={t.bannerImageUrl ? { "--hero-image": `url("${t.bannerImageUrl}")` } : undefined}>
        <div className={styles.heroInner}>
          <span className={styles.eyebrow}>Târgul de Crăciun · Buzău</span>
          <h1>{t.heroTitle}</h1>
          <p>{t.heroMessage}</p>
          {catalog.hasOffers ? <span className={styles.heroOffer}>Reduceri active la produsele marcate</span> : null}
          <div className={styles.heroMeta}>
            <MapPin size={15} aria-hidden="true" />
            <span>
              {t.locationText} · {t.periodText}
            </span>
          </div>
          <div className={styles.heroActions}>
            <button type="button" className={styles.primaryBtn} onClick={() => productsRef.current?.scrollIntoView({ behavior: "smooth" })}>
              Descoperă cadourile
            </button>
            <button type="button" className={styles.ghostBtn} onClick={() => howRef.current?.scrollIntoView({ behavior: "smooth" })}>
              Cum ajung la târg?
            </button>
          </div>
        </div>
      </section>

      <main className={styles.main} ref={productsRef}>
        <RecipientStrip recipients={recipients} value={recipient} onChange={setRecipient} />
        <div className={styles.controls}>
          <div className={styles.searchBox}>
            <Search size={18} aria-hidden="true" />
            <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Caută un cadou" aria-label="Caută" />
            {q ? (
              <button type="button" onClick={() => setQ("")} aria-label="Șterge căutarea">
                <X size={16} />
              </button>
            ) : null}
          </div>
          {categories.length ? (
            <div className={styles.chips} role="tablist" aria-label="Categorii">
              <button type="button" className={!category ? styles.chipActive : styles.chip} onClick={() => setCategory("")}>
                Toate
              </button>
              {categories.map((c) => (
                <button key={c.slug} type="button" className={category === c.slug ? styles.chipActive : styles.chip} onClick={() => setCategory(category === c.slug ? "" : c.slug)}>
                  {c.name}
                </button>
              ))}
            </div>
          ) : null}
          <div className={styles.filters}>
            <select value={budget} onChange={(e) => setBudget(e.target.value)} aria-label="Buget">
              {BUDGETS.map((b) => (
                <option key={b.key} value={b.key}>
                  {b.label}
                </option>
              ))}
            </select>
            <select value={sort} onChange={(e) => setSort(e.target.value)} aria-label="Sortare">
              {SORTS.map((s) => (
                <option key={s.key} value={s.key}>
                  {s.label}
                </option>
              ))}
            </select>
            {catalog.hasOffers ? (
              <label className={styles.offerToggle}>
                <input type="checkbox" checked={offers} onChange={(e) => setOffers(e.target.checked)} /> Oferte
              </label>
            ) : null}
          </div>
        </div>

        <div className={styles.resultsBar}>
          <span>
            {filtered.length === 1 ? "1 cadou" : `${filtered.length} cadouri`}
            {activeRecipient ? (
              <button type="button" className={styles.activeFilter} onClick={() => setRecipient("")} aria-label={`Elimină filtrul ${activeRecipient.name}`}>
                {activeRecipient.name} <X size={13} aria-hidden="true" />
              </button>
            ) : null}
          </span>
          {anyFilter ? (
            <button
              type="button"
              className={styles.linkBtn}
              onClick={() => {
                setQ("");
                setCategory("");
                setRecipient("");
                setBudget("");
                setOffers(false);
              }}
            >
              Resetează filtrele
            </button>
          ) : null}
        </div>

        {filtered.length ? (
          <div className={styles.grid}>
            {filtered.slice(0, shown).map((item) => (
              <ProductCard key={item.id} item={item} inCart={cart.items[item.id] || 0} onOpen={openItem} onReserve={(it) => addToCart(it, 1)} />
            ))}
          </div>
        ) : (
          <div className={styles.center}>
            <p>Nu am găsit cadouri pentru filtrele alese.</p>
          </div>
        )}
        {filtered.length > shown ? (
          <button type="button" className={styles.moreBtn} onClick={() => setShown((s) => s + PAGE_SIZE)}>
            Arată mai multe ({filtered.length - shown})
          </button>
        ) : null}
      </main>

      <section className={styles.how} ref={howRef} aria-labelledby="how-title">
        <h2 id="how-title">Cum funcționează?</h2>
        <p className={styles.payNote}>{PAY_AT_PICKUP_TEXT}</p>
        <ol>
          <li>
            <strong>Alegi cadourile</strong> și le adaugi în coș.
          </li>
          <li>
            <strong>Trimiți solicitarea</strong> de rezervare (fără cont, fără plată online).
          </li>
          <li>
            <strong>Te sunăm</strong> pentru confirmare și pregătim produsele.
          </li>
          <li>
            <strong>Vii și le ridici</strong> de la căsuță; plătești numerar sau cu cardul.
          </li>
        </ol>
        <div className={styles.location}>
          <MapPin size={20} />
          <div>
            <strong>{t.locationText}</strong>
            <span>{t.periodText}</span>
          </div>
          {t.directionsUrl ? (
            <a className={styles.secondaryBtn} href={t.directionsUrl} target="_blank" rel="noopener noreferrer">
              Deschide harta
            </a>
          ) : null}
        </div>
      </section>

      <footer className={styles.footer}>
        <img src={logo} alt="Artfest" />
        <span>Cadouri create de artizani români · artfest.ro</span>
        <a href="/confidentialitate">Confidențialitate</a>
      </footer>

      {count && !cartOpen && !openId ? (
        <button type="button" className={styles.floatingCart} onClick={() => setCartOpen(true)}>
          <ShoppingBag size={18} /> Vezi coșul ({count})
        </button>
      ) : null}

      {openId ? <ProductSheet id={openId} fallback={openFallback} inCart={cart.items[openId] || 0} onClose={closeItem} onAdd={addToCart} onToast={setToast} /> : null}
      {cartOpen ? (
        <CartDrawer
          catalog={catalog}
          cart={cart}
          setItem={setItem}
          setPackaging={setPackaging}
          onClose={() => setCartOpen(false)}
          onSuccess={() => {
            setCart({ items: {}, packaging: {} });
            load();
          }}
        />
      ) : null}
      {toast ? (
        <div className={styles.toast} role="status">
          {toast}
        </div>
      ) : null}
    </div>
  );
}
