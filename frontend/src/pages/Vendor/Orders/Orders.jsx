// frontend/src/pages/Vendor/Orders/VendorOrdersPage.jsx
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { api } from "../../../lib/api";
import { useAuth } from "../../Auth/Context/context.js";
import {
  Search,
  Filter,
  Calendar,
  RefreshCw,
  Loader2,
  ChevronLeft,
  ChevronRight,
  Download,
  PackageCheck,
  MessageSquare,
  Plus,
  XCircle,
} from "lucide-react";

import styles from "./Orders.module.css";
import { AWB_GENERATION_ENABLED, COURIER_SOON_SHORT } from "../../../config/features.js";
import FairCta from "../Fair/FairCta.jsx";
import SubscriptionBanner from "../Onboarding/OnBoardingDetails/tabs/SubscriptionBanner/SubscriptionBanner.jsx";
import { useSmartPrefetchItem } from "../../../hooks/useSmartPrefetch.js";
import { SALES_CHANNEL_FILTER_OPTIONS, salesChannelLabel, storeFilterOptions } from "./salesChannelView.js";

// Lazy - fiecare e nevoie doar condiționat (tab client / modale
// deschise la cerere), nu la primul paint al tabelului de comenzi.
const UserOrdersPage = lazy(() => import("../../User/Orders/UserOrders"));
const VendorManualOrderModal = lazy(() => import("./VendorManualOrderModal.jsx"));
const CancelOrderModal = lazy(() => import("./modals/CancelOrderModal.jsx"));

/*
 * Cache în memorie (module-level, nu sessionStorage - dispare la
 * refresh complet, exact cât ține o sesiune SPA) pentru lista de
 * comenzi, cheie = filtrele+pagina curente. Permite Comenzi -> deschide
 * o comandă -> Back să arate instant lista deja văzută, în timp ce se
 * revalidează discret în fundal - fără skeleton complet la fiecare
 * întoarcere.
 */
const vendorOrdersListCache = new Map();

function vendorOrdersCacheKey({ q, status, from, to, page, pageSize, channel, serviceId }) {
  return JSON.stringify({ q, status, from, to, page, pageSize, channel, serviceId });
}

/* ----------------
   Utils + constants
----------------- */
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

// curierat centralizat: fără programarea ridicării; „Generează AWB” deschide
// secțiunea „Livrare” (AwbPanel) din detaliul comenzii, cu previzualizarea datelor
const AWB_HINT = AWB_GENERATION_ENABLED
  ? "Verifică datele expedierii și generează AWB-ul"
  : COURIER_SOON_SHORT;

async function withLockHandling(promiseFn) {
  try {
    return await promiseFn();
  } catch (e) {
    const status = e?.status || e?.response?.status;
    const data = e?.data || e?.response?.data;

    if (
      status === 409 &&
      data?.error === "ORDER_LOCKED_AWAITING_AWB"
    ) {
      alert(
        data?.message ||
          "Comanda este blocată temporar din backend. Verifică setările de livrare."
      );
      return null;
    }

    if (
      status === 409 &&
      data?.error === "deposit_payment_pending"
    ) {
      alert(
        data?.message ||
          "Nu poți începe comanda până când clientul nu plătește avansul."
      );
      return null;
    }

    if (
      status === 409 &&
      data?.error === "card_payment_pending"
    ) {
      alert(
        data?.message ||
          "Clientul nu a finalizat încă plata cu cardul."
      );
      return null;
    }

    throw e;
  }
}

const STATUS_OPTIONS = [
  { value: "", label: "Toate" },
  { value: "new", label: "Nouă" },
  { value: "preparing", label: "În pregătire" },
  { value: "confirmed", label: "Confirmată (gata de predare)" },
  { value: "shipped", label: "Predată curierului" },
{ value: "fulfilled", label: "Finalizată" },
  { value: "cancelled", label: "Anulată" },
];

const CANCEL_REASONS = [
  { value: "client_no_answer", label: "Clientul nu răspunde la telefon" },
  { value: "client_request", label: "Clientul a solicitat anularea" },
  { value: "stock_issue", label: "Produs indisponibil / stoc epuizat" },
  { value: "address_issue", label: "Adresă incompletă / imposibil de livrat" },
  { value: "payment_issue", label: "Probleme cu plata" },
  { value: "other", label: "Alt motiv" },
];

function getLeadStatusLabel(st) {
  if (!st) return null;
  switch (st) {
    case "nou":
      return "Lead nou";
    case "in_discutii":
      return "În discuții";
    case "oferta_trimisa":
      return "Ofertă trimisă";
    case "rezervat":
      return "Rezervat";
    case "pierdut":
      return "Pierdut";
    default:
      return st;
  }
}

const orderDetailsPrefetchDescriptor = {
  getKey: (order) => `vendor-order:${order.id}`,
  routeChunk: () => import("./OrdersDetailsPage.jsx"),
  fetchData: (order) => api(`/api/vendor/orders/${order.id}`),
  getDataUrl: (order) => `/api/vendor/orders/${order.id}`,
};

/*
 * Rând memoizat - o comandă. Extras separat (nu inline în .map())
 * din 2 motive:
 * 1. hook-urile de prefetch (useSmartPrefetchItem) au nevoie de
 *    state propriu per element, imposibil de făcut corect direct
 *    într-un callback de .map();
 * 2. React.memo aici chiar ajută - fără el, orice acțiune pe UN
 *    rând (mesaj, avans, schimbare status) re-randează toate cele
 *    15 rânduri din pagină, nu doar rândul respectiv.
 *
 * State-ul "e în curs" pentru mesaj/avans a fost mutat din
 * parent (un singur id global) în local per rând - elimină
 * re-randarea încrucișată și e echivalent funcțional.
 */
const OrderRow = memo(function OrderRow({
  order: o,
  onRowClick,
  onCancelClick,
  onUpdateOrder,
}) {
  const navigate = useNavigate();
  const [sendingMessage, setSendingMessage] = useState(false);
  const [requestingDeposit, setRequestingDeposit] = useState(false);

  const triggerPrefetch = useSmartPrefetchItem(o, orderDetailsPrefetchDescriptor);

  const leadLabel = getLeadStatusLabel(o.leadStatus);
  const channelLabel = salesChannelLabel(o.salesChannel);
  const cancelReasonLabel =
    o.cancelReason &&
    (CANCEL_REASONS.find((r) => r.value === o.cancelReason)?.label ||
      o.cancelReason);

  const canFinalize = ["confirmed", "preparing"].includes(o.status);

  async function handleContactClient() {
    if (o.messageThreadId) {
      navigate(`/mesaje?threadId=${o.messageThreadId}`);
      return;
    }

    try {
      setSendingMessage(true);

      const res = await api(`/api/inbox/ensure-thread-from-order/${o.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });

      if (!res?.threadId) {
        alert("Nu am putut crea conversația cu clientul.");
        return;
      }

      navigate(`/mesaje?threadId=${res.threadId}`);
    } catch (e) {
      console.error("Eroare la pornirea conversației", e);
      alert("Nu am putut porni conversația cu clientul. Încearcă din nou.");
    } finally {
      setSendingMessage(false);
    }
  }

  return (
    <tr
      className={styles.orderRow}
      onClick={() => onRowClick(o)}
      onMouseEnter={() => triggerPrefetch("intent")}
      onFocus={() => triggerPrefetch("intent")}
      onTouchStart={() => triggerPrefetch("intent")}
    >
      <td>
        <code>{o.orderNumber || o.shortId || o.id}</code>
      </td>

      <td>{formatDate(o.createdAt)}</td>

      <td>
        <div className={styles.clientCol}>
          <div className={styles.clientName}>{o.customerName || "—"}</div>

          <div className={styles.clientNote}>
            {o.storeName || o.eventName || o.address?.city || ""}
          </div>

          {(!!leadLabel || !!channelLabel) && (
            <div className={styles.inlineChips}>
              {!!channelLabel && (
                <span className={styles.badge} title="Canalul de vânzare">
                  {channelLabel}
                </span>
              )}
              {!!leadLabel && (
                <span className={`${styles.badge} ${styles.badgeLead || ""}`}>
                  {leadLabel}
                </span>
              )}
            </div>
          )}
        </div>
      </td>

      <td className={styles.hideSm}>
        <div className={styles.clientContact}>
          {o.customerPhone && (
            <a href={`tel:${o.customerPhone}`} onClick={(e) => e.stopPropagation()}>
              {o.customerPhone}
            </a>
          )}
          {o.customerEmail && (
            <a
              href={`mailto:${o.customerEmail}`}
              onClick={(e) => e.stopPropagation()}
            >
              {o.customerEmail}
            </a>
          )}
        </div>
      </td>

      <td>
        <div>
          <span
            className={`${styles.badge} ${
              o.status === "new"
                ? styles.badgeNew
                : o.status === "preparing"
                ? styles.badgeWarning
                : o.status === "confirmed"
                ? styles.badgeConfirmed
                : o.status === "shipped"
                ? styles.badgeConfirmed
                : o.status === "fulfilled"
                ? styles.badgeFulfilled
                : o.status === "cancelled"
                ? styles.badgeCancelled
                : ""
            }`}
          >
            {STATUS_OPTIONS.find((s) => s.value === o.status)?.label ||
              o.status ||
              "—"}
          </span>
          {o.paymentMethod && (
            <div className={styles.clientNote} style={{ marginTop: 4 }}>
              {o.paymentMethod === "COD" ? (
                <>
                  Plată: <strong>Ramburs</strong>
                </>
              ) : (
                <>
                  Plată: <strong>Card online</strong>
                  {" · "}
                  {o.paymentStatus === "PAID" ? (
                    <span>Achitată</span>
                  ) : o.paymentStatus === "PENDING" ? (
                    <span style={{ fontWeight: 700 }}>În așteptarea plății</span>
                  ) : (
                    <span>Card</span>
                  )}
                </>
              )}
            </div>
          )}

          {o.waitingForCardPayment && (
            <div className={styles.clientNote} style={{ marginTop: 3, fontWeight: 700 }}>
              ⏳ Clientul nu a finalizat încă plata
            </div>
          )}
          {o.deposit?.status === "PENDING" && (
            <div
              style={{
                marginTop: 6,
                padding: "6px 9px",
                borderRadius: 8,
                background: "#fff7ed",
                border: "1px solid #fed7aa",
                color: "#9a3412",
                fontSize: 12,
                fontWeight: 600,
              }}
            >
              ⚠ Avans solicitat: {formatMoney(o.deposit.requestedAmount)}
            </div>
          )}

          {o.deposit?.status === "PAID" && (
            <div
              style={{
                marginTop: 6,
                padding: "7px 9px",
                borderRadius: 8,
                background: "#ecfdf3",
                border: "1px solid #a7f3d0",
                color: "#166534",
                fontSize: 12,
                lineHeight: 1.5,
              }}
            >
              <strong>✓ Avans plătit: {formatMoney(o.deposit.paidAmount)}</strong>

              {o.deposit?.remainingCodAmount != null && (
                <>
                  <br />
                  Rest de încasat la livrare:{" "}
                  <strong>{formatMoney(o.deposit.remainingCodAmount)}</strong>
                </>
              )}

              <br />
              <span style={{ fontWeight: 600 }}>
                Poți începe pregătirea comenzii.
              </span>
            </div>
          )}

          {cancelReasonLabel && (
            <div className={styles.clientNote}>
              Motiv anulare: <strong>{cancelReasonLabel}</strong>
              {o.cancelReasonNote && <> – {o.cancelReasonNote}</>}
            </div>
          )}
        </div>
      </td>

      <td>{formatMoney(o.total)}</td>

      <td className={styles.actionsCell}>
        <button
          type="button"
          className={styles.iconActionBtn}
          onClick={(e) => {
            e.stopPropagation();
            handleContactClient();
          }}
          disabled={sendingMessage}
          title={
            o.messageThreadId
              ? o.messageUnreadCount > 0
                ? `${o.messageUnreadCount} mesaje necitite`
                : "Deschide conversația cu clientul"
              : "Pornește o conversație cu clientul"
          }
          aria-label="Mesaje client"
        >
          {sendingMessage ? (
            <Loader2 size={16} className={styles.spin} />
          ) : (
            <MessageSquare size={16} />
          )}
          {o.messageUnreadCount > 0 && (
            <span className={styles.unreadDot}>{o.messageUnreadCount}</span>
          )}
        </button>

        {["new", "preparing", "confirmed"].includes(o.status) && (
          <button
            className={`${styles.iconActionBtn} ${styles.dangerBtn}`}
            onClick={(e) => {
              e.stopPropagation();
              onCancelClick(o);
            }}
            title="Anulează comanda"
            aria-label="Anulează comanda"
          >
            <XCircle size={16} />
          </button>
        )}

        {o.status === "new" &&
          o.paymentMethod === "COD" &&
          (!o.deposit || o.deposit.status === "NOT_REQUESTED") && (
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={requestingDeposit}
              onClick={async (e) => {
                e.stopPropagation();

                const confirmed = window.confirm(
                  "Solicităm clientului un avans de 15% din valoarea produselor?"
                );

                if (!confirmed) return;

                try {
                  setRequestingDeposit(true);

                  const result = await api(
                    `/api/vendor/orders/${o.id}/request-deposit`,
                    { method: "POST" }
                  );

                  onUpdateOrder(o.id, { deposit: result.deposit });
                } catch (error) {
                  const message =
                    error?.data?.message ||
                    error?.response?.data?.message ||
                    error?.message ||
                    "Nu am putut solicita avansul.";

                  alert(message);
                } finally {
                  setRequestingDeposit(false);
                }
              }}
            >
              {requestingDeposit ? (
                <>
                  <Loader2 size={16} className={styles.spin} />
                  Se solicită…
                </>
              ) : (
                "Solicită avans 15%"
              )}
            </button>
          )}

        {o.status === "new" && o.deposit?.status !== "PENDING" && (
          <button
            className={styles.secondaryBtn}
            disabled={o.canProcess === false}
            title={
              o.waitingForCardPayment
                ? "Clientul trebuie să finalizeze plata înainte să începi pregătirea comenzii."
                : "Începe pregătirea comenzii"
            }
            onClick={async (e) => {
              e.stopPropagation();

              if (o.canProcess === false) {
                return;
              }

              try {
                const ok = await withLockHandling(() =>
                  api(`/api/vendor/orders/${o.id}/status`, {
                    method: "PATCH",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ status: "preparing" }),
                  })
                );

                if (!ok) return;

                onUpdateOrder(o.id, { status: "preparing" });
              } catch {
                alert("Nu am putut marca 'În pregătire'.");
              }
            }}
          >
            {o.waitingForCardPayment ? "Așteaptă plata" : "În pregătire"}
          </button>
        )}
        {(o.status === "preparing" || o.status === "confirmed") && (
          <button
            className={`${styles.primaryBtn} ${AWB_GENERATION_ENABLED ? "" : styles.courierUnavailableBtn}`}
            onClick={(e) => {
              e.stopPropagation();
              navigate(`/vendor/orders/${o.id}#awb`);
            }}
            disabled={!AWB_GENERATION_ENABLED || o.canProcess === false}
            aria-disabled={!AWB_GENERATION_ENABLED || o.canProcess === false}
            title={
              o.waitingForCardPayment
                ? "Clientul trebuie să finalizeze plata înainte să generezi AWB-ul."
                : AWB_HINT
            }
          >
            <PackageCheck size={16} /> Generează AWB
          </button>
        )}

        {["confirmed", "preparing"].includes(o.status) && (
          <button
            className={styles.secondaryBtn}
            disabled={!canFinalize || o.canProcess === false}
            title={
              o.waitingForCardPayment
                ? "Clientul trebuie să finalizeze plata înainte să predai comanda curierului."
                : "Marchează drept finalizată"
            }
            onClick={async (e) => {
              e.stopPropagation();

              if (o.canProcess === false) {
                return;
              }
              try {
                const ok = await withLockHandling(() =>
                  api(`/api/vendor/orders/${o.id}/status`, {
                    method: "PATCH",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ status: "shipped" }),
                  })
                );
                if (!ok) return;

                onUpdateOrder(o.id, { status: "shipped" });
              } catch {
                alert("Nu am putut marca predată curierului.");
              }
            }}
          >
            Predată curierului
          </button>
        )}
        {o.status === "shipped" && (
          <button
            className={styles.secondaryBtn}
            disabled={o.canProcess === false}
            title={
              o.waitingForCardPayment
                ? "Clientul trebuie să finalizeze plata înainte să finalizezi comanda."
                : "Marchează comanda ca finalizată"
            }
            onClick={async (e) => {
              e.stopPropagation();

              if (o.canProcess === false) {
                return;
              }

              const okConfirm = window.confirm(
                "Confirmi că această comandă a fost livrată/finalizată?"
              );
              if (!okConfirm) return;

              try {
                const ok = await withLockHandling(() =>
                  api(`/api/vendor/orders/${o.id}/status`, {
                    method: "PATCH",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ status: "fulfilled" }),
                  })
                );
                if (!ok) return;

                onUpdateOrder(o.id, { status: "fulfilled" });
              } catch {
                alert("Nu am putut marca finalizată.");
              }
            }}
          >
            Marchează finalizată
          </button>
        )}
      </td>
    </tr>
  );
});

export default function VendorOrdersPage() {
  const { me } = useAuth();
  const isVendor = me?.role === "VENDOR";
  const navigate = useNavigate();

  const [searchParams, setSearchParams] = useSearchParams();

 const [activeTab, setActiveTab] = useState(
  searchParams.get("tab") === "client" ? "client" : "vendor"
);

function changeTab(tab) {
  setActiveTab(tab);
  setSearchParams(tab === "client" ? { tab: "client" } : {});
}

useEffect(() => {
  setActiveTab(searchParams.get("tab") === "client" ? "client" : "vendor");
}, [searchParams]);

  // list filters
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [channel, setChannel] = useState("");
  const [serviceId, setServiceId] = useState("");
  const [storeOptions, setStoreOptions] = useState([]);
  const [page, setPage] = useState(1);
  const [pageSize] = useState(15);
  const [manualOrderOpen, setManualOrderOpen] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);

  // data
  // initialLoading = niciun rând vizibil încă (skeleton complet).
  // isRefreshing = rânduri deja vizibile (din cache sau fetch
  // anterior), se revalidează discret - fără skeleton, fără grey-out.
  const [initialLoading, setInitialLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [err, setErr] = useState("");
  const [data, setData] = useState({ items: [], total: 0 });
const [billingGate, setBillingGate] = useState(null);
  // modals state
  const [cancelOrder, setCancelOrder] = useState(null);

const [filtersOpen, setFiltersOpen] = useState(false);

  const totalPages = Math.max(1, Math.ceil((data?.total || 0) / pageSize));

  const query = useMemo(
    () => ({ q, status, from, to, channel, serviceId, page, pageSize, reloadToken }),
    [q, status, from, to, channel, serviceId, page, pageSize, reloadToken]
  );

  // magazinele furnizorului, pentru filtrul pe magazin (doar dacă are mai multe)
  useEffect(() => {
    if (!isVendor) return undefined;
    let alive = true;
    api("/api/vendors/me/services")
      .then((d) => {
        if (alive) setStoreOptions(storeFilterOptions(d?.items));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [isVendor]);

  function handleResetFilters() {
    setPage(1);
    setQ("");
    setStatus("");
    setFrom("");
    setTo("");
    setChannel("");
    setServiceId("");
  }

  // load orders list
  useEffect(() => {
    let alive = true;

    async function run() {
      if (!isVendor || activeTab !== "vendor") return;

      const cacheKey = vendorOrdersCacheKey(query);
      const cached = vendorOrdersListCache.get(cacheKey);

      /*
       * Dacă avem deja rezultatul ăsta exact în cache (ex. Comenzi ->
       * deschide o comandă -> Back, cu aceleași filtre/pagină),
       * afișăm instant din cache - fără skeleton - și revalidăm
       * discret în fundal. `reloadToken` nu intră în cheia de cache
       * (e folosit explicit pt refresh manual), dar el schimbă
       * `query`, deci oricum va rata cache-ul dacă a fost incrementat.
       */
      if (cached) {
        setBillingGate(cached.billingGate || null);
        setData({ items: cached.items, total: cached.total });
        setIsRefreshing(true);
      } else {
        setInitialLoading(true);
      }

      setErr("");
      try {
        const qs = new URLSearchParams(
          Object.fromEntries(
            Object.entries(query).filter(([, v]) => v !== "" && v != null)
          )
        ).toString();

        const res = await api(`/api/vendor/orders?${qs}`);
        if (!alive) return;

        const nextBillingGate = res?.billingRequired
          ? res.billingGate
          : null;
        const nextItems = Array.isArray(res?.items) ? res.items : [];
        const nextTotal = Number(res?.total || 0);

        setBillingGate(nextBillingGate);
        setData({ items: nextItems, total: nextTotal });

        vendorOrdersListCache.set(cacheKey, {
          billingGate: nextBillingGate,
          items: nextItems,
          total: nextTotal,
        });

        // Badge de mesaje necitite - cerut separat, non-blocant, ca
        // să nu întârzie primul randare al listei (backend-ul nu mai
        // face fetch-ul ăsta inline în /orders).
        if (nextItems.length) {
          api(
            `/api/vendor/orders/thread-meta?orderIds=${nextItems
              .map((o) => o.id)
              .join(",")}`
          )
            .then((meta) => {
              if (!alive || !meta) return;
              setData((prev) => ({
                ...prev,
                items: prev.items.map((item) =>
                  meta[item.id]
                    ? {
                        ...item,
                        messageThreadId: meta[item.id].messageThreadId,
                        messageUnreadCount: meta[item.id].messageUnreadCount,
                      }
                    : item
                ),
              }));
            })
            .catch(() => {});
        }
      } catch {
        if (!alive) return;
        if (!cached) {
          setErr("Nu am putut încărca comenzile. Încearcă din nou.");
        }
      } finally {
        if (alive) {
          setInitialLoading(false);
          setIsRefreshing(false);
        }
      }
    }

    run();
    return () => {
      alive = false;
    };
  }, [query, isVendor, activeTab]);

  // Hook-urile trebuie apelate înaintea return-ului condiționat de mai jos
  // (rules-of-hooks) - altfel ordinea lor se schimbă când se schimbă isVendor.
  const handleRowClick = useCallback(
    (order) => {
      if (!order?.id) return;
      navigate(`/vendor/orders/${order.id}`);
    },
    [navigate]
  );

  const handleCancelClick = useCallback((order) => {
    setCancelOrder(order);
  }, []);

  const updateOrderInList = useCallback((orderId, patch) => {
    setData((prev) => ({
      ...prev,
      items: prev.items.map((x) =>
        x.id === orderId ? { ...x, ...patch } : x
      ),
    }));
  }, []);

  if (!isVendor) {
    return (
      <main className={styles.page}>
        <div className={styles.card}>
          <h1 className={styles.h1}>Comenzile mele</h1>
          <p className={styles.muted}>
            Această pagină este disponibilă doar pentru conturile de tip
            vânzător.
          </p>
        </div>
      </main>
    );
  }

  const hasActiveFilters = !!(status || from || to);
  const activeFiltersLabel = [
    status &&
      `Status: ${
        STATUS_OPTIONS.find((s) => s.value === status)?.label || status
      }`,
    from && `De la: ${from}`,
    to && `Până la: ${to}`,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <main className={styles.page}>
      <SubscriptionBanner />

      <div className={styles.headerRow}>
        <h1 className={styles.h1}>Comenzile mele</h1>

        {activeTab === "vendor" && !billingGate && (
          <div className={styles.headerActions}>
            <button
              className={styles.primaryBtn}
              onClick={() => setManualOrderOpen(true)}
              title="Adaugă o comandă manuală pentru acest magazin"
            >
              <Plus size={16} /> Adaugă comandă
            </button>

            <Link
              to="/vendor/orders/planning"
              className={styles.secondaryBtn}
              title="Planificare comenzi"
            >
              <Calendar size={16} /> Planificare
            </Link>

            <button
              className={styles.secondaryBtn}
              onClick={() => {
                const rows = [
                  [
                    "ID",
                    "Data",
                    "Magazin",
                    "Client",
                    "Telefon",
                    "Email",
                    "Canal",
                    "Status",
                    "Total",
                  ],
                  ...data.items.map((o) => [
                    o.id,
                    formatDate(o.createdAt),
                    o.storeName || "",
                    o.customerName || "",
                    o.customerPhone || "",
                    o.customerEmail || "",
                    salesChannelLabel(o.salesChannel) || "",
                    o.status || "",
                    String(o.total || 0).replace(".", ","),
                  ]),
                ];

                const csv = rows
                  .map((r) =>
                    r
                      .map((x) => `"${String(x ?? "").replace(/"/g, '""')}"`)
                      .join(",")
                  )
                  .join("\n");

                const blob = new Blob([csv], {
                  type: "text/csv;charset=utf-8",
                });
                const url = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = url;
                a.download = `comenzi-${new Date().toISOString().slice(0, 10)}.csv`;
                a.click();
                URL.revokeObjectURL(url);
              }}
              title="Export CSV"
            >
              <Download size={16} /> Export
            </button>
          </div>
        )}
      </div>

      <div className={styles.tabs}>
        <button
          type="button"
          className={`${styles.tab} ${
            activeTab === "vendor" ? styles.tabActive : ""
          }`}
          onClick={() => changeTab("vendor")}
        >
          Comenzi primite
        </button>

        <button
          type="button"
          className={`${styles.tab} ${
            activeTab === "client" ? styles.tabActive : ""
          }`}
          onClick={() => changeTab("client")}
        >
          Comenzi plasate de mine
        </button>
      </div>

      {activeTab === "vendor" && (
        <>
          <div className={styles.filters}>
            <div className={styles.inputWrap}>
              <Search size={16} className={styles.inputIcon} />
              <input
                value={q}
                onChange={(e) => {
                  setPage(1);
                  setQ(e.target.value);
                }}
                placeholder="Caută după nume client, telefon, ID…"
                className={styles.input}
                aria-label="Căutare în comenzi"
              />
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <div style={{ display: "flex", gap: 8 }}>
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  onClick={() => setFiltersOpen(true)}
                  aria-label="Deschide filtre"
                >
                  <Filter size={16} /> Filtre
                </button>

                <button
                  type="button"
                  className={styles.secondaryBtn}
                  onClick={handleResetFilters}
                  aria-label="Resetează filtrele"
                >
                  <RefreshCw size={16} /> Reset
                </button>
              </div>

              {hasActiveFilters && (
                <span className={styles.muted} style={{ fontSize: 12 }}>
                  {activeFiltersLabel}
                </span>
              )}
            </div>
          </div>

         {!billingGate && <FairCta variant="orders" />}

         {billingGate ? (
  <div className={styles.card}>
    <h3>{billingGate.title}</h3>

    <p className={styles.muted}>
      {billingGate.message}
    </p>

    <Link
      className={styles.primaryBtn}
      to={billingGate?.cta?.url || "/setari?tab=billing"}
    >
      {billingGate?.cta?.label || "Completează datele de facturare"}
    </Link>
  </div>
) : (
  <div className={styles.card}>
    {isRefreshing && (
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 6,
          fontSize: 12,
          color: "var(--color-muted)",
          padding: "0 2px 8px",
        }}
        aria-live="polite"
      >
        <Loader2 className={styles.spin} size={12} /> Se actualizează…
      </div>
    )}

    <div
      className={styles.tableWrap}
      role="region"
      aria-label="Tabel comenzi"
    >
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th>ID</th>
                    <th>Data</th>
                    <th>Client</th>
                    <th className={styles.hideSm}>Contact</th>
                    <th>Status</th>
                    <th>Total</th>
                    <th></th>
                  </tr>
                </thead>

                <tbody>
                  {initialLoading &&
                    data.items.length === 0 &&
                    Array.from({ length: 8 }).map((_, i) => (
                      <tr key={`sk-${i}`} className={styles.skeletonRow}>
                        {Array.from({ length: 7 }).map((__, col) => (
                          <td key={col}>
                            <div
                              style={{
                                height: 14,
                                width: col === 6 ? "60%" : "80%",
                                borderRadius: 6,
                                background: "rgba(120,120,120,0.15)",
                              }}
                            />
                          </td>
                        ))}
                      </tr>
                    ))}

                  {!initialLoading && data.items.length === 0 && (
                    <tr>
                      <td colSpan={7} className={styles.emptyCell}>
                        Nu există comenzi pentru filtrele curente.
                      </td>
                    </tr>
                  )}

                  {data.items.map((o) => (
                    <OrderRow
                      key={o.id}
                      order={o}
                      onRowClick={handleRowClick}
                      onCancelClick={handleCancelClick}
                      onUpdateOrder={updateOrderInList}
                    />
                  ))}
                </tbody>
              </table>
            </div>

            {data.total > pageSize && (
              <div className={styles.pagination}>
                <button
                  className={styles.secondaryBtn}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  disabled={page <= 1}
                >
                  <ChevronLeft size={16} /> Anterioare
                </button>
                <span className={styles.pageInfo}>
                  Pagina {page} / {totalPages} · {data.total} rezultate
                </span>
                <button
                  className={styles.secondaryBtn}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  disabled={page >= totalPages}
                >
                  Următoare <ChevronRight size={16} />
                </button>
              </div>
            )}
                    </div>
        )}

      {err && (
        <p className={styles.muted} style={{ marginTop: 8 }}>
          {err}
        </p>
      )}
          {manualOrderOpen && (
            <Suspense fallback={null}>
              <VendorManualOrderModal
                onClose={() => setManualOrderOpen(false)}
                onCreated={() => {
                  setManualOrderOpen(false);
                  setPage(1);
                  setReloadToken((t) => t + 1);
                }}
              />
            </Suspense>
          )}

          {cancelOrder && (
            <Suspense fallback={null}>
              <CancelOrderModal
                order={cancelOrder}
                onClose={() => setCancelOrder(null)}
                onCancelled={(payload) => {
                  setData((prev) => ({
                    ...prev,
                    items: prev.items.map((x) =>
                      x.id === cancelOrder.id
                        ? {
                            ...x,
                            status: "cancelled",
                            cancelReason: payload.cancelReason,
                            cancelReasonNote: payload.cancelReasonNote,
                          }
                        : x
                    ),
                  }));
                  setCancelOrder(null);
                }}
              />
            </Suspense>
          )}

          {filtersOpen && (
            <div
              className={styles.modalBackdrop}
              role="dialog"
              aria-modal="true"
            >
              <div className={styles.modal}>
                <div className={styles.modalHead}>
                  <h3>Filtre comenzi</h3>
                  <button
                    className={styles.iconBtn}
                    onClick={() => setFiltersOpen(false)}
                    aria-label="Închide"
                  >
                    ×
                  </button>
                </div>

                <div className={styles.modalBody}>
                  <fieldset className={styles.fieldset}>
                    <legend>Status comandă</legend>
                    <div className={styles.selectWrap}>
                      <Filter size={16} />
                      <select
                        value={status}
                        onChange={(e) => {
                          setPage(1);
                          setStatus(e.target.value);
                        }}
                        className={styles.select}
                        aria-label="Filtru status"
                      >
                        {STATUS_OPTIONS.map((o) => (
                          <option key={o.value} value={o.value}>
                            {o.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  </fieldset>

                  <fieldset className={styles.fieldset}>
                    <legend>Canal de vânzare</legend>
                    <div className={styles.selectWrap}>
                      <Filter size={16} />
                      <select
                        value={channel}
                        onChange={(e) => {
                          setPage(1);
                          setChannel(e.target.value);
                        }}
                        className={styles.select}
                        aria-label="Filtru canal de vânzare"
                      >
                        {SALES_CHANNEL_FILTER_OPTIONS.map((o) => (
                          <option key={o.value} value={o.value}>
                            {o.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  </fieldset>

                  {storeOptions.length > 0 && (
                    <fieldset className={styles.fieldset}>
                      <legend>Magazin</legend>
                      <div className={styles.selectWrap}>
                        <Filter size={16} />
                        <select
                          value={serviceId}
                          onChange={(e) => {
                            setPage(1);
                            setServiceId(e.target.value);
                          }}
                          className={styles.select}
                          aria-label="Filtru magazin"
                        >
                          {storeOptions.map((o) => (
                            <option key={o.value} value={o.value}>
                              {o.label}
                            </option>
                          ))}
                        </select>
                      </div>
                    </fieldset>
                  )}

                  <fieldset className={styles.fieldset}>
                    <legend>Interval de timp</legend>
                    <div className={styles.grid3}>
                      <label>
                        De la data
                        <div className={styles.dateWrap}>
                          <Calendar size={16} />
                          <input
                            type="date"
                            value={from}
                            onChange={(e) => {
                              setPage(1);
                              setFrom(e.target.value);
                            }}
                            className={styles.input}
                            aria-label="De la data"
                          />
                        </div>
                      </label>

                      <label>
                        Până la data
                        <div className={styles.dateWrap}>
                          <Calendar size={16} />
                          <input
                            type="date"
                            value={to}
                            onChange={(e) => {
                              setPage(1);
                              setTo(e.target.value);
                            }}
                            className={styles.input}
                            aria-label="Până la data"
                          />
                        </div>
                      </label>

                      <div />
                    </div>
                  </fieldset>
                </div>

                <div className={styles.modalActions}>
                  <button
                    className={styles.secondaryBtn}
                    onClick={handleResetFilters}
                  >
                    <RefreshCw size={16} /> Resetează filtrele
                  </button>
                  <button
                    className={styles.primaryBtn}
                    onClick={() => setFiltersOpen(false)}
                  >
                    Aplică filtrele
                  </button>
                </div>
              </div>
            </div>
          )}
        </>
      )}

      {activeTab === "client" && (
        <div style={{ marginTop: 16 }}>
          <Suspense
            fallback={
              <div className={styles.muted} style={{ padding: 16 }}>
                <Loader2 className={styles.spin} size={16} /> Se încarcă…
              </div>
            }
          >
            <UserOrdersPage />
          </Suspense>
        </div>
      )}
    </main>
  );
}