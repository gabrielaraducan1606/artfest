// src/features/storeBuilder/StoreEditor.jsx
//
// Editorul ciornei: setări în stânga, previzualizare live în dreapta (pe telefon, comutator).
// Nimic nu ajunge pe server până la „Salvează ciorna”; publicarea folosește doar o ciornă salvată.

import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, ExternalLink, FolderTree, Monitor, Smartphone } from "lucide-react";
import { storeDomainSettingsUrl, storeSitePreviewUrl } from "../../config/vendorNavigation.js";
import { api } from "../../lib/api.js";
import { CONFIG_SCHEMA_VERSION, FONTS, SECTION_TYPES, TEMPLATES, switchTemplate } from "../../../../backend/src/lib/storeBuilder/catalog.js";
import { useNavigate } from "react-router-dom";
import DesignUpgradeModal from "./DesignUpgradeModal.jsx";
import { DESIGN_UPGRADE_URL } from "./designUpgradeView.js";
import { clearDesignDraft, differsFromSaved, isUsableDesignConfig, keepDesignDraft, readDesignDraft } from "./designDraftLocal.js";
import {
  previewConfig,
  SECTION_FIELDS,
  STORE_BUILDER_API,
  buildStorefront,
  moveSection,
  siteStatusLabel,
  updateBranding,
  updateSection,
  withNavigation,
  showsPlatformCredit,
} from "./storeBuilderLogic.js";
import Storefront from "./Storefront.jsx";
import MenuEditor from "./MenuEditor.jsx";
import CategoriesDialog from "./CategoriesDialog.jsx";
import useCategoryPreview from "./useCategoryPreview.js";
import styles from "./StoreBuilder.module.css";
import ProductSeoEditor from "./ProductSeoEditor.jsx";

const DISCARD_QUESTION = "Ai modificări nesalvate. Continui fără să le salvezi?";
const COLORS = [
  ["primaryColor", "Culoarea principală"],
  ["secondaryColor", "Culoarea secundară"],
];
const FONT_FIELDS = [
  ["headingFont", "Fontul titlurilor"],
  ["bodyFont", "Fontul textelor"],
];

function SectionRow({ section, index, count, onChange, onMove }) {
  const label = SECTION_TYPES[section.type]?.label || section.type;
  return (
    <li className={styles.sectionRow}>
      <div className={styles.sectionHead}>
        <label className={styles.check}>
          <input type="checkbox" checked={section.visible} onChange={(e) => onChange({ visible: e.target.checked })} />
          {label}
        </label>
        <button type="button" className={styles.icon} disabled={index === 0} onClick={() => onMove(-1)} aria-label={`Mută mai sus: ${label}`}>
          <ArrowUp size={16} aria-hidden="true" />
        </button>
        <button type="button" className={styles.icon} disabled={index === count - 1} onClick={() => onMove(1)} aria-label={`Mută mai jos: ${label}`}>
          <ArrowDown size={16} aria-hidden="true" />
        </button>
      </div>
      {section.visible ? (
        <details>
          <summary>Editează textele</summary>
          {(SECTION_FIELDS[section.type] || []).map((f) => {
            const props = {
              value: section.settings[f.key] || "",
              maxLength: f.max,
              onChange: (e) => onChange({ settings: { [f.key]: e.target.value } }),
            };
            return (
              <label key={f.key} className={styles.field}>
                {f.label}
                {f.multiline ? <textarea rows={4} {...props} /> : <input type="text" {...props} />}
              </label>
            );
          })}
        </details>
      ) : null}
    </li>
  );
}

const NO_CATEGORIES = [];

export default function StoreEditor({ serviceId, detail, products, preview = null, onBack, onReload, onCategoriesChanged }) {
  const storeCategories = preview?.storeCategories || NO_CATEGORIES;
  // previzualizarea unei categorii individuale (din meniu): produsele vin din ruta privată de previzualizare
  const { previewCategory, navigatePreview, clearPreviewCategory } = useCategoryPreview(serviceId, storeCategories);
  const [categoriesOpen, setCategoriesOpen] = useState(false);
  const [site, setSite] = useState(detail.site);
  const [config, setConfig] = useState(detail.site.config);
  const [saved, setSaved] = useState(detail.site.config);
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState(null); // { kind: "ok" | "error" | "conflict", text }
  const [device, setDevice] = useState("desktop");
  const [mobileTab, setMobileTab] = useState("edit");
  const busyRef = useRef(false);
  const navigate = useNavigate();
  // Basic: personalizează și previzualizează, dar designul se păstrează doar în acest browser (nu pe server)
  const canSaveDesign = detail.access?.canSaveDesign !== false;
  const [upgradeOpen, setUpgradeOpen] = useState(false);
  const [keptLocally, setKeptLocally] = useState(false);
  // designul păstrat local dintr-o sesiune anterioară (ex. înainte de activarea abonamentului)
  const [pendingRestore, setPendingRestore] = useState(() => {
    const local = readDesignDraft(serviceId);
    const usable = local && isUsableDesignConfig(local.config, { templates: TEMPLATES, schemaVersion: CONFIG_SCHEMA_VERSION });
    return usable && differsFromSaved(local, detail.site.config) ? local : null;
  });

  const dirty = config !== saved;

  // Basic: fiecare modificare se păstrează local (și în previzualizarea completă), fără nicio scriere pe server
  useEffect(() => {
    if (canSaveDesign || !dirty || pendingRestore) return;
    setKeptLocally(keepDesignDraft(serviceId, { config, baseRevision: site.draftRevision }));
  }, [canSaveDesign, dirty, pendingRestore, config, serviceId, site.draftRevision]);

  function restoreDesign() {
    // meniul rămâne cel salvat: meniul personalizat se schimbă doar din editorul de meniu, cu dreptul lui
    setConfig({ ...pendingRestore.config, navigation: saved.navigation });
    setPendingRestore(null);
    setMessage({ kind: "ok", text: canSaveDesign ? "Designul a fost încărcat în editor. Salvează ciorna ca să-l păstrezi." : "Ai revenit la designul păstrat în acest browser." });
  }

  function discardRestore() {
    clearDesignDraft(serviceId);
    setPendingRestore(null);
  }
  const change = (next) => {
    setConfig(next);
    setMessage(null);
  };

  useEffect(() => {
    if (!dirty) return undefined;
    const warn = (e) => e.preventDefault();
    // linkurile din aplicație (meniul Artfest) nu declanșează beforeunload
    const guardLinks = (e) => {
      const link = e.target.closest?.("a[href]");
      if (!link || link.target === "_blank" || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (window.confirm(DISCARD_QUESTION)) return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("beforeunload", warn);
    document.addEventListener("click", guardLinks, true);
    return () => {
      window.removeEventListener("beforeunload", warn);
      document.removeEventListener("click", guardLinks, true);
    };
  }, [dirty]);

  const shownProducts = previewCategory?.status === "ready" ? previewCategory.products : products;
  const model = useMemo(
    () =>
      buildStorefront({
        config: previewConfig(config, Boolean(detail.access?.canCustomizeMenu), preview ? storeCategories : null),
        store: detail.store,
        products: shownProducts,
        content: detail.content,
        // secțiunea „Categorii” = categoriile individuale, doar dacă apar public (Pro / Business), ca pe domeniu
        storeCategories: preview?.publicCustomization ? storeCategories : NO_CATEGORIES,
        platformCredit: showsPlatformCredit(detail.access?.canHidePlatformCredit, config),
      }),
    [config, detail, shownProducts, preview, storeCategories]
  );

  async function run(name, request, done) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(name);
    setMessage(null);
    try {
      const { site: next } = await request();
      setSite(next);
      done();
    } catch (error) {
      setMessage({
        kind: error?.code === "draft_conflict" ? "conflict" : "error",
        text: error?.data?.message || "Nu am putut finaliza. Modificările sunt încă aici; încearcă din nou.",
      });
    } finally {
      busyRef.current = false;
      setBusy("");
    }
  }

  const url = `${STORE_BUILDER_API}/${encodeURIComponent(serviceId)}`;

  function save() {
    if (!canSaveDesign) {
      // nimic nu pleacă spre server: modificările rămân în editor și în copia locală
      setKeptLocally(keepDesignDraft(serviceId, { config, baseRevision: site.draftRevision }));
      setUpgradeOpen(true);
      return undefined;
    }
    const sent = config;
    return run(
      "save",
      () => api(`${url}/draft`, { method: "PUT", body: { revision: site.draftRevision, config: sent } }),
      () => {
        // ce s-a scris în timpul salvării rămâne nesalvat, nu se pierde
        setSaved(sent);
        // salvat pe server: copia locală (designul experimental) nu mai e necesară
        clearDesignDraft(serviceId);
        setPendingRestore(null);
        setMessage({ kind: "ok", text: "Ciorna a fost salvată." });
      }
    );
  }

  const publish = () =>
    run(
      "publish",
      () => api(`${url}/publish`, { method: "POST", body: { revision: site.draftRevision } }),
      () => setMessage({ kind: "ok", text: "Magazinul a fost publicat." })
    );

  function confirmDiscard(next) {
    if (dirty && !window.confirm(DISCARD_QUESTION)) return;
    next();
  }

  return (
    <div>
      <div className={styles.toolbar}>
        <button type="button" className={styles.secondary} onClick={() => confirmDiscard(onBack)}>Înapoi la magazine</button>
        <span className={styles.toolbarTitle}>
          <strong>{detail.store.name}</strong>
          <span className={styles.muted}>{dirty ? "Modificări nesalvate" : siteStatusLabel(site)}</span>
        </span>
        <button type="button" className={styles.primary} disabled={!dirty || Boolean(busy)} onClick={save}>
          {busy === "save" ? "Se salvează…" : "Salvează ciorna"}
        </button>
        <button
          type="button"
          className={styles.secondary}
          disabled={!detail.access.canPublish || dirty || Boolean(busy)}
          onClick={publish}
        >
          {busy === "publish" ? "Se publică…" : "Publică"}
        </button>
        {/* site-ul pe tot ecranul (ciorna SALVATĂ), fără domeniu; tab nou ca editorul să rămână deschis */}
        <a
          className={styles.secondary}
          href={storeSitePreviewUrl(serviceId)}
          target="_blank"
          rel="noopener"
          title={dirty ? "Previzualizarea arată ciorna salvată. Salvează pentru a vedea ultimele modificări." : undefined}
          data-testid="site-preview-link"
        >
          <ExternalLink size={16} aria-hidden="true" /> Previzualizează site-ul propriu
          <span className={styles.srOnly}> (se deschide într-o filă nouă{dirty ? "; arată ciorna salvată" : ""})</span>
        </a>
        {/* domeniul: același flux ca în Setări -> Marketplace și magazine */}
        <a className={styles.secondary} href={storeDomainSettingsUrl(serviceId)} data-testid="connect-domain-link">
          Conectează domeniul
        </a>
      </div>
      {dirty ? (
        <p className={styles.muted}>
          {canSaveDesign
            ? "Previzualizarea site-ului arată ciorna salvată."
            : "Previzualizarea site-ului arată designul păstrat în acest browser. Salvarea lui necesită Pro sau Business."}
        </p>
      ) : null}

      {pendingRestore ? (
        <div className={`${styles.notice} ${styles.restore}`} data-testid="design-restore">
          <span>
            {canSaveDesign
              ? "Ai un design personalizat păstrat în acest browser, creat înainte de activarea abonamentului."
              : "Ai un design personalizat nesalvat, păstrat în acest browser."}
          </span>
          <button type="button" className={styles.primary} onClick={restoreDesign}>Continuă cu acest design</button>
          <button type="button" className={styles.secondary} onClick={discardRestore}>Renunță la el</button>
        </div>
      ) : null}

      {upgradeOpen ? (
        <DesignUpgradeModal
          publishLaunched={detail.access?.publishLaunched === true}
          keptLocally={keptLocally}
          onContinue={() => setUpgradeOpen(false)}
          onSeePlans={() => {
            keepDesignDraft(serviceId, { config, baseRevision: site.draftRevision });
            setUpgradeOpen(false);
            navigate(DESIGN_UPGRADE_URL);
          }}
        />
      ) : null}

      <div aria-live="polite">
        {message ? (
          <div className={message.kind === "ok" ? styles.ok : styles.error}>
            {message.text}
            {message.kind === "conflict" ? (
              <button type="button" className={styles.secondary} onClick={() => confirmDiscard(onReload)}>
                Încarcă ultima versiune
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className={styles.mobileTabs}>
        <button type="button" aria-pressed={mobileTab === "edit"} onClick={() => setMobileTab("edit")}>Editează</button>
        <button type="button" aria-pressed={mobileTab === "preview"} onClick={() => setMobileTab("preview")}>Previzualizează</button>
      </div>

      <div className={styles.editor} data-tab={mobileTab}>
        <div className={styles.controls}>
          <fieldset className={styles.group}>
            <legend>Șablon</legend>
            {Object.values(TEMPLATES).map((t) => (
              <label key={t.key} className={styles.option}>
                <input
                  type="radio"
                  name="template"
                  value={t.key}
                  checked={config.templateKey === t.key}
                  onChange={() => change(switchTemplate(config, t.key))}
                />
                <span>
                  <strong>{t.name}</strong>
                  <span className={styles.muted}>{t.description}</span>
                </span>
              </label>
            ))}
          </fieldset>

          <fieldset className={styles.group}>
            <legend>Identitate</legend>
            <label className={styles.field}>
              Numele afișat
              <input
                type="text"
                maxLength={80}
                placeholder={detail.store.name}
                value={config.branding.storeName}
                onChange={(e) => change(updateBranding(config, { storeName: e.target.value }))}
              />
            </label>
            {COLORS.map(([key, label]) => (
              <label key={key} className={styles.color}>
                <input
                  type="color"
                  value={config.branding[key]}
                  onChange={(e) => change(updateBranding(config, { [key]: e.target.value }))}
                />
                {label}
              </label>
            ))}
            {FONT_FIELDS.map(([key, label]) => (
              <label key={key} className={styles.field}>
                {label}
                <select
                  value={config.branding[key]}
                  onChange={(e) => change(updateBranding(config, { [key]: e.target.value }))}
                >
                  {Object.entries(FONTS).map(([value, font]) => (
                    <option key={value} value={value}>{font.label}</option>
                  ))}
                </select>
              </label>
            ))}
          </fieldset>

          <fieldset className={styles.group} data-testid="store-seo-section">
            <legend>Căutare și distribuire (SEO)</legend>
            <p className={styles.muted}>
              Cum apare pagina principală a magazinului în Google și când e distribuită pe rețele sociale. Gol = numele și
              descrierea magazinului. Produsele și categoriile își folosesc propriile titluri și descrieri.
            </p>
            <label className={styles.field}>
              Titlu (max. 70 de caractere)
              <input
                type="text"
                maxLength={70}
                placeholder={config.branding.storeName || detail.store.name}
                value={config.seo?.title || ""}
                onChange={(e) => change({ ...config, seo: { ...config.seo, title: e.target.value } })}
              />
            </label>
            <label className={styles.field}>
              Descriere (max. 170 de caractere)
              <textarea
                rows={3}
                maxLength={170}
                value={config.seo?.description || ""}
                onChange={(e) => change({ ...config, seo: { ...config.seo, description: e.target.value } })}
              />
            </label>
            <p className={styles.muted}>Se aplică pe domeniu la următoarea publicare. Previzualizarea nu este indexată.</p>
            <ProductSeoEditor config={config} products={products} onChange={change} />
          </fieldset>

          <fieldset className={styles.group}>
            <legend>Secțiuni</legend>
            <ol className={styles.sections}>
              {config.sections.map((s, i) => (
                <SectionRow
                  key={s.id}
                  section={s}
                  index={i}
                  count={config.sections.length}
                  onChange={(patch) => change(updateSection(config, s.id, patch))}
                  onMove={(direction) => change(moveSection(config, s.id, direction))}
                />
              ))}
            </ol>
          </fieldset>

          <fieldset className={styles.group} data-testid="store-categories-section">
            <legend>Categorii</legend>
            <p className={styles.muted}>
              Categoriile și subcategoriile aparțin magazinului, nu șablonului: rămân la schimbarea șablonului și sunt
              aceleași ca în „Categoriile magazinului”.
            </p>
            <button type="button" className={styles.secondary} onClick={() => setCategoriesOpen(true)}>
              <FolderTree size={16} aria-hidden="true" /> Gestionează categoriile
            </button>
          </fieldset>

          {/* mențiunea Artfest: decisă doar de plan (fără mențiune la Pro / Business), fără alegere aici */}

          <MenuEditor
            onManageCategories={() => setCategoriesOpen(true)}
            config={config}
            onChange={(navigation) => change(withNavigation(config, navigation))}
            canCustomize={Boolean(detail.access?.canCustomizeMenu)}
            storeCategories={storeCategories}
            categoriesKnown={Boolean(preview)}
            collections={detail.content?.collections || []}
          />
        </div>

        <section className={styles.preview} aria-label="Previzualizare">
          <div className={styles.devices}>
            <button type="button" aria-pressed={device === "desktop"} onClick={() => setDevice("desktop")}>
              <Monitor size={16} aria-hidden="true" /> Calculator
            </button>
            <button type="button" aria-pressed={device === "mobile"} onClick={() => setDevice("mobile")}>
              <Smartphone size={16} aria-hidden="true" /> Telefon
            </button>
          </div>
          {previewCategory ? (
            <div className={styles.previewBar} role="status">
              <span>
                Previzualizezi categoria <strong>{previewCategory.name}</strong>
                {previewCategory.status === "loading" ? " · se încarcă…" : null}
                {previewCategory.status === "error" ? " · nu am putut încărca produsele" : null}
              </span>
              <button type="button" className={styles.secondary} onClick={clearPreviewCategory}>
                Toate produsele
              </button>
            </div>
          ) : null}
          {preview && !preview.publicCustomization && storeCategories.length ? (
            <p className={styles.muted}>
              Pe Basic, categoriile proprii și meniul personalizat nu apar public; previzualizarea le arată doar ție.
            </p>
          ) : null}
          <div className={styles.canvas}>
            <div className={device === "mobile" ? styles.phone : undefined} data-testid="store-preview">
              <Storefront model={model} preview onNavigate={navigatePreview} />
            </div>
          </div>
        </section>
      </div>
      {categoriesOpen ? (
        <CategoriesDialog
          serviceId={serviceId}
          storeSlug={detail.store.slug || ""}
          onChanged={onCategoriesChanged}
          onClose={() => {
            setCategoriesOpen(false);
            onCategoriesChanged?.();
          }}
        />
      ) : null}
    </div>
  );
}
