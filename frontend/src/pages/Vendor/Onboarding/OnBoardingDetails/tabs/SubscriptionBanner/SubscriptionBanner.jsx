// src/features/billing/SubscriptionBanner.jsx
import { useCurrentSubscription } from "../../hooks/useCurrentSubscriptionBanner.js";
import styles from "./SubscriptionBanner.module.css";

export default function SubscriptionBanner() {
  const { sub, loading } = useCurrentSubscription();

  const show =
    !loading &&
    (
      !sub ||              // nu există abonament
      // anulat la final de perioadă / în grație: planul și magazinele sunt încă active
      !["active", "canceled_at_period_end", "past_due"].includes(sub.status)
    );

  if (!show) return null;

  return (
    <div className={styles.banner}>
      <div className={styles.content}>
        <div className={styles.text}>
          <strong>Abonamentul tău nu este activ.</strong>
          <span>Magazinele tale nu sunt vizibile în platformă.</span>
        </div>

        <a  href="/setari?tab=subscription" className={styles.link}>
          Reia abonamentul →
        </a>
      </div>
    </div>
  );
}
