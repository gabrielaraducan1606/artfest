// src/pages/Admin/AdminMarketing/AdminCreatorCollabsTab.jsx
//
// Admin → Marketing → Influenceri → Colaborări Creators (etapa 2a): toate cererile de
// colaborare în schimbul produselor, cu filtre + paginare pe server; detaliu cu istoricul
// complet. Singura acțiune a Adminului: anularea cu motiv (ambele părți sunt notificate).
// Link direct: ?tab=influencers&sub=collabs&collab=<id>.

import { Link, useSearchParams } from "react-router-dom";
import { ChevronLeft } from "lucide-react";

import { CollabDetail, CollabList } from "../../../features/creators/collabs/CollabViews.jsx";
import { ADMIN_COLLAB_API } from "../../../features/creators/collabs/collabLogic.js";
import styles from "../../../features/creators/collabs/Collabs.module.css";

const detailPath = (id) => `/admin/marketing?tab=influencers&sub=collabs&collab=${encodeURIComponent(id)}`;

export default function AdminCreatorCollabsTab() {
  const [params] = useSearchParams();
  const id = params.get("collab");

  if (id) {
    const back = (
      <Link to="/admin/marketing?tab=influencers&sub=collabs" className={styles.backLink}>
        <ChevronLeft size={16} aria-hidden="true" /> Toate colaborările
      </Link>
    );
    return (
      <div data-admin-collab>
        {back}
        <CollabDetail key={id} role="ADMIN" apiBase={ADMIN_COLLAB_API} id={id} back={back} />
      </div>
    );
  }

  return (
    <div data-admin-collabs>
      <h2 className={styles.panelTitle} style={{ fontSize: 18 }}>
        Colaborări Artfest Creators
      </h2>
      <p className={styles.subtitle}>
        Cererile vânzătorilor către influenceri, în schimbul produselor (fără plăți și fără comision Artfest). Poți anula o colaborare activă, cu motiv.
      </p>
      <CollabList role="ADMIN" apiBase={ADMIN_COLLAB_API} detailPath={detailPath} pageSize={20} empty={<span>Nu există încă cereri de colaborare.</span>} />
    </div>
  );
}
