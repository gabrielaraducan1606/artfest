import {
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import { api } from "../../../../lib/api";
import { CATEGORIES_DETAILED } from "../../../../constants/productscategories.js";
import AdditionalCategoriesField from "../../../Vendor/ProfilMagazin/modals/ProductModal/components/AdditionalCategoriesField.jsx";
import ProductOrderModeSection from "../../../Vendor/ProfilMagazin/modals/ProductModal/components/ProductOrderModeSection.jsx";
import ProductClientPreviewModal from "../../../Vendor/ProfilMagazin/modals/ProductModal/components/ProductClientPreviewModal.jsx";
import SmartListingGpsrCompact from "../../../../features/smartListing/SmartListingGpsrCompact.jsx";
import sl from "../../../../features/smartListing/SmartListing.module.css";
import AdminProductRequestSummary from "./AdminProductRequestSummary.jsx";
import ProductPhotoUploader from "../../../../components/ProductPhotoUploader/ProductPhotoUploader.jsx";
import { checkProductForPublish } from "../../../../utils/productPublishCheck.js";
import { EditorActionBar, EditorCard, EditorFold, EditorLayout, ProductPreviewCard, ProductReadinessCard, SaveStatus } from "../../../../features/productEditor/ProductEditorLayout.jsx";
import ed from "../../../../features/productEditor/ProductEditorLayout.module.css";
import { anchorsForTarget, isSellTarget, readinessGroups, revealElement } from "../../../../features/productEditor/productEditorNav.js";
import { useKeyboardOpen } from "../../../../features/productEditor/useEditorGuards.js";
import StoreCategoryPicker from "../../../../features/storeCategories/StoreCategoryPicker.jsx";
import { useStoreCategorySelection } from "../../../../features/storeCategories/useStoreCategorySelection.js";
import { storeCategoryErrorMessage } from "../../../../features/storeCategories/storeCategoriesLogic.js";
import {
  useProductFieldOptions,
  useQuoteSchemaEditor,
} from "../../../Vendor/ProfilMagazin/modals/productEditorShared.js";
import {
  ADMIN_EXTRA_FIELDS,
  ADMIN_EXTRA_TEXT_FIELDS,
  adminPhotoGallery,
  buildAdminProductPatch,
  countFilledExtraFields,
  getAdminPublicProductLink,
  productToAdminForm,
  validateAdminProductForm,
} from "./adminProductEditForm.js";

const CATEGORY_OPTIONS = CATEGORIES_DETAILED.map((item) => ({ key: item.key, label: item.label, group: item.group, groupLabel: item.groupLabel }));
const CATEGORY_LABELS = Object.fromEntries(CATEGORIES_DETAILED.map((item) => [item.key, item.label]));
const CATEGORY_GROUPS = CATEGORIES_DETAILED.reduce((groups, item) => {
  const group = item.groupLabel || item.group || "Altele";
  (groups[group] ||= []).push(item);
  return groups;
}, {});
// peste .modalBackdrop din AdminProductsTab (z-index 9999)
const ABOVE_ADMIN_MODAL = 10000;
const KNOWN_CATEGORIES = CATEGORIES_DETAILED.map((item) => item.key);
// ancorele verificării comune -> câmpurile acestui formular
const ADMIN_ANCHOR_ALIASES = {
  "product-step-images": "ape-photos",
  "product-title": "ape-title",
  "product-description": "ape-description",
  "category-combobox-input": "ape-category",
  "product-material": "ape-materialMain",
  "product-dimensions": "ape-dimensions",
  "product-gpsr": "ape-safety",
};
const ADMIN_STEP_FALLBACKS = { images: "ape-photos", details: "ape-general", customization: "admin-edit-sell" };

/*
 * Editorul de produs din Admin - aceleași componente ca formularul compact
 * al furnizorului (Smart Listing): Informații generale, Fotografii, Categorii,
 * Preț/disponibilitate/variante/personalizare (ProductOrderModeSection compact),
 * GPSR compact, Informații suplimentare (câmpurile vechi, păstrate).
 * Strict Admin: Precomandă / Epuizat, activ / ascuns, ordinea fotografiilor.
 * Moderarea (aprobă / cere modificări / respinge) are acțiunile ei separate,
 * în fereastra produsului (AdminProductsTab).
 *
 * Siguranță (audit 2026-10-23): produsul din listă NU conține modul de
 * comandă și schemele - îl încărcăm COMPLET (GET /api/admin/products/:id)
 * și trimitem la salvare DOAR câmpurile schimbate.
 */
export default function AdminProductEditForm({
  product,
  onSaved,
  onCancel,
}) {
  const productId = product?.id || null;
  // corectura Admin a categoriilor individuale ale magazinului (fără drept de plan; rolul e verificat în backend)
  const storeCategories = useStoreCategorySelection({ productId, admin: true, enabled: Boolean(productId) });

  const [loaded, setLoaded] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [form, setForm] = useState(null);
  const initialRef = useRef(null);

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const fieldOptions = useProductFieldOptions(CATEGORIES_DETAILED);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [sellFocus, setSellFocus] = useState(null); // „Corectează” -> secțiunea vânzării
  const keyboardOpen = useKeyboardOpen(); // telefon: bara de jos nu acoperă câmpul
  const quoteEditor = useQuoteSchemaEditor(setForm);

  useEffect(() => {
    let alive = true;

    setLoaded(null);
    setForm(null);
    setLoadError("");
    initialRef.current = null;

    if (!productId) return undefined;

    api(`/api/admin/products/${encodeURIComponent(productId)}`)
      .then((full) => {
        if (!alive) return;
        const initial = productToAdminForm(full);
        initialRef.current = initial;
        setLoaded(full);
        setForm(initial);
      })
      .catch((e) => {
        if (!alive) return;
        setLoadError(
          e?.data?.message || e?.message || "Produsul nu a putut fi încărcat."
        );
      });

    return () => {
      alive = false;
    };
  }, [productId]);

  const updateField = useCallback(
    (field) => (eventOrValue) => {
      const value = eventOrValue?.target?.value ?? eventOrValue;
      setForm((current) => ({ ...current, [field]: value }));
    },
    []
  );

  const patch = (values) =>
    setForm((current) => ({ ...current, ...values }));

  async function save() {
    if (!form || !initialRef.current) return;

    const payload = buildAdminProductPatch(initialRef.current, form);

    setError("");
    setNotice("");

    const categoriesChanged = storeCategories.dirty;
    if (!Object.keys(payload).length && !categoriesChanged) {
      setNotice("Nu există modificări de salvat.");
      return;
    }

    if (!Object.keys(payload).length) {
      try {
        setSaving(true);
        await storeCategories.save(productId);
        setNotice("Categoriile magazinului au fost salvate.");
      } catch (e) {
        setError(storeCategoryErrorMessage(e));
      } finally {
        setSaving(false);
      }
      return;
    }

    const validationError = validateAdminProductForm(form, payload);
    if (validationError) {
      setError(validationError);
      return;
    }

    try {
      setSaving(true);

      const data = await api(
        `/api/admin/products/${encodeURIComponent(productId)}`,
        { method: "PATCH", body: payload }
      );

      if (categoriesChanged) {
        try {
          await storeCategories.save(productId);
        } catch (e) {
          setError(storeCategoryErrorMessage(e, "Produsul a fost salvat, dar categoriile magazinului nu."));
          return;
        }
      }

      onSaved?.(data?.product || { ...product, ...payload });
    } catch (e) {
      setError(
        e?.data?.message || e?.message || "Produsul nu a putut fi salvat."
      );
    } finally {
      setSaving(false);
    }
  }

  if (loadError) {
    return (
      <div style={{ display: "grid", gap: 12 }}>
        <div style={errorBox}>{loadError}</div>
        {onCancel && (
          <div>
            <button type="button" onClick={onCancel} style={secondaryBtn}>
              Înapoi
            </button>
          </div>
        )}
      </div>
    );
  }

  if (!form) {
    return <div style={{ padding: 12, color: "#6b7280" }}>Se încarcă produsul...</div>;
  }

  const publicLink = getAdminPublicProductLink(loaded);
  const images = Array.isArray(form.images) ? form.images : [];
  const extraFilled = countFilledExtraFields(form);
  const requestOpen = loaded?.reviewRequest?.open === true;
  const colorOptions = fieldOptions.colorOptions || [];
  const allCategories = [form.category, ...(Array.isArray(form.additionalCategories) ? form.additionalCategories : [])].filter(Boolean);
  const gallery = adminPhotoGallery(images, (next) => patch({ images: next }));
  const dirty = Boolean(initialRef.current) && (Object.keys(buildAdminProductPatch(initialRef.current, form)).length > 0 || storeCategories.dirty);

  /* verificarea comună (aceeași ca la furnizor), doar afișare: nu schimbă regulile salvării Admin */
  const manufacturer = loaded?.gpsrManufacturer;
  const check = checkProductForPublish(form, {
    knownCategories: KNOWN_CATEGORIES,
    existingPublished: String(loaded?.moderationStatus || "").toUpperCase() === "APPROVED",
    vendorGpsr:
      form.isOwnManufacturer === true && manufacturer
        ? { gpsrManufacturerName: manufacturer.name, gpsrManufacturerAddress: manufacturer.address, gpsrManufacturerEmail: manufacturer.email }
        : null,
    isNewProduct: false,
    samedayShipping: false,
  });
  const readiness = readinessGroups(
    check,
    images.length ? [] : [{ code: "ADMIN_NO_PHOTO", message: "Produsul trebuie să aibă cel puțin o fotografie.", target: { step: "images", anchors: ["ape-photos"] } }]
  );
  const goToTarget = (target, item) => {
    if (!target) return;
    if (item?.code === "NEXT_SHIP_DATE_MISSING" && revealElement(["ape-next-ship"])) return;
    if (isSellTarget(target)) setSellFocus({ ...target, nonce: Date.now() });
    const ids = anchorsForTarget(target, { aliases: ADMIN_ANCHOR_ALIASES, stepFallbacks: ADMIN_STEP_FALLBACKS });
    setTimeout(() => revealElement(ids), isSellTarget(target) ? 80 : 0);
  };

  const moderation = String(loaded?.moderationStatus || "").toUpperCase();
  const chips = [
    form.isActive && !form.isHidden ? { tone: "ok", text: "Vizibil" } : { tone: "warn", text: form.isHidden ? "Ascuns" : "Inactiv" },
    MODERATION_CHIPS[moderation] || null,
  ].filter(Boolean);

  const main = (
    <>
      <EditorCard id="ape-general" icon="✏️" title="Informații generale">
        <div className={sl.field}>
          <label className={sl.label} htmlFor="ape-title">Denumire</label>
          <input id="ape-title" className={sl.input} value={form.title} onChange={updateField("title")} />
        </div>
        <div className={sl.field}>
          <label className={sl.label} htmlFor="ape-description">Descriere</label>
          <textarea id="ape-description" className={sl.textarea} rows={6} value={form.description} onChange={updateField("description")} />
        </div>
        <div style={{ display: "flex", gap: 20, flexWrap: "wrap" }}>
          <label style={checkboxLabel}>
            <input type="checkbox" checked={form.isActive} onChange={(e) => patch({ isActive: e.target.checked })} />
            Produs activ
          </label>
          <label style={checkboxLabel}>
            <input type="checkbox" checked={form.isHidden} onChange={(e) => patch({ isHidden: e.target.checked })} />
            Produs ascuns
          </label>
        </div>
      </EditorCard>

      {/* galeria comună, fără adăugare: ordine (inclusiv prin tragere), principală, eliminare, previzualizare mare */}
      <EditorCard id="ape-photos" icon="🖼️" title="Fotografii">
        {images.length ? (
          <ProductPhotoUploader queue={gallery.queue} state={gallery.state} minPhotos={1} idPrefix="ape-photos" allowAdd={false} lightboxZIndex={ABOVE_ADMIN_MODAL} />
        ) : (
          <p className={sl.hint}>Produsul nu are fotografii.</p>
        )}
        <p className={ed.muted}>Fotografiile noi le adaugă furnizorul. Eliminarea scoate fotografia doar din produs; fișierul nu se șterge.</p>
      </EditorCard>

      {/* preț, disponibilitate, variante, personalizare - aceeași secțiune compactă ca la furnizor */}
      <section id="admin-edit-sell" className={sl.card} aria-label="Preț, disponibilitate, variante și personalizare">
        <ProductOrderModeSection
          form={form}
          setForm={setForm}
          quoteSchema={form.quoteSchema}
          {...quoteEditor}
          priceReadOnly
          nestedModalZIndex={ABOVE_ADMIN_MODAL}
          focusRequest={sellFocus}
          // configurația existentă se modifică direct (fără „configurezi manual?”)
          skipManualPrompt
          compact
        />
        {/* doar Admin: statusurile pe care formularul furnizorului nu le are */}
        <div className={sl.grid2}>
          <div className={sl.field}>
            <label className={sl.label} htmlFor="ape-availability">Status disponibilitate (Admin)</label>
            <select id="ape-availability" className={sl.input} value={form.availability} onChange={(e) => patch({ availability: e.target.value })}>
              <option value="READY">Disponibil (stoc)</option>
              <option value="MADE_TO_ORDER">La comandă</option>
              <option value="PREORDER">Precomandă</option>
              <option value="SOLD_OUT">Epuizat</option>
            </select>
          </div>
          {form.availability === "PREORDER" ? (
            <div className={sl.field}>
              <label className={sl.label} htmlFor="ape-next-ship">Data estimată de livrare</label>
              <input id="ape-next-ship" type="date" className={sl.input} value={form.nextShipDate || ""} onChange={(e) => patch({ nextShipDate: e.target.value })} />
            </div>
          ) : null}
        </div>
      </section>

      {/* câmpurile vechi, păstrate (deschisă dacă au date) */}
      <EditorFold id="ape-extra" icon="📋" title="Informații suplimentare" meta={extraFilled ? `${extraFilled} completate` : "material, dimensiuni, îngrijire…"} defaultOpen={extraFilled > 0}>
        <div className={sl.grid2}>
          {ADMIN_EXTRA_FIELDS.map(([field, label]) =>
            field === "color" ? (
              <div key={field} className={sl.field}>
                <label className={sl.label} htmlFor="ape-color">Culoare principală</label>
                <select id="ape-color" className={sl.input} value={form.color || ""} onChange={updateField("color")}>
                  <option value="">—</option>
                  {form.color && !colorOptions.some((o) => o.key === form.color) ? <option value={form.color}>{form.color}</option> : null}
                  {colorOptions.map((o) => (
                    <option key={o.key} value={o.key}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </div>
            ) : (
              <div key={field} className={sl.field}>
                <label className={sl.label} htmlFor={`ape-${field}`}>{label}</label>
                <input id={`ape-${field}`} className={sl.input} value={form[field] || ""} onChange={updateField(field)} />
              </div>
            )
          )}
        </div>
        {ADMIN_EXTRA_TEXT_FIELDS.map(([field, label]) => (
          <div key={field} className={sl.field}>
            <label className={sl.label} htmlFor={`ape-${field}`}>{label}</label>
            <textarea id={`ape-${field}`} className={sl.textarea} rows={2} value={form[field] || ""} onChange={updateField(field)} />
          </div>
        ))}
      </EditorFold>
    </>
  );

  const aside = (
    <>
      <ProductPreviewCard form={form} chips={chips} onOpenPreview={() => setPreviewOpen(true)} previewLabel="Vezi cum vede clientul · simulează comanda" buttonClassName={sl.secondaryBtn}>
        {publicLink.href ? (
          <a href={publicLink.href} target="_blank" rel="noopener noreferrer" style={publicPageLink} title="Pagina publică arată varianta salvată a produsului">
            Pagina publică ↗
          </a>
        ) : (
          <span id="admin-public-preview-reason" className={ed.muted}>
            {publicLink.reason}
          </span>
        )}
      </ProductPreviewCard>

      <EditorCard id="ape-categories" icon="🏷️" title="Categorii">
        <p className={ed.muted}>
          Asociate acum: {allCategories.length ? allCategories.map((key) => CATEGORY_LABELS[key] || key).join(" · ") : "nicio categorie"}
        </p>
        <div className={sl.field}>
          <label className={sl.label} htmlFor="ape-category">Categorie principală</label>
          <select id="ape-category" className={sl.input} value={form.category} onChange={updateField("category")}>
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
        </div>
        {"additionalCategories" in form ? (
          <div className={sl.field}>
            <AdditionalCategoriesField
              inputId="ape-additional-categories"
              value={form.additionalCategories}
              onChange={(next) => patch({ additionalCategories: next })}
              options={CATEGORY_OPTIONS}
              primaryCategory={form.category || ""}
            />
          </div>
        ) : null}
        <StoreCategoryPicker selection={storeCategories} admin title="Categoriile individuale ale magazinului" />
      </EditorCard>

      <ProductReadinessCard
        errors={readiness.errors}
        recommendations={readiness.recommendations}
        onGo={goToTarget}
        okText="Configurația permite publicarea și comandarea produsului."
      />

      {/* GPSR compact (adminul poate corecta, nu completează automat) */}
      <section id="ape-safety" className={sl.card} aria-label="Siguranța produsului (GPSR)">
        <SmartListingGpsrCompact
          form={form}
          setForm={setForm}
          productId={productId}
          vendorGpsrState={{ complete: manufacturer?.complete === true }}
          manufacturerProfile={manufacturer || { name: "", address: "", email: "", complete: false }}
        />
      </section>
    </>
  );

  return (
    <div className={sl.compactForm} style={{ display: "grid", gap: 12 }}>
      {error && <div style={errorBox} role="alert">{error}</div>}

      {/* solicitarea furnizorului („Cere ajutorul Adminului”), deasupra configurației */}
      <AdminProductRequestSummary
        product={loaded}
        showImages={false}
        onResolved={(reviewRequest) => setLoaded((cur) => (cur ? { ...cur, reviewRequest } : cur))}
      />
      {requestOpen ? (
        <button type="button" style={jumpLink} onClick={() => revealElement(["admin-edit-sell"])}>
          Mergi la variante și personalizare ↓
        </button>
      ) : null}

      <EditorLayout main={main} aside={aside} testId="ape-layout" />

      {notice && <div style={{ fontSize: 13, color: "#374151" }}>{notice}</div>}

      <EditorActionBar hidden={keyboardOpen} status={<SaveStatus saving={saving} dirty={dirty} />}>
        {onCancel && (
          <button type="button" onClick={onCancel} disabled={saving} className={sl.ghostBtn}>
            Anulează
          </button>
        )}
        <button type="button" onClick={save} disabled={saving} className={sl.primaryBtn}>
          {saving ? "Se salvează..." : "Salvează modificările"}
        </button>
      </EditorActionBar>

      <ProductClientPreviewModal
        open={previewOpen}
        onClose={() => setPreviewOpen(false)}
        form={form}
        resolveProductImageUrl={(url) => url}
        productId={productId}
        zIndex={ABOVE_ADMIN_MODAL}
        trialEndpoint={`/api/admin/products/${encodeURIComponent(productId)}/order-simulation`}
        onResolve={(target) => {
          setPreviewOpen(false);
          goToTarget(target);
        }}
      />
    </div>
  );
}

const MODERATION_CHIPS = {
  APPROVED: { tone: "ok", text: "Aprobat" },
  PENDING: { tone: "warn", text: "În verificare" },
  CHANGES_REQUESTED: { tone: "warn", text: "Modificări cerute" },
  REJECTED: { tone: "warn", text: "Respins" },
};
const jumpLink = { justifySelf: "start", padding: 0, border: 0, background: "none", cursor: "pointer", fontSize: 13, fontWeight: 600, color: "#5b21b6", textDecoration: "underline" };
const publicPageLink = { fontSize: 13, color: "#5b21b6", fontWeight: 600 };

const errorBox = {
  padding: "10px 12px",
  border: "1px solid #fecaca",
  background: "#fef2f2",
  color: "#991b1b",
  borderRadius: 10,
};

const checkboxLabel = {
  display: "flex",
  gap: 7,
  alignItems: "center",
};

const secondaryBtn = {
  padding: "10px 14px",
  border: "1px solid #d1d5db",
  background: "#fff",
  borderRadius: 9,
  cursor: "pointer",
};
