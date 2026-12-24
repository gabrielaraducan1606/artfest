import Modal from "../../../ui/Modal";
import styles from "../../../components/css/ProductModal.module.css";
import ProductOrderTrial from "./ProductOrderTrial.jsx";

function getSchemaFields(schema) {
  if (Array.isArray(schema)) {
    return schema;
  }

  if (Array.isArray(schema?.fields)) {
    return schema.fields;
  }

  return [];
}

function normalizeOrderMode(value) {
  if (value === "DIRECT") {
    return "READY_TO_BUY";
  }

  if (value === "CUSTOMIZABLE") {
    return "OPTIONS";
  }

  return value || "READY_TO_BUY";
}

function CustomFieldPreview({ field }) {
  const type = field.type || "text";

  if (type === "file") {
    return (
      <div className={styles.orderFieldCard}>
        <strong>{field.label}</strong>
        <div className={styles.tip}>
          📷 Buton „Încarcă fotografie”
        </div>
      </div>
    );
  }

  if (type === "date") {
    return (
      <div className={styles.orderFieldCard}>
        <strong>{field.label}</strong>
        <div className={styles.tip}>📅 zz/ll/aaaa</div>
      </div>
    );
  }

  return (
    <div className={styles.orderFieldCard}>
      <strong>{field.label}</strong>
      <div className={styles.tip}>
        {type === "textarea" ? "[ text mai lung ]" : "[ ______ ]"}
      </div>
    </div>
  );
}

/**
 * Previzualizare rapidă, în cuvinte simple, a ceea ce va vedea
 * clientul pe pagina produsului - NU publică nimic, doar arată
 * vendorului configurația curentă a formularului.
 */
export default function ProductClientPreviewModal({
  open,
  onClose,
  form,
  resolveProductImageUrl,
  productId = null,
  onResolve = null,
  // deschis peste fereastra Smart Listing (z-index 1000000)
  zIndex,
  // Adminul: simularea prin /api/admin/products/:id/order-simulation (implicit: ruta vânzătorului)
  trialEndpoint,
}) {
  if (!open) {
    return null;
  }

  const mode = normalizeOrderMode(form.orderMode);
  const quoteFields = getSchemaFields(form.quoteSchema);


  const mainImage =
    Array.isArray(form.images) && form.images.length
      ? form.images[0]
      : null;

  return (
  <Modal open={open} onClose={onClose} maxWidth={560} zIndex={zIndex}>
    <div className={styles.clientPreviewModal}>
      <div className={styles.clientPreviewHeader}>
        <h3 className={styles.clientPreviewTitle}>
          Așa va vedea clientul produsul
        </h3>

        <p className={styles.clientPreviewSubtitle}>
          Doar previzualizare - produsul nu este publicat.
        </p>
      </div>

      <div className={styles.clientPreviewBody}>
        {mainImage && (
          <img
            src={resolveProductImageUrl?.(mainImage) || mainImage}
            alt="Previzualizare produs"
            className={styles.clientPreviewImage}
          />
        )}

        <h4 className={styles.clientPreviewProductTitle}>
          {form.title?.trim() || "(fără titlu încă)"}
        </h4>

        <p className={styles.clientPreviewDescription}>
          {form.description?.trim() || "(fără descriere încă)"}
        </p>

        {mode === "QUOTE_ONLY" ? (
          <div className={styles.fieldGroup}>
            <strong className={styles.orderConfigTitle}>Preț</strong>
            <div className={styles.tip}>
              Clientul nu vede un preț - trimite o cerere, iar tu răspunzi cu o ofertă.
            </div>
          </div>
        ) : (
          // variantele, personalizarea și prețul: clientul le alege aici, prin regulile reale ale coșului
          <ProductOrderTrial form={form} productId={productId} onResolve={onResolve} {...(trialEndpoint ? { endpoint: trialEndpoint } : {})} />
        )}

        {mode === "QUOTE_ONLY" && (
          <div className={styles.fieldGroup}>
            <strong className={styles.orderConfigTitle}>
              Formular cerere ofertă
            </strong>

            <div className={styles.orderFieldsList}>
              {quoteFields.map((field) => (
                <CustomFieldPreview
                  key={field.key || field.id}
                  field={field}
                />
              ))}
            </div>
          </div>
        )}
      </div>

      <div className={styles.clientPreviewFooter}>
        <button
          type="button"
          className={styles.primaryBtn}
          onClick={onClose}
        >
          Am înțeles, închide previzualizarea
        </button>
      </div>
    </div>
  </Modal>
);
}
