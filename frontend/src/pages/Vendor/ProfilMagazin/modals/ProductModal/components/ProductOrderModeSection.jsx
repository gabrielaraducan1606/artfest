import {
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import styles from "../../../components/css/ProductModal.module.css";
import ProductShippingSection from "./ProductShippingSection";
import { normalizeOptionChoice } from "../../../../../../utils/optionLabels.js";
import {
  MAX_PRICE_DELTA_CENTS,
  MAX_COMBINATION_PRICE_CENTS,
  carryCombinationOverrides,
  checkCombinationOverrides,
  optionPriceDeltaCents,
  rawCombinationOverrides,
  resolveVariantPricing,
  setCombinationOverrides,
  variantFields,
} from "../../../../../../../../backend/src/lib/variantPricing.js";
import ProductOptionsAssistantModal
  from "./ProductOptionsAssistantModal";
  import OptionsManualChoiceModal
  from "./OptionsManualChoiceModal";
const ORDER_MODES = [
  {
    value: "READY_TO_BUY",
    icon: "🛒",
    title: "Se cumpără direct",
    description:
      "Produs cu preț fix și stoc disponibil.",
  },
  {
    value: "OPTIONS",
    icon: "⚙️",
    title: "Se personalizează înainte de comandă",
    description:
      "Clientul alege variante și completează detaliile necesare.",
  },
  {
    value: "QUOTE_ONLY",
    icon: "💬",
    title: "Se cere ofertă",
    description:
      "Clientul trimite cererea, iar tu stabilești prețul ulterior.",
  },
];

const OPTION_FIELDS = [
  {
    key: "culoare",
    label: "Culoare",
    type: "select",
    preset: "colors",
  },
  {
    key: "aroma",
    label: "Aromă / parfum",
    type: "select",
    preset: "scents",
  },
  {
    key: "marime",
    label: "Mărime",
    type: "select",
    options: ["S", "M", "L"],
  },
  {
    key: "material",
    label: "Material",
    type: "select",
    preset: "materials",
  },
];

const CUSTOM_FIELDS = [
  {
    key: "nume",
    label: "Nume",
    type: "text",
  },
  {
    key: "mesaj",
    label: "Mesaj",
    type: "textarea",
  },
  {
    key: "data_eveniment",
    label: "Dată eveniment",
    type: "date",
  },
  {
    key: "text_produs",
    label: "Text pe produs",
    type: "text",
  },
  {
    key: "poza",
    label: "Poză",
    type: "file",
  },
  {
    key: "instructiuni",
    label: "Instrucțiuni speciale",
    type: "textarea",
  },
];

const QUOTE_FIELDS = [
  {
    key: "budget",
    label: "Buget estimativ",
    type: "text",
  },
  {
    key: "deadline",
    label: "Deadline",
    type: "date",
  },
  {
    key: "description",
    label: "Descriere cerere",
    type: "textarea",
  },
  {
    key: "inspirationImages",
    label: "Poze inspirație",
    type: "file",
  },
];

function getSchemaFields(schema) {
  if (Array.isArray(schema)) {
    return schema;
  }

  if (Array.isArray(schema?.fields)) {
    return schema.fields;
  }

  return [];
}

function makeKey(label) {
  return String(label || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, "_")
    .replace(/[^a-z0-9_]/g, "");
}

function normalizeText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

function normalizeMode(value) {
  if (value === "DIRECT") {
    return "READY_TO_BUY";
  }

  if (value === "CUSTOMIZABLE") {
    return "OPTIONS";
  }

  return value || "READY_TO_BUY";
}

function isStockMode(value) {
  return normalizeMode(value) === "READY_TO_BUY";
}

function formatMode(value) {
  const normalizedValue =
    normalizeMode(value);

  return (
    ORDER_MODES.find(
      (mode) =>
        mode.value === normalizedValue
    )?.title || "Nesetat"
  );
}

function hasSchemaField(schema, key) {
  return getSchemaFields(schema).some(
    (field) => field.key === key
  );
}

/*
 * Ce vede clientul, în cuvinte simple, pentru
 * fiecare tip de câmp de personalizare - vendorul
 * trebuie să înțeleagă asta fără să publice produsul.
 */
function describeCustomFieldPreview(field) {
  const label =
    field.label || "acest câmp";

  const type = field.type || "text";

  if (type === "file") {
    return `Clientul va vedea un buton „Încarcă fotografie” pentru „${label}”.`;
  }

  if (type === "date") {
    return `Clientul va alege o dată dintr-un calendar pentru „${label}”.`;
  }

  if (type === "textarea") {
    return `Clientul va scrie un text (mai lung) la „${label}”.`;
  }

  return `Clientul va scrie un text scurt la „${label}”.`;
}

function describeQuoteFieldPreview(field) {
  const label =
    field.label || "această întrebare";

  const type = field.type || "text";

  if (type === "select") {
    const options = Array.isArray(
      field.options
    )
      ? field.options.filter(Boolean)
      : [];

    return options.length
      ? `Clientul va alege una din: ${options
          .map(
            (option) =>
              normalizeOptionChoice(option)
                .label
          )
          .join(", ")}.`
      : `Clientul va alege dintr-o listă de opțiuni la „${label}” (adaugă opțiunile mai jos).`;
  }

  if (type === "number") {
    return `Clientul va introduce un număr la „${label}”.`;
  }

  if (type === "date") {
    return `Clientul va alege o dată dintr-un calendar pentru „${label}”.`;
  }

  if (type === "textarea") {
    return `Clientul va scrie un răspuns (mai lung) la „${label}”.`;
  }

  return `Clientul va scrie un răspuns scurt la „${label}”.`;
}

function normalizeOptionField(field) {
  return {
    key:
      field.key ||
      makeKey(field.label),

    label:
      String(field.label || "").trim(),

    type:
      field.type || "select",

    required:
      field.required ?? true,

    options:
      Array.isArray(field.options)
        ? field.options
        : [],

    preset:
      field.preset || null,

    sellerCanAddValues:
      field.sellerCanAddValues ??
      true,
  };
}

function normalizeCustomField(field) {
  return {
    key:
      field.key ||
      makeKey(field.label),

    label:
      String(field.label || "").trim(),

    type:
      field.type || "text",

    required:
      field.required ?? false,
  };
}

function normalizeQuoteField(field) {
  return {
    key:
      field.key ||
      makeKey(field.label),

    label:
      String(field.label || "").trim(),

    type:
      field.type || "text",

    required:
      field.required ??
      field.key === "description",
  };
}

function defaultQuoteSchema() {
  return [
    {
      key: "description",
      label: "Descriere cerere",
      type: "textarea",
      required: true,
    },
    {
      key: "inspirationImages",
      label: "Poze inspirație",
      type: "file",
      required: false,
    },
  ];
}

/**
 * Aplică regulile specifice fiecărui mod de comandă.
 */
function applyOrderModeRules(
  currentForm,
  requestedMode
) {
  const orderMode =
    normalizeMode(requestedMode);

  const next = {
    ...currentForm,
    orderMode,
  };

  if (orderMode === "READY_TO_BUY") {
    return {
      ...next,

      acceptsCustom: false,
      availability: "READY",

      leadTimeDays: "",
      nextShipDate: "",

      optionsSchema: [],
      customSchema: [],
      repeatedGroups: [],
      quoteSchema: [],
    };
  }

  if (orderMode === "OPTIONS") {
    return {
      ...next,

      acceptsCustom: true,

      availability:
        !next.availability ||
        next.availability === "READY"
          ? "MADE_TO_ORDER"
          : next.availability,

      readyQty: 0,
      nextShipDate: "",
      quoteSchema: [],
    };
  }

  const currentQuoteFields =
    getSchemaFields(
      currentForm.quoteSchema
    );

  return {
    ...next,

    acceptsCustom: true,
    availability: "MADE_TO_ORDER",

    price: next.price ?? "",
    readyQty: 0,
    nextShipDate: "",

    optionsSchema: [],
    customSchema: [],
repeatedGroups: [],
    quoteSchema:
      currentQuoteFields.length > 0
        ? currentQuoteFields
        : defaultQuoteSchema(),
  };
}

function markManualChange(
  current,
  patch
) {
  return {
    ...current,
    ...patch,
    aiManuallyEdited: true,
  };
}

function OptionTagComboField({
  id,
  label,
  values = [],
  options = [],
  placeholder = "Alege sau scrie o valoare...",
  note,
  onChange,
}) {
  const [inputValue, setInputValue] =
    useState("");

  const [openList, setOpenList] =
    useState(false);

  const wrapRef = useRef(null);
  const inputRef = useRef(null);

  /*
   * Valorile pot fi text ("S") sau obiecte ({ value, label,
   * priceDeltaCents, colorHex ... }) - le păstrăm NESCHIMBATE la
   * adăugare / ștergere (altfel un obiect devenea "[object Object]" și
   * se pierdeau eticheta / diferența de preț).
   */
  const selectedItems = useMemo(
    () =>
      Array.isArray(values)
        ? values.filter((item) =>
            String(
              normalizeOptionChoice(item).value || ""
            ).trim()
          )
        : [],
    [values]
  );

  const selectedValues = useMemo(
    () =>
      selectedItems.map((item) =>
        String(
          normalizeOptionChoice(item).value || ""
        ).trim()
      ),
    [selectedItems]
  );

  useEffect(() => {
    if (!openList) {
      return undefined;
    }

    const handleClickOutside = (
      event
    ) => {
      if (
        !wrapRef.current?.contains(
          event.target
        )
      ) {
        setOpenList(false);
      }
    };

    document.addEventListener(
      "mousedown",
      handleClickOutside
    );

    return () => {
      document.removeEventListener(
        "mousedown",
        handleClickOutside
      );
    };
  }, [openList]);

  const suggestions = useMemo(() => {
    const query =
      normalizeText(inputValue);

    const existingValues = new Set(
      selectedValues.map(normalizeText)
    );

    const seenValues = new Set();

    return options
      .map((item) =>
        normalizeOptionChoice(item)
      )
      .filter((choice) => choice.value)
      .filter((choice) => {
        const key = normalizeText(
          choice.value
        );

        if (seenValues.has(key)) {
          return false;
        }

        seenValues.add(key);
        return true;
      })
      .filter(
        (choice) =>
          !existingValues.has(
            normalizeText(choice.value)
          )
      )
      .filter(
        (choice) =>
          !query ||
          normalizeText(
            choice.label
          ).includes(query) ||
          normalizeText(
            choice.value
          ).includes(query)
      )
      .slice(0, 80);
  }, [
    inputValue,
    options,
    selectedValues,
  ]);

  const addValue = (rawValue) => {
    const value = String(
      rawValue || ""
    ).trim();

    if (!value) {
      return;
    }

    const alreadyExists =
      selectedValues.some(
        (item) =>
          normalizeText(item) ===
          normalizeText(value)
      );

    if (!alreadyExists) {
      onChange([
        ...selectedItems,
        value,
      ]);
    }

    setInputValue("");
    setOpenList(false);
  };

  const removeValue = (
    valueToRemove
  ) => {
    onChange(
      selectedItems.filter(
        (item) =>
          String(
            normalizeOptionChoice(item).value || ""
          ).trim() !== valueToRemove
      )
    );
  };

  const handleKeyDown = (
    event
  ) => {
    if (
      event.key === "Enter" ||
      event.key === ","
    ) {
      event.preventDefault();
      addValue(inputValue);
      return;
    }

    if (
      event.key === "Backspace" &&
      !inputValue &&
      selectedValues.length
    ) {
      event.preventDefault();

      removeValue(
        selectedValues[
          selectedValues.length - 1
        ]
      );

      return;
    }

    if (event.key === "Escape") {
      event.preventDefault();
      setOpenList(false);
    }
  };

  return (
   <div
  ref={wrapRef}
  style={{
    display: "grid",
    gap: 6,
    position: "relative",
    zIndex: openList ? 200 : 1,
  }}
>
      {label && (
        <label
          className={styles.label}
          htmlFor={id}
        >
          {label}
        </label>
      )}

      <div
        className={styles.input}
        style={{
          minHeight: 42,
          display: "flex",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 6,
          paddingTop: 6,
          paddingBottom: 6,
          cursor: "text",
        }}
        onClick={() => {
          setOpenList(true);
          inputRef.current?.focus();
        }}
      >
        {selectedValues.map(
          (item, index) => (
            <span
              key={item}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                padding: "3px 8px",
                borderRadius: 999,
                fontSize: "0.78rem",
                background:
                  "rgba(0,0,0,0.06)",
              }}
            >
              {
                normalizeOptionChoice(
                  selectedItems[index]
                ).label
              }

              <button
                type="button"
                aria-label={`Șterge ${item}`}
                onClick={(event) => {
                  event.stopPropagation();
                  removeValue(item);
                }}
                style={{
                  border: 0,
                  background:
                    "transparent",
                  cursor: "pointer",
                  padding: 0,
                  lineHeight: 1,
                  color: "inherit",
                }}
              >
                ×
              </button>
            </span>
          )
        )}

        <input
          ref={inputRef}
          id={id}
          value={inputValue}
          autoComplete="off"
          placeholder={
            selectedValues.length
              ? ""
              : placeholder
          }
          onFocus={() =>
            setOpenList(true)
          }
          onChange={(event) => {
            setInputValue(
              event.target.value
            );

            setOpenList(true);
          }}
          onKeyDown={handleKeyDown}
          style={{
            flex: 1,
            minWidth: 120,
            border: 0,
            outline: 0,
            background: "transparent",
            color: "var(--color-text)",
            fontSize: "0.86rem",
          }}
        />
      </div>

      {note && (
        <div
          style={{
            fontSize: "0.75rem",
            opacity: 0.7,
            lineHeight: 1.4,
          }}
        >
          {note}
        </div>
      )}

      {openList && (
        <div
          style={{
            position: "absolute",
            top: "100%",
            left: 0,
            right: 0,
            marginTop: 4,
            borderRadius: 10,
            border:
              "1px solid var(--color-border)",
            background: "var(--surface)",
            maxHeight: 220,
            overflowY: "auto",
            boxShadow:
              "var(--shadow-md)",
            zIndex: 30,
          }}
        >
          {suggestions.length ? (
            suggestions.map((choice) => (
              <button
                key={choice.value}
                type="button"
                onMouseDown={(event) =>
                  event.preventDefault()
                }
                onClick={() =>
                  addValue(choice.value)
                }
                style={{
                  width: "100%",
                  border: 0,
                  background:
                    "transparent",
                  color:
                    "var(--color-text)",
                  textAlign: "left",
                  padding: "8px 10px",
                  cursor: "pointer",
                  fontSize: "0.86rem",
                }}
              >
                {choice.label}
              </button>
            ))
          ) : (
            <div
              style={{
                padding: "9px 10px",
                fontSize: "0.82rem",
                color:
                  "var(--color-muted)",
              }}
            >
              Nicio sugestie. Scrie o
              valoare și apasă Enter.
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/*
 * Diferența de preț (opțională) pe valorile unei variante - salvată în
 * optionsSchema ca priceDeltaCents pe obiectul valorii. Serverul
 * (backend/src/lib/variantPricing.js) recalculează mereu prețul final.
 */
function formatDeltaLei(cents) {
  return cents > 0 ? String(cents / 100).replace(".", ",") : "";
}

// "10" / "2,5" / "2.50" -> bani; "" -> 0; invalid / negativ -> null
function parseDeltaLei(text) {
  const raw = String(text || "").trim().replace(/^\+/, "").replace(",", ".");
  if (!raw) return 0;
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) return null;
  const cents = Math.round(Number(raw) * 100);
  return cents <= MAX_PRICE_DELTA_CENTS ? cents : null;
}

function withPriceDelta(option, cents) {
  const choice = normalizeOptionChoice(option);
  const base =
    option && typeof option === "object"
      ? { ...option }
      : { value: choice.value, label: choice.label };
  delete base.priceDeltaCents;
  return cents > 0 ? { ...base, priceDeltaCents: cents } : base;
}

function PriceDeltaInput({ id, label, cents, onCommit }) {
  const [text, setText] = useState(() => formatDeltaLei(cents));
  const [invalid, setInvalid] = useState(false);

  return (
    <label
      htmlFor={id}
      style={{
        display: "grid",
        gridTemplateColumns: "minmax(0, 1fr) auto",
        alignItems: "center",
        gap: 8,
      }}
    >
      <span style={{ fontSize: "0.86rem", overflowWrap: "anywhere" }}>{label}</span>
      <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
        <span aria-hidden="true">+</span>
        <input
          id={id}
          className={styles.input}
          inputMode="decimal"
          autoComplete="off"
          placeholder="0"
          value={text}
          aria-invalid={invalid}
          aria-label={`Diferență de preț pentru ${label} (lei)`}
          style={{ width: 92, height: 40, padding: "6px 10px", boxSizing: "border-box" }}
          onChange={(event) => {
            const next = event.target.value;
            setText(next);
            const parsed = parseDeltaLei(next);
            setInvalid(parsed === null);
            if (parsed !== null) onCommit(parsed);
          }}
        />
        <span>lei</span>
      </span>
      {invalid && (
        <span style={{ gridColumn: "1 / -1", fontSize: "0.75rem", color: "var(--color-danger, #b91c1c)" }}>
          Scrie o sumă pozitivă, ex. 10 sau 2,50.
        </span>
      )}
    </label>
  );
}

function OptionPriceDeltas({ fieldKey, options, onChange }) {
  const items = (Array.isArray(options) ? options : []).filter((option) =>
    String(normalizeOptionChoice(option).value || "").trim()
  );
  const hasDeltas = items.some((option) => optionPriceDeltaCents(option) > 0);
  const [open, setOpen] = useState(hasDeltas);

  if (!items.length) return null;

  if (!open && !hasDeltas) {
    return (
      <button
        type="button"
        className={styles.linkBtn}
        onClick={() => setOpen(true)}
        style={{ justifySelf: "start" }}
      >
        + diferență de preț (opțional)
      </button>
    );
  }

  return (
    <div style={{ display: "grid", gap: 8 }}>
      <div className={styles.label} style={{ margin: 0 }}>
        Diferență de preț (opțional)
      </div>
      <div style={{ fontSize: "0.75rem", opacity: 0.75, lineHeight: 1.4 }}>
        Lasă gol dacă această opțiune nu schimbă prețul.
      </div>
      {items.map((option) => {
        const choice = normalizeOptionChoice(option);
        const value = String(choice.value).trim();
        return (
          <PriceDeltaInput
            key={value}
            id={`option-delta-${fieldKey}-${value}`}
            label={choice.label}
            cents={optionPriceDeltaCents(option)}
            onCommit={(cents) =>
              onChange(
                items.map((item) =>
                  String(normalizeOptionChoice(item).value).trim() === value
                    ? withPriceDelta(item, cents)
                    : item
                )
              )
            }
          />
        );
      })}
    </div>
  );
}

/*
 * Prețuri speciale pe COMBINAȚII (etapa 2) - ascunse implicit. Vendorul
 * adaugă doar excepțiile; o combinație fără preț special folosește calculul
 * normal (bază + diferențe). Prețul special e prețul FINAL pe bucată.
 * Salvate în optionsSchema (prima variantă) - vezi backend/src/lib/variantPricing.js.
 */
function parsePriceLei(text) {
  const raw = String(text || "").trim().replace(",", ".");
  if (!raw) return null;
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) return NaN;
  const cents = Math.round(Number(raw) * 100);
  return cents > 0 && cents <= MAX_COMBINATION_PRICE_CENTS ? cents : NaN;
}

function SpecialPriceInput({ id, cents, onCommit }) {
  const [text, setText] = useState(() => (cents > 0 ? String(cents / 100).replace(".", ",") : ""));
  const parsed = parsePriceLei(text);

  return (
    <label htmlFor={id} style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
      <span style={{ fontSize: "0.86rem", fontWeight: 600 }}>Preț special</span>
      <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
        <input
          id={id}
          className={styles.input}
          inputMode="decimal"
          autoComplete="off"
          placeholder="ex. 35"
          value={text}
          aria-invalid={Number.isNaN(parsed)}
          style={{ width: 100, height: 40, padding: "6px 10px", boxSizing: "border-box" }}
          onChange={(event) => {
            const next = event.target.value;
            setText(next);
            const value = parsePriceLei(next);
            onCommit(Number.isNaN(value) ? undefined : value ?? undefined);
          }}
        />
        <span>lei</span>
      </span>
    </label>
  );
}

function CombinationPrices({ form, onChange }) {
  const product = {
    priceCents: Math.round(Number(form?.price || 0) * 100),
    optionsSchema: form?.optionsSchema,
    repeatedGroups: form?.repeatedGroups,
  };
  const fields = variantFields(product).filter((field) => !field.repeated);
  const rows = rawCombinationOverrides(form?.optionsSchema);
  const { errors } = checkCombinationOverrides(product);
  const [open, setOpen] = useState(rows.length > 0);

  if (!rows.length && fields.length < 2) return null;

  const errorsFor = (index) => errors.filter((item) => item.index === index).map((item) => item.message);

  const updateRow = (index, patch) =>
    onChange(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));

  // calculul normal (fără prețuri speciale), pentru comparație
  const normalPrice = (selections) => {
    const plain = { ...product, optionsSchema: setCombinationOverrides(product.optionsSchema || [], []) };
    const result = resolveVariantPricing(plain, selections);
    return result.ok ? result.unitPriceCents : null;
  };

  if (!open && !rows.length) {
    return (
      <div style={{ display: "grid", gap: 4, marginTop: 4 }}>
        <span style={{ fontSize: "0.82rem", opacity: 0.8 }}>Ai combinații cu prețuri speciale?</span>
        <button type="button" className={styles.linkBtn} style={{ justifySelf: "start" }} onClick={() => setOpen(true)}>
          Configurează prețuri pe combinații
        </button>
      </div>
    );
  }

  return (
    <div id="combination-prices" className={styles.orderFieldCard} style={{ display: "grid", gap: 10 }}>
      <strong>Prețuri pe combinații</strong>
      <div style={{ fontSize: "0.78rem", opacity: 0.8, lineHeight: 1.45 }}>
        Folosește această opțiune doar dacă o anumită combinație are un preț diferit de calculul normal al
        variantelor. Celelalte combinații folosesc calculul normal.
      </div>

      {rows.map((row, index) => {
        const selections = row && typeof row.selections === "object" && row.selections ? row.selections : {};
        const rowErrors = errorsFor(index);
        const started = Object.values(selections).some(Boolean) || row?.priceCents !== undefined;
        const normal = normalPrice(selections);

        return (
          <div
            // remontăm rândurile când se șterge unul (câmpul de preț are stare locală)
            key={`${rows.length}-${index}`}
            data-combination-row={index}
            style={{
              display: "grid",
              gap: 8,
              padding: 10,
              borderRadius: 10,
              border: "1px solid var(--color-border)",
              background: "var(--surface)",
            }}
          >
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "flex-end" }}>
              {fields.map((field, fieldIndex) => {
                const value = selections[field.key] || "";
                const missing = value && !field.choices.some((choice) => choice.value === value);
                return (
                  <label key={field.key} style={{ display: "grid", gap: 4, flex: "1 1 130px", minWidth: 0 }}>
                    <span style={{ fontSize: "0.78rem", opacity: 0.8 }}>
                      {fieldIndex > 0 ? "+ " : ""}
                      {field.label}
                    </span>
                    <select
                      className={styles.input}
                      value={value}
                      aria-label={`${field.label} - combinația ${index + 1}`}
                      style={{ height: 40, padding: "6px 10px", boxSizing: "border-box" }}
                      onChange={(event) =>
                        updateRow(index, {
                          selections: { ...selections, [field.key]: event.target.value || undefined },
                        })
                      }
                    >
                      <option value="">Alege…</option>
                      {field.choices.map((choice) => (
                        <option key={choice.value} value={choice.value}>
                          {choice.label}
                        </option>
                      ))}
                      {missing && <option value={value}>{value} (nu mai există)</option>}
                    </select>
                  </label>
                );
              })}
            </div>

            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10, justifyContent: "space-between" }}>
              <SpecialPriceInput
                id={`combination-price-${index}`}
                cents={Number(row?.priceCents) || 0}
                onCommit={(cents) => updateRow(index, { priceCents: cents })}
              />
              <button
                type="button"
                className={styles.linkBtn}
                onClick={() => onChange(rows.filter((_, i) => i !== index))}
              >
                Șterge
              </button>
            </div>

            {normal !== null && (
              <div style={{ fontSize: "0.75rem", opacity: 0.7 }}>
                Calcul normal: {String(normal / 100).replace(".", ",")} lei
              </div>
            )}

            {started && rowErrors.length > 0 && (
              <div role="alert" style={{ fontSize: "0.78rem", color: "var(--color-danger, #b91c1c)", display: "grid", gap: 2 }}>
                {rowErrors.map((message) => (
                  <span key={message}>{message}</span>
                ))}
              </div>
            )}
          </div>
        );
      })}

      <button
        type="button"
        className={styles.smallBtn}
        style={{ justifySelf: "start" }}
        onClick={() => onChange([...rows, { selections: {} }])}
      >
        + Adaugă combinație specială
      </button>
    </div>
  );
}

function SummaryRow({
  title,
  value,
  onEdit,
  muted = false,
}) {
  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns:
          "minmax(0, 1fr) auto",
        alignItems: "center",
        gap: 12,
        padding: "11px 0",
        borderBottom:
          "1px solid var(--color-border)",
      }}
    >
      <div style={{ minWidth: 0 }}>
        <div
          style={{
            marginBottom: 2,
            fontSize: "0.74rem",
            color:
              "var(--color-muted)",
          }}
        >
          {title}
        </div>

        <div
          style={{
            fontSize: "0.88rem",
            fontWeight: 700,
            opacity: muted ? 0.55 : 1,
            overflowWrap: "anywhere",
          }}
        >
          {value}
        </div>
      </div>

      {onEdit && (
        <button
          type="button"
          className={styles.linkBtn}
          onClick={onEdit}
        >
          Modifică
        </button>
      )}
    </div>
  );
}

export default function ProductOrderModeSection({
  form,
  setForm,

  quoteSchema,
  addQuoteField,
  updateQuoteField,
  removeQuoteField,
  addQuoteFieldOption,
  updateQuoteFieldOption,
  removeQuoteFieldOption,

  // Editorul Admin: prețul e doar afișat (gestionat de vânzător)
  priceReadOnly = false,

  // Editorul Admin e într-o fereastră cu z-index 9999: promptul „configurează
  // manual” și asistentul de variante trebuie deschise deasupra ei
  nestedModalZIndex,

  // „Rezolvă” din verificarea de publicare: { section, anchors, nonce }
  focusRequest = null,

  // greutatea coletului: "required" | "recommended" | "none" (Livrare și colet)
  shippingRequirement = "none",

  // Admin: modifică direct configurația existentă, fără întrebarea „configurezi manual?”
  skipManualPrompt = false,

  // Smart Listing: prezentare compactă (fără rezumatul lateral și descrieri, moduri pe un rând,
  // „Livrare și colet” într-o secțiune închisă). Datele și regulile rămân aceleași.
  compact = false,
}) {
  const [orderHelpOpen, setOrderHelpOpen] =
  useState(false);
  const [
  mobileSummaryOpen,
  setMobileSummaryOpen,
] = useState(false);

const [
  optionsAssistantOpen,
  setOptionsAssistantOpen,
] = useState(false);
const [
  manualOptionsPromptOpen,
  setManualOptionsPromptOpen,
] = useState(false);

// întrebarea „Vrei să configurezi manual?” apare doar la o configurație pornită de la zero:
// la un produs care are deja variante / personalizare (și în Admin) modificarea e directă
const [
  manualOptionsConfirmed,
  setManualOptionsConfirmed,
] = useState(
  () =>
    skipManualPrompt ||
    getSchemaFields(form?.optionsSchema).length > 0 ||
    getSchemaFields(form?.customSchema).length > 0
);

const [
  pendingOptionsAction,
  setPendingOptionsAction,
] = useState(null);
  const [
    newOptionLabel,
    setNewOptionLabel,
  ] = useState("");

  const [
    newCustomLabel,
    setNewCustomLabel,
  ] = useState("");

  const [
    openOptionsPanel,
    setOpenOptionsPanel,
  ] = useState(true);

  const [
    openCustomPanel,
    setOpenCustomPanel,
  ] = useState(false);
const [
  openRepeatedPanel,
  setOpenRepeatedPanel,
] = useState(false);
  const [
    optionPresets,
    setOptionPresets,
  ] = useState({
    colors: [],
    materials: [],
    scents: [],
  });

  const value =
    normalizeMode(form.orderMode);

  const stashedOptionsRef =
    useRef(null);

  const optionFields =
    getSchemaFields(
      form.optionsSchema
    );

  const customFields =
    getSchemaFields(
      form.customSchema
    );

    const repeatedGroups =
  Array.isArray(
    form.repeatedGroups
  )
    ? form.repeatedGroups
    : [];

const repeatedGroup =
  repeatedGroups[0] || null;

// variantele completate per membru (grup repetat) - fără diferență de preț
const repeatedOptionKeys = new Set(
  repeatedGroups.flatMap((group) =>
    (Array.isArray(group?.fields) ? group.fields : [])
      .map((item) => item?.key)
      .filter(Boolean)
  )
);

const repeatedEnabled =
  !!repeatedGroup;

const availableRepeatedFields =
  useMemo(
    () => [
      ...optionFields.map(
        (field) => ({
          ...field,
          source: "option",
        })
      ),

      ...customFields.map(
        (field) => ({
          ...field,
          source: "custom",
        })
      ),
    ],
    [
      optionFields,
      customFields,
    ]
  );

  useEffect(() => {
  if (!repeatedEnabled) {
    return;
  }

  const validKeys = new Set(
    availableRepeatedFields
      .map((field) => field?.key)
      .filter(Boolean)
  );

  setForm((current) => {
    const groups =
      Array.isArray(
        current.repeatedGroups
      )
        ? current.repeatedGroups
        : [];

    if (!groups.length) {
      return current;
    }

    const group = groups[0];

    const currentFields =
      Array.isArray(group.fields)
        ? group.fields
        : [];

    const cleanedFields =
      currentFields.filter(
        (field) =>
          field?.key &&
          validKeys.has(field.key)
      );

    /*
     * Nu facem update dacă nu s-a
     * schimbat nimic.
     */
    if (
      cleanedFields.length ===
        currentFields.length &&
      cleanedFields.every(
        (field, index) =>
          field.key ===
          currentFields[index]?.key
      )
    ) {
      return current;
    }

    return markManualChange(
      current,
      {
        repeatedGroups: [
          {
            ...group,
            fields: cleanedFields,
          },

          ...groups.slice(1),
        ],
      }
    );
  });
}, [
  repeatedEnabled,
  availableRepeatedFields,
  setForm,
]);

 const quoteFields =
  Array.isArray(quoteSchema)
    ? quoteSchema
    : getSchemaFields(
        form.quoteSchema
      );

  useEffect(() => {
    let active = true;

    fetch(
      "/api/products/option-presets"
    )
      .then((response) =>
        response.ok
          ? response.json()
          : null
      )
      .then((data) => {
        if (!active || !data) {
          return;
        }

        setOptionPresets({
          colors:
            Array.isArray(
              data.colors
            )
              ? data.colors
              : [],

          materials:
            Array.isArray(
              data.materials
            )
              ? data.materials
              : [],

          scents:
            Array.isArray(
              data.scents
            )
              ? data.scents
              : [],
        });
      })
      .catch(() => {
        // Preseturile sunt opționale.
      });

    return () => {
      active = false;
    };
  }, []);

  const getOptionChoices = (
    field
  ) => {
    const definition =
      OPTION_FIELDS.find(
        (item) =>
          item.key === field.key
      );

    const preset =
      field.preset ||
      definition?.preset;

    if (
      preset &&
      Array.isArray(
        optionPresets[preset]
      )
    ) {
      return optionPresets[preset];
    }

    if (
      Array.isArray(
        definition?.options
      )
    ) {
      return definition.options;
    }

    return [];
  };

const openSection = (
  section
) => {
  setMobileSummaryOpen(false);

  if (section === "options") {
    setOpenOptionsPanel(true);
    setOpenCustomPanel(false);
    setOpenRepeatedPanel(false);
  }

  if (section === "custom") {
    setOpenOptionsPanel(false);
    setOpenCustomPanel(true);
    setOpenRepeatedPanel(false);
  }

  if (section === "repeated") {
    setOpenOptionsPanel(false);
    setOpenCustomPanel(false);
    setOpenRepeatedPanel(true);
  }

  window.setTimeout(() => {
    document
      .getElementById(
        `manual-section-${section}`
      )
      ?.scrollIntoView({
        behavior: "smooth",
        block: "start",
      });
  }, 50);
};

  // „Rezolvă” din verificarea de publicare: deschide secțiunea cerută
  // (câmpul exact e focalizat de ProductModalWizard)
  useEffect(() => {
    if (focusRequest?.section) openSection(focusRequest.section);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRequest?.nonce]);

 const selectMode = (
  modeValue
) => {
  /*
   * Ieșirea din OPTIONS golește schemele (applyOrderModeRules). Le ținem
   * minte cât e deschis editorul, ca un click greșit pe alt mod urmat de
   * revenirea la OPTIONS să nu piardă variantele nesalvate.
   */
  if (
    value === "OPTIONS" &&
    modeValue !== "OPTIONS"
  ) {
    stashedOptionsRef.current = {
      optionsSchema: form.optionsSchema,
      customSchema: form.customSchema,
      repeatedGroups: form.repeatedGroups,
    };
  }

  const restored =
    modeValue === "OPTIONS" &&
    value !== "OPTIONS"
      ? stashedOptionsRef.current
      : null;

  setForm((current) => {
    const next = applyOrderModeRules(
      current,
      modeValue
    );

    const isEmpty =
      !getSchemaFields(next.optionsSchema).length &&
      !getSchemaFields(next.customSchema).length;

    return {
      ...next,
      ...(restored && isEmpty ? restored : {}),

      aiManuallyEdited: true,
    };
  });

  if (modeValue === "OPTIONS") {
    setOptionsAssistantOpen(true);
  }
};
const requestManualOptionsAction = (
  action
) => {
  if (manualOptionsConfirmed) {
    action();
    return;
  }

  setPendingOptionsAction(
    () => action
  );

  setManualOptionsPromptOpen(true);
};

const continueManualOptions = () => {
  const action =
    pendingOptionsAction;

  setManualOptionsConfirmed(true);
  setManualOptionsPromptOpen(false);
  setPendingOptionsAction(null);

  if (typeof action === "function") {
    action();
  }
};

const chooseGuidedOptions = () => {
  setManualOptionsPromptOpen(false);
  setPendingOptionsAction(null);

  setOptionsAssistantOpen(true);
};

const closeManualOptionsPrompt = () => {
  setManualOptionsPromptOpen(false);
  setPendingOptionsAction(null);
};
  const setPrice = (
    rawValue
  ) => {
    setForm((current) =>
      markManualChange(current, {
        price:
          rawValue === ""
            ? ""
            : Math.max(
                0,
                Number(rawValue)
              ),
      })
    );
  };

  const setReadyQuantity = (
    rawValue
  ) => {
    setForm((current) =>
      markManualChange(current, {
        availability: "READY",

        readyQty:
          rawValue === ""
            ? ""
            : Math.max(
                0,
                Number(rawValue)
              ),

        leadTimeDays: "",
        nextShipDate: "",
      })
    );
  };

  const setLeadTime = (
    rawValue
  ) => {
    setForm((current) =>
      markManualChange(current, {
        availability:
          "MADE_TO_ORDER",

        leadTimeDays:
          rawValue === ""
            ? ""
            : Math.max(
                1,
                Number(rawValue)
              ),

        readyQty: 0,
        nextShipDate: "",
      })
    );
  };

  const toggleOptionField = (
    field
  ) => {
    setForm((current) => {
      const currentFields =
        getSchemaFields(
          current.optionsSchema
        );

      const normalizedField =
        normalizeOptionField(field);

      const alreadyExists =
        currentFields.some(
          (item) =>
            item.key ===
            normalizedField.key
        );

      const nextFields =
        alreadyExists
          ? currentFields.filter(
              (item) =>
                item.key !==
                normalizedField.key
            )
          : [
              ...currentFields,
              normalizedField,
            ];

      return {
        ...applyOrderModeRules(
          {
            ...current,
            optionsSchema:
              nextFields,
          },
          "OPTIONS"
        ),

        optionsSchema: carryCombinationOverrides(

          nextFields,

          current.optionsSchema

        ),
        aiManuallyEdited: true,
      };
    });
  };

  const addCustomOptionField =
    () => {
      const label =
        newOptionLabel.trim();

      const key =
        makeKey(label);

      if (!key) {
        return;
      }

      setForm((current) => {
        const currentFields =
          getSchemaFields(
            current.optionsSchema
          );

        const alreadyExists =
          currentFields.some(
            (field) =>
              field.key === key
          );

        if (alreadyExists) {
          return current;
        }

        const nextFields = [
          ...currentFields,

          normalizeOptionField({
            key,
            label,
            type: "select",
          }),
        ];

        return {
          ...applyOrderModeRules(
            {
              ...current,
              optionsSchema:
                nextFields,
            },
            "OPTIONS"
          ),

          optionsSchema: carryCombinationOverrides(

            nextFields,

            current.optionsSchema

          ),
          aiManuallyEdited: true,
        };
      });

      setNewOptionLabel("");
    };

  const updateOptionField = (
    fieldKey,
    patch
  ) => {
    setForm((current) =>
      markManualChange(current, {
        optionsSchema:
          getSchemaFields(
            current.optionsSchema
          ).map((field) =>
            field.key === fieldKey
              ? {
                  ...field,
                  ...patch,
                }
              : field
          ),
      })
    );
  };

  const removeOptionField = (
    fieldKey
  ) => {
    setForm((current) =>
      markManualChange(current, {
        optionsSchema:
          carryCombinationOverrides(
            getSchemaFields(
              current.optionsSchema
            ).filter(
              (field) =>
                field.key !== fieldKey
            ),
            current.optionsSchema
          ),
      })
    );
  };

  const toggleCustomField = (
    field
  ) => {
    setForm((current) => {
      const currentFields =
        getSchemaFields(
          current.customSchema
        );

      const normalizedField =
        normalizeCustomField(field);

      const alreadyExists =
        currentFields.some(
          (item) =>
            item.key ===
            normalizedField.key
        );

      const nextFields =
        alreadyExists
          ? currentFields.filter(
              (item) =>
                item.key !==
                normalizedField.key
            )
          : [
              ...currentFields,
              normalizedField,
            ];

      return {
        ...applyOrderModeRules(
          {
            ...current,
            customSchema:
              nextFields,
          },
          "OPTIONS"
        ),

        customSchema: nextFields,
        aiManuallyEdited: true,
      };
    });
  };

  const addCustomInputField =
    () => {
      const label =
        newCustomLabel.trim();

      const key =
        makeKey(label);

      if (!key) {
        return;
      }

      setForm((current) => {
        const currentFields =
          getSchemaFields(
            current.customSchema
          );

        const alreadyExists =
          currentFields.some(
            (field) =>
              field.key === key
          );

        if (alreadyExists) {
          return current;
        }

        const nextFields = [
          ...currentFields,

          normalizeCustomField({
            key,
            label,
            type: "text",
          }),
        ];

        return {
          ...applyOrderModeRules(
            {
              ...current,
              customSchema:
                nextFields,
            },
            "OPTIONS"
          ),

          customSchema: nextFields,
          aiManuallyEdited: true,
        };
      });

      setNewCustomLabel("");
    };

  const updateCustomField = (
    fieldKey,
    patch
  ) => {
    setForm((current) =>
      markManualChange(current, {
        customSchema:
          getSchemaFields(
            current.customSchema
          ).map((field) =>
            field.key === fieldKey
              ? {
                  ...field,
                  ...patch,
                }
              : field
          ),
      })
    );
  };

  const removeCustomField = (
    fieldKey
  ) => {
    setForm((current) =>
      markManualChange(current, {
        customSchema:
          getSchemaFields(
            current.customSchema
          ).filter(
            (field) =>
              field.key !== fieldKey
          ),
      })
    );
  };

  const enableRepeatedGroup = () => {
  setForm((current) =>
    markManualChange(
      current,
      {
        repeatedGroups: [
          {
            id: "main_repeated_group",
            key: "items",

            label:
              "Membri / elemente",

            itemLabel:
              "Membru",

            minItems: 1,
            maxItems: 10,

            required: true,
            fields: [],
          },
        ],
      }
    )
  );
};

const disableRepeatedGroup = () => {
  setForm((current) =>
    markManualChange(
      current,
      {
        repeatedGroups: [],
      }
    )
  );
};

const toggleRepeatedField = (
  selectedField
) => {
  if (!selectedField?.key) {
    return;
  }

  setForm((current) => {
    const groups =
      Array.isArray(
        current.repeatedGroups
      )
        ? current.repeatedGroups
        : [];

    if (!groups.length) {
      return current;
    }

    const group =
      groups[0];

    const fields =
      Array.isArray(
        group.fields
      )
        ? group.fields
        : [];

    const exists =
      fields.some(
        (field) =>
          field.key ===
          selectedField.key
      );

    const nextFields =
      exists
        ? fields.filter(
            (field) =>
              field.key !==
              selectedField.key
          )
        : [
            ...fields,

            {
              ...selectedField,

              source:
                selectedField.source ||
                "custom",
            },
          ];

    return markManualChange(
      current,
      {
        repeatedGroups: [
          {
            ...group,
            fields: nextFields,
          },
        ],
      }
    );
  });
};

  const toggleQuoteField = (
    field
  ) => {
    setForm((current) => {
      const currentFields =
        getSchemaFields(
          current.quoteSchema
        );

      const alreadyExists =
        currentFields.some(
          (item) =>
            item.key === field.key
        );

      const nextFields =
        alreadyExists
          ? currentFields.filter(
              (item) =>
                item.key !==
                field.key
            )
          : [
              ...currentFields,
              normalizeQuoteField(
                field
              ),
            ];

      return {
        ...applyOrderModeRules(
          {
            ...current,
            quoteSchema:
              nextFields,
          },
          "QUOTE_ONLY"
        ),

        quoteSchema: nextFields,
        aiManuallyEdited: true,
      };
    });
  };

  const optionSummary =
    optionFields.length
      ? optionFields
          .map((field) => {
            const fieldValues =
              Array.isArray(
                field.options
              )
                ? field.options
                : [];

            // valorile pot fi obiecte ({ value, label, priceDeltaCents })
            return fieldValues.length
              ? `${field.label}: ${fieldValues
                  .map((option) => {
                    const delta = optionPriceDeltaCents(option);
                    const label = normalizeOptionChoice(option).label;
                    return delta > 0
                      ? `${label} (+${formatDeltaLei(delta)} lei)`
                      : label;
                  })
                  .join(", ")}`
              : field.label;
          })
          .join(" • ")
      : "Nicio variantă";

  const customSummary =
    customFields.length
      ? customFields
          .map(
            (field) => field.label
          )
          .join(", ")
      : "Niciun câmp";

      const repeatedSummary =
  repeatedEnabled &&
  Array.isArray(
    repeatedGroup?.fields
  ) &&
  repeatedGroup.fields.length
    ? repeatedGroup.fields
        .map(
          (field) =>
            field.label
        )
        .filter(Boolean)
        .join(", ")
    : "Nu";

  const quoteSummary =
    quoteFields.length
      ? quoteFields
          .map(
            (field) => field.label
          )
          .join(", ")
      : "Formular standard";

return (
  <>
    <div className={styles.productSection}>
    {orderHelpOpen && (
  <div className={styles.helpOverlay}>
    <div className={styles.helpModal}>
      <button
        type="button"
        className={styles.helpModalClose}
        onClick={() =>
          setOrderHelpOpen(false)
        }
        aria-label="Închide ajutorul"
      >
        ×
      </button>

      <h3>
        Cum configurezi comenzile?
      </h3>

      <p>
        Alege modul care descrie cel
        mai bine felul în care vinzi
        acest produs.
      </p>

      <div className={styles.helpSteps}>
        <div>
          <strong>
            🛒 Se cumpără direct
          </strong>

          <p>
            Folosește această opțiune
            dacă produsul are un preț
            fix și este disponibil în
            stoc.
          </p>
        </div>

        <div>
          <strong>
            ⚙️ Se personalizează înainte
            de comandă
          </strong>

          <p>
            Folosește această opțiune
            dacă clientul trebuie să
            aleagă variante precum
            culoare, mărime, material
            sau alte opțiuni.
          </p>

          <p>
            Poți adăuga și câmpuri de
            personalizare, precum nume,
            mesaj, text pe produs sau
            fotografie.
          </p>
        </div>

        <div>
          <strong>
            💬 Se cere ofertă
          </strong>

          <p>
            Folosește această opțiune
            atunci când prețul depinde
            de cerințele clientului.
          </p>

          <p>
            Poți configura întrebările
            la care clientul trebuie să
            răspundă înainte să îți
            trimită cererea.
          </p>
        </div>
      </div>

      <div className={styles.helpModalActions}>
        <button
          type="button"
          className={styles.primaryBtn}
          onClick={() =>
            setOrderHelpOpen(false)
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
    <h4 className={styles.sectionTitle}>
      {compact ? "Vânzare, preț și variante" : "Configurarea comenzilor"}
    </h4>

    <button
      type="button"
      className={styles.helpButton}
      onClick={() =>
        setOrderHelpOpen(true)
      }
      aria-label="Ajutor configurare comenzi"
      title="Cum configurez comenzile?"
    >
      ?
    </button>
  </div>

  {compact ? null : (
  <p className={styles.sectionDescription}>
    Alege cum poate fi comandat produsul și configurează
    prețul, stocul, variantele și personalizarea.
  </p>
  )}
</div>

    <div className={`${styles.orderLayout} ${compact ? styles.orderLayoutCompact : ""}`}>
       <section
  aria-label="Configurarea produsului"
  className={styles.orderEditor}
>
          <div
            id="manual-section-mode"
            className={`${styles.orderModeCard} ${compact ? styles.orderModeCardCompact : ""}`}
          >
            <strong
              className={
                styles.orderConfigTitle
              }
            >
              {compact ? "Modalitatea de vânzare" : "Cum se comandă produsul?"}
            </strong>
<div className={styles.orderModeGrid}>
 
</div>
            {ORDER_MODES.map(
              
              (mode) => {
                const selected =
                  value === mode.value;

                return (
                  <button
                    key={mode.value}
                    type="button"
                    className={`${
                      styles.orderModeButton
                    } ${
                      selected
                        ? styles.orderModeButtonActive
                        : ""
                    }`}
                    onClick={() =>
                      selectMode(
                        mode.value
                      )
                    }
                    title={compact ? mode.description : undefined}
                    aria-pressed={compact ? selected : undefined}
                  >
                    <span
                      className={
                        styles.orderModeTitle
                      }
                    >
                      {mode.icon}{" "}
                      {mode.title}
                    </span>

                    {compact ? null : (
                    <span
                      className={
                        styles.orderModeDescription
                      }
                    >
                      {mode.description}
                    </span>
                    )}
                  </button>
                );
              }
            )}
            {/* compact: ce înseamnă alegerea, în cuvinte simple (aceleași moduri, aceleași reguli) */}
            {compact ? (
              <div className={styles.tip} data-testid="order-mode-explainer" style={{ gridColumn: "1 / -1" }}>
                {ORDER_MODES.find((mode) => mode.value === value)?.description}
              </div>
            ) : null}
          </div>

         <div
  id="manual-section-price"
  className={styles.fieldGroup}
>
  <strong
    className={
      styles.orderConfigTitle
    }
  >
    {value === "QUOTE_ONLY"
      ? "Preț orientativ"
      : "Preț"}
  </strong>

  {priceReadOnly ? (
    <>
      <div
        id="product-order-price-readonly"
        style={{
          fontSize: "1rem",
          fontWeight: 700,
        }}
      >
        {form.price !== "" &&
        form.price != null
          ? `${form.price} RON`
          : "Nesetat"}
      </div>

      <div className={styles.tip}>
        Prețul este gestionat de vânzător.
      </div>
    </>
  ) : (
    <>
  <label
    className={styles.label}
    htmlFor="product-order-price"
  >
    {value === "QUOTE_ONLY"
      ? "Preț orientativ / de la (RON)"
      : "Preț produs (RON)"}
  </label>

  <input
    id="product-order-price"
    type="number"
    min={0.01}
    step="0.01"
    className={styles.input}
    value={form.price ?? ""}
    onChange={(event) =>
      setPrice(event.target.value)
    }
    placeholder={
      value === "QUOTE_ONLY"
        ? "Ex: 150"
        : "Ex: 89"
    }
  />
    </>
  )}

  {!priceReadOnly && value === "QUOTE_ONLY" && (
    <div className={styles.tip}>
      Introdu un preț orientativ de la care
      poate porni acest produs. Prețul final
      poate varia în funcție de cerințele
      clientului și va fi stabilit în urma
      cererii de ofertă.
    </div>
  )}
</div>

          <div
  id="manual-section-delivery"
  className={styles.fieldGroup}
>
            <strong
              className={
                styles.orderConfigTitle
              }
            >
              Disponibilitate
            </strong>

            {isStockMode(value) ? (
              <>
                <label
                  className={
                    styles.label
                  }
                  htmlFor="product-ready-quantity"
                >
                  Stoc disponibil
                </label>

                <input
                  id="product-ready-quantity"
                  type="number"
                  min={0}
                  step={1}
                  className={
                    styles.input
                  }
                  value={
                    form.readyQty ?? ""
                  }
                  onChange={(event) =>
                    setReadyQuantity(
                      event.target.value
                    )
                  }
                  placeholder="Ex: 10"
                />

                <div
                  className={styles.tip}
                >
                  Introdu numărul de
                  produse disponibile
                  pentru livrare.
                </div>
              </>
            ) : (
              <>
                <label
                  className={
                    styles.label
                  }
                  htmlFor="product-lead-time"
                >
                  Timp estimat de
                  realizare
                </label>

                <input
                  id="product-lead-time"
                  type="number"
                  min={1}
                  step={1}
                  className={
                    styles.input
                  }
                  value={
                    form.leadTimeDays ??
                    ""
                  }
                  onChange={(event) =>
                    setLeadTime(
                      event.target.value
                    )
                  }
                  placeholder="Ex: 7"
                />

                <div
                  className={styles.tip}
                >
                  Spune clientului în
                  câte zile poate fi
                  realizată comanda.
                </div>
              </>
            )}
          </div>

          {compact ? (
            <details className={styles.compactFold} open={shippingRequirement === "required" || undefined}>
              <summary>Livrare și colet (opțional)</summary>
              <ProductShippingSection
                form={form}
                setForm={setForm}
                requirement={shippingRequirement}
                hasOptions={value === "OPTIONS"}
                isQuoteOnly={value === "QUOTE_ONLY"}
              />
            </details>
          ) : (
          <ProductShippingSection
            form={form}
            setForm={setForm}
            requirement={shippingRequirement}
            hasOptions={value === "OPTIONS"}
            isQuoteOnly={value === "QUOTE_ONLY"}
          />
          )}

          {value === "OPTIONS" && (
            <div
              className={
                styles.orderAccordionWrap
              }
            >
              <button
  type="button"
  className={styles.primaryBtn}
  onClick={() =>
    setOptionsAssistantOpen(true)
  }
  style={{
    width: "100%",
    marginBottom: 12,
  }}
>
  ✨ Configurează opțiunile pas cu pas
</button>
              <div
                id="manual-section-options"
                className={
                  styles.orderAccordionItem
                }
              >
                <button
                  type="button"
                  className={
                    styles.orderAccordionHeader
                  }
                 onClick={() => {
  if (!manualOptionsConfirmed) {
    setManualOptionsPromptOpen(true);
    return;
  }

  setOpenOptionsPanel(
    (open) => !open
  );
}}
                >
                  <span>
                    <strong>
                      Variante disponibile
                    </strong>

                    <small>
                      {optionFields.length
                        ? `${optionFields.length} variante configurate`
                        : "Culoare, aromă, mărime, material sau model"}
                    </small>
                  </span>

                  <span
                    className={
                      styles.orderAccordionIcon
                    }
                  >
                    {openOptionsPanel
                      ? "−"
                      : "+"}
                  </span>
                </button>

                {openOptionsPanel && (
                  <div
                    className={
                      styles.orderAccordionBody
                    }
                  >
                    <div
                      className={
                        styles.orderCheckboxGrid
                      }
                    >
                      {OPTION_FIELDS.map(
                        (field) => (
                          <label
                            key={
                              field.key
                            }
                            className={
                              styles.checkbox
                            }
                          >
                            <input
                              type="checkbox"
                              checked={hasSchemaField(
                                optionFields,
                                field.key
                              )}
                             onChange={() =>
  requestManualOptionsAction(
    () =>
      toggleOptionField(
        field
      )
  )
}
                            />

                            {field.label}
                          </label>
                        )
                      )}
                    </div>

                    <div
                      className={
                        styles.orderInlineRow
                      }
                    >
                   <input
  className={styles.input}
  value={newOptionLabel}
  onFocus={() => {
    if (!manualOptionsConfirmed) {
      setManualOptionsPromptOpen(true);
    }
  }}
  onChange={(event) =>
    setNewOptionLabel(event.target.value)
  }
  onKeyDown={(event) => {
    if (event.key === "Enter") {
      event.preventDefault();

      requestManualOptionsAction(
        addCustomOptionField
      );
    }
  }}
  placeholder="Creează atribut nou, ex: Model"
/>

                      <button
                        type="button"
                        className={
                          styles.smallBtn
                        }
                        onClick={() =>
  requestManualOptionsAction(
    addCustomOptionField
  )
}
                        disabled={
                          !newOptionLabel.trim()
                        }
                      >
                        Adaugă
                      </button>
                    </div>

                    {!!optionFields.length && (
                      <div
                        className={
                          styles.orderFieldsList
                        }
                      >
                        {optionFields.map(
                          (field) => (
                            <div
                              key={
                                field.key
                              }
                              className={
                                styles.orderFieldCard
                              }
                            >
                              <div
                                className={
                                  styles.orderFieldHeader
                                }
                              >
                                <strong>
                                  {field.label}
                                </strong>

                                <button
                                  type="button"
                                  className={
                                    styles.linkBtn
                                  }
                                  onClick={() =>
                                    removeOptionField(
                                      field.key
                                    )
                                  }
                                >
                                  Șterge
                                </button>
                              </div>

                              <label
                                className={
                                  styles.label
                                }
                                htmlFor={`option-label-${field.key}`}
                              >
                                Nume variantă
                              </label>

                              <input
                                id={`option-label-${field.key}`}
                                className={
                                  styles.input
                                }
                                value={
                                  field.label ||
                                  ""
                                }
                                onChange={(
                                  event
                                ) =>
                                  updateOptionField(
                                    field.key,
                                    {
                                      label:
                                        event
                                          .target
                                          .value,
                                    }
                                  )
                                }
                              />

                              <OptionTagComboField
                                id={`option-values-${field.key}`}
                                label="Opțiuni disponibile pentru client"
                                values={
                                  Array.isArray(
                                    field.options
                                  )
                                    ? field.options
                                    : []
                                }
                                options={getOptionChoices(
                                  field
                                )}
                                note="Poți selecta o sugestie sau poți scrie o valoare proprie."
                                onChange={(
                                  options
                                ) =>
                                  updateOptionField(
                                    field.key,
                                    {
                                      options,
                                    }
                                  )
                                }
                              />

                              {/* variantele alese „pentru fiecare membru” nu schimbă prețul (etapa 1) */}
                              {!repeatedOptionKeys.has(field.key) && (
                                <OptionPriceDeltas
                                  fieldKey={field.key}
                                  options={field.options}
                                  onChange={(options) =>
                                    updateOptionField(field.key, { options })
                                  }
                                />
                              )}

                              <label
                                className={
                                  styles.checkbox
                                }
                              >
                                <input
                                  type="checkbox"
                                  checked={
                                    field.required !==
                                    false
                                  }
                                  onChange={(
                                    event
                                  ) =>
                                    updateOptionField(
                                      field.key,
                                      {
                                        required:
                                          event
                                            .target
                                            .checked,
                                      }
                                    )
                                  }
                                />

                                Alegerea este
                                obligatorie
                              </label>

                              {!!(
                                Array.isArray(
                                  field.options
                                ) &&
                                field.options.length
                              ) && (
                                <div
                                  className={
                                    styles.tip
                                  }
                                >
                                  Clientul va vedea:{" "}
                                  {field.label ||
                                    "Variantă"}{" "}
                                  (
                                  {field.options
                                    .map(
                                      (option) =>
                                        normalizeOptionChoice(
                                          option
                                        ).label
                                    )
                                    .join(", ")}
                                  )
                                </div>
                              )}
                            </div>
                          )
                        )}
                      </div>
                    )}

                    {/* etapa 2: prețuri speciale pe combinații - ascunse implicit */}
                    <CombinationPrices
                      form={form}
                      onChange={(list) =>
                        setForm((current) =>
                          markManualChange(current, {
                            optionsSchema: setCombinationOverrides(
                              getSchemaFields(current.optionsSchema),
                              list
                            ),
                          })
                        )
                      }
                    />
                  </div>
                )}
              </div>

              <div
                id="manual-section-custom"
                className={
                  styles.orderAccordionItem
                }
              >
                <button
                  type="button"
                  className={
                    styles.orderAccordionHeader
                  }
                onClick={() => {
  if (!manualOptionsConfirmed) {
    setManualOptionsPromptOpen(true);
    return;
  }

  setOpenCustomPanel(
    (open) => !open
  );
}}
                >
                  <span>
                    <strong>
                      Personalizare
                    </strong>

                    <small>
                      {customFields.length
                        ? `${customFields.length} câmpuri configurate`
                        : "Nume, mesaj, poză sau instrucțiuni speciale"}
                    </small>
                  </span>

                  <span
                    className={
                      styles.orderAccordionIcon
                    }
                  >
                    {openCustomPanel
                      ? "−"
                      : "+"}
                  </span>
                </button>

                {openCustomPanel && (
                  <div
                    className={
                      styles.orderAccordionBody
                    }
                  >
                    <div
                      className={
                        styles.orderCheckboxGrid
                      }
                    >
                      {CUSTOM_FIELDS.map(
                        (field) => (
                          <label
                            key={
                              field.key
                            }
                            className={
                              styles.checkbox
                            }
                          >
                            <input
                              type="checkbox"
                              checked={hasSchemaField(
                                customFields,
                                field.key
                              )}
                              onChange={() =>
  requestManualOptionsAction(
    () =>
      toggleCustomField(
        field
      )
  )
}
                            />

                            {field.label}
                          </label>
                        )
                      )}
                    </div>

                    <div
                      className={
                        styles.orderInlineRow
                      }
                    >
                      <input
                        className={
                          styles.input
                        }
                        value={
                          newCustomLabel
                        }
                        onChange={(
                          event
                        ) =>
                          setNewCustomLabel(
                            event.target
                              .value
                          )
                        }
                        onKeyDown={(
                          event
                        ) => {
                          if (event.key === "Enter") {
  event.preventDefault();

  requestManualOptionsAction(
    addCustomInputField
  );
}
                        }}
                        placeholder="Adaugă câmp nou, ex: Inițiale"
                      />

                      <button
                        type="button"
                        className={
                          styles.smallBtn
                        }
                        onClick={() =>
  requestManualOptionsAction(
    addCustomInputField
  )
}
                        disabled={
                          !newCustomLabel.trim()
                        }
                      >
                        Adaugă
                      </button>
                    </div>

                    {!!customFields.length && (
                      <div
                        className={
                          styles.orderFieldsList
                        }
                      >
                        {customFields.map(
                          (field) => (
                            <div
                              key={
                                field.key
                              }
                              className={
                                styles.orderFieldCard
                              }
                            >
                              <div
                                className={
                                  styles.orderFieldHeader
                                }
                              >
                                <strong>
                                  {field.label}
                                </strong>

                                <button
                                  type="button"
                                  className={
                                    styles.linkBtn
                                  }
                                  onClick={() =>
                                    removeCustomField(
                                      field.key
                                    )
                                  }
                                >
                                  Șterge
                                </button>
                              </div>

                              <label
                                className={
                                  styles.label
                                }
                                htmlFor={`custom-label-${field.key}`}
                              >
                                Nume câmp
                              </label>

                              <input
                                id={`custom-label-${field.key}`}
                                className={
                                  styles.input
                                }
                                value={
                                  field.label ||
                                  ""
                                }
                                onChange={(
                                  event
                                ) =>
                                  updateCustomField(
                                    field.key,
                                    {
                                      label:
                                        event
                                          .target
                                          .value,
                                    }
                                  )
                                }
                              />

                              <label
                                className={
                                  styles.label
                                }
                                htmlFor={`custom-type-${field.key}`}
                              >
                                Tip câmp
                              </label>

                              <select
                                id={`custom-type-${field.key}`}
                                className={
                                  styles.input
                                }
                                value={
                                  field.type ||
                                  "text"
                                }
                                onChange={(
                                  event
                                ) =>
                                  updateCustomField(
                                    field.key,
                                    {
                                      type:
                                        event
                                          .target
                                          .value,
                                    }
                                  )
                                }
                              >
                                <option value="text">
                                  Text scurt
                                </option>

                                <option value="textarea">
                                  Text lung
                                </option>

                                <option value="date">
                                  Dată
                                </option>

                                <option value="file">
                                  Fotografie
                                </option>
                              </select>

                              <label
                                className={
                                  styles.checkbox
                                }
                              >
                                <input
                                  type="checkbox"
                                  checked={
                                    field.required ===
                                    true
                                  }
                                  onChange={(
                                    event
                                  ) =>
                                    updateCustomField(
                                      field.key,
                                      {
                                        required:
                                          event
                                            .target
                                            .checked,
                                      }
                                    )
                                  }
                                />

                                Câmp obligatoriu
                              </label>

                              <div
                                className={
                                  styles.tip
                                }
                              >
                                {describeCustomFieldPreview(
                                  field
                                )}
                              </div>
                            </div>
                          )
                        )}
                      </div>
                    )}
                                   </div>
                )}
              </div>

              {/* =========================
                  SET / GRUP
              ========================= */}
              <div
                id="manual-section-repeated"
                className={
                  styles.orderAccordionItem
                }
              >
                <button
                  type="button"
                  className={
                    styles.orderAccordionHeader
                  }
                  onClick={() =>
                    setOpenRepeatedPanel(
                      (open) => !open
                    )
                  }
                >
                  <span>
                    <strong>
                      Este un set / grup?
                    </strong>

                    <small>
                      {repeatedEnabled
                        ? `${
                            repeatedGroup
                              ?.fields
                              ?.length || 0
                          } informații pentru fiecare`
                        : "Pentru produse unde aceleași informații se completează pentru fiecare membru"}
                    </small>
                  </span>

                  <span
                    className={
                      styles.orderAccordionIcon
                    }
                  >
                    {openRepeatedPanel
                      ? "−"
                      : "+"}
                  </span>
                </button>

                {openRepeatedPanel && (
                  <div
                    className={
                      styles.orderAccordionBody
                    }
                  >
                    <div
                      className={
                        styles.tip
                      }
                      style={{
                        marginBottom: 14,
                      }}
                    >
                      Folosește această
                      opțiune dacă aceleași
                      informații trebuie
                      completate separat
                      pentru mai multe
                      persoane sau produse.

                      <br />
                      <br />

                      Exemplu: pentru un set
                      de tricouri, clientul
                      poate adăuga mai mulți
                      membri, iar pentru
                      fiecare trebuie aleasă
                      mărimea sau introdus
                      textul imprimat.
                    </div>

                    <label
                      className={
                        styles.checkbox
                      }
                    >
                      <input
                        type="checkbox"
                        checked={
                          repeatedEnabled
                        }
                        onChange={(
                          event
                        ) => {
                          if (
                            event.target
                              .checked
                          ) {
                            enableRepeatedGroup();
                          } else {
                            disableRepeatedGroup();
                          }
                        }}
                      />

                      Da, clientul trebuie
                      să completeze
                      informații pentru
                      fiecare membru /
                      produs
                    </label>

                    {repeatedEnabled && (
                      <div
                        style={{
                          marginTop: 16,
                        }}
                      >
                        <strong
                          style={{
                            display:
                              "block",
                            marginBottom:
                              10,
                          }}
                        >
                          Ce trebuie
                          completat pentru
                          fiecare?
                        </strong>

                        {!availableRepeatedFields
                          .length ? (
                          <div
                            className={
                              styles.tip
                            }
                          >
                            Adaugă mai întâi
                            o variantă sau un
                            câmp de
                            personalizare
                            deasupra.

                            <br />

                            De exemplu:
                            Mărime, Culoare,
                            Nume sau Text pe
                            produs.
                          </div>
                        ) : (
                          <div
                            className={
                              styles.orderCheckboxGrid
                            }
                          >
                            {availableRepeatedFields.map(
                              (
                                field
                              ) => {
                                const checked =
                                  Array.isArray(
                                    repeatedGroup
                                      ?.fields
                                  ) &&
                                  repeatedGroup.fields.some(
                                    (
                                      item
                                    ) =>
                                      item.key ===
                                      field.key
                                  );

                                return (
                                  <label
                                    key={`${field.source}-${field.key}`}
                                    className={
                                      styles.checkbox
                                    }
                                  >
                                    <input
                                      type="checkbox"
                                      checked={
                                        checked
                                      }
                                      onChange={() =>
                                        toggleRepeatedField(
                                          field
                                        )
                                      }
                                    />

                                    {
                                      field.label
                                    }
                                  </label>
                                );
                              }
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>

            </div>
          )}

{value === "QUOTE_ONLY" && (
  <div
    id="manual-section-quote"
    className={styles.fieldGroup}
  >
    <strong
      className={
        styles.orderConfigTitle
      }
    >
      Formular pentru cererea de ofertă
    </strong>

    <p
      style={{
        margin: "0 0 12px",
        fontSize: "0.82rem",
        color: "var(--color-muted)",
      }}
    >
      Alege informațiile pe care clientul
      trebuie să le trimită sau adaugă
      întrebări proprii.
    </p>

    <div
      className={
        styles.orderCheckboxGrid
      }
    >
      {QUOTE_FIELDS.map(
        (field) => (
          <label
            key={field.key}
            className={
              styles.checkbox
            }
          >
            <input
              type="checkbox"
              checked={hasSchemaField(
                quoteFields,
                field.key
              )}
              onChange={() =>
                toggleQuoteField(
                  field
                )
              }
            />

            {field.label}
          </label>
        )
      )}
    </div>

    <div
      style={{
        marginTop: 18,
        display: "grid",
        gap: 12,
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent:
            "space-between",
          gap: 12,
        }}
      >
        <div>
          <strong>
            Câmpuri personalizate
          </strong>

          <div
            style={{
              marginTop: 4,
              fontSize: "0.78rem",
              color:
                "var(--color-muted)",
            }}
          >
            Adaugă întrebări proprii
            pentru client.
          </div>
        </div>

        <button
          type="button"
          className={
            styles.smallBtn
          }
          onClick={
            addQuoteField
          }
        >
          + Adaugă câmp
        </button>
      </div>

   {Array.isArray(
  quoteFields
) &&
  quoteFields.some(
    (field) => field.id
  ) && (
          <div
            className={
              styles.orderFieldsList
            }
          >
           {quoteFields
  .filter(
    (field) => field.id
  )
  .map(
    (field) => (
                <div
                  key={
                    field.id ||
                    field.key
                  }
                  className={
                    styles.orderFieldCard
                  }
                >
                  <div
                    className={
                      styles.orderFieldHeader
                    }
                  >
                    <strong>
                      {field.label ||
                        "Câmp nou"}
                    </strong>

                    {field.id && (
                      <button
                        type="button"
                        className={
                          styles.linkBtn
                        }
                        onClick={() =>
                          removeQuoteField(
                            field.id
                          )
                        }
                      >
                        Șterge
                      </button>
                    )}
                  </div>

                  {field.id && (
                    <>
                      <label
                        className={
                          styles.label
                        }
                      >
                        Întrebare pentru client
                      </label>

                      <input
                        className={
                          styles.input
                        }
                        value={
                          field.label ||
                          ""
                        }
                        placeholder="Ex: Ce text dorești pe produs?"
                        onChange={(
                          event
                        ) =>
                          updateQuoteField(
                            field.id,
                            {
                              label:
                                event
                                  .target
                                  .value,
                            }
                          )
                        }
                      />

                      <label
                        className={
                          styles.label
                        }
                      >
                        Tip răspuns
                      </label>

                      <select
                        className={
                          styles.input
                        }
                        value={
                          field.type ||
                          "text"
                        }
                        onChange={(
                          event
                        ) =>
                          updateQuoteField(
                            field.id,
                            {
                              type:
                                event
                                  .target
                                  .value,

                              options:
                                event
                                  .target
                                  .value ===
                                "select"
                                  ? field.options ||
                                    []
                                  : [],
                            }
                          )
                        }
                      >
                        <option value="text">
                          Text scurt
                        </option>

                        <option value="textarea">
                          Text lung
                        </option>

                        <option value="number">
                          Număr
                        </option>

                        <option value="date">
                          Dată
                        </option>

                        <option value="select">
                          Alegere din listă
                        </option>
                      </select>

                      <label
                        className={
                          styles.checkbox
                        }
                      >
                        <input
                          type="checkbox"
                          checked={
                            field.required ===
                            true
                          }
                          onChange={(
                            event
                          ) =>
                            updateQuoteField(
                              field.id,
                              {
                                required:
                                  event
                                    .target
                                    .checked,
                              }
                            )
                          }
                        />

                        Câmp obligatoriu
                      </label>

                      <div
                        className={
                          styles.tip
                        }
                      >
                        {describeQuoteFieldPreview(
                          field
                        )}
                      </div>

                      {field.type ===
                        "select" && (
                        <div
                          style={{
                            display:
                              "grid",
                            gap: 8,
                          }}
                        >
                          <label
                            className={
                              styles.label
                            }
                          >
                            Opțiuni disponibile
                          </label>

                          {(
                            Array.isArray(
                              field.options
                            )
                              ? field.options
                              : []
                          ).map(
                            (
                              option,
                              optionIndex
                            ) => (
                              <div
                                key={
                                  optionIndex
                                }
                                className={
                                  styles.orderInlineRow
                                }
                              >
                                <input
                                  className={
                                    styles.input
                                  }
                                  value={
                                    option
                                  }
                                  placeholder="Ex: Alb"
                                  onChange={(
                                    event
                                  ) =>
                                    updateQuoteFieldOption(
                                      field.id,
                                      optionIndex,
                                      event
                                        .target
                                        .value
                                    )
                                  }
                                />

                                <button
                                  type="button"
                                  className={
                                    styles.linkBtn
                                  }
                                  onClick={() =>
                                    removeQuoteFieldOption(
                                      field.id,
                                      optionIndex
                                    )
                                  }
                                >
                                  Șterge
                                </button>
                              </div>
                            )
                          )}

                          <button
                            type="button"
                            className={
                              styles.smallBtn
                            }
                            onClick={() =>
                              addQuoteFieldOption(
                                field.id
                              )
                            }
                          >
                            + Adaugă opțiune
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )
            )}
          </div>
        )}
    </div>
  </div>
)}
        </section>

        {compact ? null : (
        <aside
  aria-label="Rezumat configurație"
  className={`${styles.orderSummary} ${
    mobileSummaryOpen
      ? styles.orderSummaryOpen
      : ""
  }`}
>
  <button
    type="button"
    className={
      styles.orderSummaryMobileHeader
    }
    onClick={() =>
      setMobileSummaryOpen(
        (open) => !open
      )
    }
    aria-expanded={
      mobileSummaryOpen
    }
    aria-controls="mobile-order-summary"
  >
    <span
      className={
        styles.orderSummaryMobileHeading
      }
    >
      <strong>
        📦 Rezumat comandă
      </strong>

      <small>
        {formatMode(value)}
      </small>
    </span>

    <span
      className={
        styles.orderSummaryMobileIcon
      }
      aria-hidden="true"
    >
      {mobileSummaryOpen
        ? "−"
        : "+"}
    </span>
  </button>

  <div
    id="mobile-order-summary"
    className={
      styles.orderSummaryContent
    }
  >
    <div
      className={
        styles.orderSummaryDesktopTitle
      }
    >
      <strong>
        📦 Rezumat comandă
      </strong>
    </div>

    <SummaryRow
      title="Mod de comandă"
      value={formatMode(value)}
      onEdit={() =>
        openSection("mode")
      }
    />

    <SummaryRow
      title="Preț"
      value={
        value === "QUOTE_ONLY"
          ? "Se stabilește prin ofertă"
          : form.price !== "" &&
            form.price != null
          ? `${form.price} RON`
          : "Nesetat"
      }
      muted={
        value !== "QUOTE_ONLY" &&
        (form.price === "" ||
          form.price == null)
      }
      onEdit={
        priceReadOnly
          ? undefined
          : () =>
              openSection("price")
      }
    />

    <SummaryRow
      title={
        isStockMode(value)
          ? "Stoc"
          : "Timp de realizare"
      }
      value={
        isStockMode(value)
          ? form.readyQty !== "" &&
            form.readyQty != null
            ? `${Number(
                form.readyQty
              )} buc.`
            : "Nesetat"
          : form.leadTimeDays
          ? `${form.leadTimeDays} zile`
          : "Nesetat"
      }
      muted={
        isStockMode(value)
          ? form.readyQty === "" ||
            form.readyQty == null
          : !form.leadTimeDays
      }
      onEdit={() =>
        openSection("delivery")
      }
    />

    {value === "OPTIONS" && (
      <>
        <SummaryRow
          title="Variante"
          value={optionSummary}
          muted={!optionFields.length}
          onEdit={() =>
            openSection("options")
          }
        />

        <SummaryRow
          title="Personalizare"
          value={customSummary}
          muted={!customFields.length}
          onEdit={() =>
            openSection("custom")
          }
        />
        <SummaryRow
  title="Se repetă pentru fiecare"
  value={repeatedSummary}
  muted={!repeatedEnabled}
  onEdit={() =>
    openSection("repeated")
  }
/>
      </>
    )}

    {value === "QUOTE_ONLY" && (
      <SummaryRow
        title="Formular ofertă"
        value={quoteSummary}
        muted={!quoteFields.length}
        onEdit={() =>
          openSection("quote")
        }
      />
    )}
  </div>
</aside>
        )}
            </div>
    </div>

    <ProductOptionsAssistantModal
      open={optionsAssistantOpen}
      onClose={() =>
        setOptionsAssistantOpen(false)
      }
      form={form}
      setForm={setForm}
      optionPresets={optionPresets}
      zIndex={nestedModalZIndex}
    />
    <OptionsManualChoiceModal
  zIndex={nestedModalZIndex}
  open={manualOptionsPromptOpen}
  onClose={closeManualOptionsPrompt}
  onGuided={chooseGuidedOptions}
  onContinueManual={
    continueManualOptions
  }
/>
  </>
);
}