// frontend/src/pages/vendor/OrderDetailsPage.jsx
import { useCallback, useEffect, useState } from "react";
import { useParams, Link, useNavigate, useLocation } from "react-router-dom";
import { api } from "../../../lib/api";
import {
  ArrowLeft,
  Loader2,
  ExternalLink,
  FileDown,
  Phone,
  Mail,
  MapPin,
  FileText,
  MessageSquare,
  PackageCheck,
  Send,
} from "lucide-react";
import styles from "./Orders.module.css";
import VendorReturnRequestsSection from "./VendorReturnRequestsSection.jsx";
import AwbPanel from "./components/AwbPanel.jsx";
import { AWB_GENERATION_ENABLED, COURIER_SOON_SHORT } from "../../../config/features.js";
import { isArtfestLabel } from "./utils/awbPanelLogic.js";
import { salesChannelLabel } from "./salesChannelView.js";
import VendorInvoiceActions from "../../../components/Invoicing/VendorInvoiceActions.jsx";

// curierat centralizat: fără programarea ridicării; „Generează AWB” duce la
// secțiunea „Livrare” (AwbPanel, #awb) cu previzualizarea datelor expedierii
const AWB_HINT = AWB_GENERATION_ENABLED
  ? "Verifică datele expedierii și generează AWB-ul"
  : COURIER_SOON_SHORT;
const INVOICE_ENABLED = false;

/*
 * Etichete de afișare pentru promoția câștigătoare pe linie
 * (ShipmentItem.discountSource) - nicio logică financiară.
 */
const PROMOTION_SOURCE_LABELS = {
  PRODUCT_OF_DAY: "Produsul zilei",
  ARTISAN_OF_WEEK: "Artizanul săptămânii",
  COLLECTION: "Colecție Artfest",
  CAMPAIGN: "Campanie magazin",
  DISCOUNT_CODE: "Cod de reducere",
};

/*
 * Sursa reală a reducerii pe o linie, din snapshot-ul stocat la
 * comandă (discountSource + discountCodeText) - ex. "Cod de reducere
 * EU9". Doar afișare.
 */
function formatPromotionSource(item) {
  const src = item?.discountSource;
  if (!src) return null;

  const label = PROMOTION_SOURCE_LABELS[src] || src;

  if (src === "DISCOUNT_CODE" && item.discountCodeText) {
    return `${label} ${item.discountCodeText}`;
  }

  return label;
}

/*
 * Sursele distincte ale reducerii, separat pe cine o finanțează
 * (platformDiscountAmount / vendorDiscountAmount stocate pe linie).
 */
function collectPromotionSources(items, amountField) {
  return [
    ...new Set(
      (items || [])
        .filter((it) => Number(it?.[amountField] || 0) > 0)
        .map(formatPromotionSource)
        .filter(Boolean)
    ),
  ];
}

function formatMoney(n) {
  const v = Number(n || 0);
  return new Intl.NumberFormat("ro-RO", {
    style: "currency",
    currency: "RON",
  }).format(v);
}

function formatDate(d) {
  try {
    const dt = new Date(d);
    return new Intl.DateTimeFormat("ro-RO", {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(dt);
  } catch {
    return d || "";
  }
}

function getObjectEntries(value) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value)
  ) {
    return [];
  }

  return Object.entries(value).filter(
    ([, itemValue]) => {
      if (
        itemValue === null ||
        itemValue === undefined
      ) {
        return false;
      }

      if (
        typeof itemValue === "string"
      ) {
        return itemValue.trim() !== "";
      }

      return true;
    }
  );
}

function readableValue(value) {
  if (
    value === null ||
    value === undefined
  ) {
    return "";
  }

  if (Array.isArray(value)) {
    return value
      .map(readableValue)
      .filter(Boolean)
      .join(", ");
  }

  if (typeof value === "object") {
    return (
      value.label ||
      value.value ||
      value.name ||
      JSON.stringify(value)
    );
  }

  return String(value);
}

function readableLabel(key) {
  return String(key || "")
    .replace(/[_-]+/g, " ")
    .replace(
      /\b\w/g,
      (letter) =>
        letter.toUpperCase()
    );
}

function isCustomizationImage(value) {
  if (typeof value !== "string") return false;

  const url = value.trim();
  if (!url) return false;

  return (
    /^(https?:\/\/|data:image\/|blob:)/i.test(url) ||
    url.includes("/customizations/") ||
    /\.(jpg|jpeg|png|webp|gif|heic|heif|bmp|tiff|avif)(\?.*)?$/i.test(url)
  );
}

/* URL-urile fotografiilor dintr-o valoare: string sau listă (toate imagini). */
function customizationImageList(value) {
  const list = Array.isArray(value) ? value : [value];
  return list.length > 0 && list.every(isCustomizationImage) ? list : [];
}

function ProductConfiguration({
  item,
  onPreviewImage,
}) {
  const optionEntries =
    getObjectEntries(
      item?.selectedOptions
    );

  const customEntries =
    getObjectEntries(
      item?.customAnswers
    );

  const repeatedEntries =
    getObjectEntries(
      item?.repeatedGroupAnswers
    );

  const hasAny =
    optionEntries.length > 0 ||
    customEntries.length > 0 ||
    repeatedEntries.length > 0;

  if (!hasAny) {
    return null;
  }

  return (
    <div
      style={{
        marginTop: 10,
        fontSize: 13,
        lineHeight: 1.5,
      }}
    >
      {optionEntries.length > 0 && (
        <div>
          <strong>
            Opțiuni
          </strong>

          {optionEntries.map(
            ([key, value]) => (
              <div
                key={`option-${key}`}
              >
                {readableLabel(key)}
                :{" "}
                {readableValue(value)}
              </div>
            )
          )}
        </div>
      )}

      {customEntries.length > 0 && (
        <div
          style={{
            marginTop:
              optionEntries.length
                ? 8
                : 0,
          }}
        >
          <strong>
            Personalizare
          </strong>

          {customEntries.map(
            ([key, value]) => {
              // o fotografie (string) sau mai multe (listă de URL-uri)
              const imageUrls =
                customizationImageList(value);
              const imageValue =
                imageUrls.length > 0;

              return (
                <div
                  key={`custom-${key}`}
                  style={
                    imageValue
                      ? {
                          display: "flex",
                          flexWrap: "wrap",
                          alignItems: "center",
                          gap: 8,
                          marginTop: 4,
                        }
                      : undefined
                  }
                >
                  <span>
                    {readableLabel(key)}:
                  </span>

                  {imageValue && imageUrls.length > 1 && (
                    <span>{imageUrls.length} fotografii</span>
                  )}

                  {imageValue ? imageUrls.map((url, photoIndex) => (
                    <button
                      key={url}
                      type="button"
                      onClick={() =>
                        onPreviewImage?.(url)
                      }
                      aria-label={`Deschide poza ${photoIndex + 1} pentru ${readableLabel(
                        key
                      )}`}
                      title="Deschide poza"
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                        padding: 0,
                        border: 0,
                        background: "transparent",
                        cursor: "zoom-in",
                        borderRadius: 8,
                      }}
                    >
                      <img
                        src={url}
                        alt={`Personalizare ${readableLabel(
                          key
                        )} ${photoIndex + 1}`}
                        loading="lazy"
                        decoding="async"
                        style={{
                          width: 54,
                          height: 54,
                          objectFit: "cover",
                          borderRadius: 8,
                          border:
                            "1px solid #e5e7eb",
                          display: "block",
                        }}
                      />
                    </button>
                  )) : (
                    <>
                      {" "}
                      {readableValue(value)}
                    </>
                  )}
                </div>
              );
            }
          )}
        </div>
      )}

      {repeatedEntries.length > 0 && (
        <div
          style={{
            marginTop:
              optionEntries.length ||
              customEntries.length
                ? 10
                : 0,
          }}
        >
          <strong>
            Detalii pentru fiecare membru
          </strong>

          {repeatedEntries.map(
            ([groupKey, members]) => {
              if (
                !Array.isArray(members)
              ) {
                return null;
              }

              return (
                <div
                  key={`group-${groupKey}`}
                >
                  {members.map(
                    (
                      member,
                      memberIndex
                    ) => {
                      const entries =
                        getObjectEntries(
                          member
                        );

                      if (
                        !entries.length
                      ) {
                        return null;
                      }

                      return (
                        <div
                          key={`${groupKey}-${memberIndex}`}
                          style={{
                            marginTop:
                              8,
                            padding:
                              "8px 10px",
                            border:
                              "1px solid rgba(0,0,0,0.08)",
                            borderRadius:
                              8,
                          }}
                        >
                          <div
                            style={{
                              fontWeight:
                                700,
                              marginBottom:
                                4,
                            }}
                          >
                            Membru{" "}
                            {memberIndex +
                              1}
                          </div>

                          {entries.map(
                            ([
                              key,
                              value,
                            ]) => {
                              const imageValue =
                                isCustomizationImage(
                                  value
                                );

                              return (
                                <div
                                  key={`${groupKey}-${memberIndex}-${key}`}
                                  style={
                                    imageValue
                                      ? {
                                          display:
                                            "flex",
                                          alignItems:
                                            "center",
                                          gap: 8,
                                          marginTop:
                                            4,
                                        }
                                      : undefined
                                  }
                                >
                                  <span>
                                    {readableLabel(
                                      key
                                    )}
                                    :
                                  </span>

                                  {imageValue ? (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        onPreviewImage?.(
                                          value
                                        )
                                      }
                                      aria-label={`Deschide poza pentru ${readableLabel(
                                        key
                                      )}`}
                                      title="Deschide poza"
                                      style={{
                                        display:
                                          "inline-flex",
                                        alignItems:
                                          "center",
                                        justifyContent:
                                          "center",
                                        padding: 0,
                                        border: 0,
                                        background:
                                          "transparent",
                                        cursor:
                                          "zoom-in",
                                        borderRadius:
                                          8,
                                      }}
                                    >
                                      <img
                                        src={value}
                                        alt={`Personalizare ${readableLabel(
                                          key
                                        )}`}
                                        style={{
                                          width: 54,
                                          height: 54,
                                          objectFit:
                                            "cover",
                                          borderRadius:
                                            8,
                                          border:
                                            "1px solid #e5e7eb",
                                          display:
                                            "block",
                                        }}
                                      />
                                    </button>
                                  ) : (
                                    <>
                                      {" "}
                                      {readableValue(
                                        value
                                      )}
                                    </>
                                  )}
                                </div>
                              );
                            }
                          )}
                        </div>
                      );
                    }
                  )}
                </div>
              );
            }
          )}
        </div>
      )}
    </div>
  );
}

/* 🔹 motive anulare – la fel ca în lista de comenzi */
const CANCEL_REASONS = [
  { value: "client_no_answer", label: "Clientul nu răspunde la telefon" },
  { value: "client_request", label: "Clientul a solicitat anularea" },
  { value: "stock_issue", label: "Produs indisponibil / stoc epuizat" },
  { value: "address_issue", label: "Adresă incompletă / imposibil de livrat" },
  { value: "payment_issue", label: "Probleme cu plata" },
  { value: "other", label: "Alt motiv" },
];

export default function OrderDetailsPage() {
  const { id } = useParams();
  const nav = useNavigate();
  const { hash } = useLocation();

  const [order, setOrder] = useState(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");

  // 🔹 facturare vendor
  const [billingReady, setBillingReady] = useState(false);
  const [billingLoading, setBillingLoading] = useState(true);
  const [billingError, setBillingError] = useState("");

  // „Generează AWB” din listă (/vendor/orders/:id#awb): duce la secțiunea „Livrare”
  const orderLoaded = !!order;
  useEffect(() => {
    if (hash !== "#awb" || !orderLoaded) return undefined;
    const t = setTimeout(() => {
      document.getElementById("awb")?.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 100);
    return () => clearTimeout(t);
  }, [hash, orderLoaded]);

  // 🔹 modale
  const [invoiceOrder, setInvoiceOrder] = useState(null);
  const [invoiceLoadingId, setInvoiceLoadingId] = useState(null);
  const [cancelOrder, setCancelOrder] = useState(null);
const [imagePreview, setImagePreview] = useState(null);

  // 🔹 Retragere din contract (audit 2026-09-23) - "Marchează procesată"
  const [closingWithdrawalId, setClosingWithdrawalId] = useState(null);
  const [withdrawalActionError, setWithdrawalActionError] = useState("");

useEffect(() => {
  if (!imagePreview) return;

  const previousOverflow =
    document.body.style.overflow;

  const handleKeyDown = (event) => {
    if (event.key === "Escape") {
      setImagePreview(null);
    }
  };

  document.body.style.overflow = "hidden";
  window.addEventListener(
    "keydown",
    handleKeyDown
  );

  return () => {
    document.body.style.overflow =
      previousOverflow;

    window.removeEventListener(
      "keydown",
      handleKeyDown
    );
  };
}, [imagePreview]);

  // 🔹 mesaje
  const [startingMessage, setStartingMessage] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setErr("");
    try {
      const res = await api(`/api/vendor/orders/${id}`);
      setOrder(res);
    } catch (e) {
      setErr(e?.message || "Nu am putut încărca comanda.");
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    load();
  }, [load]);

  /*
   * "Marchează procesată" (audit 2026-09-23) - STRICT administrativ,
   * marchează declarația (WithdrawalRequest) ca procesată. NU schimbă
   * Order.status/Shipment.status - acelea rămân acțiuni separate.
   */
  const handleCloseWithdrawal = useCallback(
    async (withdrawalId) => {
      if (!order?.id || closingWithdrawalId) return;

      setClosingWithdrawalId(withdrawalId);
      setWithdrawalActionError("");

      try {
        await api(
          `/api/vendor/orders/${order.id}/withdrawal/${withdrawalId}/close`,
          { method: "POST" }
        );

        await load();
      } catch (e) {
        setWithdrawalActionError(
          e?.message || "Nu am putut marca cererea ca procesată."
        );
      } finally {
        setClosingWithdrawalId(null);
      }
    },
    [order?.id, closingWithdrawalId, load]
  );

  // 🔹 Load billing vendor – minimul necesar ca să poți genera facturi
  useEffect(() => {
    let alive = true;
    async function run() {
      setBillingLoading(true);
      setBillingError("");
      try {
        const res = await api("/api/vendors/me/billing", {
          method: "GET",
        });
        const b = res?.billing || {};

        const hasMinBilling =
          b.legalType &&
          b.companyName &&
          b.cui &&
          b.regCom &&
          b.address &&
          b.iban &&
          b.bank &&
          b.email;

        if (!alive) return;
        setBillingReady(!!hasMinBilling);
        if (!hasMinBilling) {
          setBillingError(
            "Completează și salvează datele de facturare pentru a putea genera facturi."
          );
        }
      } catch {
        if (!alive) return;
        setBillingError(
          "Nu am putut încărca datele de facturare. Nu poți genera facturi acum."
        );
        setBillingReady(false);
      } finally {
        if (alive) setBillingLoading(false);
      }
    }

    run();
    return () => {
      alive = false;
    };
  }, []);

  if (loading) {
    return (
      <div className={styles.page}>
        <div className={styles.card}>
          <Loader2 className={styles.spin} /> Se încarcă…
        </div>
      </div>
    );
  }

  if (err) {
    return (
      <div className={styles.page}>
        <div className={styles.card}>
          <p className={styles.error}>{err}</p>
        </div>
      </div>
    );
  }

  if (!order) return null;

  const ship = order.shipment || {};
  const addr = order.shippingAddress || {};
  const items = order.items || [];
  const billingAddress =
  order.billingAddress || {};

const contactPerson =
  order.contactPerson || {};
  const priceBreakdown = order.priceBreakdown || null;
  const vf = order.vendorFinancials || priceBreakdown?.vendorFinancials || null;

  /*
   * Promoția câștigătoare pe linii - DOAR pentru afișare (snapshot-ul
   * discountSource/discountCodeText deja stocat pe ShipmentItem) -
   * niciun calcul nou.
   */
  const winningPromotionSources = [
    ...new Set(items.map(formatPromotionSource).filter(Boolean)),
  ];
  const platformFundedSources = collectPromotionSources(
    items,
    "platformDiscountAmount"
  );
  const vendorFundedSources = collectPromotionSources(
    items,
    "vendorDiscountAmount"
  );
  const hasPlatformPromotionCost =
    Number(vf?.platformSubsidyAmount || 0) > 0;

 const isCompany =
  order.customerType === "PJ" ||
  (
    !order.customerType &&
    (
      billingAddress.companyName ||
      billingAddress.companyCui ||
      addr.companyName ||
      addr.companyCui
    )
  );

  const paymentMethod =
    String(
      order?.paymentMethod ||
        ""
    )
      .trim()
      .toUpperCase();

  const paymentStatus =
    String(
      order?.paymentStatus ||
        ""
    )
      .trim()
      .toUpperCase();

  const isCardPayment =
    paymentMethod ===
    "CARD";

  const isPaid =
    paymentStatus ===
      "PAID" ||
    Boolean(
      order?.paidAt
    );

  const waitingForCardPayment =
    order?.waitingForCardPayment ===
    true;

  const canProcess =
    order?.canProcess !==
    false;

  const primaryThread =
    (order.messageThreads && order.messageThreads[0]) || null;

  /* ===== Handlere acțiuni ===== */

  // „Generează AWB”: secțiunea „Livrare” (previzualizare + confirmare)
  function openAwbSection() {
    document.getElementById("awb")?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function openInvoiceModal() {
    if (!INVOICE_ENABLED) return;

    if (!billingReady) {
      alert(
        "Pentru a genera facturi, te rugăm să completezi și să salvezi mai întâi datele de facturare."
      );
      return;
    }
    setInvoiceOrder(order);
  }

  async function handleInvoiceSaved() {
    setInvoiceLoadingId(order.id);
    try {
      await load();
    } catch {
      /* ignore */
    } finally {
      setInvoiceLoadingId(null);
    }
  }

  async function handleContactClient() {
    try {
      setStartingMessage(true);

      const res = await api(
        `/api/inbox/ensure-thread-from-order/${order.id}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
        }
      );

      if (!res?.threadId) {
        alert("Nu am putut crea conversația cu clientul.");
        return;
      }

      nav(`/mesaje?threadId=${res.threadId}`);
    } catch (e) {
      console.error("Eroare la pornirea conversației", e);
      alert("Nu am putut porni conversația cu clientul. Încearcă din nou.");
    } finally {
      setStartingMessage(false);
    }
  }

  return (
    <main className={styles.page}>
      {/* header */}
      <div className={styles.headerRow}>
        <button className={styles.secondaryBtn} onClick={() => nav(-1)}>
          <ArrowLeft size={16} /> Înapoi
        </button>

        <h1 className={styles.h1}>
          Comanda <code>{order.orderNumber || order.shortId || order.id}</code>
          {salesChannelLabel(order.salesChannel) && (
            <span className={styles.badge} title="Canalul de vânzare" style={{ marginLeft: 8, fontSize: "0.6em", verticalAlign: "middle" }}>
              {salesChannelLabel(order.salesChannel)}
            </span>
          )}
        </h1>

        <div className={styles.headerActions}>
          {/* Mesaje client */}
          <button
            className={styles.secondaryBtn}
            type="button"
            onClick={handleContactClient}
            disabled={startingMessage}
            title="Deschide conversația cu clientul"
          >
            {startingMessage ? (
              <>
                <Loader2 size={16} className={styles.spin} /> Deschide…
              </>
            ) : (
              <>
                <MessageSquare size={16} /> Mesaje
              </>
            )}
          </button>

          {/* AWB cu contul Artfest: fără programarea ridicării */}
          {(order.status === "preparing" || order.status === "confirmed") && !ship.manualShipment && (
            <button
              className={`${styles.primaryBtn} ${AWB_GENERATION_ENABLED ? "" : styles.courierUnavailableBtn}`}
              type="button"
              onClick={openAwbSection}
              disabled={!AWB_GENERATION_ENABLED || (!ship.awb && !canProcess)}
              aria-disabled={!AWB_GENERATION_ENABLED || (!ship.awb && !canProcess)}
              title={
                ship.awb
                  ? `AWB ${ship.awb}`
                  : waitingForCardPayment
                  ? "Clientul trebuie să finalizeze plata înainte să generezi AWB-ul."
                  : AWB_HINT
              }
            >
              <PackageCheck size={16} /> {ship.awb ? "AWB generat" : "Generează AWB"}
            </button>
          )}

          {/* Factură temporar indisponibilă */}
          {order.status !== "cancelled" && (
            <button
              className={styles.secondaryBtn}
              type="button"
              onClick={openInvoiceModal}
              disabled={true}
              title="Funcționalitate temporar indisponibilă"
            >
              {invoiceLoadingId ? (
                <>
                  <Loader2 size={16} className={styles.spin} /> Factură…
                </>
              ) : (
                <>
                  <FileText size={16} />{" "}
                  {order.invoiceNumber ? "Vezi factura" : "Factură"}
                </>
              )}
            </button>
          )}

          {/* Anulare comandă (new / preparing / confirmed) */}
          {["new", "preparing", "confirmed"].includes(order.status) &&
            (isCardPayment && isPaid ? (
              /*
               * CARD deja plătit - vendorul NU poate anula/refuza direct
               * (backend blochează cu card_refund_requires_admin, ca să
               * nu apară un reversal DB fără refund Stripe real). Nu
               * lăsăm acțiunea să pară un refund - buton dezactivat,
               * text explicit, fără niciun apel către Stripe.
               */
              <button
                className={styles.secondaryBtn}
                type="button"
                disabled
                title="Comanda este plătită cu cardul. Rambursarea trebuie procesată de Artfest."
              >
                Solicită rambursare
              </button>
            ) : (
              <button
                className={styles.secondaryBtn}
                type="button"
                onClick={() => setCancelOrder(order)}
                title="Anulează comanda"
              >
                Anulează
              </button>
            ))}

          {/* AWB & tracking existente (cu integrarea de curier pornită,
              eticheta Artfest și tracking-ul sunt în secțiunea „Curier / Livrare”) */}
          {ship.labelUrl && !(AWB_GENERATION_ENABLED && isArtfestLabel(ship)) && (
            <a
              className={styles.secondaryBtn}
              href={`/api/vendor/shipments/${ship.id}/label`}
              target="_blank"
              rel="noreferrer"
            >
              <FileDown size={16} /> Etichetă AWB
            </a>
          )}
          {ship.trackingUrl && !AWB_GENERATION_ENABLED && !ship.manualShipment && (
            <a
              className={styles.linkBtn}
              href={ship.trackingUrl}
              target="_blank"
              rel="noreferrer"
            >
              <ExternalLink size={16} /> Urmărește colet
            </a>
          )}
        </div>
      </div>

      {/*
        Secțiunea „Curier / Livrare” (AwbPanel): stările și acțiunile sunt
        decise în utils/awbPanelLogic.js (decideAwbPanelState) - conectare
        curier / adresă de ridicare / generare / AWB creat / verificare, plus
        expedierea fără integrare („Trimite fără integrare”, și cu flagul oprit).
      */}
      <AwbPanel
        shipment={ship}
        orderId={order.id}
        orderStatus={order.status}
        canProcess={canProcess && !waitingForCardPayment}
        onChanged={load}
      />

      <div className={styles.grid2}>
        {/* Client + facturare */}
        <section className={styles.card}>
          <h3>Client</h3>

          <div className={styles.kv}>
            <span>Nume</span>
            <strong>{addr.name || "—"}</strong>
          </div>

          <div className={styles.kv}>
            <span>
              <Phone size={14} />
            </span>
            {addr.phone ? (
              <a href={`tel:${addr.phone}`}>{addr.phone}</a>
            ) : (
              "—"
            )}
          </div>

          <div className={styles.kv}>
            <span>
              <Mail size={14} />
            </span>
            {addr.email ? (
              <a href={`mailto:${addr.email}`}>{addr.email}</a>
            ) : (
              "—"
            )}
          </div>

          <div className={styles.kv}>
            <span>
              <MapPin size={14} />
            </span>
            <div>
              {addr.street && <div>{addr.street}</div>}
              <div>
                {addr.city} {addr.postalCode && `(${addr.postalCode})`}
              </div>
              {addr.county && <div>{addr.county}</div>}
            </div>
          </div>

          {String(addr.notes || "").trim() && (
            <div className={styles.kv} data-testid="customer-notes">
              <span>Observații client</span>
              <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{String(addr.notes).trim()}</div>
            </div>
          )}

          <div className={styles.kv}>
            <span>Creată</span>
            <div>{formatDate(order.createdAt)}</div>
          </div>

          <div className={styles.kv}>
            <span>Status</span>
            <div>
              <span className={styles.badge}>
                {order.statusLabel || order.status}
              </span>
            </div>
          </div>

          <div className={styles.kv}>
            <span>Plată</span>

            <div>
              {paymentMethod === "COD" ? (
                <strong>
                  Ramburs
                </strong>
              ) : isCardPayment ? (
                <>
                  <strong>
                    Card online
                  </strong>

                  <div
                    className={styles.muted}
                    style={{
                      marginTop: 4,
                    }}
                  >
                    {isPaid
                      ? "Achitată"
                      : "În așteptarea plății"}
                  </div>
                </>
              ) : (
                "—"
              )}
            </div>
          </div>

          {waitingForCardPayment && (
            <div
              style={{
                marginTop: 10,
                padding: "10px 12px",
                borderRadius: 10,
                background:
                  "rgba(190, 140, 40, 0.08)",
                border:
                  "1px solid rgba(170, 120, 30, 0.24)",
              }}
            >
              <strong>
                Plata nu a fost încă finalizată.
              </strong>

              <div
                className={styles.muted}
                style={{
                  marginTop: 4,
                }}
              >
                Clientul trebuie să finalizeze plata cu cardul înainte să începi procesarea comenzii.
              </div>
            </div>
          )}

          {paymentMethod === "COD" &&
            order.deposit &&
            order.deposit.status !== "NOT_REQUESTED" && (
              <div
                style={{
                  marginTop: 10,
                  padding: "10px 12px",
                  borderRadius: 10,
                  background:
                    order.deposit.status === "PAID"
                      ? "rgba(42, 135, 75, 0.08)"
                      : order.deposit.status === "REFUNDED"
                      ? "rgba(153, 27, 27, 0.08)"
                      : "rgba(190, 140, 40, 0.08)",
                  border:
                    order.deposit.status === "PAID"
                      ? "1px solid rgba(42, 135, 75, 0.24)"
                      : order.deposit.status === "REFUNDED"
                      ? "1px solid rgba(153, 27, 27, 0.24)"
                      : "1px solid rgba(170, 120, 30, 0.24)",
                }}
              >
                <strong>
                  Avans:{" "}
                  {
                    {
                      PENDING: "solicitat, neplătit încă",
                      PAID: "plătit",
                      FAILED: "plată eșuată",
                      EXPIRED: "expirat",
                      REFUNDED: "rambursat",
                    }[order.deposit.status] || order.deposit.status
                  }
                </strong>

                <div
                  className={styles.muted}
                  style={{ marginTop: 4 }}
                >
                  Avans solicitat:{" "}
                  {order.deposit.requestedAmount != null
                    ? formatMoney(order.deposit.requestedAmount)
                    : "—"}
                  <br />
                  Avans plătit:{" "}
                  {order.deposit.paidAmount != null
                    ? formatMoney(order.deposit.paidAmount)
                    : "—"}
                  <br />
                  Rest de încasat la livrare:{" "}
                  {order.deposit.remainingCodAmount != null
                    ? formatMoney(order.deposit.remainingCodAmount)
                    : "—"}
                  {order.deposit.paidAt && (
                    <>
                      <br />
                      Avans plătit la:{" "}
                      {formatDate(order.deposit.paidAt)}
                    </>
                  )}
                </div>
              </div>
            )}

          {/* =====================================================
              RETRAGERE DIN CONTRACT (audit 2026-09-23)

              Secțiune persistentă - vendorul nu mai depinde STRICT de
              notificare/email. NU execută refund/cancel automat -
              doar afișează contextul (inclusiv avansul) și acțiunea
              "Marchează procesată" (WithdrawalRequest.status -> CLOSED,
              nu atinge Order/Shipment/depositStatus).
          ===================================================== */}

          {Array.isArray(order.withdrawalRequests) &&
            order.withdrawalRequests.length > 0 && (
              <div style={{ marginTop: 10 }}>
                {order.withdrawalRequests.map((wr) => {
                  const isClosed = wr.status === "CLOSED";

                  return (
                    <div
                      key={wr.id}
                      style={{
                        marginTop: 10,
                        padding: "10px 12px",
                        borderRadius: 10,
                        background: isClosed
                          ? "rgba(107, 114, 128, 0.08)"
                          : "rgba(190, 140, 40, 0.08)",
                        border: isClosed
                          ? "1px solid rgba(107, 114, 128, 0.24)"
                          : "1px solid rgba(170, 120, 30, 0.24)",
                      }}
                    >
                      <strong>
                        Clientul a trimis o solicitare de retragere din
                        contract
                      </strong>

                      <div className={styles.muted} style={{ marginTop: 4 }}>
                        Client: {wr.clientName || "—"}
                        {wr.contactEmail ? ` (${wr.contactEmail})` : ""}
                        <br />
                        Data: {formatDate(wr.submittedAt)}
                        <br />
                        Acoperă:{" "}
                        {wr.coversWholeOrder
                          ? "întreaga comandă"
                          : "doar livrarea ta din această comandă"}
                        <br />
                        Statusul cererii:{" "}
                        {
                          {
                            SUBMITTED: "transmisă",
                            FORWARDED_TO_VENDOR: "transmisă vânzătorului",
                            CLOSED: "procesată",
                          }[wr.status] || wr.status
                        }
                        <br />
                        Statusul comenzii: {order.status}
                      </div>

                      {wr.declarationText && (
                        <div
                          style={{
                            marginTop: 8,
                            padding: "8px 10px",
                            borderRadius: 8,
                            background: "rgba(255,255,255,0.6)",
                            fontSize: 13,
                            whiteSpace: "pre-line",
                          }}
                        >
                          {wr.declarationText}
                        </div>
                      )}

                      {order.deposit &&
                        order.deposit.status !== "NOT_REQUESTED" && (
                          <div
                            className={styles.muted}
                            style={{ marginTop: 8 }}
                          >
                            Avans:{" "}
                            {
                              {
                                PENDING: "solicitat, neplătit încă",
                                PAID: "plătit",
                                FAILED: "plată eșuată",
                                EXPIRED: "expirat",
                                REFUNDED: "rambursat",
                              }[order.deposit.status] || order.deposit.status
                            }{" "}
                            · Solicitat:{" "}
                            {order.deposit.requestedAmount != null
                              ? formatMoney(order.deposit.requestedAmount)
                              : "—"}{" "}
                            · Plătit:{" "}
                            {order.deposit.paidAmount != null
                              ? formatMoney(order.deposit.paidAmount)
                              : "—"}{" "}
                            · Rest COD:{" "}
                            {order.deposit.remainingCodAmount != null
                              ? formatMoney(order.deposit.remainingCodAmount)
                              : "—"}
                          </div>
                        )}

                      {order.deposit && order.deposit.status === "PAID" && (
                        <div
                          style={{
                            marginTop: 8,
                            fontWeight: 700,
                            color: "#991b1b",
                          }}
                        >
                          Există un avans achitat. Rambursarea poate fi
                          necesară înainte de anularea comenzii.
                        </div>
                      )}

                      {!isClosed && (
                        <div style={{ marginTop: 10 }}>
                          <button
                            type="button"
                            className={styles.secondaryBtn}
                            disabled={closingWithdrawalId === wr.id}
                            onClick={() => handleCloseWithdrawal(wr.id)}
                          >
                            {closingWithdrawalId === wr.id
                              ? "Se procesează…"
                              : "Marchează procesată"}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}

                {withdrawalActionError && (
                  <div
                    className={styles.muted}
                    style={{ marginTop: 6, color: "#991b1b" }}
                  >
                    {withdrawalActionError}
                  </div>
                )}
              </div>
            )}

          {/* Cereri de retur (ReturnRequest) - gestionate de vânzător */}
          <VendorReturnRequestsSection order={order} onChanged={load} />

          {primaryThread && primaryThread.internalNote && (
            <div className={styles.kv}>
              <span>
                <FileText size={14} />
              </span>
              <div className={styles.internalNoteBox}>
                <div className={styles.internalNoteLabel}>Notă internă lead</div>
                <div>{primaryThread.internalNote}</div>
              </div>
            </div>
          )}

          {isCompany && (
  <>
    <div
      style={{
        marginTop: 12,
        marginBottom: 4,
        fontWeight: 600,
      }}
    >
      Facturare pe firmă
    </div>

    <div className={styles.kv}>
      <span>Denumire firmă</span>
      <strong>
        {billingAddress.companyName ||
          addr.companyName ||
          "—"}
      </strong>
    </div>

    <div className={styles.kv}>
      <span>CUI</span>
      <strong>
        {billingAddress.companyCui ||
          addr.companyCui ||
          "—"}
      </strong>
    </div>

    {(
      billingAddress.companyRegCom ||
      addr.companyRegCom
    ) && (
      <div className={styles.kv}>
        <span>Nr. Reg. Comerțului</span>
        <strong>
          {billingAddress.companyRegCom ||
            addr.companyRegCom}
        </strong>
      </div>
    )}

    {(billingAddress.street ||
      billingAddress.city ||
      billingAddress.county) && (
      <div className={styles.kv}>
        <span>Adresă facturare</span>

        <div>
          {billingAddress.street && (
            <div>
              {billingAddress.street}
            </div>
          )}

          <div>
            {billingAddress.city}

            {billingAddress.postalCode
              ? ` (${billingAddress.postalCode})`
              : ""}
          </div>

          {billingAddress.county && (
            <div>
              {billingAddress.county}
            </div>
          )}
        </div>
      </div>
    )}

    {(
      contactPerson.name ||
      contactPerson.email ||
      contactPerson.phone
    ) && (
      <>
        <div
          style={{
            marginTop: 12,
            marginBottom: 4,
            fontWeight: 600,
          }}
        >
          Persoană de contact
        </div>

        {contactPerson.name && (
          <div className={styles.kv}>
            <span>Nume</span>
            <strong>
              {contactPerson.name}
            </strong>
          </div>
        )}

        {contactPerson.phone && (
          <div className={styles.kv}>
            <span>Telefon</span>

            <a
              href={`tel:${contactPerson.phone}`}
            >
              {contactPerson.phone}
            </a>
          </div>
        )}

        {contactPerson.email && (
          <div className={styles.kv}>
            <span>Email</span>

            <a
              href={`mailto:${contactPerson.email}`}
            >
              {contactPerson.email}
            </a>
          </div>
        )}
      </>
    )}
  </>
)}

          {billingError && !billingLoading && (
            <p className={styles.muted} style={{ marginTop: 8 }}>
              {billingError}
            </p>
          )}
        </section>

        {/* Transport */}
        <section className={styles.card}>
          <h3>Transport</h3>

          <div className={styles.kv}>
            <span>Curier</span>
            <div>{ship.courierProvider || "—"}</div>
          </div>

          <div className={styles.kv}>
            <span>AWB</span>
            <div>{ship.awb || "—"}</div>
          </div>

          {/* curierat centralizat: fără programarea ridicării - rândul apare doar
              pentru expedierile vechi care au deja o ridicare programată */}
          {ship.pickupDate && (
          <div className={styles.kv}>
            <span>Ridicare</span>
            <div>
              {new Date(ship.pickupDate).toLocaleDateString("ro-RO", {
                weekday: "long",
                day: "2-digit",
                month: "long",
              })}
              {ship.pickupSlotStart && ship.pickupSlotEnd && (
                <>
                  {" "}
                  ·{" "}
                  {new Date(ship.pickupSlotStart).toLocaleTimeString("ro-RO", {
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                  –
                  {new Date(ship.pickupSlotEnd).toLocaleTimeString("ro-RO", {
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                </>
              )}
            </div>
          </div>
          )}

          <div className={styles.kv}>
            <span>Dimensiuni</span>
            <div>
              {ship.parcels ? `${ship.parcels} col.` : "—"}
              {ship.weightKg ? ` · ${ship.weightKg} kg` : ""}
              {ship.lengthCm && ship.widthCm && ship.heightCm
                ? ` · ${ship.lengthCm}x${ship.widthCm}x${ship.heightCm} cm`
                : ""}
            </div>
          </div>
        </section>
      </div>

      {/* Produse */}
      <section className={styles.card}>
        <h3>Produse</h3>
        <div className={styles.tableWrap}>
          <table className={styles.table}>
           <thead>
  <tr>
    <th>Produs</th>
    <th>Cant.</th>
    <th>Preț unitar</th>
    <th>Total linie</th>
  </tr>
</thead>

<tbody>
  {items.map((it) => (
    <tr key={it.id}>
      <td>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 12,
          }}
        >
          {it.image && (
            <img
              src={it.image}
              alt={it.title}
              onClick={() => setImagePreview(it.image)}
              style={{
                width: 60,
                height: 60,
                objectFit: "cover",
                borderRadius: 8,
                border: "1px solid #e5e7eb",
                flexShrink: 0,
                cursor: "zoom-in",
              }}
            />
          )}

          <div>
  <div>{it.title}</div>

  <ProductConfiguration
    item={it}
    onPreviewImage={setImagePreview}
  />
</div>
        </div>
      </td>

      <td>{it.qty}</td>

      <td>
  {it.hasDiscount &&
  it.originalPrice != null &&
  Number(it.originalPrice) >
    Number(it.price) ? (
    <>
      <div
        style={{
          textDecoration:
            "line-through",
          color:
            "#9ca3af",
          fontSize:
            13,
        }}
      >
        {formatMoney(
          it.originalPrice
        )}
      </div>

      <div
        style={{
          fontWeight:
            700,
        }}
      >
        {formatMoney(
          it.price
        )}
      </div>

      {Number(
        it.discountPercent
      ) > 0 && (
        <div
          style={{
            marginTop:
              2,
            fontSize:
              12,
            color:
              "#16a34a",
            fontWeight:
              600,
          }}
        >
          −
          {
            it.discountPercent
          }
          %
        </div>
      )}
    </>
  ) : (
    formatMoney(
      it.price
    )
  )}
</td>

<td>
  {formatMoney(
    Number(
      it.price
    ) *
      Number(
        it.qty
      )
  )}
</td>
    </tr>
  ))}
</tbody>
          </table>
        </div>
      </section>

      {/* Calcul financiar */}
      <section className={styles.card}>
        <h3>Calcul financiar</h3>

        {vf?.isPartiallyRefunded && (
          <div className={styles.muted} role="status" style={{ marginBottom: 10 }}>
            Retur parțial: baza de calcul, comisionul net și netul magazinului sunt afișate după scăderea
            produselor returnate. Celelalte valori descriu comanda inițială.
          </div>
        )}
        {vf?.isReversed && (
          <div
            role="status"
            style={{
              marginBottom: 10,
              padding: "10px 14px",
              borderRadius: 10,
              background: "#fef2f2",
              border: "1px solid #fecaca",
              color: "#991b1b",
              fontSize: 13,
              fontWeight: 600,
            }}
          >
            Comandă returnată/refuzată — sumele de mai jos sunt deja
            reversate (comision și net = 0 pentru partea afectată), nu mai
            sunt datorate sau încasate.
          </div>
        )}

        {vf && (
          <div className={styles.totalBar} style={{ marginBottom: 10 }}>
            <div>
              Valoare produse: <strong>{formatMoney(vf.commissionBaseGross)}</strong>
            </div>

            {(Number(vf.platformDiscountGross) > 0 ||
              Number(vf.vendorDiscountGross) > 0) && (
              <div>
                Reducere totală:{" "}
                <strong>
                  −
                  {formatMoney(
                    Number(vf.platformDiscountGross || 0) +
                      Number(vf.vendorDiscountGross || 0)
                  )}
                </strong>
                <div className={styles.muted}>
                  Artfest suportă: {formatMoney(vf.platformDiscountGross)} ·
                  Magazinul suportă: {formatMoney(vf.vendorDiscountGross)}
                </div>
              </div>
            )}
          </div>
        )}

        <div className={styles.totalBar}>
          <div>
            Produsele tale: <strong>{formatMoney(order.subtotal)}</strong>
            {priceBreakdown?.items && (
              <div className={styles.muted}>
                {formatMoney(priceBreakdown.items.net)} fără TVA +{" "}
                {formatMoney(priceBreakdown.items.vat)} TVA
              </div>
            )}
          </div>

          {vf && (
            <>
              <div>
                Tip comision:{" "}
                <strong>
                  {vf.isMixedCommission
                    ? "Comision mixt"
                    : vf.commissionSource === "vendor_collection_own_sale"
                    ? "Comision colecție / Vânzare proprie"
                    : vf.commissionSource === "vendor_referral_own_sale"
                    ? "Comision promoțional / Vânzare proprie"
                    : vf.commissionSource === "campaign"
                    ? "Comision promoțional"
                    : "Comision standard"}
                  {!vf.isMixedCommission &&
                  vf.commissionSource === "campaign" &&
                  vf.campaignName
                    ? ` (Campanie: ${vf.campaignName})`
                    : ""}
                </strong>
                {vf.isMixedCommission && (
                  <div className={styles.muted}>
                    Doar o parte din produsele acestei comenzi sunt
                    eligibile pentru campania ta
                    {vf.campaignName ? ` „${vf.campaignName}"` : ""} - restul
                    rămân pe comisionul standard al planului.
                  </div>
                )}
              </div>

              {winningPromotionSources.length > 0 && (
                <div>
                  Promoție:{" "}
                  <strong>{winningPromotionSources.join(", ")}</strong>
                </div>
              )}

              {Number(vf.platformDiscountGross) > 0 && (
                <div>
                  Reducere finanțată de Artfest:{" "}
                  <strong>{formatMoney(vf.platformDiscountGross)}</strong>
                  <div className={styles.muted}>
                    {platformFundedSources.length > 0
                      ? `Sursă: ${platformFundedSources.join(", ")}. `
                      : ""}
                    Cost de marketing suportat de Artfest - nu modifică
                    procentul de comision.
                  </div>
                </div>
              )}

              {Number(vf.vendorDiscountGross) > 0 && (
                <div>
                  Reducere suportată de magazin:{" "}
                  <strong>{formatMoney(vf.vendorDiscountGross)}</strong>
                  {vendorFundedSources.length > 0 && (
                    <div className={styles.muted}>
                      Sursă: {vendorFundedSources.join(", ")}
                    </div>
                  )}
                </div>
              )}

              <div>
                Bază de calcul comision (fără TVA):{" "}
                <strong>{formatMoney(vf.itemsNet)}</strong>
                <div className={styles.muted}>Comisionul se aplică pe NET</div>
              </div>

              {!vf.isMixedCommission && vf.commissionSource === "plan" && (
                <div>
                  Comision standard Artfest:{" "}
                  <strong>
                    {((vf.baseCommissionBps || 0) / 100).toFixed(2)}%
                  </strong>
                </div>
              )}

              {!vf.isMixedCommission && vf.commissionSource !== "plan" && (
                <div>
                  Procent comision Artfest:{" "}
                  <strong>{((vf.commissionBps || 0) / 100).toFixed(2)}%</strong>
                  {vf.commissionSource === "vendor_referral_own_sale" && (
                    <div className={styles.muted}>
                      Rata de comision pentru vânzare proprie - nu se schimbă
                      dacă produsul are și o promoție homepage (Produsul
                      zilei / Artizanul săptămânii), acelea afectează doar
                      reducerea, nu comisionul.
                    </div>
                  )}
                  {vf.commissionSource === "vendor_collection_own_sale" && (
                    <div className={styles.muted}>
                      Rata de comision pentru produsul tău cumpărat din
                      propria colecție - nu depinde de reducerea colecției
                      (poate fi 0% sau orice procent ai setat, suportat de
                      tine) și nu se schimbă dacă produsul are și o
                      promoție homepage (Produsul zilei / Artizanul
                      săptămânii).
                    </div>
                  )}
                </div>
              )}

              {vf.isMixedCommission && Array.isArray(vf.commissionGroups) && (
                <div>
                  Procent comision Artfest: <strong>mixt</strong>
                  <div className={styles.muted}>
                    {vf.commissionGroups.map((g) => (
                      <div key={g.label}>
                        {g.label === "campaign"
                          ? `Produse din campania ta${
                              vf.campaignName ? ` (${vf.campaignName})` : ""
                            }`
                          : "Restul produselor (comision standard)"}
                        : {(g.commissionBps / 100).toFixed(2)}% ·{" "}
                        {g.itemCount} {g.itemCount === 1 ? "produs" : "produse"}{" "}
                        · {formatMoney(g.itemsAfterDiscount)}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {vf.commissionAmount != null && (
                <div>
                  Comision Artfest calculat:{" "}
                  <strong>{formatMoney(vf.commissionAmount)}</strong>
                  <div className={styles.muted}>
                    Procentul de comision × baza de calcul (fără TVA)
                  </div>
                </div>
              )}

              {hasPlatformPromotionCost && (
                <div>
                  Reducere suportată de Artfest:{" "}
                  <strong>{formatMoney(vf.platformSubsidyAmount)}</strong>
                  <div className={styles.muted}>
                    {Number(vf.commissionNet) < 0
                      ? "Reducerea finanțată de Artfest depășește comisionul. Diferența (comisionul net negativ) ți se scade din următoarele comisioane."
                      : "Suma, fără TVA, scăzută din comisionul calculat pentru reducerea finanțată de Artfest."}
                  </div>
                </div>
              )}

              <div>
                {hasPlatformPromotionCost
                  ? "Comision net Artfest: "
                  : "Valoare comision Artfest: "}
                <strong>{formatMoney(vf.commissionNet)}</strong>
              </div>

              <div>
                Net magazin: <strong>{formatMoney(vf.vendorNetBeforeShipping)}</strong>
                <div className={styles.muted}>Produse fără TVA − comision</div>
              </div>
            </>
          )}
        </div>

        <div className={styles.totalBar} style={{ marginTop: 10 }}>
          <div>
            Transport: <strong>{formatMoney(order.shippingTotal)}</strong>
          </div>
          <div>
            Total comandă: <strong>{formatMoney(order.total)}</strong>
          </div>
        </div>
      </section>

      {/* Info lead din inbox */}
      <section className={styles.card}>
        <h3>Note interne &amp; follow-up</h3>

        {!primaryThread && (
          <div className={styles.info}>
            Nu există note interne pentru această comandă.
          </div>
        )}

        {primaryThread && (
          <>
            <div className={styles.kv}>
              <span>
                <FileText size={14} />
              </span>
              <div className={styles.internalNoteBox}>
                <div className={styles.internalNoteLabel}>
                  Notă internă lead
                </div>
                <div>
                  {primaryThread.internalNote || "Fără notă internă."}
                </div>
              </div>
            </div>

            <div className={styles.kv}>
              <span>Status lead</span>
              <div>
                <span className={styles.badge}>
                  {primaryThread.leadStatus || "NECUNOSCUT"}
                </span>
              </div>
            </div>

            {primaryThread.followUpAt && (
              <div className={styles.kv}>
                <span>Follow-up</span>
                <div>
                  {new Date(primaryThread.followUpAt).toLocaleString("ro-RO", {
                    dateStyle: "medium",
                    timeStyle: "short",
                  })}
                </div>
              </div>
            )}
          </>
        )}
      </section>

      <div className={styles.footerActions}>
        <Link className={styles.secondaryBtn} to="/vendor/orders">
          <ArrowLeft size={16} /> Înapoi la listă
        </Link>
      </div>

      {/* ===== Modale ===== */}

      {invoiceOrder && INVOICE_ENABLED && (
        <InvoiceModal
          order={invoiceOrder}
          onClose={() => setInvoiceOrder(null)}
          onSaved={handleInvoiceSaved}
        />
      )}

      {cancelOrder && (
        <CancelOrderModal
          order={cancelOrder}
          onClose={() => setCancelOrder(null)}
          onCancelled={(payload) => {
            setOrder((prev) =>
              prev
                ? {
                    ...prev,
                    status: "cancelled",
                    statusLabel: "Anulată",
                    cancelReason: payload.cancelReason,
                    cancelReasonNote: payload.cancelReasonNote,
                  }
                : prev
            );
            setCancelOrder(null);
          }}
        />
      )}
      {imagePreview && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Previzualizare imagine"
          onMouseDown={(event) => {
            if (
              event.target ===
              event.currentTarget
            ) {
              setImagePreview(null);
            }
          }}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(0,0,0,0.9)",
            zIndex: 999999,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 24,
          }}
        >
          <div
            onMouseDown={(event) =>
              event.stopPropagation()
            }
            style={{
              position: "relative",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              maxWidth: "95vw",
              maxHeight: "95vh",
            }}
          >
            <button
              type="button"
              onClick={() =>
                setImagePreview(null)
              }
              aria-label="Închide imaginea"
              title="Închide"
              style={{
                position: "absolute",
                top: 10,
                right: 10,
                zIndex: 2,
                width: 38,
                height: 38,
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                padding: 0,
                border: 0,
                borderRadius: "50%",
                background:
                  "rgba(0,0,0,0.76)",
                color: "#fff",
                fontSize: 24,
                lineHeight: 1,
                cursor: "pointer",
              }}
            >
              ×
            </button>

            <img
              src={imagePreview}
              alt="Imagine comandă"
              style={{
                maxWidth: "95vw",
                maxHeight: "95vh",
                objectFit: "contain",
                borderRadius: 12,
                display: "block",
              }}
            />
          </div>
        </div>
      )}
    </main>
  );
}

/* ===== Modal Factură ===== */

function InvoiceModal({ order, onClose, onSaved }) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");
  const [invoice, setInvoice] = useState(null);

  useEffect(() => {
    if (!order) return;
    let alive = true;

    async function loadInvoice() {
      setLoading(true);
      setErr("");
      try {
        const res = await api(`/api/vendor/orders/${order.id}/invoice`, {
          method: "GET",
        });

        const addr = order.shippingAddress || {};
        const isCompany = !!(addr.companyName || addr.companyCui);
        const defaultLegalType = isCompany ? "PJ" : "PF";

        if (res?.invoice) {
          const inv = res.invoice;
          const prevCustomer = inv.customer || {};
          const legalType = prevCustomer.legalType || defaultLegalType;

          const resolvedName = isCompany
            ? addr.companyName ||
              prevCustomer.name ||
              addr.name ||
              order.customerName ||
              ""
            : prevCustomer.name || addr.name || order.customerName || "";

          if (!alive) return;
          setInvoice({
            ...inv,
            customer: {
              ...prevCustomer,
              legalType,
              name: resolvedName,
              companyCui: prevCustomer.companyCui || addr.companyCui || "",
              companyRegCom:
                prevCustomer.companyRegCom || addr.companyRegCom || "",
              address:
                prevCustomer.address ||
                addr.address ||
                [addr.street, addr.city, addr.county, addr.postalCode]
                  .filter(Boolean)
                  .join(", "),
            },
          });
        } else {
          const baseCustomerAddress =
            addr.address ||
            [addr.street, addr.city, addr.county, addr.postalCode]
              .filter(Boolean)
              .join(", ");

          const legalType = defaultLegalType;

          if (!alive) return;
          setInvoice({
            series: "FA",
            number: "",
            issueDate: new Date().toISOString().slice(0, 10),
            dueDate: new Date().toISOString().slice(0, 10),
            currency: "RON",
            vendor: null,
            customer: {
              legalType,
              name:
                (isCompany && (addr.companyName || addr.name)) ||
                addr.name ||
                order.customerName ||
                "",
              email: order.customerEmail || addr.email || "",
              phone: order.customerPhone || addr.phone || "",
              companyCui: addr.companyCui || "",
              companyRegCom: addr.companyRegCom || "",
              address: baseCustomerAddress,
            },
            lines: Array.isArray(order.items)
              ? order.items.map((it) => ({
                  description: it.title,
                  qty: it.qty || 1,
                  unitPrice: it.price || 0,
                  vatRate: 19,
                }))
              : [
                  {
                    description: "Produse comandă",
                    qty: 1,
                    unitPrice: order.total || 0,
                    vatRate: 19,
                  },
                ],
            notes: "",
          });
        }
      } catch (e) {
        if (!alive) return;
        setErr(e?.message || "Nu am putut încărca draftul de factură.");
      } finally {
        if (alive) setLoading(false);
      }
    }

    loadInvoice();
    return () => {
      alive = false;
    };
  }, [order]);

  if (!order) return null;

  function updateHeaderField(field, value) {
    setInvoice((prev) => ({
      ...prev,
      [field]: value,
    }));
  }

  function updateCustomerField(field, value) {
    setInvoice((prev) => ({
      ...prev,
      customer: {
        ...(prev.customer || {}),
        [field]: value,
      },
    }));
  }

  function updateLine(index, field, value) {
    setInvoice((prev) => {
      const lines = Array.from(prev.lines || []);
      const line = { ...(lines[index] || {}) };
      if (field === "qty" || field === "unitPrice" || field === "vatRate") {
        line[field] = Number(value) || 0;
      } else {
        line[field] = value;
      }
      lines[index] = line;
      return { ...prev, lines };
    });
  }

  function addLine() {
    setInvoice((prev) => ({
      ...prev,
      lines: [
        ...(prev.lines || []),
        {
          description: "",
          qty: 1,
          unitPrice: 0,
          vatRate: 19,
        },
      ],
    }));
  }

  function removeLine(index) {
    setInvoice((prev) => ({
      ...prev,
      lines: (prev.lines || []).filter((_, i) => i !== index),
    }));
  }

  function computeTotals() {
    const lines = invoice?.lines || [];
    let baseTotal = 0;
    let vatTotal = 0;
    lines.forEach((ln) => {
      const qty = Number(ln.qty || 0);
      const price = Number(ln.unitPrice || 0);
      const vatRate = Number(ln.vatRate || 0);
      const base = qty * price;
      const vat = (base * vatRate) / 100;
      baseTotal += base;
      vatTotal += vat;
    });
    return {
      baseTotal,
      vatTotal,
      grandTotal: baseTotal + vatTotal,
    };
  }

  async function handleSaveAndSend(action = "issue") {
    if (!invoice) return;
    setSaving(true);
    setErr("");
    try {
      const res = await api(`/api/vendor/orders/${order.id}/invoice`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          invoice,
          sendEmail: action === "issue",
          action,
        }),
      });

      if (res?.draft) {
        setInvoice((prev) => ({ ...prev, status: "DRAFT", editable: true, issued: false }));
        setErr("Ciorna a fost salvată. Factura nu este încă emisă.");
        return;
      }

      if (res?.pdfUrl) {
        window.open(res.pdfUrl, "_blank");
      }

      onSaved?.(order.id);
      onClose?.();
    } catch (e) {
      setErr(e?.message || "Nu am putut salva sau trimite factura.");
    } finally {
      setSaving(false);
    }
  }

  const totals = invoice ? computeTotals() : null;
  const legalType = invoice?.customer?.legalType || "PF";

  return (
    <div className={styles.modalBackdrop} role="dialog" aria-modal="true">
      <div className={`${styles.modal} ${styles.invoiceModal}`}>
        <div className={styles.modalHead}>
          <h3>
            Factură pentru comanda{" "}
            <code>{order.orderNumber || order.shortId || order.id}</code>
          </h3>
          <button
            className={styles.iconBtn}
            onClick={onClose}
            aria-label="Închide"
          >
            ×
          </button>
        </div>

        <div className={styles.modalBody}>
          {loading && (
            <div style={{ padding: 16 }}>
              <Loader2 size={16} className={styles.spin} /> Se încarcă
              draftul de factură…
            </div>
          )}

          {!loading && invoice && (
            <>
              <fieldset className={styles.fieldset}>
                <legend>Detalii factură</legend>
                <div className={styles.grid3}>
                  <label>
                    Serie
                    <input
                      className={styles.input}
                      value={invoice.series || ""}
                      onChange={(e) =>
                        updateHeaderField("series", e.target.value)
                      }
                    />
                  </label>
                  <label>
                    Număr
                    <input
                      className={styles.input}
                      value={invoice.number || ""}
                      onChange={(e) =>
                        updateHeaderField("number", e.target.value)
                      }
                    />
                  </label>
                  <label>
                    Dată emitere
                    <input
                      type="date"
                      className={styles.input}
                      value={
                        invoice.issueDate ||
                        new Date().toISOString().slice(0, 10)
                      }
                      onChange={(e) =>
                        updateHeaderField("issueDate", e.target.value)
                      }
                    />
                  </label>
                </div>
                <div className={styles.grid3}>
                  <label>
                    Dată scadență
                    <input
                      type="date"
                      className={styles.input}
                      value={
                        invoice.dueDate ||
                        invoice.issueDate ||
                        new Date().toISOString().slice(0, 10)
                      }
                      onChange={(e) =>
                        updateHeaderField("dueDate", e.target.value)
                      }
                    />
                  </label>
                  <label>
                    Monedă
                    <input
                      className={styles.input}
                      value={invoice.currency || "RON"}
                      onChange={(e) =>
                        updateHeaderField("currency", e.target.value)
                      }
                    />
                  </label>
                  <label>
                    Notă pe factură (opțional)
                    <input
                      className={styles.input}
                      value={invoice.notes || ""}
                      onChange={(e) =>
                        updateHeaderField("notes", e.target.value)
                      }
                      placeholder="Ex: Vă mulțumim pentru comandă!"
                    />
                  </label>
                </div>
              </fieldset>

              <fieldset className={styles.fieldset}>
                <legend>Client</legend>

                <div className={styles.grid3}>
                  <label>
                    Tip client
                    <select
                      className={styles.select}
                      value={legalType}
                      onChange={(e) =>
                        updateCustomerField("legalType", e.target.value)
                      }
                    >
                      <option value="PF">Persoană fizică</option>
                      <option value="PJ">Persoană juridică</option>
                    </select>
                  </label>
                </div>

                <div className={styles.grid3}>
                  <label>
                    {legalType === "PJ"
                      ? "Denumire firmă"
                      : "Nume și prenume"}
                    <input
                      className={styles.input}
                      value={invoice.customer?.name || ""}
                      onChange={(e) =>
                        updateCustomerField("name", e.target.value)
                      }
                    />
                  </label>
                  <label>
                    Email
                    <input
                      className={styles.input}
                      value={invoice.customer?.email || ""}
                      onChange={(e) =>
                        updateCustomerField("email", e.target.value)
                      }
                    />
                  </label>
                  <label>
                    Telefon
                    <input
                      className={styles.input}
                      value={invoice.customer?.phone || ""}
                      onChange={(e) =>
                        updateCustomerField("phone", e.target.value)
                      }
                    />
                  </label>
                </div>

                {legalType === "PJ" && (
                  <div className={styles.grid3}>
                    <label>
                      CUI
                      <input
                        className={styles.input}
                        value={invoice.customer?.companyCui || ""}
                        onChange={(e) =>
                          updateCustomerField("companyCui", e.target.value)
                        }
                      />
                    </label>
                    <label>
                      Nr. Reg. Com.
                      <input
                        className={styles.input}
                        value={invoice.customer?.companyRegCom || ""}
                        onChange={(e) =>
                          updateCustomerField("companyRegCom", e.target.value)
                        }
                      />
                    </label>
                    <div />
                  </div>
                )}

                <label>
                  Adresă
                  <input
                    className={styles.input}
                    value={invoice.customer?.address || ""}
                    onChange={(e) =>
                      updateCustomerField("address", e.target.value)
                    }
                    placeholder={
                      legalType === "PJ"
                        ? "Adresă sediu (stradă, oraș, județ, cod poștal)"
                        : "Adresă livrare / domiciliu"
                    }
                  />
                </label>
              </fieldset>

              <fieldset className={styles.fieldset}>
                <legend>Produse / Servicii</legend>
                <div className={styles.tableWrap} style={{ maxHeight: 260 }}>
                  <table className={styles.table}>
                    <thead>
                      <tr>
                        <th>Descriere</th>
                        <th>Cant.</th>
                        <th>Preț unitar</th>
                        <th>TVA %</th>
                        <th>Total (cu TVA)</th>
                        <th></th>
                      </tr>
                    </thead>
                    <tbody>
                      {(invoice.lines || []).map((ln, idx) => {
                        const qty = Number(ln.qty || 0);
                        const unit = Number(ln.unitPrice || 0);
                        const vatRate = Number(ln.vatRate || 0);
                        const base = qty * unit;
                        const vat = (base * vatRate) / 100;
                        const total = base + vat;

                        return (
                          <tr key={idx}>
                            <td>
                              <input
                                className={styles.input}
                                value={ln.description || ""}
                                onChange={(e) =>
                                  updateLine(idx, "description", e.target.value)
                                }
                              />
                            </td>
                            <td>
                              <input
                                className={styles.input}
                                type="number"
                                min={0}
                                value={ln.qty ?? 0}
                                onChange={(e) =>
                                  updateLine(idx, "qty", e.target.value)
                                }
                              />
                            </td>
                            <td>
                              <input
                                className={styles.input}
                                type="number"
                                step="0.01"
                                min={0}
                                value={ln.unitPrice ?? 0}
                                onChange={(e) =>
                                  updateLine(idx, "unitPrice", e.target.value)
                                }
                              />
                            </td>
                            <td>
                              <input
                                className={styles.input}
                                type="number"
                                step="0.1"
                                min={0}
                                value={ln.vatRate ?? 0}
                                onChange={(e) =>
                                  updateLine(idx, "vatRate", e.target.value)
                                }
                              />
                            </td>
                            <td>{formatMoney(total)}</td>
                            <td>
                              <button
                                type="button"
                                className={styles.iconBtn}
                                onClick={() => removeLine(idx)}
                                title="Șterge linia"
                              >
                                ×
                              </button>
                            </td>
                          </tr>
                        );
                      })}

                      {(!invoice.lines || invoice.lines.length === 0) && (
                        <tr>
                          <td colSpan={6} className={styles.emptyCell}>
                            Nu există linii. Adaugă cel puțin una.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  style={{ marginTop: 8 }}
                  onClick={addLine}
                >
                  + Adaugă linie
                </button>
              </fieldset>

              {totals && (
                <div className={styles.fieldset} style={{ border: "none" }}>
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "flex-end",
                      gap: 16,
                      flexWrap: "wrap",
                    }}
                  >
                    <div>
                      <div>
                        Bază (fără TVA):{" "}
                        <strong>{formatMoney(totals.baseTotal)}</strong>
                      </div>
                      <div>
                        TVA total:{" "}
                        <strong>{formatMoney(totals.vatTotal)}</strong>
                      </div>
                      <div>
                        Total de plată:{" "}
                        <strong>{formatMoney(totals.grandTotal)}</strong>
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </>
          )}

          {err && <p className={styles.error}>{err}</p>}
        </div>

        {order?.id && (
          <VendorInvoiceActions orderId={order.id} invoice={invoice} onChanged={() => onSaved?.(order.id)} />
        )}

        <div className={styles.modalActions}>
          <button
            className={styles.secondaryBtn}
            onClick={onClose}
            disabled={saving}
          >
            Închide
          </button>
          {invoice?.issued ? (
            <p className={styles.muted} role="status">Factura a fost emisă și nu mai poate fi modificată.</p>
          ) : (
          <button
            className={styles.secondaryBtn}
            onClick={() => handleSaveAndSend("draft")}
            disabled={saving || loading || !invoice}
          >
            Salvează ciorna
          </button>
          )}
          <button
            className={styles.primaryBtn}
            onClick={() => handleSaveAndSend("issue")}
            disabled={saving || loading || !invoice || invoice?.issued}
          >
            {saving ? (
              <>
                <Loader2 size={16} className={styles.spin} /> Se salvează &
                trimite…
              </>
            ) : (
              <>
                <Send size={16} /> Emite factura
              </>
            )}
          </button>
        </div>
        <p className={styles.muted}>
          La salvare, factura va fi generată și trimisă pe email clientului (dacă
          backend-ul este configurat astfel).
        </p>
      </div>
    </div>
  );
}

/* ===== Modal Anulare Comandă ===== */

function CancelOrderModal({ order, onClose, onCancelled }) {
  const [reason, setReason] = useState("client_no_answer");
  const [otherReason, setOtherReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");

  async function handleSubmit() {
    if (!reason) return;

    const payload = {
      status: "cancelled",
      cancelReason: reason,
      cancelReasonNote: reason === "other" ? otherReason : "",
    };

    if (reason === "other" && !otherReason.trim()) {
      setErr("Te rugăm să completezi motivul anulării.");
      return;
    }

    setSaving(true);
    setErr("");
    try {
      await api(`/api/vendor/orders/${order.id}/status`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      onCancelled?.(payload);
    } catch (e) {
      setErr(
        e?.message || "Nu am putut anula comanda. Încearcă din nou."
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className={styles.modalBackdrop} role="dialog" aria-modal="true">
      <div className={styles.modal}>
        <div className={styles.modalHead}>
          <h3>
            Anulează comanda{" "}
            <code>{order.orderNumber || order.shortId || order.id}</code>
          </h3>
          <button
            className={styles.iconBtn}
            onClick={onClose}
            aria-label="Închide"
          >
            ×
          </button>
        </div>

        <div className={styles.modalBody}>
          <p className={styles.muted}>
            Comanda va fi marcată ca <strong>„Anulată”</strong>. Clientul va
            fi anunțat automat prin email, cu motivul selectat mai jos. Dacă are
            cont, primește și un mesaj în inbox. Comenzile adăugate manual nu
            trimit notificări.
          </p>

          <fieldset className={styles.fieldset}>
            <legend>Motiv anulare</legend>
            <select
              className={styles.select}
              value={reason}
              onChange={(e) => {
                setReason(e.target.value);
                setErr("");
              }}
            >
              {CANCEL_REASONS.map((r) => (
                <option key={r.value} value={r.value}>
                  {r.label}
                </option>
              ))}
            </select>

            {reason === "other" && (
              <div style={{ marginTop: 8 }}>
                <label>
                  Detalii motiv (opțional, dar recomandat)
                  <textarea
                    className={styles.input}
                    rows={3}
                    value={otherReason}
                    onChange={(e) => setOtherReason(e.target.value)}
                    placeholder="Ex: Clientul nu mai are nevoie de produse, a găsit alt furnizor etc."
                  />
                </label>
              </div>
            )}
          </fieldset>

          {err && <p className={styles.error}>{err}</p>}
        </div>

        <div className={styles.modalActions}>
          <button
            className={styles.secondaryBtn}
            onClick={onClose}
            disabled={saving}
          >
            Închide
          </button>
          <button
            className={styles.primaryBtn}
            onClick={handleSubmit}
            disabled={saving}
          >
            {saving ? (
              <Loader2 size={16} className={styles.spin} />
            ) : (
              "Confirmă anularea"
            )}
          </button>
        </div>
        <p className={styles.muted}>
          Acțiunea nu poate fi reversată din interfață. Pentru reactivare va fi
          nevoie de o nouă comandă.
        </p>
      </div>
    </div>
  );
}
