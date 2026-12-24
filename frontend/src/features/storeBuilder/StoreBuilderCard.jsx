// src/features/storeBuilder/StoreBuilderCard.jsx
//
// Intrarea din dashboardul vânzătorului. Doar navigare; randată numai cu STORE_BUILDER_ENABLED.

import { Link } from "react-router-dom";
import { ArrowRight } from "lucide-react";
import { VENDOR_STORE_BUILDER_URL } from "../../config/vendorNavigation.js";
import styles from "./StoreBuilder.module.css";

export default function StoreBuilderCard() {
  return (
    <section className={styles.card} aria-labelledby="store-builder-card-title">
      <div>
        <h2 id="store-builder-card-title" className={styles.cardTitle}>Magazinul tău online</h2>
        <p className={styles.muted}>
          Alege un șablon și vezi cum ar arăta un magazin cu identitatea ta, cu produsele pe care le ai deja pe Artfest.
        </p>
      </div>
      <Link className={styles.primary} to={VENDOR_STORE_BUILDER_URL}>
        Configurează <ArrowRight size={16} aria-hidden="true" />
      </Link>
    </section>
  );
}
