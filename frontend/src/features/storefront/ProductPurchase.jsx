// src/features/storefront/ProductPurchase.jsx
//
// Pagina de produs a magazinului independent: variante, personalizare, cantitate și „Adaugă în coș”.
// Prețul afișat vine de pe server: intervalul (product.purchase.priceRange) și, după alegerea variantelor,
// prețul exact al combinației (POST .../cart cu o singură linie). Adăugarea verifică pe server produsul,
// varianta, personalizarea și stocul; coșul e păstrat în browser (storefrontCart.js), fără comandă și fără
// rezervare de stoc. Fotografiile de personalizare folosesc încărcarea existentă din marketplace.

import { useEffect, useId, useMemo, useState } from "react";
import { storefrontStyles as styles } from "../storeBuilder/Storefront.jsx";
import CustomizationPhotoUpload from "../../pages/Vendor/Produse/components/CustomizationPhotoUpload.jsx";
import {
  CUSTOMIZATION_MAX_PHOTOS,
  addCustomizationPhoto,
  removeCustomizationPhoto,
} from "../../pages/Vendor/Produse/hooks/customizationUpload.js";
import {
  choiceAvailable,
  initialGroupAnswers,
  isPhotoField,
  maxQtyFor,
  missingSelections,
  priceRangeCents,
  purchaseFields,
  variantsComplete,
} from "./productPurchaseLogic.js";
import { addLine, formatCents, lineKey, linesForServer, serverLineFor } from "./storefrontCart.js";
// verificarea „mai multe fotografii decât bucăți”, aceeași ca pe pagina de produs din marketplace
import CustomizationQuantityPrompt from "../../pages/Vendor/Produse/components/CustomizationQuantityPrompt.jsx";
import {
  classifyQuantityLocally,
  countCustomizationPhotos,
  decideQuantityCheck,
  fetchQuantityKind,
} from "../../pages/Vendor/Produse/hooks/customizationQuantity.js";

const QUOTE_DELAY_MS = 250;

function optionValues(field) {
  return (Array.isArray(field.options) ? field.options : [])
    .map((o) => (o && typeof o === "object" ? { value: String(o.value ?? o.label ?? ""), label: String(o.label ?? o.value ?? "") } : { value: String(o ?? ""), label: String(o ?? "") }))
    .filter((o) => o.value);
}

/** Un câmp de personalizare (text, text lung, dată, e-mail, listă, fotografie). */
function CustomField({ field, value, error, onChange, onBusy, idPrefix }) {
  const id = `${idPrefix}-${field.key}`;
  const errorId = error ? `${id}-error` : undefined;
  if (isPhotoField(field)) {
    return (
      <div className={styles.field} data-invalid={error ? "true" : undefined}>
        <CustomizationPhotoUpload
          label={field.label}
          value={value}
          maxFiles={CUSTOMIZATION_MAX_PHOTOS}
          required={field.required}
          invalid={Boolean(error)}
          describedBy={errorId}
          onUploaded={(url) => onChange(addCustomizationPhoto(value, url))}
          onRemove={(url) => onChange(removeCustomizationPhoto(value, url))}
          onBusyChange={(busy) => onBusy(field.key, busy === "uploading")}
        />
        {error ? <p id={errorId} className={styles.fieldError}>{error}</p> : null}
      </div>
    );
  }
  const type = String(field.type || "text").toLowerCase();
  const common = {
    id,
    value: value ?? "",
    required: field.required,
    "aria-invalid": error ? "true" : undefined,
    "aria-describedby": errorId,
    className: styles.input,
    onChange: (e) => onChange(e.target.value),
  };
  return (
    <div className={styles.field}>
      <label htmlFor={id} className={styles.fieldLabel}>
        {field.label}
        {field.required ? <span aria-hidden="true"> *</span> : null}
      </label>
      {field.description ? <p className={styles.fieldHint}>{field.description}</p> : null}
      {type === "textarea" ? (
        <textarea {...common} rows={3} maxLength={field.maxLength || 2000} placeholder={field.placeholder || ""} />
      ) : type === "select" ? (
        <select {...common}>
          <option value="">Alege…</option>
          {optionValues(field).map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      ) : (
        <input {...common} type={type === "date" ? "date" : type === "email" ? "email" : "text"} maxLength={field.maxLength || 2000} placeholder={field.placeholder || ""} />
      )}
      {error ? <p id={errorId} className={styles.fieldError}>{error}</p> : null}
    </div>
  );
}

/** Valorile unei variante: butoane (puține) sau listă (multe). Valorile fără stoc sunt dezactivate. */
function VariantField({ field, value, error, onChange, isAvailable, idPrefix }) {
  const id = `${idPrefix}-v-${field.key}`;
  const label = (
    <>
      {field.label}
      {field.required ? <span aria-hidden="true"> *</span> : null}
    </>
  );
  const delta = (c) => (c.priceDeltaCents > 0 ? ` (+${formatCents(c.priceDeltaCents)})` : "");
  if (field.choices.length > 8) {
    return (
      <div className={styles.field}>
        <label htmlFor={id} className={styles.fieldLabel}>{label}</label>
        <select id={id} className={styles.input} value={value || ""} aria-invalid={error ? "true" : undefined} onChange={(e) => onChange(e.target.value)}>
          <option value="">{field.required ? "Alege…" : "Fără"}</option>
          {field.choices.map((c) => (
            <option key={c.value} value={c.value} disabled={!isAvailable(c.value)}>
              {c.label}
              {delta(c)}
              {isAvailable(c.value) ? "" : " – indisponibil"}
            </option>
          ))}
        </select>
        {error ? <p className={styles.fieldError}>{error}</p> : null}
      </div>
    );
  }
  return (
    <fieldset className={styles.field}>
      <legend className={styles.fieldLabel}>{label}</legend>
      <div className={styles.choices}>
        {field.choices.map((c) => {
          const available = isAvailable(c.value);
          const selected = value === c.value;
          return (
            <button
              key={c.value}
              type="button"
              className={styles.choice}
              aria-pressed={selected}
              disabled={!available}
              title={available ? undefined : "Indisponibil"}
              onClick={() => onChange(selected && !field.required ? "" : c.value)}
            >
              {c.label}
              {delta(c)}
            </button>
          );
        })}
      </div>
      {error ? <p className={styles.fieldError}>{error}</p> : null}
    </fieldset>
  );
}

const UNAVAILABLE_TEXT = {
  quote_only: "Acest produs se realizează pe bază de ofertă și nu poate fi comandat direct pe acest site.",
  sold_out: "Produsul este epuizat momentan.",
};

/**
 * @param {{ product, source, cart, paths, priceLine: (prices) => JSX }} props
 *   cart = useStorefrontCart(source)
 */
export default function ProductPurchase({ product, source, cart, paths, preview }) {
  const idPrefix = useId();
  const fields = useMemo(() => purchaseFields(product), [product]);
  const [selectedOptions, setSelectedOptions] = useState({});
  const [customAnswers, setCustomAnswers] = useState({});
  const [groupAnswers, setGroupAnswers] = useState(() => initialGroupAnswers(fields));
  const [qty, setQty] = useState(1);
  const [errors, setErrors] = useState({});
  const [uploads, setUploads] = useState({});
  const [quote, setQuote] = useState(null); // prețul combinației, de pe server
  const [status, setStatus] = useState({ busy: false, message: "", tone: "" });
  const [quantityPrompt, setQuantityPrompt] = useState(null);
  const [quantityAiKind, setQuantityAiKind] = useState({});

  useEffect(() => {
    setSelectedOptions({});
    setCustomAnswers({});
    setGroupAnswers(initialGroupAnswers(fields));
    setQty(1);
    setErrors({});
    setQuote(null);
    setStatus({ busy: false, message: "", tone: "" });
  }, [product.id, fields]);

  const purchase = product.purchase || {};
  const hasVariants = fields.variants.length > 0;
  const complete = variantsComplete(fields, selectedOptions);
  const maxQty = maxQtyFor(product, selectedOptions);
  const uploading = Object.values(uploads).some(Boolean);

  // prețul exact al combinației alese: de pe server (regula canalului + prețul variantei)
  const quoteKey = hasVariants && complete ? JSON.stringify(selectedOptions) : "";
  useEffect(() => {
    if (!quoteKey || !purchase.canAddToCart) {
      setQuote(null);
      return undefined;
    }
    let alive = true;
    const timer = setTimeout(() => {
      source
        .cart([{ productId: product.id, qty: 1, selectedOptions: JSON.parse(quoteKey) }])
        .then((res) => {
          const line = res?.lines?.[0];
          if (alive) setQuote(line && Number.isFinite(line.unitPriceCents) ? line : { failed: true, messages: line?.messages || [] });
        })
        .catch(() => alive && setQuote({ failed: true, messages: [] }));
    }, QUOTE_DELAY_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [quoteKey, product.id, source, purchase.canAddToCart]);

  // cantitatea nu depășește stocul combinației alese
  useEffect(() => {
    if (Number.isInteger(maxQty) && maxQty > 0 && qty > maxQty) setQty(maxQty);
  }, [maxQty, qty]);

  const range = priceRangeCents(product);
  let price = null;
  if (quote && !quote.failed) {
    price = { text: formatCents(quote.unitPriceCents), old: quote.originalUnitPriceCents ? formatCents(quote.originalUnitPriceCents) : "", percent: quote.discountPercent };
  } else if (hasVariants && range) {
    // înainte de alegerea variantelor: intervalul real (server), cu reducerea domeniului propriu inclusă
    const old = !range.varies && product.hasDiscount && Number.isFinite(Number(product.originalPrice)) ? formatCents(Math.round(Number(product.originalPrice) * 100)) : "";
    price = { text: range.varies ? `De la ${formatCents(range.min)}` : formatCents(range.min), old, percent: old ? product.discountPercent : 0 };
  }

  if (!purchase.canAddToCart) {
    return (
      <p className={styles.purchaseNote} data-testid="sf-not-purchasable">
        {UNAVAILABLE_TEXT[purchase.reason] || "Produsul nu poate fi comandat momentan."}
      </p>
    );
  }

  const setOption = (key, value) => {
    setSelectedOptions((cur) => ({ ...cur, [key]: value }));
    setErrors((cur) => ({ ...cur, [`variant:${key}`]: undefined }));
    setStatus({ busy: false, message: "", tone: "" });
  };
  const setCustom = (key, value) => {
    setCustomAnswers((cur) => ({ ...cur, [key]: value }));
    setErrors((cur) => ({ ...cur, [`custom:${key}`]: undefined }));
  };
  const setMember = (groupKey, index, key, value) => {
    setGroupAnswers((cur) => ({
      ...cur,
      [groupKey]: (cur[groupKey] || []).map((m, i) => (i === index ? { ...m, [key]: value } : m)),
    }));
    setErrors((cur) => ({ ...cur, [`group:${groupKey}:${index}:${key}`]: undefined }));
  };
  const resizeGroup = (group, delta) =>
    setGroupAnswers((cur) => {
      const members = cur[group.key] || [];
      const next = Math.min(group.max, Math.max(group.min, members.length + delta));
      return { ...cur, [group.key]: next > members.length ? [...members, {}] : members.slice(0, next) };
    });
  const onBusy = (key, busy) => setUploads((cur) => ({ ...cur, [key]: busy }));

  async function addToCart({ confirmedQty = null } = {}) {
    const lineQty = confirmedQty ?? qty;
    const answers = { selectedOptions, customAnswers, repeatedGroupAnswers: groupAnswers };
    const missing = missingSelections(fields, answers);
    if (missing.length) {
      setErrors(Object.fromEntries(missing.map((m) => [m.key, m.message])));
      setStatus({ busy: false, message: missing[0].message, tone: "error" });
      return;
    }
    if (maxQty === 0) {
      setStatus({ busy: false, message: "Varianta aleasă nu mai este disponibilă.", tone: "error" });
      return;
    }
    setErrors({});
    // mai multe fotografii decât bucăți: reguli simple, apoi (doar la produse ambigue) clasificarea de pe server
    if (confirmedQty === null) {
      const customSchema = Array.isArray(product.customSchema) ? product.customSchema : product.customSchema?.fields || [];
      const photoCount = countCustomizationPhotos(customSchema, customAnswers);
      const localKind = classifyQuantityLocally({ title: product.title, description: product.description, category: product.category, customSchema });
      let decision = decideQuantityCheck({ photoCount, qty: lineQty, localKind });
      if (decision === "need_ai") {
        let aiKind = quantityAiKind[product.id];
        if (!aiKind) {
          setStatus({ busy: true, message: "", tone: "" });
          aiKind = await fetchQuantityKind(product.id);
          if (aiKind !== "unclear") setQuantityAiKind((cur) => ({ ...cur, [product.id]: aiKind }));
        }
        decision = decideQuantityCheck({ photoCount, qty: lineQty, localKind, aiKind });
      }
      if (decision === "ask") {
        setStatus({ busy: false, message: "", tone: "" });
        setQuantityPrompt({ photoCount, qty: lineQty });
        return;
      }
    }
    setStatus({ busy: true, message: "", tone: "" });
    const line = { productId: product.id, qty: lineQty, ...answers };
    // verificarea pe server: același produs deja în coș + linia nouă (stocul e comun)
    const merged = addLine(cart.lines, line);
    const key = lineKey(line);
    const sameProduct = merged.lines.filter((l) => l.productId === product.id);
    try {
      const res = await source.cart(linesForServer(sameProduct));
      const server = serverLineFor({ key }, res?.lines || []);
      if (!server || (server.status !== "ok" && server.status !== "adjusted")) {
        setStatus({ busy: false, message: server?.messages?.[0] || "Produsul nu a putut fi adăugat în coș.", tone: "error" });
        return;
      }
      const existing = cart.lines.find((l) => l.key === key)?.qty || 0;
      const allowed = Math.max(0, server.qty - existing);
      if (allowed <= 0) {
        setStatus({ busy: false, message: server.messages?.[0] || "Ai deja în coș toată cantitatea disponibilă.", tone: "error" });
        return;
      }
      const result = cart.add({ ...line, qty: allowed, seenUnitPriceCents: server.unitPriceCents });
      if (!result.added) {
        setStatus({ busy: false, message: result.reason === "too_many" ? "Coșul are deja numărul maxim de produse." : "Produsul nu a putut fi adăugat.", tone: "error" });
        return;
      }
      setStatus({
        busy: false,
        tone: "ok",
        message: allowed < lineQty ? `Am adăugat ${allowed} ${allowed === 1 ? "bucată" : "bucăți"} (stoc disponibil).` : "Produsul a fost adăugat în coș.",
      });
    } catch (error) {
      setStatus({ busy: false, message: error?.status === 410 ? "Magazinul nu acceptă comenzi momentan." : "Nu am putut verifica produsul. Încearcă din nou.", tone: "error" });
    }
  }

  const qtyMax = Number.isInteger(maxQty) && maxQty > 0 ? maxQty : 99;

  return (
    <div className={styles.purchase} data-testid="sf-purchase">
      {price ? (
        <div className={`${styles.priceLine} ${styles.bigPrice}`} aria-live="polite" data-testid="sf-variant-price">
          {price.old ? (
            <s className={styles.oldPrice}>
              <span className={styles.srOnly}>Preț inițial </span>
              {price.old}
            </s>
          ) : null}
          <span>{price.text}</span>
          {price.old && price.percent ? <span className={styles.discount}>-{price.percent}%</span> : null}
        </div>
      ) : null}

      {fields.variants.map((f) => (
        <VariantField
          key={f.key}
          field={f}
          idPrefix={idPrefix}
          value={selectedOptions[f.key]}
          error={errors[`variant:${f.key}`]}
          onChange={(v) => setOption(f.key, v)}
          isAvailable={(v) => choiceAvailable(product, selectedOptions, f.key, v)}
        />
      ))}

      {fields.custom.length ? (
        <div className={styles.customization}>
          <p className={styles.fieldGroupTitle}>Personalizare</p>
          {fields.custom.map((f) => (
            <CustomField key={f.key} field={f} idPrefix={idPrefix} value={customAnswers[f.key]} error={errors[`custom:${f.key}`]} onChange={(v) => setCustom(f.key, v)} onBusy={onBusy} />
          ))}
        </div>
      ) : null}

      {fields.groups.map((g) => {
        const members = groupAnswers[g.key] || [];
        return (
          <div key={g.key} className={styles.customization}>
            <p className={styles.fieldGroupTitle}>{g.label || g.itemLabel}</p>
            {errors[`group:${g.key}`] ? <p className={styles.fieldError}>{errors[`group:${g.key}`]}</p> : null}
            {members.map((m, i) => (
              <div key={i} className={styles.member}>
                <p className={styles.memberTitle}>
                  {g.itemLabel} {i + 1}
                </p>
                {g.fields.map((f) =>
                  f.kind === "variant" ? (
                    <VariantField
                      key={f.key}
                      field={f}
                      idPrefix={`${idPrefix}-${g.key}-${i}`}
                      value={m[f.key]}
                      error={errors[`group:${g.key}:${i}:${f.key}`]}
                      onChange={(v) => setMember(g.key, i, f.key, v)}
                      isAvailable={() => true}
                    />
                  ) : (
                    <CustomField
                      key={f.key}
                      field={f}
                      idPrefix={`${idPrefix}-${g.key}-${i}`}
                      value={m[f.key]}
                      error={errors[`group:${g.key}:${i}:${f.key}`]}
                      onChange={(v) => setMember(g.key, i, f.key, v)}
                      onBusy={(k, busy) => onBusy(`${g.key}:${i}:${k}`, busy)}
                    />
                  )
                )}
              </div>
            ))}
            <div className={styles.memberActions}>
              {members.length < g.max ? (
                <button type="button" className={styles.linkButton} onClick={() => resizeGroup(g, 1)}>
                  + Adaugă {g.itemLabel.toLowerCase()}
                </button>
              ) : null}
              {members.length > g.min ? (
                <button type="button" className={styles.linkButton} onClick={() => resizeGroup(g, -1)}>
                  Elimină ultimul
                </button>
              ) : null}
            </div>
          </div>
        );
      })}

      {quote?.failed && quote.messages?.[0] ? <p className={styles.fieldError}>{quote.messages[0]}</p> : null}

      <div className={styles.buyRow}>
        <div className={styles.qty} role="group" aria-label="Cantitate">
          <button type="button" aria-label="Scade cantitatea" disabled={qty <= 1} onClick={() => setQty((q) => Math.max(1, q - 1))}>
            −
          </button>
          <input
            type="number"
            inputMode="numeric"
            min={1}
            max={qtyMax}
            value={qty}
            aria-label="Cantitate"
            onChange={(e) => setQty(Math.min(qtyMax, Math.max(1, Number.parseInt(e.target.value, 10) || 1)))}
          />
          <button type="button" aria-label="Crește cantitatea" disabled={qty >= qtyMax} onClick={() => setQty((q) => Math.min(qtyMax, q + 1))}>
            +
          </button>
        </div>
        <button
          type="button"
          className={styles.cartButton}
          disabled={status.busy || uploading || maxQty === 0}
          onClick={() => addToCart()}
          data-testid="sf-add-to-cart"
        >
          {status.busy ? "Se verifică…" : uploading ? "Se încarcă fotografia…" : maxQty === 0 ? "Indisponibil" : "Adaugă în coș"}
        </button>
      </div>
      {Number.isInteger(maxQty) && maxQty > 0 && maxQty < 99 ? (
        <p className={styles.cartNote}>{maxQty === 1 ? "Ultima bucată disponibilă." : `${maxQty} bucăți disponibile.`}</p>
      ) : null}

      {status.message ? (
        <p className={status.tone === "ok" ? styles.addedNote : styles.fieldError} role={status.tone === "ok" ? "status" : "alert"} data-testid="sf-add-status">
          {status.message}
          {status.tone === "ok" ? (
            <>
              {" "}
              <a href={paths.cart}>Vezi coșul</a>
            </>
          ) : null}
        </p>
      ) : null}
      {quantityPrompt ? (
        <CustomizationQuantityPrompt
          photoCount={quantityPrompt.photoCount}
          qty={quantityPrompt.qty}
          unitPrice={Number.isInteger(quote?.unitPriceCents) ? quote.unitPriceCents / 100 : undefined}
          formatPrice={(value) => formatCents(Math.round(value * 100))}
          onChooseCount={(count) => {
            setQuantityPrompt(null);
            setQty(count);
            addToCart({ confirmedQty: count });
          }}
          onKeepQty={(count) => {
            setQuantityPrompt(null);
            addToCart({ confirmedQty: count });
          }}
          onClose={() => setQuantityPrompt(null)}
        />
      ) : null}
      {preview ? <p className={styles.cartNote}>Previzualizare: coșul de test este separat de coșul clienților și nu creează comenzi.</p> : null}
      {!cart.persisted ? <p className={styles.cartNote}>Browserul nu permite păstrarea coșului: produsele rămân doar cât timp pagina este deschisă.</p> : null}
    </div>
  );
}
