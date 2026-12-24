// src/features/smartListing/SmartListingEditPage.jsx
//
// Editarea unui produs EXISTENT în interfața Smart Listing (doar `vite dev` + flag;
// deschisă din „Editează produsul”). Aceeași fereastră ca la creare (SmartListingModal),
// fără fereastră în fereastră. Regulile de siguranță a datelor stau în smartListingEdit.js:
//   - formularul pornește din produs cu maparea editorului actual (productFormFromApi);
//   - la salvare pleacă DOAR câmpurile modificate, prin PUT /api/vendors/products/:id;
//   - zona principală: fotografii, denumire, descriere, categorii (principală + suplimentare),
//     modalitatea de vânzare + preț + disponibilitate + variante + personalizare (ProductOrderModeSection,
//     aceeași ca în editorul avansat / Admin) și GPSR compact; restul în secțiuni închise implicit;
//   - livrarea se păstrează neatinsă (editorul avansat);
//   - AI-ul doar propune text; fiecare propunere se acceptă separat.
// Componente reutilizate: ProductGpsrSection (formularul GPSR simplificat), GpsrConfirmation,
// SmartListingCollections, regulile gpsrConfirmationRule, stilurile Smart Listing.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { CATEGORIES_DETAILED, CATEGORY_LABELS } from "../../../../backend/src/constants/categories.js";
import StoreCategoryPicker from "../storeCategories/StoreCategoryPicker.jsx";
import { useStoreCategorySelection } from "../storeCategories/useStoreCategorySelection.js";
import { isIndependentStore } from "../storeCategories/storeCategoriesLogic.js";
import GpsrConfirmation from "../../components/GpsrConfirmation.jsx";
import ProductPhotoUploader from "../../components/ProductPhotoUploader/ProductPhotoUploader.jsx";
import { prepareProductImage } from "../../lib/productImages/prepareProductImage.js";
import { useProductImageQueue } from "../../lib/productImages/useProductImageQueue.js";
import AdditionalCategoriesField from "../../pages/Vendor/ProfilMagazin/modals/ProductModal/components/AdditionalCategoriesField.jsx";
import ArtfestReviewRequest from "../../pages/Vendor/ProfilMagazin/modals/ProductModal/components/ArtfestReviewRequest.jsx";
import ProductClientPreviewModal from "../../pages/Vendor/ProfilMagazin/modals/ProductModal/components/ProductClientPreviewModal.jsx";
import ProductOrderModeSection from "../../pages/Vendor/ProfilMagazin/modals/ProductModal/components/ProductOrderModeSection.jsx";
import { useQuoteSchemaEditor } from "../../pages/Vendor/ProfilMagazin/modals/productEditorShared.js";
import { useAiPhotoEditor } from "../aiImageEditor/useAiPhotoEditor.jsx";
import SmartListingGpsrCompact from "./SmartListingGpsrCompact.jsx";
import { dispatchProductSaved } from "../../pages/Vendor/ProfilMagazin/utils/productEditing.js";
import { gpsrConfirmationRule } from "../../utils/gpsrConfirmationRule.js";
import { createDefaultServices, uploadWithServices } from "./smartListingServices.js";
import { analyzeProductPhotos } from "./smartListingAiClient.js";
import { ARTFEST_CATEGORY_FIELDS } from "./smartListingProposal.js";
import { describeSaveError } from "./smartListingSave.js";
import SmartListingCollections from "./SmartListingCollections.jsx";
import {
  SMART_LISTING_EDIT_SOURCE,
  acceptEditSuggestion,
  buildEditPayload,
  changedSinceLoaded,
  describeEditSaveError,
  editFormFromProduct,
  editSuggestionsFromProposal,
  hasEditChanges,
} from "./smartListingEdit.js";
import { applyProductCollectionChanges, loadProductCollectionMembership } from "./smartListingProductCollections.js";
import { checkProductForPublish } from "../../utils/productPublishCheck.js";
import AiCreditCostNote from "../aiCredits/AiCreditCostNote.jsx";
import {
  EditorActionBar,
  EditorCard,
  EditorFold,
  EditorLayout,
  ProductPreviewCard,
  ProductReadinessCard,
  SaveStatus,
} from "../productEditor/ProductEditorLayout.jsx";
import ed from "../productEditor/ProductEditorLayout.module.css";
import { anchorsForTarget, isSellTarget, readinessGroups, revealElement } from "../productEditor/productEditorNav.js";
import { useBeforeUnloadGuard, useKeyboardOpen } from "../productEditor/useEditorGuards.js";
import styles from "./SmartListing.module.css";
import edit from "./SmartListingEdit.module.css";

const CATEGORY_GROUPS = CATEGORIES_DETAILED.reduce((groups, item) => {
  (groups[item.groupLabel] ||= []).push(item);
  return groups;
}, {});

const ADDITIONAL_CATEGORY_OPTIONS = CATEGORIES_DETAILED.map((item) => ({ key: item.key, label: item.label, group: item.group, groupLabel: item.groupLabel }));
// ferestrele deschise din editor stau peste fereastra Smart Listing (z-index 1000000)
const ABOVE_SMART_LISTING = 1000100;
const EXTRA_FIELDS = [
  ["color", "Culoare"],
  ["materialMain", "Material principal"],
  ["technique", "Tehnică"],
  ["dimensions", "Dimensiuni"],
  ["styleTags", "Stil (separate prin virgulă)"],
  ["occasionTags", "Ocazii (separate prin virgulă)"],
];

const AI_FIELD_LABELS = {
  title: "Titlu",
  description: "Descriere",
  category: "Categorie",
  styleTags: "Stil",
  occasionTags: "Ocazii",
  careInstructions: "Instrucțiuni de îngrijire",
};

const productUrl = (id) => `/api/vendors/products/${encodeURIComponent(id)}`;

const KNOWN_CATEGORIES = CATEGORIES_DETAILED.map((item) => item.key);

// ancorele verificării comune (editorul vechi) -> câmpurile acestui formular
const ANCHOR_ALIASES = {
  "product-step-images": "sle-photos",
  "product-title": "sle-title",
  "product-description": "sle-description",
  "category-combobox-input": "sle-category",
  "product-material": "sle-materialMain",
  "product-dimensions": "sle-dimensions",
  "product-gpsr": "sle-safety",
};
const STEP_FALLBACKS = { images: "sle-photos", details: "sle-general", customization: "sle-sell" };
// sugestiile AI apar lângă câmpul lor (nu într-o listă separată)
const AI_TAG_FIELDS = ["styleTags", "occasionTags", "careInstructions"];

function statusChips(product) {
  const chips = [];
  const visible = product?.isActive !== false && !product?.isHidden;
  chips.push(visible ? { tone: "ok", text: "Vizibil în magazin" } : { tone: "warn", text: "Privat" });
  const moderation = String(product?.moderationStatus || "").toUpperCase();
  if (moderation === "PENDING") chips.push({ tone: "warn", text: "În verificare" });
  else if (moderation === "CHANGES_REQUESTED") chips.push({ tone: "warn", text: "Modificări cerute" });
  else if (moderation === "REJECTED") chips.push({ tone: "warn", text: "Respins" });
  else if (moderation === "APPROVED") chips.push({ tone: "ok", text: "Aprobat" });
  return chips;
}

export default function SmartListingEditPage({
  productId,
  storeSlug = "",
  services: injected,
  embedded = false,
  closeApiRef = null,
  onClose,
  onOpenAdvanced,
}) {
  const services = useMemo(() => ({ ...createDefaultServices(), ...(injected || {}) }), [injected]);
  const { api } = services;
  const resolveUrl = services.resolveUrl || ((url) => url);

  const [load, setLoad] = useState({ status: "loading", product: null, original: null, error: "" });
  const [form, setForm] = useState(null);
  const [collections, setCollections] = useState({ status: "loading", initial: [], known: [], unknown: [], selected: [], error: "" });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(null);
  const [saveOk, setSaveOk] = useState(null);
  const [conflict, setConflict] = useState(false);
  const [ai, setAi] = useState({ status: "idle", suggestions: [], error: "" });
  // categoriile individuale ale magazinului (Pro / Business) + „Categorii Artfest” ascunse la INDEPENDENT_ONLY
  const storeCategories = useStoreCategorySelection({ productId, enabled: Boolean(productId) });
  const hideArtfestCategory = isIndependentStore(storeCategories.marketplaceStatus);
  const [confirmLeave, setConfirmLeave] = useState(null); // "close" | "advanced" | null
  const [previewOpen, setPreviewOpen] = useState(false);
  const quoteEditor = useQuoteSchemaEditor(setForm);
  const saveLockRef = useRef(false);

  /*
   * Fotografiile: coada COMUNĂ (lib/productImages). Pornește cu imaginile
   * produsului (păstrate exact, chiar dacă vânzătorul nu le atinge); doar
   * URL-urile definitive ajung în form.images, în ordinea afișată.
   */
  const servicesRef = useRef(services);
  servicesRef.current = services;
  const { queue: photoQueue, state: photoState } = useProductImageQueue({
    upload: (file, ctx) => uploadWithServices(servicesRef.current, file, ctx),
    prepare: (file, info) => (servicesRef.current.prepareImage || prepareProductImage)(file, info),
  });
  const uploading = photoState.pendingCount;
  // „Editează cu AI” pe fiecare fotografie încărcată (rezultatul acceptat intră în coadă, lângă original)
  const photoAi = useAiPhotoEditor({ queue: photoQueue, state: photoState, resolveUrl });
  const photosReadyRef = useRef(false); // coada a primit imaginile produsului

  const vendorGpsrState = services.gpsr.useState({ enabled: true });

  /* ---------------- încărcare ---------------- */

  const loadProduct = useCallback(async () => {
    setLoad({ status: "loading", product: null, original: null, error: "" });
    try {
      const product = await api(productUrl(productId));
      const original = editFormFromProduct(product);
      setLoad({ status: "ready", product, original, error: "" });
      setForm({ ...original, gpsrConfirmed: false });
      photoQueue.reset(original.images || []);
      photosReadyRef.current = true;
      setConflict(false);
      setSaveError(null);
      const membership = await loadProductCollectionMembership({ api, productId: product.id || productId });
      setCollections({
        status: "ready",
        initial: membership.memberIds,
        known: membership.knownIds,
        unknown: membership.unknownIds,
        selected: membership.memberIds,
        error: membership.error,
      });
    } catch (error) {
      setLoad({ status: "error", product: null, original: null, error: error?.status === 404 || error?.status === 403 ? "Produsul nu există sau nu îți aparține." : "Nu am putut încărca produsul." });
    }
  }, [api, productId, photoQueue]);

  useEffect(() => {
    loadProduct();
  }, [loadProduct]);

  // coada -> form.images (doar URL-uri definitive, în ordinea afișată)
  const photoUrlsKey = photoState.urls.join("\n");
  useEffect(() => {
    if (!photosReadyRef.current) return;
    const urls = photoUrlsKey ? photoUrlsKey.split("\n") : [];
    setForm((current) => {
      if (!current) return current;
      if ((current.images || []).join("\n") === photoUrlsKey) return current;
      return { ...current, images: urls };
    });
  }, [photoUrlsKey]);

  /* ---------------- stare derivată ---------------- */

  const original = load.original;
  const collectionChanges = useMemo(() => {
    const a = [...collections.initial].sort().join("|");
    const b = [...collections.selected].sort().join("|");
    return a !== b;
  }, [collections.initial, collections.selected]);
  const productDirty = Boolean(form && original && hasEditChanges(original, form));
  // fotografiile încă în lucru / cu eroare contează ca modificări nesalvate (confirmare la închidere)
  const dirty = productDirty || collectionChanges || photoState.pendingCount > 0 || photoState.failedCount > 0;

  // aceeași regulă ca ProductModal: produsul inițial + starea declarației de pe server (GET /:id)
  const gpsrRule =
    form && original
      ? gpsrConfirmationRule({
          form,
          editingProduct: { ...original, gpsrDeclaration: load.product?.gpsrDeclaration ?? null },
          vendorGpsrState,
        })
      : { required: false, reason: "" };
  const extraFilled = form ? [...EXTRA_FIELDS.map(([field]) => field), "careInstructions", "specialNotes"].filter((field) => String(form[field] || "").trim()).length : 0;

  /* verificarea comună (aceeași ca la publicare): doar afișare, nu schimbă regulile salvării */
  const existingPublished = String(load.product?.moderationStatus || "").toUpperCase() === "APPROVED";
  const vendorGpsrForCheck = form?.isOwnManufacturer === true ? services.gpsr.forCheck?.(vendorGpsrState) ?? null : null;
  const check = useMemo(
    () =>
      form
        ? checkProductForPublish(form, {
            knownCategories: KNOWN_CATEGORIES,
            existingPublished,
            vendorGpsr: vendorGpsrForCheck,
            isNewProduct: false,
            samedayShipping: false,
            artfestCategoryOptional: hideArtfestCategory,
          })
        : null,
    [form, existingPublished, vendorGpsrForCheck, hideArtfestCategory]
  );
  const saveBlockers = [];
  if (form && !form.images?.length) saveBlockers.push({ code: "SAVE_NO_PHOTO", message: "Produsul trebuie să aibă cel puțin o fotografie.", target: { step: "images", anchors: ["sle-photos"] } });
  if (photoState.failedCount) saveBlockers.push({ code: "SAVE_PHOTO_FAILED", message: "O fotografie nu s-a încărcat: reîncearc-o sau elimin-o.", target: { step: "images", anchors: ["sle-photos"] } });
  if (gpsrRule.required && form?.gpsrConfirmed !== true) saveBlockers.push({ code: "SAVE_GPSR_CONFIRM", message: "Bifează confirmarea GPSR înainte de salvare.", target: { step: "details", anchors: ["sle-gpsr-confirm"] } });
  const readiness = readinessGroups(check, saveBlockers);

  /* „Corectează”: secțiunile vânzării se deschid prin ProductOrderModeSection, restul prin derulare */
  const [sellFocus, setSellFocus] = useState(null);
  const goToTarget = useCallback((target, item) => {
    if (!target) return;
    // precomandă fără dată: câmpul propriu (nu timpul de realizare)
    if (item?.code === "NEXT_SHIP_DATE_MISSING" && revealElement(["sle-next-ship"])) return;
    if (isSellTarget(target)) setSellFocus({ ...target, nonce: Date.now() });
    const ids = anchorsForTarget(target, { aliases: ANCHOR_ALIASES, stepFallbacks: STEP_FALLBACKS });
    // după deschiderea secțiunii (un cadru), elementul există în pagină
    setTimeout(() => revealElement(ids), isSellTarget(target) ? 80 : 0);
  }, []);

  const keyboardOpen = useKeyboardOpen();
  useBeforeUnloadGuard(dirty);
  const aiFor = (field) => ai.suggestions.find((item) => item.field === field) || null;

  const set = (field) => (value) => {
    setSaveOk(null);
    setForm((current) => ({ ...current, [field]: value }));
  };

  /* ---------------- închidere cu modificări nesalvate ---------------- */

  const requestClose = useCallback(() => {
    if (saving) return;
    if (dirty) {
      setConfirmLeave("close");
      return;
    }
    onClose?.();
  }, [dirty, onClose, saving]);

  if (closeApiRef) closeApiRef.current = { requestClose };

  const openAdvanced = () => {
    if (dirty) {
      setConfirmLeave("advanced");
      return;
    }
    onOpenAdvanced?.(productId);
  };

  /* fotografii: adăugare / ordine / principală / eliminare / retry -> photoQueue (ProductPhotoUploader) */

  /* ---------------- AI: doar propuneri ---------------- */

  const askAi = async () => {
    if (ai.status === "loading") return;
    setAi({ status: "loading", suggestions: [], error: "" });
    try {
      const { proposal } = await analyzeProductPhotos({ imageUrls: form.images, api, resolveUrl, productId });
      // magazin INDEPENDENT_ONLY: fără propuneri pentru categoria Artfest (câmpul e ascuns; valoarea rămâne)
      const suggestions = editSuggestionsFromProposal(form, proposal).filter(
        (item) => !(hideArtfestCategory && ARTFEST_CATEGORY_FIELDS.includes(item.field))
      );
      setAi({ status: "ready", suggestions, error: suggestions.length ? "" : "AI-ul nu are propuneri diferite de ce ai deja." });
    } catch (error) {
      setAi({ status: "error", suggestions: [], error: error?.message || "Sugestiile AI nu sunt disponibile acum." });
    }
  };

  const resolveAi = (suggestion, accept) => {
    if (accept) {
      setSaveOk(null);
      setForm((current) => acceptEditSuggestion(current, suggestion));
    }
    setAi((current) => ({ ...current, suggestions: current.suggestions.filter((item) => item !== suggestion) }));
  };

  /* ---------------- salvare ---------------- */

  const save = async () => {
    if (saveLockRef.current || saving || !form || !original) return;
    if (uploading) {
      setSaveError({ message: "Așteaptă să se încarce fotografiile." });
      return;
    }
    if (photoState.failedCount) {
      setSaveError({
        message: `${photoState.failedCount === 1 ? "O fotografie nu s-a încărcat" : `${photoState.failedCount} fotografii nu s-au încărcat`}. Apasă „Reîncearcă” sau elimin-o; celelalte fotografii sunt păstrate.`,
      });
      return;
    }
    if (!form.images?.length) {
      setSaveError({ message: "Produsul trebuie să aibă cel puțin o fotografie." });
      return;
    }
    if (gpsrRule.required && form.gpsrConfirmed !== true) {
      setSaveError({ message: "Bifează confirmarea GPSR înainte de salvare." });
      return;
    }

    let built;
    try {
      built = buildEditPayload(original, { ...form, gpsrConfirmationSource: SMART_LISTING_EDIT_SOURCE });
    } catch (error) {
      setSaveError({ message: error?.message || "Verifică datele produsului." });
      return;
    }
    if (!built.changed.length && !collectionChanges && !storeCategories.dirty) {
      setSaveError({ message: "Nu ai modificat nimic." });
      return;
    }

    saveLockRef.current = true;
    setSaving(true);
    setSaveError(null);
    setSaveOk(null);
    try {
      const id = load.product.id || productId;
      let saved = null;
      if (built.changed.length) {
        // produsul s-a schimbat între timp (altă fereastră / alt dispozitiv): nu suprascriem
        const current = await api(productUrl(id));
        if (changedSinceLoaded(load.product, current)) {
          setConflict(true);
          setSaveError({ message: "Produsul a fost modificat între timp, în altă fereastră. Modificările tale au rămas aici; reîncarcă produsul înainte să salvezi." });
          return;
        }
        // producătorul propriu: datele centrale se salvează înaintea produsului (ca editorul actual)
        if (form.isOwnManufacturer === true) await services.gpsr.saveIfNeeded();
        saved = await api(productUrl(id), { method: "PUT", body: built.payload });
      }

      const lines = [];
      if (collectionChanges) {
        const result = await applyProductCollectionChanges({
          api,
          productId: id,
          initialIds: collections.initial,
          selectedIds: collections.selected,
          knownIds: collections.known,
        });
        if (result.failed.length) lines.push("Unele colecții nu s-au putut actualiza. Produsul a fost salvat.");
      }

      // categoriile individuale ale magazinului: separat (o eroare nu anulează restul salvării)
      try {
        await storeCategories.save(id);
      } catch {
        lines.push("Categoriile magazinului nu s-au putut salva. Produsul a fost salvat.");
      }

      // starea nouă vine de la server (fără presupuneri locale)
      const fresh = await api(productUrl(id)).catch(() => null);
      if (saved || fresh) dispatchProductSaved(fresh || saved, { isEdit: true });
      if (fresh) {
        const nextOriginal = editFormFromProduct(fresh);
        setLoad((current) => ({ ...current, product: fresh, original: nextOriginal }));
        setForm({ ...nextOriginal, gpsrConfirmed: false });
      }
      if (collectionChanges) {
        const membership = await loadProductCollectionMembership({ api, productId: id });
        setCollections({ status: "ready", initial: membership.memberIds, known: membership.knownIds, unknown: membership.unknownIds, selected: membership.memberIds, error: membership.error });
      }
      const moderation = String((fresh || saved)?.moderationStatus || "").toUpperCase();
      if (moderation === "PENDING") lines.unshift("Produsul trece prin verificarea automată Artfest.");
      setSaveOk({ title: "Modificările au fost salvate.", lines });
    } catch (error) {
      // formularul rămâne exact cum l-a lăsat vânzătorul
      setSaveError(describeEditSaveError(describeSaveError(error)));
    } finally {
      saveLockRef.current = false;
      setSaving(false);
    }
  };

  /* ---------------- randare ---------------- */

  const Body = embedded ? "div" : "main";
  const header = (
    <header className={styles.modalHeader}>
      <div className={styles.modalHeading}>
        <h1 id="sl-modal-title" className={styles.modalTitle}>
          Editează produsul
        </h1>
        <span className={styles.modalTagline}>{form?.title || "Se încarcă produsul…"}</span>
      </div>
      <button type="button" className={styles.modalClose} onClick={requestClose} aria-label="Închide editorul">
        ×
      </button>
    </header>
  );

  if (load.status !== "ready" || !form) {
    return (
      <div className={`${styles.page} ${embedded ? styles.pageEmbedded : ""}`} data-testid="sl-edit">
        {embedded && header}
        <Body className={embedded ? styles.modalBody : styles.main}>
          {load.status === "error" ? (
            <section className={styles.card} role="alert">
              <p>{load.error}</p>
              <div className={styles.rowActions}>
                <button type="button" className={styles.secondaryBtn} onClick={loadProduct}>
                  Reîncearcă
                </button>
                <button type="button" className={styles.ghostBtn} onClick={() => onClose?.()}>
                  Închide
                </button>
              </div>
            </section>
          ) : (
            <p className={styles.hint} role="status">
              Se încarcă produsul…
            </p>
          )}
        </Body>
      </div>
    );
  }

  const setFormTracked = (updater) => {
    setSaveOk(null);
    setForm(updater);
  };

  // propunerea AI pentru un câmp, chiar lângă el; nimic nu se schimbă până la „Acceptă”
  const renderSuggestion = (field) => {
    const suggestion = aiFor(field);
    if (!suggestion) return null;
    const show = (value) => (field === "category" ? CATEGORY_LABELS[value] || value : value);
    return (
      <div className={ed.aiSuggestion} data-ai-field={field}>
        <span>
          <strong>✨ Propunere AI · {AI_FIELD_LABELS[field] || field}:</strong> {show(suggestion.proposed)}
        </span>
        {suggestion.current ? <span className={ed.muted}>Acum: {show(suggestion.current)}</span> : null}
        <div className={ed.aiSuggestionActions}>
          <button type="button" className={styles.secondaryBtn} onClick={() => resolveAi(suggestion, true)}>
            Acceptă
          </button>
          <button type="button" className={styles.ghostBtn} onClick={() => resolveAi(suggestion, false)}>
            Ignoră
          </button>
        </div>
      </div>
    );
  };

  const aiButton = (label) => (
    <button
      type="button"
      className={ed.aiBtn}
      onClick={askAi}
      disabled={ai.status === "loading" || !form.images.length}
      title="O singură analiză a fotografiilor propune denumire, descriere și categorie. Nimic nu se schimbă fără acordul tău."
    >
      {ai.status === "loading" ? "AI analizează…" : label}
    </button>
  );

  /* ---------- coloana principală ---------- */
  const main = (
    <>
      <EditorCard
        id="sle-general"
        icon="✏️"
        title="Informații generale"
        actions={aiButton("✨ Sugestii AI")}
      >
        {/* costul analizei AI, înaintea operațiunii (tariful vine de pe server) */}
        <AiCreditCostNote feature="product_analyze" style={{ textAlign: "left" }} tail="Se consumă doar dacă pornești analiza; completarea manuală e gratuită." />
        {ai.error ? (
          <p className={ai.status === "error" ? styles.inlineError : styles.hint} role={ai.status === "error" ? "alert" : "status"}>
            {ai.error}
          </p>
        ) : null}
        {ai.status === "ready" && ai.suggestions.length > 0 ? (
          <p className={styles.hint} data-testid="sle-ai-suggestions" role="status">
            Propunerile AI apar lângă câmpurile lor. Nimic nu se schimbă până nu accepți.
          </p>
        ) : null}

        <div className={styles.field}>
          <label className={styles.label} htmlFor="sle-title">
            Denumire
          </label>
          <input id="sle-title" className={styles.input} value={form.title} maxLength={200} onChange={(event) => set("title")(event.target.value)} />
          {renderSuggestion("title")}
        </div>

        <div className={styles.field}>
          <label className={styles.label} htmlFor="sle-description">
            Descriere
          </label>
          <textarea id="sle-description" className={styles.textarea} rows={6} value={form.description} onChange={(event) => set("description")(event.target.value)} />
          {renderSuggestion("description")}
        </div>
      </EditorCard>

      {/* galeria: comună cu adăugarea (ordine prin tragere, principală, eliminare, previzualizare mare, AI pe fiecare fotografie) */}
      <EditorCard id="sle-photos" icon="🖼️" title="Fotografii">
        <ProductPhotoUploader
          queue={photoQueue}
          state={photoState}
          resolveUrl={resolveUrl}
          minPhotos={1}
          idPrefix="sle-photos"
          renderItemExtra={photoAi.renderItemExtra}
        />
      </EditorCard>

      {/* preț, disponibilitate, variante, personalizare: aceeași secțiune ca editorul avansat / Admin */}
      <section id="sle-sell" className={`${styles.card} ${edit.sellCard}`} aria-label="Preț, disponibilitate, variante și personalizare">
        <ProductOrderModeSection
          form={form}
          setForm={setFormTracked}
          quoteSchema={form.quoteSchema}
          {...quoteEditor}
          nestedModalZIndex={ABOVE_SMART_LISTING}
          focusRequest={sellFocus}
          compact
        />
        {/* precomandă (status setat de Admin / editorul avansat): data de livrare rămâne editabilă */}
        {String(form.availability || "").toUpperCase() === "PREORDER" ? (
          <div className={styles.field}>
            <label className={styles.label} htmlFor="sle-next-ship">
              Data estimată de livrare (precomandă)
            </label>
            <input id="sle-next-ship" type="date" className={styles.input} value={form.nextShipDate || ""} onChange={(event) => set("nextShipDate")(event.target.value)} />
          </div>
        ) : null}
        <p className={ed.muted}>
          Configurare complexă?{" "}
          <button type="button" className={styles.linkBtn} onClick={openAdvanced}>
            Deschide editorul avansat
          </button>{" "}
          sau cere ajutorul echipei Artfest mai jos.
        </p>
      </section>

      <EditorFold id="sle-help" icon="🤝" title="Cere ajutorul Adminului" meta="echipa Artfest verifică variantele și personalizarea">
        <ArtfestReviewRequest productId={load.product.id} form={form} />
      </EditorFold>

      <EditorFold id="sle-extra" icon="📋" title="Informații suplimentare" meta={extraFilled ? `${extraFilled} completate` : "material, dimensiuni, îngrijire…"} defaultOpen={extraFilled > 0}>
        <div className={styles.grid2}>
          {EXTRA_FIELDS.map(([field, label]) => (
            <div key={field} className={styles.field}>
              <label className={styles.label} htmlFor={`sle-${field}`}>
                {label}
              </label>
              <input id={`sle-${field}`} className={styles.input} value={form[field] || ""} onChange={(event) => set(field)(event.target.value)} />
              {AI_TAG_FIELDS.includes(field) ? renderSuggestion(field) : null}
            </div>
          ))}
        </div>
        {[
          ["careInstructions", "Instrucțiuni de îngrijire"],
          ["specialNotes", "Mențiuni speciale"],
        ].map(([field, label]) => (
          <div key={field} className={styles.field}>
            <label className={styles.label} htmlFor={`sle-${field}`}>
              {label}
            </label>
            <textarea id={`sle-${field}`} className={styles.textarea} rows={2} value={form[field] || ""} onChange={(event) => set(field)(event.target.value)} />
            {AI_TAG_FIELDS.includes(field) ? renderSuggestion(field) : null}
          </div>
        ))}
      </EditorFold>

      <EditorFold id="sle-collections" icon="🗂️" title="Colecții" meta={collections.selected.length ? `${collections.selected.length} alese` : "opțional"}>
        <SmartListingCollections
          api={api}
          enabled={collections.status === "ready"}
          selectedIds={collections.selected}
          lockedIds={collections.unknown}
          intro="Bifează colecțiile în care apare produsul."
          onChange={(ids) => {
            setSaveOk(null);
            // o colecție necunoscută nu se poate schimba; iar o colecție ștearsă între timp nu se poate „scoate”
            setCollections((current) => ({ ...current, selected: ids }));
          }}
        />
        {collections.error ? <p className={styles.hint}>{collections.error}</p> : null}
      </EditorFold>
    </>
  );

  /* ---------- coloana secundară ---------- */
  const aside = (
    <>
      <ProductPreviewCard
        form={form}
        resolveUrl={resolveUrl}
        chips={statusChips(load.product)}
        onOpenPreview={() => setPreviewOpen(true)}
        previewLabel="Vezi cum vede clientul · simulează comanda"
        buttonClassName={styles.secondaryBtn}
      />

      <EditorCard id="sle-categories" icon="🏷️" title="Categorii">
        {hideArtfestCategory ? null : (
          <>
            <div className={styles.field}>
              <label className={styles.label} htmlFor="sle-category">
                Categorie principală
              </label>
              <select id="sle-category" className={styles.input} value={form.category} onChange={(event) => set("category")(event.target.value)}>
                <option value="">Alege categoria</option>
                {form.category && !CATEGORY_LABELS[form.category] ? <option value={form.category}>{form.category}</option> : null}
                {Object.entries(CATEGORY_GROUPS).map(([group, items]) => (
                  <optgroup key={group} label={group}>
                    {items.map((item) => (
                      <option key={item.key} value={item.key}>
                        {item.label}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
              {renderSuggestion("category")}
              {!aiFor("category") && ai.status !== "loading" ? (
                <div className={ed.labelRow}>
                  {aiButton("✨ Sugerează categoria")}
                  <AiCreditCostNote feature="product_analyze" style={{ textAlign: "left", fontSize: "0.78rem" }} tail="Aceeași analiză propune și denumirea și descrierea." />
                </div>
              ) : null}
            </div>
            <div className={styles.field}>
              <AdditionalCategoriesField
                inputId="sle-additional-categories"
                value={form.additionalCategories}
                onChange={(next) => set("additionalCategories")(next)}
                options={ADDITIONAL_CATEGORY_OPTIONS}
                primaryCategory={form.category || ""}
              />
            </div>
          </>
        )}
        <StoreCategoryPicker selection={storeCategories} />
      </EditorCard>

      <ProductReadinessCard errors={readiness.errors} recommendations={readiness.recommendations} onGo={goToTarget} />

      <section id="sle-safety" className={styles.card} aria-label="Siguranța produsului (GPSR)">
        <SmartListingGpsrCompact
          form={form}
          setForm={setFormTracked}
          productId={load.product.id}
          vendorGpsrState={vendorGpsrState}
          forceOpen={Boolean(saveError) && gpsrRule.required && !form.gpsrConfirmed}
        />
        {gpsrRule.required && (
          <div id="sle-gpsr-confirm" tabIndex={-1}>
            <GpsrConfirmation checked={form.gpsrConfirmed === true} onChange={set("gpsrConfirmed")} reason={gpsrRule.reason} showError={Boolean(saveError) && !form.gpsrConfirmed} />
          </div>
        )}
      </section>
    </>
  );

  return (
    <div className={`${styles.page} ${styles.pageWide} ${embedded ? styles.pageEmbedded : ""}`} data-testid="sl-edit" data-product-id={load.product.id}>
      {embedded && header}
      <Body className={embedded ? styles.modalBody : styles.main}>
        <div className={styles.compactForm}>
          <EditorLayout main={main} aside={aside} testId="sle-layout" />
        </div>
      </Body>

      {/* bara de jos: mereu vizibilă (ascunsă pe telefon cât e deschisă tastatura) */}
      <div className={edit.barWrap}>
        {saveError && (
          <div className={styles.alert} role="alert">
            <strong>{saveError.message}</strong>
            {conflict && (
              <button type="button" className={styles.linkBtn} onClick={loadProduct}>
                Reîncarcă produsul (modificările nesalvate se pierd)
              </button>
            )}
          </div>
        )}

        {saveOk && saveOk.lines.length > 0 && (
          <div className={edit.success} role="status">
            {saveOk.lines.map((line) => (
              <p key={line} className={styles.hint}>
                {line}
              </p>
            ))}
          </div>
        )}

        {confirmLeave && (
          <div className={edit.confirmBar} role="alertdialog" aria-label="Modificări nesalvate">
            <strong>Ai modificări nesalvate.</strong>
            <span className={styles.hint}>{confirmLeave === "advanced" ? "Editorul avansat se deschide cu produsul salvat, fără modificările de aici." : "Dacă închizi acum, modificările se pierd."}</span>
            <div className={styles.rowActions}>
              <button type="button" className={styles.secondaryBtn} onClick={() => setConfirmLeave(null)}>
                Rămân în editor
              </button>
              <button
                type="button"
                className={styles.ghostBtn}
                onClick={() => {
                  const target = confirmLeave;
                  setConfirmLeave(null);
                  if (target === "advanced") onOpenAdvanced?.(productId);
                  else onClose?.();
                }}
              >
                {confirmLeave === "advanced" ? "Deschide fără să salvez" : "Închide fără să salvez"}
              </button>
            </div>
          </div>
        )}

        <EditorActionBar
          hidden={keyboardOpen && !confirmLeave}
          status={<SaveStatus saving={saving} dirty={dirty} savedText={saveOk ? saveOk.title : ""} />}
        >
          <button type="button" className={`${styles.secondaryBtn} ${ed.barSecondaryOnDesktop}`} onClick={() => setPreviewOpen(true)}>
            Vezi cum vede clientul
          </button>
          <button type="button" className={styles.primaryBtn} onClick={save} disabled={saving || uploading > 0} data-testid="sle-save">
            {saving ? "Se salvează…" : uploading > 0 ? "Se încarcă fotografiile…" : "Salvează modificările"}
          </button>
        </EditorActionBar>
      </div>

      {/* previzualizarea pentru client + simularea comenzii (variante / personalizare), configurația nesalvată */}
      <ProductClientPreviewModal
        open={previewOpen}
        onClose={() => setPreviewOpen(false)}
        form={form}
        resolveProductImageUrl={resolveUrl}
        productId={load.product.id}
        zIndex={ABOVE_SMART_LISTING}
        onResolve={(target) => {
          setPreviewOpen(false);
          goToTarget(target);
        }}
      />
      {photoAi.modal}
    </div>
  );
}
