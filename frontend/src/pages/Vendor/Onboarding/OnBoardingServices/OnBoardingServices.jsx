import { useEffect, useRef, useState } from "react";
import { Link, Navigate, useSearchParams } from "react-router-dom";
import { Check, Globe, LayoutGrid, Palette, Store } from "lucide-react";
import { api } from "../../../../lib/api";
import { useAuth } from "../../../Auth/Context/context.js";
import PlanCard from "../../Subscription/PlanCard.jsx";
import CustomizationServices from "../../Subscription/CustomizationServices.jsx";
import DomainTermsNote from "../../Subscription/DomainTermsNote.jsx";
import planStyles from "../../Subscription/VendorSubscriptionPlans.module.css";
import { SUBSCRIPTION_PLANS } from "../../Subscription/subscriptionPlansContent.js";
import { nextPlanCode, normalizeLaunchOffer, offerForCard, plansWithLaunchOffer } from "../../Subscription/subscriptionView.js";
import PlanPicker from "../../Subscription/PlanPicker.jsx";
import useSubscriptionBilling from "../../Subscription/useSubscriptionBilling.js";
import usePlanAiCredits from "../../../../features/aiCredits/usePlanAiCredits.js";
import { plansWithAiCredits } from "../../../../features/aiCredits/planAiCredits.js";
import useCommissionPolicy from "../../../../features/commissionPolicy/useCommissionPolicy.js";
import { plansWithCommissionPolicy } from "../../../../features/commissionPolicy/commissionPolicyView.js";
import {
  DOMAIN_OPTIONS,
  SITE_TYPE_OPTIONS,
  STEP_COUNT,
  STEP_PARAM,
  cleanChoice,
  exploreLinks,
  hasOnlyOtherServices,
  hasStore,
  interestAction,
  needsDomainConfirmation,
  plansForChoice,
  readStoredChoice,
  resolveStep,
  storeChoice,
} from "./onboardingChoice.js";
import styles from "./OnBoardingServices.module.css";

const SERVICES_URL = "/api/vendors/me/services";
const CHOICE_URL = "/api/vendors/me/onboarding-choice";
const DETAILS_URL = "/onboarding/details";

const EXPLORE_HEADINGS = {
  1: ["Servicii și abonamente", "Domeniul de activitate: vezi ce oferă Artfest pentru afacerea ta."],
  3: ["Abonamente și servicii de personalizare", "Compară planurile și serviciile. Nimic nu se cumpără sau se activează de aici."],
};

const ICONS = { handmade_events: Palette, other: LayoutGrid, online_store: Store, presentation: Globe };

const HEADINGS = {
  1: ["În ce domeniu activezi?", "Alege domeniul de activitate al afacerii tale."],
  2: ["Ce îți dorești să realizezi?", "Alege soluția potrivită pentru afacerea ta."],
  3: ["Alege planul potrivit", "Începi gratuit și îți configurezi magazinul înainte de orice plată."],
};

/*
 * Începutul înregistrării furnizorului: domeniu -> tipul site-ului -> plan. La final creează
 * ciorna magazinului (ca înainte) și continuă cu /onboarding/details.
 *
 * - Planul ales e doar o preferință; contul pornește pe Basic, fără plată.
 * - Cine are deja un magazin ajunge direct la profil; pașii se văd doar la revenire (?pas=).
 *
 * mode="explore" (EXPLORE_PATH, din dashboard): aceleași pagini pentru furnizorii existenți, doar de
 * vizualizare: fără redirecționare, fără magazin creat, selecțiile nu se salvează nicăieri. Interesul
 * pentru un plan se salvează doar prin butonul „Mă interesează acest abonament”.
 */
export default function OnboardingServices({ mode = "onboarding" }) {
  const explore = mode === "explore";
  const { me } = useAuth();
  const [params, setParams] = useSearchParams();
  const [services, setServices] = useState(null); // null = se încarcă
  const [choice, setChoice] = useState(() => cleanChoice(null));
  const [offer, setOffer] = useState(null);
  const [purchasable, setPurchasable] = useState({});
  const [launchOffer, setLaunchOffer] = useState(null); // oferta publică: pornită și cu locuri libere
  const aiCredits = usePlanAiCredits(); // creditele lunare din Admin (implicit 20 / 100 / 300)
  const commissionPolicy = useCommissionPolicy(); // politica de comision în vigoare (implicit cea actuală)
  const allPlans = plansWithLaunchOffer(plansWithCommissionPolicy(plansWithAiCredits(SUBSCRIPTION_PLANS, aiCredits), commissionPolicy), launchOffer);
  const [isSubmitting, setIsSubmitting] = useState(false);
  // „Alt domeniu”: confirmarea explicită (doar în pagină; nu se salvează nicăieri până la „Continuă”)
  const [domainConfirmed, setDomainConfirmed] = useState(false);
  const [error, setError] = useState("");
  const [account, setAccount] = useState({ subscription: null, saved: null, savedAt: null });
  const [interest, setInterest] = useState({ busy: false, message: "" });
  const headingRef = useRef(null);
  const shownStep = useRef(null);

  const userId = me?.id;
  const step = resolveStep(params.get(STEP_PARAM), choice);
  const loaded = services !== null;

  useEffect(() => {
    let alive = true;
    (async () => {
      // niciunul nu blochează înregistrarea; la final lista de magazine se citește din nou
      const [mine, saved, plans, billing] = await Promise.all([
        api(SERVICES_URL).catch(() => null),
        api(CHOICE_URL).catch(() => null),
        api("/api/billing/plans").catch(() => null),
        // doar citire; contul nepublicat primește 403 => fără „Gestionează abonamentul”
        explore ? api("/api/billing/subscription").catch(() => null) : null,
      ]);
      if (!alive) return;
      if (explore) {
        const current = billing?.subscription?.plan?.code;
        setAccount({ subscription: billing?.subscription || null, saved: saved?.choice || null, savedAt: saved?.savedAt || null });
        // pornește de la ce are deja contul, fără să scrie ceva
        setChoice(cleanChoice({ ...saved?.choice, planCode: saved?.choice?.planCode || current }));
      } else {
        setChoice(readStoredChoice(userId) || cleanChoice(saved?.choice));
      }
      setOffer(saved?.availableOffer || null);
      setPurchasable(Object.fromEntries((plans?.items || []).map((p) => [p.code, p.purchasable === true])));
      setLaunchOffer(normalizeLaunchOffer(plans));
      setServices(mine?.items || []);
    })();
    return () => {
      alive = false;
    };
  }, [userId, explore]);

  // adresa cerea un pas încă indisponibil (ex. ?pas=3 fără alegeri): adresa arată pasul afișat
  const requestedStep = params.get(STEP_PARAM);
  useEffect(() => {
    if (!loaded || requestedStep === null || requestedStep === String(step)) return;
    const next = new URLSearchParams(params);
    next.set(STEP_PARAM, String(step));
    setParams(next, { replace: true });
  }, [loaded, requestedStep, step, params, setParams]);

  // la schimbarea pasului, focusul și poziția paginii merg la noua întrebare
  useEffect(() => {
    if (!loaded) return;
    if (shownStep.current !== null && shownStep.current !== step) {
      window.scrollTo(0, 0);
      headingRef.current?.focus({ preventScroll: true });
    }
    shownStep.current = step;
  }, [step, loaded]);

  if (!loaded) {
    return (
      <p className={styles.loading} role="status">
        Se încarcă…
      </p>
    );
  }
  if (!explore && hasStore(services) && !params.has(STEP_PARAM)) return <Navigate to={DETAILS_URL} replace />;

  // doar planurile relevante pentru domeniul și serviciul alese (alt domeniu: Pro / Business)
  const allowedPlans = plansForChoice(choice);
  const shownPlans = allPlans.filter((plan) => allowedPlans.includes(plan.code));
  const otherDomain = needsDomainConfirmation(choice);

  const update = (patch) => {
    const next = cleanChoice({ ...choice, ...patch });
    if (patch.businessDomain && patch.businessDomain !== choice.businessDomain) setDomainConfirmed(false);
    setChoice(next);
    if (!explore) storeChoice(userId, next);
    setInterest({ busy: false, message: "" });
  };

  const currentPlanCode = account.subscription?.plan?.code || null;
  const planName = (code) => SUBSCRIPTION_PLANS.find((p) => p.code === code)?.name || code;
  const action = interestAction({ planCode: choice.planCode, savedPlanCode: account.saved?.planCode, currentPlanCode });

  // singura scriere din modul explorare: acțiunea explicită a furnizorului
  async function saveInterest() {
    setInterest({ busy: true, message: "" });
    try {
      const res = await api(CHOICE_URL, { method: "PUT", body: choice });
      if (!res?.saved) throw new Error("not_saved");
      setAccount((a) => ({ ...a, saved: { ...choice }, savedAt: new Date().toISOString() }));
      setInterest({ busy: false, message: `Am înregistrat interesul tău pentru ${planName(choice.planCode)}. Nu s-a făcut nicio plată și abonamentul nu s-a schimbat.` });
    } catch {
      setInterest({ busy: false, message: "Nu am putut înregistra interesul. Încearcă din nou mai târziu." });
    }
  }

  // fiecare pas are adresa lui, deci merge și butonul Înapoi al browserului
  const goTo = (target) => {
    setError("");
    const next = new URLSearchParams(params);
    next.set(STEP_PARAM, String(target));
    setParams(next);
  };

  async function finish() {
    setError("");
    setIsSubmitting(true);
    try {
      const { items } = await api(SERVICES_URL);
      if (!hasStore(items)) {
        // alt domeniu: clasificarea se aplică ÎNAINTE de primul magazin, ca el să pornească exclusiv independent;
        // dacă nu reușește, magazinul NU se creează
        if (otherDomain) await api(`${CHOICE_URL}/activate-domain`, { method: "POST", body: { businessDomain: "other", confirmed: true } });
        await api(SERVICES_URL, { method: "POST", body: { typeCode: "products" } });
      }
      // doar preferința: dacă nu se poate salva, înregistrarea continuă
      await api(CHOICE_URL, { method: "PUT", body: choice }).catch(() => {});
      window.location.assign(DETAILS_URL);
    } catch {
      setError("Nu am putut crea magazinul. Verifică conexiunea și încearcă din nou.");
      setIsSubmitting(false);
    }
  }

  const canContinue =
    step === 1 ? choice.businessDomain : step === 2 ? choice.siteType : explore || !otherDomain || domainConfirmed;

  const onSubmit = (e) => {
    e.preventDefault();
    if (!canContinue || isSubmitting) return;
    if (step < STEP_COUNT) goTo(step + 1);
    else if (!explore) finish();
  };

  const [title, subtitle] = (explore && EXPLORE_HEADINGS[step]) || HEADINGS[step];
  const Container = explore && step === STEP_COUNT ? "div" : "form";
  const canBuy = explore && Object.values(purchasable).some(Boolean);

  return (
    // explorare, ultimul pas: nimic de trimis aici (doar linkuri) - <div>, ca formularul de facturare
    // al abonamentului să nu ajungă imbricat într-un alt <form>
    <Container className={`${styles.wrap} ${step === 3 ? styles.wrapWide : ""}`} {...(Container === "form" ? { onSubmit } : {})}>
      <div className={styles.progress}>
        <span>
          Pasul {step} din {STEP_COUNT}
        </span>
        <div className={styles.bars} aria-hidden="true">
          {Array.from({ length: STEP_COUNT }, (_, i) => (
            <span key={i} className={i < step ? styles.barDone : ""} />
          ))}
        </div>
      </div>

      {explore && (
        <p className={styles.exploreNote}>
          Explorezi serviciile și abonamentele Artfest. Vizualizarea nu modifică magazinul, abonamentul sau preferințele
          tale. <Link to="/desktop">Înapoi în dashboard</Link>
        </p>
      )}

      <header>
        <h1 id="onboarding-question" ref={headingRef} tabIndex={-1} className={styles.title}>
          {title}
        </h1>
        <p className={styles.subtitle}>{subtitle}</p>
      </header>

      {step === 1 && (
        <>
          {!explore && hasOnlyOtherServices(services) && (
            <p className={styles.hint}>
              Ai deja un profil de servicii în Artfest. <Link to={DETAILS_URL}>Continuă cu profilul existent</Link>
            </p>
          )}
          <Options
            name="businessDomain"
            options={DOMAIN_OPTIONS}
            value={choice.businessDomain}
            onChange={(businessDomain) => update({ businessDomain })}
          />
        </>
      )}

      {step === 2 && (
        <>
          <Options
            name="siteType"
            options={SITE_TYPE_OPTIONS}
            value={choice.siteType}
            onChange={(siteType) => update({ siteType })}
          />
          {!explore && !otherDomain && <p className={styles.hint}>
            Oferi servicii pentru evenimente? Te poți înregistra și acum: alege magazinul online și îți creezi gratuit
            profilul Artfest.
          </p>}
        </>
      )}

      {step === 3 && (
        <div className={planStyles.page}>
          {canBuy ? (
            // planurile se pot cumpăra: același mecanism ca în Setări (card selectat -> Stripe Checkout), fără interes
            <ExplorePurchase plans={shownPlans} purchasable={purchasable} initialPlan={choice.planCode !== "basic" ? choice.planCode : null} />
          ) : (
            <>
              <div className={planStyles.plansGrid} role="radiogroup" aria-labelledby="onboarding-question">
                {shownPlans.map((plan) => (
                  <PlanCard
                    key={plan.code}
                    plan={plan}
                    period="month"
                    isPreparing={plan.code !== "basic" && !purchasable[plan.code]}
                    isCurrent={explore && currentPlanCode === plan.code}
                    isSelected={choice.planCode === plan.code}
                    offer={offerForCard({
                      planCode: plan.code,
                      period: "month",
                      subscription: { availableOffer: offer },
                      purchasable: purchasable[plan.code],
                    })}
                    onSelect={(code) => update({ planCode: code })}
                    onKeyDown={(event, code) => {
                      const next = nextPlanCode(allowedPlans, code, event.key);
                      if (!next) return;
                      event.preventDefault();
                      update({ planCode: next });
                      event.currentTarget.parentElement?.querySelector(`[data-plan="${next}"]`)?.focus();
                    }}
                    tabIndex={(choice.planCode || allowedPlans[0]) === plan.code ? 0 : -1}
                  />
                ))}
              </div>
              {explore ? (
                <InterestBox
                  planName={planName(choice.planCode)}
                  saved={account.saved && { name: planName(account.saved.planCode), at: account.savedAt }}
                  action={action}
                  interest={interest}
                  onSave={saveInterest}
                />
              ) : otherDomain ? (
                <OtherDomainConfirm confirmed={domainConfirmed} onChange={setDomainConfirmed} />
              ) : (
                <p className={styles.hint} role="status">
                  {choice.planCode === "basic"
                    ? "Contul tău pornește pe Basic, gratuit. Poți vedea oricând planurile în Setări."
                    : "Reținem doar preferința ta: nu se face nicio plată și niciun plan plătit nu se activează. Contul pornește pe Basic, gratuit."}
                </p>
              )}
            </>
          )}
            {explore && otherDomain && (
              <p className={styles.hint}>
                Pentru alt domeniu de activitate sunt disponibile doar Pro și Business: magazinul se vinde pe domeniul
                propriu și nu apare în marketplace-ul Artfest. Explorarea nu schimbă domeniul contului sau magazinele tale.
              </p>
            )}
          <DomainTermsNote />
          <CustomizationServices />
        </div>
      )}

      {error && (
        <div className={styles.error} role="alert">
          {error}
        </div>
      )}

      <div className={`${styles.footer} ${explore && step === STEP_COUNT ? styles.footerStatic : ""}`}>
        {step > 1 && (
          <button type="button" className={styles.backBtn} disabled={isSubmitting} onClick={() => goTo(step - 1)}>
            Înapoi
          </button>
        )}
        {explore && step === STEP_COUNT ? (
          exploreLinks({ services, canManageSubscription: Boolean(account.subscription) }).map((l, i) => (
            <Link key={l.to} to={l.to} className={i === 0 ? styles.primaryBtn : styles.linkBtn}>
              {l.label}
            </Link>
          ))
        ) : (
          <button type="submit" className={styles.primaryBtn} disabled={!canContinue || isSubmitting}>
            {isSubmitting ? "Se salvează…" : step === STEP_COUNT && !otherDomain ? "Continuă gratuit" : "Continuă"}
          </button>
        )}
      </div>
    </Container>
  );
}

/**
 * Alt domeniu, la înregistrare: confirmarea explicită înainte de clasificarea contului. Nimic nu se salvează
 * până la „Continuă”; fără bifă, butonul rămâne inactiv.
 */
function OtherDomainConfirm({ confirmed, onChange }) {
  return (
    <div className={styles.interest}>
      <p className={styles.hint}>
        Îți configurezi magazinul fără plată. Publicarea pe domeniul tău se face după activarea abonamentului Pro sau
        Business; până atunci magazinul nu este vizibil clienților. Reținem doar preferința de plan: nu se face nicio plată acum.
      </p>
      <label className={styles.hint}>
        <input type="checkbox" checked={confirmed} onChange={(e) => onChange(e.target.checked)} />{" "}
        Am înțeles că magazinele mele noi nu vor apărea în marketplace-ul Artfest (nici în căutări, recomandări, colecții
        sau campanii), ci doar pe domeniul propriu. Schimbarea ulterioară a domeniului de activitate o poate face doar
        echipa Artfest.
      </label>
    </div>
  );
}

/** Explorare cu planuri cumpărabile: selectarea cardului și activarea, ca în „Abonament și plăți”. */
function ExplorePurchase({ plans, purchasable, initialPlan }) {
  const { subscription, error, reload, post } = useSubscriptionBilling({ reconcile: true });
  if (error) return <p className={styles.error} role="alert">{error}</p>;
  return (
    <PlanPicker
      key={subscription ? "ready" : "loading"}
      plans={plans}
      subscription={subscription}
      post={post}
      reload={reload}
      purchasable={purchasable}
      initialPlan={initialPlan}
    />
  );
}

const date = (value) => new Date(value).toLocaleDateString("ro-RO", { dateStyle: "medium" });

/** Explorare: preferința salvată și singura acțiune care o schimbă. Nu cumpără nimic. */
function InterestBox({ planName, saved, action, interest, onSave }) {
  return (
    <div className={styles.interest}>
      <p className={styles.hint}>
        Selectarea unui plan aici este doar pentru comparație: nu se salvează și nu schimbă abonamentul. Abonamentele
        „În pregătire” și serviciile de personalizare nu pot fi cumpărate încă.
      </p>
      <p className={styles.hint}>
        {saved
          ? `Preferința înregistrată: ${saved.name}${saved.at ? `, din ${date(saved.at)}` : ""}.`
          : "Nu ai înregistrat încă interesul pentru un abonament."}
      </p>
      <div className={styles.interestRow}>
        <button type="button" className={styles.backBtn} disabled={!action.enabled || interest.busy} onClick={onSave} aria-describedby="interest-reason">
          {interest.busy ? "Se salvează…" : "Mă interesează acest abonament"}
        </button>
        <span id="interest-reason" className={styles.hint}>
          {action.enabled ? `Abonament selectat: ${planName}. Se înregistrează doar interesul, fără plată.` : action.reason}
        </span>
      </div>
      {interest.message && (
        <p className={styles.hint} role="status">
          {interest.message}
        </p>
      )}
    </div>
  );
}

function Options({ name, options, value, onChange }) {
  return (
    <div className={styles.options} role="radiogroup" aria-labelledby="onboarding-question">
      {options.map((o) => {
        const Icon = ICONS[o.code];
        const checked = value === o.code;
        const id = `${name}-${o.code}`;
        return (
          <label
            key={o.code}
            className={`${styles.option} ${checked ? styles.optionChecked : ""} ${o.available ? "" : styles.optionDisabled}`}
          >
            <input
              type="radio"
              className={styles.radio}
              name={name}
              value={o.code}
              checked={checked}
              disabled={!o.available}
              onChange={() => onChange(o.code)}
              aria-labelledby={`${id}-title`}
              aria-describedby={`${id}-text`}
            />
            <span className={styles.icon}>
              <Icon size={20} aria-hidden="true" />
            </span>
            <span className={styles.optionBody}>
              <span id={`${id}-title`} className={styles.optionTitle}>
                {o.title}
              </span>
              <span id={`${id}-text`} className={styles.optionText}>
                <span>{o.description}</span>
                {o.badge && <span className={styles.badge}>{o.badge}</span>}
                {o.note && <span>{o.note}</span>}
              </span>
            </span>
            {o.available && (
              <span className={styles.mark} aria-hidden="true">
                {checked && <Check size={14} />}
              </span>
            )}
          </label>
        );
      })}
    </div>
  );
}
