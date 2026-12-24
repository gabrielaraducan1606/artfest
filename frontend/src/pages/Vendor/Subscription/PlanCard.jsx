// src/pages/Vendor/Subscription/PlanCard.jsx
import React from "react";
import { Check, Circle, CircleCheck, Clock, Sparkles, Tag } from "lucide-react";
import styles from "./VendorSubscriptionPlans.module.css";
import { formatLei, launchPromoView } from "./subscriptionView.js";
import { planCreditsText } from "../../../features/aiCredits/planAiCredits.js";
import {
  AI_CREDITS_EXTRA,
  BENEFIT_STATUS_LABELS,
  LIMITS_TITLE,
  groupPlanFeatures,
} from "./subscriptionPlansContent.js";

/**
 * Cardul unui plan, comun pentru „Abonament și plăți”, înregistrare și explorare.
 * `children` = zona de jos (opțională).
 *
 * Cu `onSelect`, ÎNTREGUL card e selectabil: rol „radio” într-un grup (PlanRadioGroup), click oriunde,
 * Spațiu / Enter, săgețile mută selecția (`onKeyDown` vine de la grup); indicatorul și textul
 * „Abonament selectat” sunt în partea de sus.
 */
export default function PlanCard({ plan, period, isPreparing, isCurrent, isSelected, offer, children, onSelect, onKeyDown, tabIndex }) {
  const price = plan.prices[period];
  const offerView = offer ? launchPromoView(offer, plan.prices.month.cents) : null;
  const groups = groupPlanFeatures(plan.features);
  const selectable = typeof onSelect === "function";

  const selectProps = selectable
    ? {
        role: "radio",
        "aria-checked": Boolean(isSelected),
        tabIndex: tabIndex ?? (isSelected ? 0 : -1),
        onClick: () => onSelect(plan.code),
        onKeyDown: (event) => {
          if (event.key === " " || event.key === "Enter") {
            event.preventDefault();
            onSelect(plan.code);
            return;
          }
          onKeyDown?.(event, plan.code);
        },
      }
    : {};

  return (
    <article
      className={[
        styles.planCard,
        plan.highlighted ? styles.planHighlighted : "",
        isCurrent ? styles.planCurrent : "",
        isSelected ? styles.planSelected : "",
        selectable ? styles.planSelectable : "",
      ].join(" ")}
      aria-label={`Plan ${plan.name}${isSelected ? ", abonament selectat" : ""}`}
      data-plan={plan.code}
      {...selectProps}
    >
      {selectable && (
        <div className={isSelected ? styles.selectRowOn : styles.selectRow} aria-hidden="true">
          {isSelected ? <CircleCheck size={20} /> : <Circle size={20} />}
          <span>{isSelected ? "Abonament selectat" : "Selectează"}</span>
        </div>
      )}

      <div className={styles.planHead}>
        <h3 className={styles.planName}>{plan.name}</h3>
        {isCurrent && (
          <span className={styles.badgeCurrent}>
            <Check size={12} aria-hidden="true" /> Planul actual
          </span>
        )}
        {isPreparing && (
          <span className={styles.badgeSoon}>
            <Clock size={12} aria-hidden="true" /> În pregătire
          </span>
        )}
      </div>

      <p className={styles.planTagline}>{plan.tagline}</p>

      <div className={styles.planPrice}>
        <strong>{offer ? formatLei(offer.priceCents) : price.label}</strong>
        <span>{price.suffix}</span>
      </div>
      {price.alternative && <p className={styles.priceAlternative}>{price.alternative}</p>}

      {offer ? (
        <div className={styles.promoBox}>
          <span className={styles.promoTag}>
            <Tag size={12} aria-hidden="true" /> Ofertă de lansare
          </span>
          <p className={styles.promoHeadline}>{offerView.headline}</p>
          <p className={styles.promoAfter}>
            {offerView.after}. {offerView.conditions}
          </p>
        </div>
      ) : (
        plan.promo && (
          <div className={styles.promoBox}>
            <span className={styles.promoTag}>
              <Tag size={12} aria-hidden="true" /> {plan.promo.title}
            </span>
            <p className={styles.promoHeadline}>{plan.promo.headline}</p>
            <p className={styles.promoAfter}>
              {plan.promo.after}
              {period === "year" ? ", la plata lunară" : ""}. {plan.promo.conditions}
            </p>
          </div>
        )
      )}

      <ul className={styles.commissionList} aria-label="Comisioane">
        {plan.commissions.map((c) => (
          <li key={c.label} className={c.highlight ? styles.commissionHighlight : undefined}>
            <span className={styles.commissionValue}>{c.value}</span>
            <span className={styles.commissionLabel}>{c.label}</span>
          </li>
        ))}
      </ul>

      <ul className={styles.featureList} aria-label="Incluse acum">
        {groups.available.map((f) => (
          <li key={f.label}>
            <Check size={16} aria-hidden="true" className={styles.iconYes} />
            <span>
              {f.label}
              {f.note && <small className={styles.featureNote}> {f.note}</small>}
            </span>
          </li>
        ))}
      </ul>

      <section className={styles.aiCredits} aria-label="Credite AI">
        <Sparkles size={16} aria-hidden="true" />
        <span>
          <strong>{planCreditsText(plan.aiCredits)} AI</strong> gratuite lunar
          <span className={styles.aiExtra}>+ {AI_CREDITS_EXTRA.charAt(0).toLowerCase() + AI_CREDITS_EXTRA.slice(1)}</span>
        </span>
      </section>

      {groups.analysis.length > 0 && (
        <section className={styles.featureGroup} aria-label={LIMITS_TITLE}>
          <h4 className={styles.featureGroupTitle}>
            {LIMITS_TITLE} <BenefitStatus status="analysis" />
          </h4>
          <ul className={styles.featureListPlain}>
            {groups.analysis.map((f) => (
              <li key={f.label}>{f.label}</li>
            ))}
          </ul>
        </section>
      )}

      {groups.preparing.length > 0 && (
        <section className={styles.featureGroup} aria-label="În pregătire">
          <h4 className={styles.featureGroupTitle}>
            <Clock size={14} aria-hidden="true" className={styles.iconSoon} /> {BENEFIT_STATUS_LABELS.preparing}
          </h4>
          <ul className={styles.featureListSoon}>
            {groups.preparing.map((f) => (
              <li key={f.label}>
                {f.label}
                {f.status === "soon" && <> <BenefitStatus status="soon" /></>}
                {f.note && <small> {f.note}</small>}
              </li>
            ))}
          </ul>
        </section>
      )}

      {children ? <div className={styles.planFoot}>{children}</div> : null}
    </article>
  );
}

/** Eticheta „În pregătire” / „În analiză”; nimic pentru beneficiile disponibile. */
export function BenefitStatus({ status }) {
  const label = BENEFIT_STATUS_LABELS[status];
  return label ? <span className={`${styles.benefitStatus} ${styles[`status_${status}`] || ""}`}>{label}</span> : null;
}
