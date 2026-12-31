import styles from "./css/TraderInfoSection.module.css";
import {
  NON_PROFESSIONAL_WARNING,
  TRADER_NON_PROFESSIONAL,
  getTraderStatusLabel,
  normalizeTraderStatus,
} from "../../../../utils/traderStatus.js";

/**
 * „Informații despre comerciant” (tabul „Informații” al profilului).
 *
 * Declarația profesionist/comerciant vs. neprofesionist, pe baza declarației
 * Vânzătorului (TOS v2 §26.1e / §5.5), afișată ca text discret, nu ca
 * insignă în antet. Aceeași declarație apare și în checkout, la fiecare
 * magazin, înainte de plasarea Comenzii (TraderStatusNotice).
 *
 * Status necunoscut/invalid -> nu randează nimic.
 */
export default function TraderInfoSection({ traderStatus, traderStatusLabel }) {
  const status = normalizeTraderStatus(traderStatus);
  const label = getTraderStatusLabel(status) || traderStatusLabel || null;

  if (!status || !label) return null;

  return (
    <section
      className={styles.section}
      aria-labelledby="trader-info-title"
      data-trader-status={status}
    >
      <h2 id="trader-info-title" className={styles.title}>
        Informații despre comerciant
      </h2>

      <p className={styles.text}>
        Statut declarat de vânzător: <strong>{label}</strong>
      </p>

      {status === TRADER_NON_PROFESSIONAL && (
        <p className={styles.note} role="note">
          {NON_PROFESSIONAL_WARNING}
        </p>
      )}
    </section>
  );
}
