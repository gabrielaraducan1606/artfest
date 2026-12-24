// src/features/creators/collabs/VendorCollabsPage.jsx
//
// Artfest Creators 2a - „Colaborările mele” (vânzător): /vendor/influenceri/colaborari.

import { Link } from "react-router-dom";
import { ChevronLeft } from "lucide-react";

import { CollabList } from "./CollabViews.jsx";
import VendorInfluencersTabs from "./VendorInfluencersTabs.jsx";
import { VENDOR_COLLAB_API, COLLAB_PATHS } from "./collabLogic.js";
import styles from "./Collabs.module.css";

export default function VendorCollabsPage() {
  return (
    <main className={styles.page}>
      <Link to="/desktop" className={styles.backLink}>
        <ChevronLeft size={16} aria-hidden="true" /> Înapoi la dashboard
      </Link>
      <h1 className={styles.title}>Influenceri</h1>
      <p className={styles.subtitle}>Cererile de colaborare trimise creatorilor Artfest, în schimbul produselor. Fără comision Artfest.</p>
      <VendorInfluencersTabs />
      <CollabList
        role="VENDOR"
        apiBase={VENDOR_COLLAB_API}
        detailPath={COLLAB_PATHS.vendor}
        empty={
          <>
            <span>Nu ai trimis încă nicio cerere de colaborare.</span>
            <Link className={styles.btnPrimary} to="/vendor/influenceri?colaborare=produse">
              Caută influenceri
            </Link>
          </>
        }
      />
    </main>
  );
}
