// src/pages/Vendor/Subscription/VendorSubscriptionPlans.jsx
import React, { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  Check,
  Minus,
  ChevronDown,
  Palette,
  ArrowRight,
  Info,
} from "lucide-react";
import { api } from "../../../lib/api";
import styles from "./VendorSubscriptionPlans.module.css";
import useSubscriptionBilling from "./useSubscriptionBilling.js";
import { CurrentSubscription, SubscriptionPayments } from "./SubscriptionOverview.jsx";
import { BenefitStatus } from "./PlanCard.jsx";
import PlanPicker from "./PlanPicker.jsx";
import { subscriptionResumeFromSearch } from "../../../features/billing/billingLocality.js";
import { comparisonGroupsWithLaunchOffer, normalizeLaunchOffer, plansWithLaunchOffer, takeWelcome } from "./subscriptionView.js";
import SubscriptionWelcomeModal from "./SubscriptionWelcomeModal.jsx";
import DomainTermsNote from "./DomainTermsNote.jsx";
import CustomizationServices from "./CustomizationServices.jsx";
import {
  SUBSCRIPTION_PLANS,
  PLANS_FOOTNOTE,
  COMPARISON_GROUPS,
} from "./subscriptionPlansContent.js";
import { VENDOR_STORE_DESIGN_URL } from "../../../config/vendorNavigation.js";
import usePlanAiCredits from "../../../features/aiCredits/usePlanAiCredits.js";
import { comparisonGroupsWithAiCredits, plansWithAiCredits } from "../../../features/aiCredits/planAiCredits.js";
import useCommissionPolicy from "../../../features/commissionPolicy/useCommissionPolicy.js";
import {
  comparisonGroupsWithCommissionPolicy,
  plansHeroSubtitle,
  plansWithCommissionPolicy,
} from "../../../features/commissionPolicy/commissionPolicyView.js";

const WAIT_ATTEMPTS = 8;
const WAIT_MS = 2500;

const RETURN_MESSAGES = {
  cancelled: "Plata nu a fost finalizată. Abonamentul tău a rămas neschimbat.",
  card: "Metoda de plată a fost actualizată.",
};

// planul / perioada preselectate de punctele de acces (subscriptionCheckoutUrl); doar afișare.
// resume = revenirea din „Date facturare” cu intenția de achiziție (plan, perioadă, oferta văzută);
// nu pornește nicio plată: furnizorul confirmă printr-un nou clic
function takePreselection() {
  const params = new URL(window.location.href).searchParams;
  const plan = ["pro", "business"].includes(params.get("plan")) ? params.get("plan") : null;
  const period = params.get("period") === "year" ? "year" : "month";
  return { plan, period, resume: subscriptionResumeFromSearch(window.location.search) };
}

// parametrul de întoarcere din Stripe, citit o singură dată; nu activează nimic
function takeReturnParam() {
  const url = new URL(window.location.href);
  const value = url.searchParams.get("subscription");
  if (value) {
    url.searchParams.delete("subscription");
    window.history.replaceState(window.history.state, "", url);
  }
  return value;
}

/*
 * „Abonament și plăți” (Setări > tab subscription).
 *
 * - Planul, starea și acțiunile permise vin de la server (GET /api/billing/subscription).
 * - Pro / Business se pot cumpăra doar dacă serverul le marchează `purchasable`;
 *   până la lansare rămân „În pregătire”, fără butoane.
 * - După Checkout, pagina cere serverului să verifice plata la Stripe și așteaptă confirmarea.
 * - Personalizarea magazinului e un serviciu SEPARAT de abonamente.
 */
export default function VendorSubscriptionPlans() {
  const { subscription, error, reload, post } = useSubscriptionBilling({ reconcile: true });
  const [purchasable, setPurchasable] = useState({});
  const [launchOffer, setLaunchOffer] = useState(null); // oferta publică: pornită și cu locuri libere
  const aiCredits = usePlanAiCredits(); // creditele lunare din Admin (implicit 20 / 100 / 300)
  const commissionPolicy = useCommissionPolicy(); // politica de comision în vigoare (implicit cea actuală)
  const [preselected] = useState(takePreselection);
  const [welcome, setWelcome] = useState(null); // planul plătit confirmat după întoarcerea din Stripe
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const [paymentsKey, setPaymentsKey] = useState(0);
  const [compareOpen, setCompareOpen] = useState(false);
  const returned = useRef(undefined);

  useEffect(() => {
    api("/api/billing/plans")
      .then((d) => {
        setPurchasable(Object.fromEntries((d?.items || []).map((p) => [p.code, p.purchasable === true])));
        setLaunchOffer(normalizeLaunchOffer(d));
      })
      .catch(() => {}); // fără răspuns, planurile rămân doar informative
  }, []);

  useEffect(() => {
    if (returned.current === undefined) returned.current = takeReturnParam();
    const value = returned.current;
    if (value !== "success") {
      if (RETURN_MESSAGES[value]) setMessage({ text: RETURN_MESSAGES[value] });
      return undefined;
    }

    let alive = true;
    (async () => {
      setMessage({ text: "Verificăm plata. Planul se activează după confirmarea ei." });
      for (let i = 0; alive && i < WAIT_ATTEMPTS; i += 1) {
        const data = await post("refresh").catch(() => null);
        if (!alive) return;
        if (data && data.subscription.state !== "free") {
          setMessage({ text: `Plata a fost confirmată. Planul ${data.subscription.plan.name} este activ.` });
          // modalul de bun venit: doar o dată pentru această activare (nu la reîncărcare / autentificare / reînnoire)
          if (takeWelcome(data.subscription, window.localStorage)) setWelcome(data.subscription.plan.name);
          setPaymentsKey((k) => k + 1);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, WAIT_MS));
      }
      if (alive) setMessage({ text: "Plata nu este încă confirmată. Planul se activează automat imediat ce o primim." });
    })();
    return () => {
      alive = false;
    };
  }, [post]);

  async function run(fn) {
    setBusy(true);
    setMessage(null);
    try {
      await fn();
    } catch (e) {
      setMessage({ text: e?.message || "Operațiunea nu a reușit.", isError: true });
    } finally {
      setBusy(false);
    }
  }

  const onAction = (action) =>
    run(async () => {
      if (action === "basic") {
        await api("/api/billing/checkout?plan=basic", { method: "POST" });
        await reload();
        return;
      }
      await post(action);
      setPaymentsKey((k) => k + 1);
    });

  const onChangeCard = () =>
    run(async () => {
      window.location.assign((await post("payment-method")).url);
    });


  // planul preselectat (din Dashboard, Servicii și abonamente, Magazinul meu, Store Builder) apare în ecran
  useEffect(() => {
    if (preselected.plan && subscription) {
      document.getElementById(`plan-card-${preselected.plan}`)?.scrollIntoView({ block: "center" });
    }
  }, [preselected.plan, Boolean(subscription)]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className={styles.page}>
      <CurrentSubscription subscription={subscription} error={error} busy={busy} onReload={reload} onAction={onAction} />

      {message && (
        <p className={message.isError ? styles.noticeWarning : styles.notice} role={message.isError ? "alert" : "status"}>
          {message.text}
        </p>
      )}

      {welcome && <SubscriptionWelcomeModal planName={welcome} onClose={() => setWelcome(null)} />}

      {subscription?.hasStripeCustomer && (
        <SubscriptionPayments refreshKey={paymentsKey} busy={busy} onChangeCard={onChangeCard} />
      )}

      <header className={styles.hero}>
        <span className={styles.eyebrow}>Abonamente Artfest</span>
        <h2 className={styles.heroTitle}>Alege cum vrei să crești pe Artfest</h2>
        <p className={styles.heroSubtitle}>
          {plansHeroSubtitle(
            commissionPolicy,
            "Începe gratuit și alege planul potrivit pentru modul în care vinzi: comenzi aduse de Artfest sau clienți proprii."
          )}
        </p>
      </header>

      {/* selectarea întregului card + „Activează abonamentul …” -> Stripe Checkout (același mecanism și în Servicii și abonamente) */}
      <PlanPicker
        key={subscription ? "ready" : "loading"}
        plans={plansWithLaunchOffer(plansWithCommissionPolicy(plansWithAiCredits(SUBSCRIPTION_PLANS, aiCredits), commissionPolicy), launchOffer)}
        subscription={subscription}
        post={post}
        reload={reload}
        purchasable={purchasable}
        initialPlan={preselected.plan}
        initialPeriod={preselected.period}
        resume={preselected.resume}
        onChanged={() => setPaymentsKey((k) => k + 1)}
      />

      <p className={styles.footnote}>
        <Info size={14} aria-hidden="true" />
        <span>{PLANS_FOOTNOTE}</span>
      </p>

      <DomainTermsNote />

      <section className={styles.compare}>
        <button
          type="button"
          className={styles.compareToggle}
          aria-expanded={compareOpen}
          aria-controls="plans-compare-table"
          onClick={() => setCompareOpen((v) => !v)}
        >
          <span>Compară toate beneficiile</span>
          <ChevronDown
            size={18}
            aria-hidden="true"
            className={compareOpen ? styles.chevronUp : styles.chevron}
          />
        </button>

        {compareOpen && <ComparisonTable aiCredits={aiCredits} commissionPolicy={commissionPolicy} launchOffer={launchOffer} />}
      </section>

      <CustomizationServices />

      <Link to={VENDOR_STORE_DESIGN_URL} className={styles.designLink}>
        <span className={styles.designIcon}>
          <Palette size={20} aria-hidden="true" />
        </span>
        <span className={styles.designText}>
          <strong>Design magazin</strong>
          <span>Cum funcționează serviciile de personalizare ale echipei Artfest.</span>
        </span>
        <ArrowRight size={18} aria-hidden="true" />
      </Link>
    </div>
  );
}

const PLAN_HEADERS = SUBSCRIPTION_PLANS.map((p) => p.name);

function ComparisonTable({ aiCredits, commissionPolicy, launchOffer }) {
  const groups = comparisonGroupsWithLaunchOffer(
    comparisonGroupsWithCommissionPolicy(
      comparisonGroupsWithAiCredits(COMPARISON_GROUPS, SUBSCRIPTION_PLANS, aiCredits),
      SUBSCRIPTION_PLANS,
      commissionPolicy
    ),
    launchOffer,
    SUBSCRIPTION_PLANS.find((p) => p.code === "pro").prices.month.cents
  );
  return (
    <div id="plans-compare-table" className={styles.compareBody}>
      <div className={styles.compareHeadRow} aria-hidden="true">
        <span />
        {PLAN_HEADERS.map((h) => (
          <span key={h} className={styles.compareHeadCell}>
            {h}
          </span>
        ))}
      </div>

      {groups.map((group) => (
        <div key={group.title} className={styles.compareGroup}>
          <div className={styles.compareGroupTitle}>
            {group.title}
          </div>
          {group.rows.map((row) => (
            <div key={row.label} className={styles.compareRow}>
              <span className={styles.compareLabel}>
                {row.label}
                <BenefitStatus status={row.status} />
              </span>
              {row.values.map((v, i) => (
                <span key={PLAN_HEADERS[i]} className={styles.compareCell}>
                  <span className={styles.compareCellPlan}>{PLAN_HEADERS[i]}</span>
                  <CompareValue value={v} />
                </span>
              ))}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

function CompareValue({ value }) {
  if (value === true) {
    return (
      <>
        <Check size={16} className={styles.iconYes} aria-hidden="true" />
        <span className={styles.srOnly}>Inclus</span>
      </>
    );
  }
  if (value === false) {
    return (
      <>
        <Minus size={16} className={styles.iconNo} aria-hidden="true" />
        <span className={styles.srOnly}>Neinclus</span>
      </>
    );
  }
  return <span className={styles.compareText}>{value}</span>;
}
