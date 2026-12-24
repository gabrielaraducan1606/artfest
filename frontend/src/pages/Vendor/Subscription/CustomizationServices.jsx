// src/pages/Vendor/Subscription/CustomizationServices.jsx
import React from "react";
import { Check, Clock } from "lucide-react";
import styles from "./VendorSubscriptionPlans.module.css";
import { CUSTOMIZATION_AVAILABILITY_NOTE, CUSTOMIZATION_SERVICES } from "./subscriptionPlansContent.js";

/** Serviciile de personalizare, doar prezentate: fără comandă, formular sau plată. */
export default function CustomizationServices() {
  return (
    <section className={styles.services} aria-labelledby="custom-services-title">
      <div className={styles.sectionHead}>
        <h2 id="custom-services-title" className={styles.sectionTitle}>
          Preferi să ne ocupăm noi de design?
        </h2>
        <p className={styles.sectionSubtitle}>
          Servicii opționale, cu plată unică, distincte de abonamentul lunar.
        </p>
      </div>

      <div className={styles.servicesGrid}>
        {CUSTOMIZATION_SERVICES.map((s) => (
          <article key={s.code} className={styles.serviceCard}>
            <div className={styles.serviceTop}>
              <h3 className={styles.serviceName}>{s.name}</h3>
              <span className={styles.badgeSoon}>
                <Clock size={12} aria-hidden="true" /> Disponibil în curând
              </span>
            </div>
            <div className={styles.servicePrice}>
              <strong>{s.priceLabel}</strong>
              <span>{s.priceNote}</span>
            </div>
            <ul className={styles.featureList}>
              {s.includes.map((f) => (
                <li key={f}>
                  <Check size={16} aria-hidden="true" className={styles.iconYes} />
                  <span>{f}</span>
                </li>
              ))}
            </ul>
            <p className={styles.serviceNote}>{s.note}</p>
          </article>
        ))}
      </div>

      <p className={styles.servicesHint}>{CUSTOMIZATION_AVAILABILITY_NOTE}</p>
    </section>
  );
}
