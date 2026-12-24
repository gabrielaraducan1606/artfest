// src/features/creators/vendor/PromoteStoreCard.jsx
//
// Dashboard vânzător - „Promovează-ți magazinul”: două căi spre catalogul
// Artfest Creators, cu filtrul de colaborare deja aplicat. Doar navigare
// (fără date încărcate, nu încetinește dashboardul).

import { Link } from "react-router-dom";
import { ArrowRight, Gift, Megaphone, Wallet } from "lucide-react";

import { PROMOTE_LINKS } from "./creatorsCatalogLogic.js";
import styles from "./CreatorsCatalog.module.css";

export default function PromoteStoreCard() {
  return (
    <section className={styles.promote} aria-labelledby="promote-store-title">
      <div className={styles.promoteHead}>
        <span className={styles.promoteIcon} aria-hidden="true">
          <Megaphone size={20} />
        </span>
        <div>
          <h2 id="promote-store-title" className={styles.promoteTitle}>
            Promovează-ți magazinul
          </h2>
          <p className={styles.promoteSubtitle}>
            Găsește creatori de conținut cu profiluri aprobate de echipa Artfest, potriviți pentru produsele tale.
          </p>
        </div>
      </div>

      <div className={styles.promoteOptions}>
        <Link className={styles.promoteOption} to={PROMOTE_LINKS.products}>
          <span className={styles.promoteOptionTitle}>
            <Gift size={18} aria-hidden="true" /> Promovare în schimbul produselor
          </span>
          <span className={styles.promoteOptionText}>
            Creatori care acceptă produse din magazinul tău în schimbul prezentării lor.
          </span>
          <span className={styles.promoteOptionCta}>
            Vezi creatorii <ArrowRight size={14} aria-hidden="true" />
          </span>
        </Link>

        <Link className={styles.promoteOption} to={PROMOTE_LINKS.paid}>
          <span className={styles.promoteOptionTitle}>
            <Wallet size={18} aria-hidden="true" /> Promovare plătită
          </span>
          <span className={styles.promoteOptionText}>
            Creatori care acceptă colaborări plătite, cu tarife orientative declarate de ei.
          </span>
          <span className={styles.promoteOptionCta}>
            Vezi creatorii <ArrowRight size={14} aria-hidden="true" />
          </span>
        </Link>
      </div>
    </section>
  );
}
