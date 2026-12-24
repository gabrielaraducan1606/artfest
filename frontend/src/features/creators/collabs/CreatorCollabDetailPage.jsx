// src/features/creators/collabs/CreatorCollabDetailPage.jsx
//
// Artfest Creators 2a - detaliul unei cereri (influencer): /influencer/creatori/colaborari/:id.

import { Link, useParams } from "react-router-dom";
import { ArrowLeft } from "lucide-react";

import { CollabDetail } from "./CollabViews.jsx";
import { COLLAB_PATHS, CREATOR_COLLAB_API } from "./collabLogic.js";
import styles from "./Collabs.module.css";

export default function CreatorCollabDetailPage() {
  const { id } = useParams();
  const back = (
    <Link to={COLLAB_PATHS.influencerList} className={styles.backLink}>
      <ArrowLeft size={16} aria-hidden="true" /> Cereri de colaborare
    </Link>
  );
  return (
    <main className={styles.page}>
      {back}
      <CollabDetail key={id} role="INFLUENCER" apiBase={CREATOR_COLLAB_API} id={id} back={back} />
    </main>
  );
}
