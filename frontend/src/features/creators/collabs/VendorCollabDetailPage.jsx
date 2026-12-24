// src/features/creators/collabs/VendorCollabDetailPage.jsx
//
// Artfest Creators 2a - detaliul unei colaborări (vânzător): /vendor/influenceri/colaborari/:id.

import { Link, useLocation, useParams } from "react-router-dom";
import { ChevronLeft } from "lucide-react";

import { CollabDetail } from "./CollabViews.jsx";
import { COLLAB_PATHS, VENDOR_COLLAB_API } from "./collabLogic.js";
import styles from "./Collabs.module.css";

export default function VendorCollabDetailPage() {
  const { id } = useParams();
  const location = useLocation();
  const back = (
    <Link to={COLLAB_PATHS.vendorList} className={styles.backLink}>
      <ChevronLeft size={16} aria-hidden="true" /> Colaborările mele
    </Link>
  );
  return (
    <main className={styles.page}>
      {back}
      {location.state?.created ? (
        <p className={styles.success} role="status" style={{ marginTop: 10 }}>
          Cererea a fost trimisă. Influencerul a fost notificat.
        </p>
      ) : null}
      <CollabDetail key={id} role="VENDOR" apiBase={VENDOR_COLLAB_API} id={id} back={back} />
    </main>
  );
}
