// src/features/storeBuilder/StoreBuilderPage.jsx
//
// Store Builder, etapa 1: alegerea magazinului, șablon, culori, fonturi, secțiuni, ciornă și
// previzualizare. ?magazin=<serviceId> deschide direct un magazin.
// ?magazin=<serviceId>&vedere=client (adrese vechi): redirecționează la previzualizarea completă a site-ului
// (features/storefront/StorefrontPreviewPage.jsx), singura previzualizare a magazinelor INDEPENDENT_ONLY.
// Nu modifică magazinul din marketplace; regulile sunt pe server.

import { useCallback, useEffect, useState } from "react";
import { Link, Navigate, useSearchParams } from "react-router-dom";
import { api } from "../../lib/api.js";
import { CLIENT_VIEW_PARAM, CLIENT_VIEW_VALUE, VENDOR_SUBSCRIPTION_URL, storeDomainSettingsUrl, storeSitePreviewUrl } from "../../config/vendorNavigation.js";
import { TEMPLATES, createDefaultConfig } from "../../../../backend/src/lib/storeBuilder/catalog.js";
import { DOMAIN_OPTIONS, STORE_BUILDER_API, buildStorefront, publishNotice, siteStatusLabel } from "./storeBuilderLogic.js";
import Storefront from "./Storefront.jsx";
import StoreEditor from "./StoreEditor.jsx";
import styles from "./StoreBuilder.module.css";

function Notice({ access }) {
  const text = publishNotice(access);
  if (!text) return null;
  return (
    <p className={styles.notice}>
      {text}{" "}
      {access.publishBlockedReason === "plan_required" ? <Link to={VENDOR_SUBSCRIPTION_URL}>Vezi abonamentele</Link> : null}
    </p>
  );
}

function StoreList({ data, onOpen }) {
  return (
    <>
      <fieldset className={styles.options}>
        <legend>De unde pornești?</legend>
        {DOMAIN_OPTIONS.map((o) => (
          <label key={o.key} className={`${styles.option} ${o.available ? "" : styles.optionDisabled}`}>
            <input type="radio" name="domain" defaultChecked={o.key === "new"} disabled={!o.available} />
            <span>
              <strong>{o.title}</strong>
              {o.available ? null : <em className={styles.soon}>În curând</em>}
              <span className={styles.muted}>{o.text}</span>
            </span>
          </label>
        ))}
      </fieldset>

      <section aria-labelledby="sb-stores">
        <h2 id="sb-stores" className={styles.h2}>Alege magazinul Artfest</h2>
        {data.stores.length ? (
          <ul className={styles.stores}>
            {data.stores.map((s) => (
              <li key={s.serviceId} className={styles.store}>
                {s.logoUrl ? <img src={s.logoUrl} alt="" /> : <span className={styles.storeLogo} aria-hidden="true" />}
                <span className={styles.storeName}>
                  <strong>{s.name}</strong>
                  <span className={styles.muted}>{siteStatusLabel(s.site)}</span>
                </span>
                <button type="button" className={styles.primary} onClick={() => onOpen(s.serviceId)}>
                  {s.site ? "Continuă" : "Configurează"}
                  <span className={styles.srOnly}> magazinul {s.name}</span>
                </button>
                <Link className={styles.secondary} to={storeDomainSettingsUrl(s.serviceId)}>
                  Conectează domeniul
                  <span className={styles.srOnly}> pentru {s.name}</span>
                </Link>
              </li>
            ))}
          </ul>
        ) : (
          <p className={styles.muted}>
            Ai nevoie de un magazin de produse pe Artfest. <Link to="/vendor/stores">Magazinele mele</Link>
          </p>
        )}
      </section>
    </>
  );
}

function TemplateStart({ detail, products, busy, onPick }) {
  return (
    <section aria-labelledby="sb-templates">
      <h2 id="sb-templates" className={styles.h2}>Alege un șablon pentru {detail.store.name}</h2>
      <p className={styles.muted}>Îl poți schimba oricând, fără să pierzi textele completate.</p>
      <ul className={styles.templates}>
        {Object.values(TEMPLATES).map((t) => (
          <li key={t.key} className={styles.template}>
            {/* miniatură: același magazin, micșorat; inert = în afara navigării și a cititoarelor de ecran */}
            <div className={styles.thumb} inert>
              <div className={styles.thumbInner}>
                <Storefront
                  preview
                  model={buildStorefront({
                    config: createDefaultConfig(t.key),
                    store: detail.store,
                    products,
                    content: detail.content,
                  })}
                />
              </div>
            </div>
            <h3>{t.name}</h3>
            <p className={styles.muted}>{t.description}</p>
            <button type="button" className={styles.primary} disabled={busy} onClick={() => onPick(t.key)}>
              Alege {t.name}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

const EMPTY_PREVIEW = { products: [], storeCategories: [], publicCustomization: false };

// previzualizare PRIVATĂ (rută autentificată, doar proprietarul): produsele magazinului indiferent de
// statusul marketplace (și pentru magazinele INDEPENDENT_ONLY); separată de ruta publică și de publicare
async function loadPreview(serviceId) {
  if (!serviceId) return EMPTY_PREVIEW;
  const data = await api(`${STORE_BUILDER_API}/${encodeURIComponent(serviceId)}/preview`).catch(() => null);
  return {
    products: Array.isArray(data?.products) ? data.products : [],
    storeCategories: Array.isArray(data?.storeCategories) ? data.storeCategories : [],
    publicCustomization: Boolean(data?.publicCustomization),
  };
}

export default function StoreBuilderPage() {
  const [params, setParams] = useSearchParams();
  const serviceId = params.get("magazin") || "";
  const clientView = Boolean(serviceId) && params.get(CLIENT_VIEW_PARAM) === CLIENT_VIEW_VALUE;
  const [state, setState] = useState({ status: "loading" });
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let alive = true;
    setState({ status: "loading" });
    (async () => {
      try {
        const data = await api(serviceId ? `${STORE_BUILDER_API}/${encodeURIComponent(serviceId)}` : STORE_BUILDER_API);
        const preview = serviceId ? await loadPreview(serviceId) : EMPTY_PREVIEW;
        if (alive) setState({ status: "ready", serviceId, data, products: preview.products, preview });
      } catch (error) {
        if (alive) {
          setState({ status: "error", message: error?.data?.message || "Nu am putut încărca magazinul. Încearcă din nou." });
        }
      }
    })();
    return () => {
      alive = false;
    };
  }, [serviceId, reload]);

  const refresh = useCallback(() => setReload((n) => n + 1), []);
  // după modificarea categoriilor: doar previzualizarea se reîncarcă; ciorna nesalvată din editor rămâne
  const refreshPreview = useCallback(async () => {
    const preview = await loadPreview(serviceId);
    setState((s) => (s.status === "ready" && s.serviceId === serviceId ? { ...s, products: preview.products, preview } : s));
  }, [serviceId]);
  const open = (id) => setParams(id ? { magazin: id } : {});

  async function pickTemplate(templateKey) {
    setBusy(true);
    try {
      const { site } = await api(`${STORE_BUILDER_API}/${encodeURIComponent(serviceId)}`, {
        method: "POST",
        body: { templateKey },
      });
      setState((s) => (s.serviceId === serviceId && s.data ? { ...s, data: { ...s.data, site } } : s));
    } catch (error) {
      setState({ status: "error", message: error?.data?.message || "Nu am putut crea ciorna. Încearcă din nou." });
    } finally {
      setBusy(false);
    }
  }

  if (clientView) return <Navigate to={storeSitePreviewUrl(serviceId)} replace />;

  // datele altui magazin nu se afișează nici pentru o clipă după schimbarea adresei
  const ready = state.status === "ready" && state.serviceId === serviceId;

  return (
    <div className={styles.page}>
      <header>
        <h1 className={styles.h1}>Magazinul tău online</h1>
        <p className={styles.muted}>
          Produsele, stocul și comenzile rămân cele din Artfest. Magazinul tău din marketplace nu se schimbă.
        </p>
      </header>

      {state.status === "error" ? (
        <div role="alert" className={styles.error}>
          {state.message}
          <button type="button" className={styles.secondary} onClick={refresh}>Încearcă din nou</button>
          {serviceId ? (
            <button type="button" className={styles.secondary} onClick={() => open("")}>Înapoi la magazine</button>
          ) : null}
        </div>
      ) : !ready ? (
        <p role="status">Se încarcă…</p>
      ) : (
        <>
          <Notice access={state.data.access} />
          {!serviceId ? (
            <StoreList data={state.data} onOpen={open} />
          ) : state.data.site ? (
            <StoreEditor
              key={`${serviceId}:${reload}`}
              serviceId={serviceId}
              detail={state.data}
              products={state.products}
              preview={state.preview}
              onBack={() => open("")}
              onReload={refresh}
              onCategoriesChanged={refreshPreview}
            />
          ) : (
            <>
              <button type="button" className={`${styles.secondary} ${styles.start}`} onClick={() => open("")}>
                Înapoi la magazine
              </button>
              <TemplateStart detail={state.data} products={state.products} busy={busy} onPick={pickTemplate} />
            </>
          )}
        </>
      )}
    </div>
  );
}
