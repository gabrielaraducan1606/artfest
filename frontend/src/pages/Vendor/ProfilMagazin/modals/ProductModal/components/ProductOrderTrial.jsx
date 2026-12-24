// „Încearcă produsul ca un client”: furnizorul alege variantele, completează personalizarea și verifică
// dacă produsul poate fi adăugat în coș. Prețul instant = regula coșului; verificarea completă (personalizare,
// stoc, stoc pe variante) = serverul, doar citire. Nu se creează coș, comenzi sau rezervări.
import { useMemo, useState } from "react";

import { api } from "../../../../../../lib/api";
import styles from "../../../components/css/ProductModal.module.css";
import {
  TRIAL_PHOTO_PLACEHOLDER,
  formatLei,
  isPhotoField,
  trialFields,
  trialIssueTarget,
  trialPrice,
  trialRequestBody,
} from "../../../../../../utils/productOrderTrial.js";

function CustomInput({ field, value, onChange, id }) {
  const type = String(field.type || "text").toLowerCase();
  if (isPhotoField(field)) {
    return (
      <label className={styles.trialCheck}>
        <input type="checkbox" checked={!!value} onChange={(e) => onChange(e.target.checked ? TRIAL_PHOTO_PLACEHOLDER : "")} />
        Simulez o fotografie atașată (nu se încarcă nimic)
      </label>
    );
  }
  if (type === "select") {
    const options = Array.isArray(field.options) ? field.options : [];
    return (
      <select id={id} className={styles.input} value={value || ""} onChange={(e) => onChange(e.target.value)}>
        <option value="">Alege…</option>
        {options.map((o, i) => {
          const v = typeof o === "object" ? String(o?.value ?? o?.label ?? "") : String(o);
          const l = typeof o === "object" ? String(o?.label ?? o?.value ?? "") : String(o);
          return <option key={v || i} value={v}>{l}</option>;
        })}
      </select>
    );
  }
  if (type === "textarea") {
    return <textarea id={id} className={styles.textarea} rows={2} value={value || ""} onChange={(e) => onChange(e.target.value)} />;
  }
  return <input id={id} className={styles.input} type={type === "date" ? "date" : type === "number" ? "number" : "text"} value={value || ""} onChange={(e) => onChange(e.target.value)} />;
}

// endpoint: implicit cel al vânzătorului; Adminul folosește /api/admin/products/:id/order-simulation
export default function ProductOrderTrial({ form, productId = null, onResolve, endpoint = "/api/vendors/products/order-simulation" }) {
  const fields = useMemo(() => trialFields(form), [form]);
  const [selectedOptions, setSelectedOptions] = useState({});
  const [customAnswers, setCustomAnswers] = useState({});
  const [members, setMembers] = useState({}); // groupKey -> [{ fieldKey: value }]
  const [qty, setQty] = useState(1);
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const groupAnswers = useMemo(() => {
    const out = {};
    for (const g of fields.groups) {
      const list = members[g.key] || Array.from({ length: g.min }, () => ({}));
      out[g.key] = list;
    }
    return out;
  }, [fields.groups, members]);

  const choice = { selectedOptions, customAnswers, repeatedGroupAnswers: groupAnswers, qty };
  const price = trialPrice(form, choice);
  const changed = () => setResult(null);

  async function check() {
    setBusy(true);
    setError("");
    try {
      const r = await api(endpoint, { method: "POST", body: trialRequestBody(form, choice, productId) });
      setResult(r);
    } catch (e) {
      setError(e?.data?.message || e?.message || "Verificarea nu a reușit.");
    } finally {
      setBusy(false);
    }
  }

  const setMember = (groupKey, index, fieldKey, value) => {
    setMembers((cur) => {
      const list = [...(cur[groupKey] || groupAnswers[groupKey] || [])];
      list[index] = { ...(list[index] || {}), [fieldKey]: value };
      return { ...cur, [groupKey]: list };
    });
    changed();
  };

  const resize = (group, count) => {
    const n = Math.max(group.min, Math.min(group.max, Number.parseInt(count, 10) || 0));
    setMembers((cur) => {
      const list = [...(cur[group.key] || groupAnswers[group.key] || [])].slice(0, n);
      while (list.length < n) list.push({});
      return { ...cur, [group.key]: list };
    });
    changed();
  };

  return (
    <div className={styles.fieldGroup} data-testid="product-order-trial">
      <strong className={styles.orderConfigTitle}>Încearcă produsul ca un client</strong>
      <p className={styles.tip}>
        Alege variantele și completează personalizarea exact ca un client, apoi verifică dacă produsul se poate adăuga în coș.
        Este doar o simulare: nu se creează coș sau comandă.
      </p>

      {fields.variants.map((v) => (
        <label key={v.key} className={styles.label}>
          {v.label}
          {v.required ? " *" : ""}
          <select
            className={styles.input}
            value={selectedOptions[v.key] || ""}
            onChange={(e) => {
              setSelectedOptions((cur) => ({ ...cur, [v.key]: e.target.value }));
              changed();
            }}
          >
            <option value="">{v.required ? "Alege…" : "Fără"}</option>
            {v.choices.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
                {c.priceDeltaCents ? ` (+${formatLei(c.priceDeltaCents)})` : ""}
              </option>
            ))}
          </select>
        </label>
      ))}

      {fields.custom.map((f) => (
        <div key={f.key} className={styles.label}>
          <span>
            {f.label || f.key}
            {f.required ? " *" : ""}
          </span>
          <CustomInput
            id={`trial-custom-${f.key}`}
            field={f}
            value={customAnswers[f.key]}
            onChange={(value) => {
              setCustomAnswers((cur) => ({ ...cur, [f.key]: value }));
              changed();
            }}
          />
        </div>
      ))}

      {fields.groups.map((g) => (
        <div key={g.key} className={styles.trialGroup}>
          <label className={styles.label}>
            Câte „{g.label}”? (între {g.min} și {g.max})
            <input className={styles.input} type="number" min={g.min} max={g.max} value={(groupAnswers[g.key] || []).length} onChange={(e) => resize(g, e.target.value)} />
          </label>
          {(groupAnswers[g.key] || []).map((member, index) => (
            <div key={index} className={styles.trialMember}>
              <small>
                {g.label} {index + 1}
              </small>
              {g.fields.map((f) =>
                f.variant ? (
                  <select key={f.key} className={styles.input} value={member[f.key] || ""} onChange={(e) => setMember(g.key, index, f.key, e.target.value)} aria-label={`${f.variant.label} (${g.label} ${index + 1})`}>
                    <option value="">{f.variant.label}…</option>
                    {f.variant.choices.map((c) => (
                      <option key={c.value} value={c.value}>{c.label}</option>
                    ))}
                  </select>
                ) : (
                  <CustomInput key={f.key} field={f} value={member[f.key]} onChange={(value) => setMember(g.key, index, f.key, value)} />
                )
              )}
            </div>
          ))}
        </div>
      ))}

      <label className={styles.label}>
        Cantitate
        <input
          className={styles.input}
          type="number"
          min={1}
          max={99}
          value={qty}
          onChange={(e) => {
            setQty(Math.max(1, Math.min(99, Number.parseInt(e.target.value, 10) || 1)));
            changed();
          }}
        />
      </label>

      <div className={styles.tip} aria-live="polite">
        Preț pe bucată: <strong>{formatLei(price.unitPriceCents)}</strong>
        {price.pricingSource === "COMBINATION_OVERRIDE" ? " (preț special pentru această combinație)" : price.variantDeltaCents ? ` (bază ${formatLei(price.basePriceCents)} + variante ${formatLei(price.variantDeltaCents)})` : ""}
        {qty > 1 ? ` · Total: ${formatLei(price.unitPriceCents * qty)}` : ""}
      </div>

      <button type="button" className={styles.primaryBtn} onClick={check} disabled={busy}>
        {busy ? "Se verifică…" : "Verifică dacă se poate adăuga în coș"}
      </button>

      {error ? <p className={styles.error} role="alert">{error}</p> : null}

      {result ? (
        <div className={result.canAddToCart ? styles.trialOk : styles.trialFail} role="status" data-testid="product-order-trial-result">
          <strong>
            {result.quoteOnly
              ? "Produs cu cerere de ofertă"
              : result.canAddToCart
                ? `Clientul poate adăuga produsul în coș: ${formatLei(result.price?.lineTotalCents)}`
                : "Clientul NU poate adăuga produsul în coș cu această configurație"}
          </strong>
          {(result.issues || []).length ? (
            <ul className={styles.trialIssues}>
              {result.issues.map((issue, i) => (
                <li key={i}>
                  <span>
                    {issue.scope === "configuration" ? "De corectat în produs: " : ""}
                    {issue.message}
                  </span>
                  {issue.scope === "configuration" && onResolve ? (
                    <button type="button" className={styles.linkBtn} onClick={() => onResolve(trialIssueTarget(issue))}>
                      Mergi la câmp
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
          {(result.notes || []).map((note, i) => (
            <p key={i} className={styles.tip}>{note}</p>
          ))}
        </div>
      ) : null}
    </div>
  );
}
