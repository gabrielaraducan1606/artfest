// src/pages/Vendor/Subscription/DomainTermsNote.jsx
import { Globe } from "lucide-react";
import styles from "./VendorSubscriptionPlans.module.css";
import { DOMAIN_TERMS, DOMAIN_TERMS_TITLE } from "./subscriptionPlansContent.js";

/** Condițiile domeniilor incluse în Pro / Business: același text în Setări și în pasul 3 al formularului. */
export default function DomainTermsNote() {
  return (
    <section className={styles.domainTerms} aria-labelledby="domain-terms-title">
      <Globe size={14} aria-hidden="true" />
      <div>
        <h4 id="domain-terms-title">{DOMAIN_TERMS_TITLE}</h4>
        <ul>
          {DOMAIN_TERMS.map((t) => (
            <li key={t}>{t}</li>
          ))}
        </ul>
      </div>
    </section>
  );
}
