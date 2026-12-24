// src/features/creators/collabs/CreatorCollabsPage.jsx
//
// Artfest Creators 2a - „Cereri de colaborare” (influencer): /influencer/creatori/colaborari.

import { Link } from "react-router-dom";
import { ArrowLeft } from "lucide-react";

import { CollabList } from "./CollabViews.jsx";
import { COLLAB_PATHS, CREATOR_COLLAB_API } from "./collabLogic.js";
import styles from "./Collabs.module.css";

export default function CreatorCollabsPage() {
  return (
    <main className={styles.page}>
      <Link to="/influencer/creatori" className={styles.backLink}>
        <ArrowLeft size={16} aria-hidden="true" /> Artfest Creators
      </Link>
      <h1 className={styles.title}>Cereri de colaborare</h1>
      <p className={styles.subtitle}>
        Propunerile primite de la magazinele Artfest, în schimbul produselor. Le poți accepta, refuza sau poți cere clarificări înainte să decizi.
      </p>
      <CollabList
        role="INFLUENCER"
        apiBase={CREATOR_COLLAB_API}
        detailPath={COLLAB_PATHS.influencer}
        empty={<span>Nu ai primit încă cereri de colaborare. Magazinele te găsesc după ce profilul tău este aprobat și disponibil pentru colaborări.</span>}
      />
    </main>
  );
}
