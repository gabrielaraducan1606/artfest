// src/features/storefront/StorefrontPreviewPage.jsx
//
// „Previzualizează site-ul propriu”: CIORNA salvată a magazinului, pe tot ecranul, fără editor, fără meniurile
// Artfest și fără domeniu. Doar proprietarul (RequireVendor + ruta privată a backendului, 404 pentru un magazin
// străin). Neindexabilă: meta robots aici + X-Robots-Tag pe API și pe pagină (vercel.json).
// Banda de sus o deosebește clar de magazinul public; restul paginii e exact site-ul (StorefrontApp).

import { useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import StorefrontApp from "./StorefrontApp.jsx";
import { previewSource } from "./storefrontSource.js";
import { previewBasePath } from "./storefrontPaths.js";
import { storeBuilderUrl } from "../../config/vendorNavigation.js";
import useBareBody from "./useBareBody.js";
import { CONFIG_SCHEMA_VERSION, TEMPLATES } from "../../../../backend/src/lib/storeBuilder/catalog.js";
import {
  differsFromSaved,
  isUsableDesignConfig,
  previewConfigWithDesignDraft,
  readDesignDraft,
} from "../storeBuilder/designDraftLocal.js";

/** Basic: designul păstrat în browser (nesalvat) înlocuiește, doar aici, ciorna salvată; meniul rămâne al serverului. */
function withLocalDesign(site, serviceId) {
  if (!site?.config || site.draft?.canSaveDesign !== false) return { site, local: false };
  const local = readDesignDraft(serviceId);
  const usable = local && isUsableDesignConfig(local.config, { templates: TEMPLATES, schemaVersion: CONFIG_SCHEMA_VERSION });
  if (!usable || !differsFromSaved(local, site.config)) return { site, local: false };
  return { site: { ...site, config: previewConfigWithDesignDraft(site.config, local) }, local: true };
}
import styles from "./StorefrontPreview.module.css";

// index.html are deja <meta name="robots" content="index, follow">: îl suprascriem cât e deschisă
// previzualizarea (două meta contradictorii ar fi ambigue) și îl refacem la ieșire
function useNoIndex() {
  useEffect(() => {
    let metas = [...document.querySelectorAll('meta[name="robots"]')];
    let created = null;
    if (!metas.length) {
      created = document.createElement("meta");
      created.name = "robots";
      document.head.appendChild(created);
      metas = [created];
    }
    const previous = metas.map((m) => m.getAttribute("content"));
    metas.forEach((m) => m.setAttribute("content", "noindex, nofollow"));
    return () => {
      if (created) created.remove();
      else metas.forEach((m, i) => m.setAttribute("content", previous[i] ?? ""));
    };
  }, []);
}

export default function StorefrontPreviewPage() {
  const { serviceId = "" } = useParams();
  const source = useMemo(() => previewSource(serviceId), [serviceId]);
  const [state, setState] = useState({ status: "loading" });
  useNoIndex();
  useBareBody();

  useEffect(() => {
    let alive = true;
    setState({ status: "loading" });
    source
      .site()
      .then((site) => alive && setState({ status: "ready", ...withLocalDesign(site, serviceId) }))
      .catch((error) => alive && setState({ status: "error", error }));
    return () => {
      alive = false;
    };
  }, [source, serviceId]);

  const editUrl = storeBuilderUrl(serviceId);
  const draft = state.site?.draft;

  return (
    <div className={styles.page}>
      <div className={styles.bar} role="note" aria-label="Previzualizare privată" data-testid="storefront-preview-bar">
        <p>
          <strong>Previzualizare privată</strong> ·{" "}
          {state.local
            ? "designul tău nesalvat, păstrat în acest browser; salvarea lui necesită Pro sau Business."
            : "ciorna salvată a magazinului tău, vizibilă doar pentru tine."}
          {draft ? (draft.published ? " Clienții văd versiunea publicată." : " Magazinul nu este publicat.") : null}
        </p>
        <Link className={styles.back} to={editUrl}>
          Înapoi la editor
        </Link>
      </div>

      {state.status === "loading" ? (
        <p className={styles.message} role="status">Se încarcă…</p>
      ) : state.status === "error" ? (
        <div className={styles.message} role="alert">
          {state.error?.data?.error === "site_not_configured" ? (
            <>
              <p>Nu ai ales încă un șablon pentru acest magazin.</p>
              <Link to={editUrl}>Alege un șablon</Link>
            </>
          ) : state.error?.status === 404 ? (
            <p>Magazinul nu a fost găsit.</p>
          ) : (
            <p>Nu am putut încărca previzualizarea. Încearcă din nou.</p>
          )}
        </div>
      ) : (
        <StorefrontApp
          source={source}
          site={state.site}
          basePath={previewBasePath(serviceId)}
          titlePrefix="Previzualizare · "
        />
      )}
    </div>
  );
}
