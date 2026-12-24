// src/features/creators/collabs/VendorInfluencersTabs.jsx
//
// Subtaburile secțiunii „Influenceri” a vânzătorului: catalogul + „Colaborările mele”.

import { NavLink } from "react-router-dom";

import { COLLAB_PATHS } from "./collabLogic.js";
import styles from "./Collabs.module.css";

const cx = (...xs) => xs.filter(Boolean).join(" ");

export default function VendorInfluencersTabs({ toReview = 0 }) {
  return (
    <nav className={styles.tabs} aria-label="Influenceri">
      <NavLink end to="/vendor/influenceri" className={({ isActive }) => cx(styles.tab, isActive && styles.tabActive)}>
        Caută influenceri
      </NavLink>
      <NavLink to={COLLAB_PATHS.vendorList} className={({ isActive }) => cx(styles.tab, isActive && styles.tabActive)} data-tab="collabs">
        Colaborările mele
        {toReview > 0 ? (
          <span className={styles.count} aria-label={`${toReview} de verificat`}>
            {toReview > 99 ? "99+" : toReview}
          </span>
        ) : null}
      </NavLink>
    </nav>
  );
}
