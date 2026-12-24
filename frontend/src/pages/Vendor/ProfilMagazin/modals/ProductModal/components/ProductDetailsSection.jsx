import { useMemo, useState } from "react";

import styles from "../../../components/css/ProductModal.module.css";
import TagComboField from "./TagComboField";
import SingleTagComboField from "./SingleTagComboField";
import AdditionalCategoriesField from "./AdditionalCategoriesField";
import MultiCategoryNewsBanner from "./MultiCategoryNewsBanner";

const ADDITIONAL_CATEGORIES_INPUT_ID =
  "product-additional-categories";

// câmpurile opționale din „Informații suplimentare” (doar pentru numărare; datele rămân în formular)
export const EXTRA_INFO_FIELDS = Object.freeze([
  "materialMain",
  "technique",
  "color",
  "styleTags",
  "occasionTags",
  "dimensions",
  "careInstructions",
  "specialNotes",
]);
import { normalizeAdditionalCategoryKeys } from "../../../../../../utils/additionalCategories.js";
import { filterCategoryOptions } from "../../../../../../utils/categorySearch.js";

export default function ProductDetailsSection({
  form,
  setForm,
  updateField,
  materialOptions,
  techniqueOptions,
  styleOptions,
  occasionOptions,
  careOptions,
  colorOptions,
  categoryProps,
  isExistingProduct = false,
}) {
  const aiPrimary =
    form.aiSuggestedCategory || "";

  // „Informații suplimentare”: închisă implicit; câte câmpuri opționale au deja valori
  const extraFilled = EXTRA_INFO_FIELDS.filter(
    (key) => String(form[key] ?? "").trim() !== ""
  ).length;
  const [extraInfoOpen, setExtraInfoOpen] =
    useState(false);

  // căutarea filtrează DOAR lista afișată; categoria aleasă rămâne în
  // formular (și în listă) când căutarea se schimbă sau se șterge
  const [categoryQuery, setCategoryQuery] =
    useState("");
  const categorySearch = useMemo(
    () =>
      filterCategoryOptions(
        categoryProps?.options,
        categoryQuery,
        form.category || ""
      ),
    [categoryProps?.options, categoryQuery, form.category]
  );
  const categoryNoResults =
    categoryQuery.trim() !== "" &&
    categorySearch.matches === 0;

  const aiPrimaryLabel =
    categoryProps?.options?.find(
      (o) => o.key === aiPrimary
    )?.label || "";

  const focusAdditionalCategories = () => {
    const input =
      document.getElementById(
        ADDITIONAL_CATEGORIES_INPUT_ID
      );
    input?.scrollIntoView({
      behavior: "smooth",
      block: "center",
    });
    input?.focus({ preventScroll: true });
  };

  const [
    detailsHelpOpen,
    setDetailsHelpOpen,
  ] = useState(false);

  return (
    <>
      {detailsHelpOpen && (
        <div className={styles.helpOverlay}>
          <div className={styles.helpModal}>
            <button
              type="button"
              className={styles.helpModalClose}
              onClick={() =>
                setDetailsHelpOpen(false)
              }
              aria-label="Închide ajutorul"
            >
              ×
            </button>

            <h3>
              Cum completezi detaliile produsului?
            </h3>

            <p>
              Completează informațiile cât mai
              clar pentru ca produsul să fie ușor
              de înțeles și de găsit de către
              clienți.
            </p>

            <div className={styles.helpSteps}>
              <div>
                <strong>
                  📝 Informații principale
                </strong>

                <p>
                  Adaugă un titlu clar, alege
                  categoria potrivită și descrie
                  produsul cât mai complet.
                </p>
              </div>

              <div>
                <strong>
                  ✨ Informații completate cu AI
                </strong>

                <p>
                  Dacă ai folosit „Analizează
                  produsul cu AI” în pasul
                  anterior, unele informații pot
                  fi deja completate automat.
                </p>

                <p>
                  Verifică titlul, descrierea,
                  materialul, tehnica, culoarea și
                  celelalte informații înainte de
                  publicare.
                </p>
              </div>

              <div>
                <strong>
                  🧵 Caracteristicile produsului
                </strong>

                <p>
                  Completează materialul principal,
                  tehnica folosită, culoarea și
                  stilul produsului.
                </p>

                <p>
                  Aceste informații îi ajută pe
                  clienți să înțeleagă mai bine
                  produsul și pot fi utile pentru
                  filtrare și căutare.
                </p>
              </div>

              <div>
                <strong>
                  📏 Informații suplimentare
                </strong>

                <p>
                  Adaugă dimensiunile, ocaziile
                  potrivite, instrucțiunile de
                  îngrijire și orice note speciale
                  importante pentru client.
                </p>
              </div>
            </div>

            <div className={styles.tip}>
              <strong>
                Important:
              </strong>{" "}
              AI-ul este un ajutor. Verifică și
              modifică informațiile generate dacă
              este necesar.
            </div>

            <div
              className={
                styles.helpModalActions
              }
            >
              <button
                type="button"
                className={styles.primaryBtn}
                onClick={() =>
                  setDetailsHelpOpen(false)
                }
              >
                Am înțeles
              </button>
            </div>
          </div>
        </div>
      )}

      <div className={styles.sectionHeader}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
          }}
        >
          <h4
            className={
              styles.sectionTitle
            }
          >
            Detaliile produsului
          </h4>

          <button
            type="button"
            className={
              styles.helpButton
            }
            onClick={() =>
              setDetailsHelpOpen(true)
            }
            aria-label="Ajutor detalii produs"
            title="Cum completez detaliile?"
          >
            ?
          </button>
        </div>

        <p
          className={
            styles.sectionDescription
          }
        >
          Completează informațiile despre
          produs. Dacă ai folosit analiza AI
          în pasul anterior, verifică și
          ajustează informațiile completate
          automat.
        </p>
      </div>

      {/* =========================
          INFORMAȚII PRINCIPALE
      ========================== */}

      <div className={styles.fieldGroup}>
        <strong
          className={
            styles.orderConfigTitle
          }
        >
          Informații principale
        </strong>

        <label
          className={styles.label}
          htmlFor="product-title"
        >
          Titlu
        </label>

        <input
          id="product-title"
          className={styles.input}
          value={form.title}
          onChange={updateField("title")}
          placeholder="Ex: Coroniță florală din lavandă"
          required
        />

        {categoryProps && (
          <>
            {/* noutatea - doar la produs NOU; la produs existent, doar
                invitația discretă din câmpul de suplimentare */}
            {!isExistingProduct && (
              <MultiCategoryNewsBanner
                onAction={
                  focusAdditionalCategories
                }
              />
            )}

            <label
              className={styles.label}
              htmlFor="category-combobox-input"
            >
              Categorie
            </label>

            <input
              id="category-search-input"
              className={`${styles.input} ${styles.categorySearch}`}
              type="search"
              value={categoryQuery}
              onChange={(e) =>
                setCategoryQuery(
                  e.target.value
                )
              }
              onKeyDown={(e) => {
                // Enter nu trimite formularul
                if (e.key === "Enter")
                  e.preventDefault();
              }}
              placeholder="Caută o categorie…"
              aria-label="Caută o categorie"
              aria-controls="category-combobox-input"
              autoComplete="off"
              enterKeyHint="search"
            />

            {categoryNoResults && (
              <p
                className={
                  styles.categorySearchEmpty
                }
                role="status"
              >
                Nicio categorie găsită
              </p>
            )}

            <select
              id="category-combobox-input"
              className={styles.input}
              value={
                form.category || ""
              }
              onChange={(e) =>
                setForm((s) => ({
                  ...s,
                  category:
                    e.target.value,
                  // principala nu poate fi și suplimentară; o listă
                  // ABSENTĂ rămâne absentă (nu devine [] implicit)
                  ...(Array.isArray(
                    s.additionalCategories
                  )
                    ? {
                        additionalCategories:
                          normalizeAdditionalCategoryKeys(
                            s.additionalCategories,
                            e.target.value
                          ),
                      }
                    : {}),
                }))
              }
              required
            >
              <option value="">
                Alege categorie
              </option>

              {categorySearch.options.map(
                (o) => (
                  <option
                    key={o.key}
                    value={o.key}
                  >
                    {o.label}
                  </option>
                )
              )}
            </select>

            {/* sugestia AI pentru categoria PRINCIPALĂ - separat; se
                aplică doar la click (nu suprascrie alegerea vendorului) */}
            {aiPrimaryLabel && (
              <div
                className={
                  styles.aiPrimarySuggestion
                }
              >
                <span>
                  Categorie principală
                  sugerată de AI:{" "}
                  <strong>
                    {aiPrimaryLabel}
                  </strong>
                </span>

                {form.category !==
                  aiPrimary && (
                  <button
                    type="button"
                    className={
                      styles.aiPrimarySuggestionUse
                    }
                    onClick={() =>
                      setForm((s) => ({
                        ...s,
                        category:
                          aiPrimary,
                        ...(Array.isArray(
                          s.additionalCategories
                        )
                          ? {
                              additionalCategories:
                                normalizeAdditionalCategoryKeys(
                                  s.additionalCategories,
                                  aiPrimary
                                ),
                            }
                          : {}),
                      }))
                    }
                  >
                    Folosește
                  </button>
                )}
              </div>
            )}

            <AdditionalCategoriesField
              inputId={
                ADDITIONAL_CATEGORIES_INPUT_ID
              }
              showInvite={
                isExistingProduct
              }
              value={
                form.additionalCategories
              }
              onChange={(next) =>
                setForm((s) => ({
                  ...s,
                  additionalCategories:
                    next,
                }))
              }
              options={
                categoryProps.options
              }
              primaryCategory={
                form.category || ""
              }
              suggestions={
                form.aiSuggestedAdditionalCategories
              }
            />
          </>
        )}

        <label
          className={styles.label}
          htmlFor="product-description"
        >
          Descriere
        </label>

        <textarea
          id="product-description"
          className={styles.textarea}
          value={form.description}
          onChange={updateField(
            "description"
          )}
          placeholder="Detalii despre material, dimensiuni, personalizare etc."
          rows={5}
        />
      </div>

      {/* =========================
          INFORMAȚII SUPLIMENTARE (pliabile)
          Câmpurile opționale (materiale, tehnici, culoare, stil, ocazii, dimensiuni,
          întreținere, note) stau aici. Valorile existente se încarcă și se păstrează
          chiar dacă secțiunea e închisă; verificarea de publicare o deschide singură
          când trimite vânzătorul la un câmp de aici.
      ========================== */}

      <details
        className={styles.extraInfo}
        id="product-extra-info"
        open={extraInfoOpen}
        onToggle={(event) => setExtraInfoOpen(event.currentTarget.open)}
      >
        <summary className={styles.extraInfoSummary}>
          <span>Informații suplimentare</span>
          <small className={styles.extraInfoMeta}>
            {extraFilled
              ? `${extraFilled} completate · materiale, tehnici, stil, ocazii, dimensiuni, îngrijire`
              : "Opțional · materiale, tehnici, stil, ocazii, dimensiuni, îngrijire"}
          </small>
        </summary>

        {/* =========================
            CARACTERISTICI
        ========================== */}

        <div className={styles.fieldGroup}>
          <strong
            className={
              styles.orderConfigTitle
            }
          >
            Caracteristicile produsului
          </strong>

          <SingleTagComboField
            id="product-material"
            label="Material principal"
            value={
              form.materialMain || ""
            }
            onChange={(val) =>
              setForm((s) => ({
                ...s,
                materialMain: val,
              }))
            }
            options={materialOptions}
            placeholder="ex: lemn de pin, ceramică, bumbac organic"
            note="Poți alege un material din sugestii sau poți scrie exact materialul folosit."
          />

          <SingleTagComboField
            id="product-technique"
            label="Tehnică / cum este lucrat"
            value={
              form.technique || ""
            }
            onChange={(val) =>
              setForm((s) => ({
                ...s,
                technique: val,
              }))
            }
            options={techniqueOptions}
            placeholder="ex: pictat manual, croșetat, turnat în matriță"
            note="Poți selecta o tehnică din sugestii sau poți descrie liber metoda ta."
          />

          <SingleTagComboField
            id="product-color"
            label="Culoare principală"
            value={
              form.color || ""
            }
            onChange={(val) =>
              setForm((s) => ({
                ...s,
                color: val,
              }))
            }
            options={colorOptions}
            useOptionKeyAsValue={true}
            placeholder="ex: alb, verde salvie, roz pudră"
            note="Poți alege o culoare din sugestii sau poți scrie exact nuanța."
          />

          <TagComboField
            id="product-style-tags"
            label="Stil"
            value={
              form.styleTags || ""
            }
            onChange={(val) =>
              setForm((s) => ({
                ...s,
                styleTags: val,
              }))
            }
            options={styleOptions}
            placeholder="ex: rustic, boho, minimalist"
          />
        </div>

        {/* =========================
            INFORMAȚII SUPLIMENTARE
        ========================== */}

        <div className={styles.fieldGroup}>
          <strong
            className={
              styles.orderConfigTitle
            }
          >
            Ocazii, dimensiuni și îngrijire
          </strong>

          <TagComboField
            id="product-occasion-tags"
            label="Ocazii"
            value={
              form.occasionTags || ""
            }
            onChange={(val) =>
              setForm((s) => ({
                ...s,
                occasionTags: val,
              }))
            }
            options={occasionOptions}
            placeholder="ex: cadou casă nouă, zi de naștere"
          />

          <label
            className={styles.label}
            htmlFor="product-dimensions"
          >
            Dimensiuni
          </label>

          <input
            id="product-dimensions"
            className={styles.input}
            value={
              form.dimensions || ""
            }
            onChange={updateField(
              "dimensions"
            )}
            placeholder="ex: 20 x 30 cm"
          />

          <div className={styles.tip}>
            Dimensiunile produsului, afișate clienților. Datele coletului pentru
            transport se completează la „Livrare și colet”.
          </div>

          <TagComboField
            id="product-care-instructions"
            label="Instrucțiuni de îngrijire"
            value={
              form.careInstructions ||
              ""
            }
            onChange={(val) =>
              setForm((s) => ({
                ...s,
                careInstructions:
                  val,
              }))
            }
            options={careOptions}
            placeholder="ex: șterge ușor cu o cârpă umedă"
          />

          <label
            className={styles.label}
            htmlFor="product-notes"
          >
            Note speciale
          </label>

          <textarea
            id="product-notes"
            className={styles.textarea}
            value={
              form.specialNotes || ""
            }
            onChange={updateField(
              "specialNotes"
            )}
            rows={3}
            placeholder="ex: fiecare piesă este unică, pot apărea mici variații față de fotografie"
          />
        </div>
      </details>
    </>
  );
}