// src/pages/Vendor/Subscription/PlanPicker.jsx
//
// Selectarea și activarea abonamentului, comună pentru „Abonament și plăți” (Setări) și
// „Servicii și abonamente”. Un singur mecanism de plată:
//   card selectat + perioadă -> „Activează abonamentul Pro / Business” -> POST /api/billing/checkout -> Stripe Checkout.
// Datele de facturare se completează DOAR în Setări -> Date facturare: dacă lipsesc (ex. județul), apare un mesaj
// cu „Completează datele de facturare”; după salvare furnizorul revine aici cu planul, perioada și oferta văzută
// (?resume=1) și confirmă printr-un nou clic; dacă oferta nu mai e disponibilă, noul preț se confirmă explicit.
// Serverul validează prețul (expectedPriceCents), eligibilitatea ofertei și refuză abonamentele duble;
// planul se activează DOAR după confirmarea plății de către Stripe (webhook).
// Cu abonament plătit activ: fluxul existent de schimbare (previzualizare + confirmare), fără checkout nou.

import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import styles from "./VendorSubscriptionPlans.module.css";
import PlanCard from "./PlanCard.jsx";
import { billingCompletionUrl, missingBillingText, offerChangeNotice, purchaseIntent } from "../../../features/billing/billingLocality.js";
import { ChangeConfirmation } from "./SubscriptionOverview.jsx";
import { api } from "../../../lib/api";
import { nextPlanCode, offerForCard, planAction, purchaseBarView } from "./subscriptionView.js";
import { CONTACT_TEXT } from "../../../features/planServices/planServicesView.js";

const PERIODS = [
  ["month", "Lunar"],
  ["year", "Anual"],
];

export default function PlanPicker({ plans, subscription, post, reload, purchasable, initialPlan = null, initialPeriod = "month", resume = null, onChanged }) {
  const [period, setPeriod] = useState(initialPeriod === "year" ? "year" : "month");
  const [selected, setSelected] = useState(() => initialPlan || (subscription?.plan?.code !== "basic" ? subscription?.plan?.code : null) || null);
  const [preview, setPreview] = useState(null);
  const [billingMissing, setBillingMissing] = useState(null); // { intent, missing }: date de facturare incomplete
  const [priceAck, setPriceAck] = useState(false); // noul preț, confirmat după ce oferta văzută a dispărut
  const noticeRef = useRef(null); // mesajul „date lipsă” / „preț nou”: adus în ecran (pe telefon e sub carduri)
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const inFlight = useRef(false); // al doilea click, înainte de re-randare, nu mai pornește nimic
  const groupRef = useRef(null);
  const barRef = useRef(null);
  const [floating, setFloating] = useState(false);

  // „sticky” fără position: sticky (body are overflow-x: hidden global): cât timp cardurile sunt în ecran
  // și bara de sub ele nu se vede încă, o copie fixă a barei stă jos (desktop + mobil, peste navigația de jos)
  useEffect(() => {
    const grid = groupRef.current;
    const bar = barRef.current;
    if (!grid || !bar || typeof IntersectionObserver === "undefined") return undefined;
    const seen = { grid: false, bar: true };
    const update = () => setFloating(seen.grid && !seen.bar && bar.getBoundingClientRect().top > 0);
    const observer = new IntersectionObserver((entries) => {
      for (const e of entries) seen[e.target === grid ? "grid" : "bar"] = e.isIntersecting;
      update();
    });
    observer.observe(grid);
    observer.observe(bar);
    return () => observer.disconnect();
  }, [Boolean(subscription)]); // eslint-disable-line react-hooks/exhaustive-deps

  const anyPurchasable = Object.values(purchasable || {}).some(Boolean);
  const codes = plans.map((p) => p.code);

  const run = useCallback(
    async (fn) => {
      if (inFlight.current) return;
      inFlight.current = true;
      setBusy(true);
      setMessage(null);
      try {
        await fn();
      } catch (e) {
        setPreview(null);
        // afișăm prețul actual / abonamentul plătit confirmat chiar de această cerere (plată anterioară necunoscută paginii)
        if (["price_changed", "already_subscribed"].includes(e?.data?.error)) await reload();
        if (e?.data?.error === "billing_details_incomplete") {
          // datele s-au schimbat între timp: același mesaj ca la verificarea de dinainte
          setBillingMissing({ intent: e.intent, missing: e.data.missing || [] });
          return;
        }
        setMessage({ text: e?.message || "Operațiunea nu a reușit.", isError: true });
      } finally {
        inFlight.current = false;
        setBusy(false);
      }
    },
    [reload]
  );

  // prețul afișat merge la server, care refuză plata dacă între timp ar fi mai mare
  const startCheckout = ({ plan, priceCents, intent }) =>
    run(async () => {
      setBillingMissing(null);
      const { url } = await api("/api/billing/checkout", { method: "POST", body: { plan, period, expectedPriceCents: priceCents } }).catch((e) => {
        throw Object.assign(e, { intent });
      });
      window.location.assign(url);
      await new Promise(() => {}); // butonul rămâne blocat până pleacă pagina spre Stripe
    });

  const onActivate = (type, plan, priceCents, offerPriceCents = null) => {
    if (type === "checkout") {
      const intent = purchaseIntent({ plan, period, offerPriceCents });
      const missing = subscription.billingDetailsMissing || [];
      if (missing.length) {
        setMessage(null);
        return setBillingMissing({ intent, missing });
      }
      return startCheckout({ plan, priceCents, intent });
    }
    return run(async () => {
      setPreview((await post("preview", { plan, period })).preview);
    });
  };

  const onConfirmChange = () =>
    run(async () => {
      const { planCode, planName, period: target, prorationDate } = preview;
      const { result } = await post("change", { plan: planCode, period: target, prorationDate });
      setPreview(null);
      onChanged?.();
      setMessage(
        {
          changed: { text: `Planul ${planName} este activ.` },
          scheduled: { text: "Schimbarea a fost programată." },
          requires_payment: { text: "Plata diferenței nu a fost confirmată. Planul actual rămâne activ până o finalizezi.", isError: true },
        }[result]
      );
    });

  const select = (code) => {
    if (busy) return;
    setSelected(code);
    setPreview(null);
    setBillingMissing(null);
    setMessage(null);
  };

  const onArrow = (event, code) => {
    const next = nextPlanCode(codes, code, event.key);
    if (!next) return;
    event.preventDefault();
    select(next);
    groupRef.current?.querySelector(`[data-plan="${next}"]`)?.focus();
  };

  const plan = plans.find((p) => p.code === selected) || null;
  const choice = plan ? { planCode: plan.code, period, subscription, purchasable: purchasable?.[plan.code] } : null;
  const action = choice ? planAction(choice) : { type: "none", label: "" };
  const offer = choice ? offerForCard(choice) : null;
  const bar = purchaseBarView({ plan, period, action, offer, subscription });
  // revenit din Setări cu o ofertă care între timp nu mai e disponibilă: noul preț se confirmă explicit
  const priceChange =
    action.type === "checkout" ? offerChangeNotice({ intent: resume, planCode: plan?.code, period, offer, regularPriceCents: plan?.prices?.[period]?.cents }) : null;
  const resumed = Boolean(resume && action.type === "checkout" && plan?.code === resume.plan && period === resume.period);
  const noticeKey = billingMissing ? "missing" : priceChange ? "price" : resumed ? "resumed" : "";

  useEffect(() => {
    if (!noticeKey) return undefined;
    // la revenirea din Setări pagina își termină întâi propria derulare / încărcare; apoi mesajul vine în ecran
    const timer = setTimeout(() => noticeRef.current?.scrollIntoView?.({ block: "center", behavior: "smooth" }), noticeKey === "missing" ? 0 : 600);
    return () => clearTimeout(timer);
  }, [noticeKey]);
  const barContent = (
    <>
      <div className={styles.purchaseSummary}>
        <strong>{bar.summary}</strong>
        {bar.detail && <span>{bar.detail}</span>}
      </div>
      {bar.button && (
        <button
          type="button"
          className={`${styles.btnPrimary} ${styles.purchaseButton}`}
          disabled={busy || Boolean(billingMissing) || Boolean(preview) || (Boolean(priceChange) && !priceAck)}
          onClick={() => onActivate(action.type, plan.code, offer ? offer.priceCents : plan.prices[period].cents, offer?.priceCents ?? null)}
        >
          {busy ? (action.type === "checkout" ? "Se pregătește plata…" : "Se verifică…") : bar.button}
        </button>
      )}
    </>
  );

  // fără selecție, primul card primește focusul din Tab (grupul radio rămâne accesibil)
  const focusable = selected && codes.includes(selected) ? selected : codes[0];

  return (
    <>
      {anyPurchasable && (
        <div className={styles.periodToggle} role="group" aria-label="Perioada de plată">
          {PERIODS.map(([value, label]) => (
            <button
              key={value}
              type="button"
              aria-pressed={period === value}
              disabled={busy}
              onClick={() => {
                setPeriod(value);
                setPreview(null);
                setBillingMissing(null);
              }}
            >
              {label}
            </button>
          ))}
        </div>
      )}

      {anyPurchasable && subscription?.actions?.checkout && (
        <p className={styles.notice} role="note">
          {CONTACT_TEXT}
        </p>
      )}

      <div ref={groupRef} className={styles.plansGrid} role="radiogroup" aria-label="Alege abonamentul">
        {plans.map((p) => {
          const c = { planCode: p.code, period, subscription, purchasable: purchasable?.[p.code] };
          // furnizorul e cunoscut și planul se poate cumpăra: oferta apare doar dacă serverul i-o dă LUI
          // (eligibil + locuri libere); altfel cardul arată prețul care i se aplică, fără caseta ofertei
          const shown = subscription && purchasable?.[p.code] && p.promo ? { ...p, promo: null } : p;
          return (
            <div key={p.code} id={`plan-card-${p.code}`} className={styles.planAnchor}>
              <PlanCard
                plan={shown}
                period={period}
                isSelected={selected === p.code}
                isPreparing={p.code !== "basic" && !purchasable?.[p.code]}
                isCurrent={subscription?.plan?.code === p.code}
                offer={offerForCard(c)}
                onSelect={select}
                onKeyDown={onArrow}
                tabIndex={p.code === focusable ? 0 : -1}
              />
            </div>
          );
        })}
      </div>

      {preview && <ChangeConfirmation preview={preview} busy={busy} onConfirm={onConfirmChange} onClose={() => setPreview(null)} />}
      {billingMissing && (
        <div ref={noticeRef} className={styles.confirm} role="alert">
          <p>{missingBillingText(billingMissing.missing)}</p>
          <div className={styles.actions}>
            {billingMissing.intent && (
              <Link className={styles.btnPrimary} to={billingCompletionUrl(billingMissing.intent)}>
                Completează datele de facturare
              </Link>
            )}
            <button type="button" className={styles.btnGhost} onClick={() => setBillingMissing(null)}>
              Renunță
            </button>
          </div>
        </div>
      )}

      {resumed && !priceChange && !billingMissing && (
        <p ref={noticeRef} className={styles.notice} role="status">
          Datele de facturare sunt salvate. Verifică planul și perioada, apoi apasă butonul de activare pentru a continua spre plata
          securizată Stripe.
        </p>
      )}
      {priceChange && (
        <div ref={noticeRef} className={styles.noticeWarning} role="alert">
          <p>{priceChange.text}</p>
          <label className={styles.priceAck}>
            <input type="checkbox" checked={priceAck} onChange={(e) => setPriceAck(e.target.checked)} /> {priceChange.confirmLabel}
          </label>
        </div>
      )}

      {message && (
        <p className={message.isError ? styles.noticeWarning : styles.notice} role={message.isError ? "alert" : "status"}>
          {message.text}
        </p>
      )}

      {subscription && (
        <div ref={barRef} className={styles.purchaseBar} aria-live="polite" data-purchase-bar="">
          {barContent}
        </div>
      )}
      {subscription && floating && bar.button && (
        // copie vizuală a barei de mai jos; anunțurile pentru cititoarele de ecran rămân doar pe bara din pagină
        <div className={`${styles.purchaseBar} ${styles.purchaseBarFloating}`} role="region" aria-label="Activează abonamentul selectat">
          {barContent}
        </div>
      )}
    </>
  );
}
