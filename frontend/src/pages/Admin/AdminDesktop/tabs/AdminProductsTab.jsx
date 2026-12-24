// src/pages/Admin/AdminDesktop/tabs/AdminProductsTab.jsx
import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api } from "../../../../lib/api";
import styles from "../css/AdminProductsTab.module.css";
import { getCanonicalLabel } from "../../../../utils/optionLabels.js";
import AdminProductEditForm
  from "./AdminProductEditModal.jsx";
import ProductChangeRequestModal
  from "./ProductChangeRequestModal.jsx";
import AdminReviewRequestsPanel
  from "./AdminReviewRequestsPanel.jsx";
import AdminHelpRequestsPanel from "./AdminHelpRequestsPanel.jsx";
import { useAdminHelpRequests } from "./useAdminHelpRequests.js";
import { reviewRequestPublicNotice } from "./reviewRequestNotice.js";
import reviewStyles from "../css/AdminReviewRequestsPanel.module.css";
// TEMPORAR, doar `npm run dev` + flag local: link spre prototipul Smart Listing
import SmartListingDevLink from "../../../../features/smartListing/SmartListingDevLink.jsx";
import { AdminGpsrProductPanel } from "./gpsr/AdminGpsrPanels.jsx";
import { ADMIN_GPSR_FILTER_OPTIONS } from "./gpsr/adminGpsrView.js";

const PAGE_SIZE = 200;

function formatPrice(value, currency = "RON") {
  const n = Number(value || 0);

  try {
    return new Intl.NumberFormat("ro-RO", {
      style: "currency",
      currency: currency || "RON",
      maximumFractionDigits: 2,
    }).format(n);
  } catch {
    return `${n.toFixed(2)} ${currency || "RON"}`;
  }
}

function formatDate(value) {
  if (!value) return "—";

  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "—";

  return new Intl.DateTimeFormat("ro-RO", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(d);
}

function getModerationTone(status) {
  switch (String(status || "PENDING").toUpperCase()) {
    case "APPROVED":
      return "success";
    case "REJECTED":
      return "danger";
    case "CHANGES_REQUESTED":
      return "warn";
    case "PENDING":
    default:
      return "info";
  }
}

function getModerationLabel(status) {
  switch (String(status || "PENDING").toUpperCase()) {
    case "APPROVED":
      return "Aprobat";
    case "REJECTED":
      return "Respins";
    case "CHANGES_REQUESTED":
      return "Necesită modificări";
    case "PENDING":
    default:
      return "În verificare";
  }
}

/*
 * Statusul afișat: „De reverificat” = vendorul a confirmat modificările
 * solicitate (changeRequest.stage REREVIEW, produs PENDING) - vezi
 * backend/src/services/productChangeRequest.js.
 */
function getDisplayModeration(product) {
  const status = String(product?.moderationStatus || "PENDING").toUpperCase();

  if (
    status === "PENDING" &&
    product?.changeRequest?.open &&
    product.changeRequest.stage === "REREVIEW"
  ) {
    return { label: "De reverificat", tone: "warn" };
  }

  return { label: getModerationLabel(status), tone: getModerationTone(status) };
}

const HISTORY_LABELS = {
  REQUESTED: "Artfest a solicitat modificări",
  CONFIRMED: "Vânzătorul a confirmat modificările",
  APPROVED: "Produs aprobat",
  REJECTED: "Produs respins",
};

function formatDay(value) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "—";

  return new Intl.DateTimeFormat("ro-RO", { day: "numeric", month: "short", year: "numeric" }).format(d);
}

/*
 * Solicitarea curentă + istoricul (GET /api/admin/products/:id/change-history,
 * construit din notificările vendorului - fără tabel separat).
 */
function ChangeRequestHistory({ productId, refreshKey }) {
  const [data, setData] = useState(null);

  useEffect(() => {
    let alive = true;

    api(`/api/admin/products/${encodeURIComponent(productId)}/change-history`)
      .then((res) => {
        if (alive) setData(res);
      })
      .catch(() => {
        if (alive) setData(null);
      });

    return () => {
      alive = false;
    };
  }, [productId, refreshKey]);

  const current = data?.changeRequest?.open ? data.changeRequest : null;
  const history = Array.isArray(data?.history) ? data.history : [];

  if (!current && !history.length) return null;

  return (
    <div className={styles.moderationBox}>
      {current ? (
        <div>
          <strong>
            {current.stage === "REREVIEW"
              ? "Vânzătorul a confirmat modificările - de reverificat"
              : "Solicitare deschisă - vânzătorul face modificările"}
          </strong>

          {current.reasonLabels?.length ? (
            <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
              {current.reasonLabels.map((label) => (
                <li key={label}>{label}</li>
              ))}
            </ul>
          ) : null}

          {current.note ? (
            <p className={styles.moderationOldMessage} style={{ whiteSpace: "pre-wrap" }}>
              {current.note}
            </p>
          ) : null}

          {current.hideProduct ? (
            <p className={styles.moderationOldMessage}>Produs ascuns temporar până la corectare.</p>
          ) : null}
        </div>
      ) : null}

      {history.length ? (
        <div>
          <strong>Istoric</strong>
          <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
            {history.map((event, index) => (
              <li key={`${event.type}-${event.at}-${index}`}>
                {formatDay(event.at)} - {HISTORY_LABELS[event.type] || event.type}
                {event.reasonLabels?.length ? `: ${event.reasonLabels.join(", ")}` : ""}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

function StatusBadge({ children, tone = "neutral" }) {
  return (
    <span className={`${styles.badge} ${styles[`badge_${tone}`] || ""}`}>
      {children}
    </span>
  );
}

function normalizeProductsPayload(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.items)) return payload.items;
  if (Array.isArray(payload?.products)) return payload.products;
  return [];
}

export default function AdminProductsTab() {
  const [productsState, setProductsState] = useState([]);
  const [totalProducts, setTotalProducts] = useState(0);
  const [page, setPage] = useState(1);

  const [loading, setLoading] = useState(false);
  const [workingProductId, setWorkingProductId] = useState("");
  const [error, setError] = useState("");

  const [selectedProduct, setSelectedProduct] = useState(null);
  const [moderationMessage, setModerationMessage] = useState("");

  // cum se deschide fereastra produsului (din zona „Verificare solicitată de vendor”)
  const [selectedMode, setSelectedMode] = useState({ mode: "details", changes: false });
  const [reviewRefresh, setReviewRefresh] = useState(0);

  const openProduct = (product, mode = "details", changes = false) => {
    setSelectedMode({ mode, changes });
    setSelectedProduct(product);
    setModerationMessage("");
  };

  const [query, setQuery] = useState("");
  const [availability, setAvailability] = useState("");
  const [activeFilter, setActiveFilter] = useState("");
  const [hiddenFilter, setHiddenFilter] = useState("");
  const [storeStatusFilter, setStoreStatusFilter] = useState("");
  const [moderationFilter, setModerationFilter] = useState("");
  const [gpsrIncompleteFilter, setGpsrIncompleteFilter] = useState(false);
  const [gpsrFilter, setGpsrFilter] = useState("");

  /*
   * Link direct (clopoțel / Asistent Admin), reutilizând filtrele
   * existente: ?moderation=PENDING | ?gpsr=1 | ?productId=<id> (caută
   * produsul după id și îi deschide fereastra de verificare). Aplicat
   * doar când URL-ul se schimbă - filtrele alese manual rămân ale tale.
   */
  const [searchParams] = useSearchParams();
  const [productsView, setProductsView] = useState(() => (searchParams.get("view") === "help" ? "help" : "all"));
  const helpRequests = useAdminHelpRequests({ refreshKey: reviewRefresh });
  const pendingOpenProductIdRef = useRef(null);

  useEffect(() => {
    const moderation = String(searchParams.get("moderation") || "").toUpperCase();
    const gpsr = searchParams.get("gpsr");
    const productId = String(searchParams.get("productId") || "").trim();

    if (productId) {
      pendingOpenProductIdRef.current = productId;
      setModerationFilter("");
      setGpsrIncompleteFilter(false);
      setQuery(productId);
      return;
    }

    if (["PENDING", "APPROVED", "REJECTED", "CHANGES_REQUESTED"].includes(moderation)) {
      setModerationFilter(moderation);
      setGpsrIncompleteFilter(false);
      setQuery("");
      return;
    }

    if (gpsr === "1" || gpsr === "true") {
      setModerationFilter("");
      setGpsrIncompleteFilter(true);
      setQuery("");
    }
  }, [searchParams]);

 const shouldFetchOwnData = true;

  async function fetchJson(path, options = {}) {
    return api(path, options);
  }

  useEffect(() => {
    if (!shouldFetchOwnData) return;

    let alive = true;

    async function loadProducts() {
      try {
        setLoading(true);
        setError("");

        const skip = (page - 1) * PAGE_SIZE;

        const params = new URLSearchParams({
          take: String(PAGE_SIZE),
          skip: String(skip),
        });

        const q = query.trim();
        if (q) params.set("q", q);
        if (availability) params.set("availability", availability);
        if (moderationFilter) params.set("moderationStatus", moderationFilter);
        if (storeStatusFilter) params.set("serviceStatus", storeStatusFilter);
        if (gpsrIncompleteFilter) params.set("gpsrIncomplete", "true");
        if (gpsrFilter) params.set("gpsr", gpsrFilter);

        if (activeFilter === "active") params.set("isActive", "true");
        if (activeFilter === "inactive") params.set("isActive", "false");

        if (hiddenFilter === "hidden") params.set("isHidden", "true");
        if (hiddenFilter === "visible") params.set("isHidden", "false");

        const data = await fetchJson(`/api/admin/products?${params.toString()}`);

        if (!alive) return;

        const pageProducts = normalizeProductsPayload(data);
console.log("ADMIN PRODUCTS RESPONSE", data);
console.log("items:", pageProducts.length, "total:", data?.total, "take:", data?.take);
        setProductsState(pageProducts);
        setTotalProducts(Number(data?.total || pageProducts.length || 0));

        // link direct la un produs -> deschidem fereastra lui de verificare
        const openId = pendingOpenProductIdRef.current;
        if (openId) {
          const match = pageProducts.find((p) => String(p.id) === openId);
          if (match) {
            pendingOpenProductIdRef.current = null;
            setSelectedProduct(match);
            setModerationMessage("");
          }
        }
      } catch (e) {
        if (!alive) return;

        setError(e?.message || "Nu am putut încărca produsele.");
        setProductsState([]);
        setTotalProducts(0);
      } finally {
        if (alive) setLoading(false);
      }
    }

    loadProducts();

    return () => {
      alive = false;
    };
  }, [
    shouldFetchOwnData,
    page,
    query,
    availability,
    activeFilter,
    hiddenFilter,
    storeStatusFilter,
    moderationFilter,
    gpsrIncompleteFilter,
    gpsrFilter,
  ]);

  useEffect(() => {
    setPage(1);
  }, [
    query,
    availability,
    activeFilter,
    hiddenFilter,
    storeStatusFilter,
    moderationFilter,
    gpsrIncompleteFilter,
    gpsrFilter,
  ]);

  const products = productsState;

  const totalPages = Math.max(
    1,
    Math.ceil((shouldFetchOwnData ? totalProducts : products.length) / PAGE_SIZE)
  );

  const setProductEverywhere = (productId, patchOrProduct) => {
    const updater = (old) =>
      old.map((p) => {
        if (p.id !== productId) return p;
        return typeof patchOrProduct === "function"
          ? patchOrProduct(p)
          : { ...p, ...patchOrProduct };
      });

    setProductsState(updater);

    setSelectedProduct((old) => {
      if (!old || old.id !== productId) return old;
      return typeof patchOrProduct === "function"
        ? patchOrProduct(old)
        : { ...old, ...patchOrProduct };
    });
  };

  const approveProduct = async (productId) => {
    if (!productId) return;

    try {
      setWorkingProductId(productId);
      setError("");

      const data = await fetchJson(`/api/admin/products/${productId}/approve`, {
        method: "PATCH",
      });

      if (data?.product) {
        setProductEverywhere(productId, data.product);
      }
      setReviewRefresh((n) => n + 1);
    } catch (e) {
      setError(e?.message || "Nu am putut aproba produsul.");
    } finally {
      setWorkingProductId("");
    }
  };

  // închide doar solicitarea: fără publicare și fără altă modificare a produsului
  const resolveReviewRequest = async (productId) => {
    if (!productId) return;

    try {
      setWorkingProductId(productId);
      setError("");

      const data = await fetchJson(`/api/admin/products/${productId}/review-request/resolve`, {
        method: "PATCH",
      });

      if (data?.product) {
        setProductEverywhere(productId, data.product);
      }
      setReviewRefresh((n) => n + 1);
    } catch (e) {
      setError(e?.message || "Nu am putut marca ajutorul ca finalizat.");
    } finally {
      setWorkingProductId("");
    }
  };

  // { reasons, note, hideProduct } din ProductChangeRequestModal
  const requestChangesProduct = async (productId, request) => {
    if (!productId || !request) return false;

    try {
      setWorkingProductId(productId);
      setError("");

      const data = await fetchJson(
        `/api/admin/products/${productId}/request-changes`,
        {
          method: "PATCH",
          body: request,
        }
      );

      if (data?.product) {
        setProductEverywhere(productId, data.product);
        setModerationMessage("");
      }
      setReviewRefresh((n) => n + 1);

      return true;
    } catch (e) {
      setError(e?.message || "Nu am putut cere modificări.");
      return false;
    } finally {
      setWorkingProductId("");
    }
  };

  const rejectProduct = async (productId, message) => {
    if (!productId || !String(message || "").trim()) return;

    try {
      setWorkingProductId(productId);
      setError("");

      const data = await fetchJson(`/api/admin/products/${productId}/reject`, {
        method: "PATCH",
        body: { message: String(message).trim() },
      });

      if (data?.product) {
        setProductEverywhere(productId, data.product);
        setModerationMessage("");
      }
      setReviewRefresh((n) => n + 1);
    } catch (e) {
      setError(e?.message || "Nu am putut respinge produsul.");
    } finally {
      setWorkingProductId("");
    }
  };

  const filtered = useMemo(() => {
    if (shouldFetchOwnData) return products;

    const q = query.trim().toLowerCase();

    return products.filter((p) => {
      const storeStatus = String(p.service?.status || "").toUpperCase();
      const productModerationStatus = String(
        p.moderationStatus || "PENDING"
      ).toUpperCase();

      const matchesQuery =
        !q ||
        String(p.title || "").toLowerCase().includes(q) ||
        String(p.description || "").toLowerCase().includes(q) ||
        String(p.category || "").toLowerCase().includes(q) ||
        String(p.color || "").toLowerCase().includes(q) ||
        String(p.vendor?.displayName || "").toLowerCase().includes(q) ||
        String(p.vendor?.id || "").toLowerCase().includes(q) ||
        String(p.service?.displayName || "").toLowerCase().includes(q) ||
        String(p.service?.slug || "").toLowerCase().includes(q) ||
        String(p.service?.id || "").toLowerCase().includes(q) ||
        String(p.id || "").toLowerCase().includes(q);

      const matchesAvailability =
        !availability ||
        String(p.availability || "").toUpperCase() === availability;

      const matchesActive =
        !activeFilter ||
        (activeFilter === "active" && p.isActive === true) ||
        (activeFilter === "inactive" && p.isActive === false);

      const matchesHidden =
        !hiddenFilter ||
        (hiddenFilter === "hidden" && p.isHidden === true) ||
        (hiddenFilter === "visible" && p.isHidden === false);

      const matchesStoreStatus =
        !storeStatusFilter || storeStatus === storeStatusFilter;

      const matchesModeration =
        !moderationFilter || productModerationStatus === moderationFilter;

      return (
        matchesQuery &&
        matchesAvailability &&
        matchesActive &&
        matchesHidden &&
        matchesStoreStatus &&
        matchesModeration
      );
    });
  }, [
    shouldFetchOwnData,
    products,
    query,
    availability,
    activeFilter,
    hiddenFilter,
    storeStatusFilter,
    moderationFilter,
  ]);

  return (
    <div className={styles.wrap}>
      <div className={styles.viewTabs} role="group" aria-label="Secțiunea de produse">
        <button
          type="button"
          className={productsView === "all" ? styles.viewTabActive : styles.viewTab}
          aria-pressed={productsView === "all"}
          onClick={() => setProductsView("all")}
        >
          Toate produsele
        </button>
        <button
          type="button"
          className={productsView === "help" ? styles.viewTabActive : styles.viewTab}
          aria-pressed={productsView === "help"}
          onClick={() => setProductsView("help")}
        >
          Ajutor configurare
          {helpRequests.openCount > 0 ? <span className={styles.viewTabCount}>{helpRequests.openCount}</span> : null}
          {helpRequests.unreadCount > 0 ? (
            <span
              data-help-unread-dot
              title={`${helpRequests.unreadCount} necitite`}
              aria-label={`${helpRequests.unreadCount} solicitări necitite`}
              style={{ display: "inline-block", width: 8, height: 8, marginLeft: 6, borderRadius: 999, background: "#dc2626", verticalAlign: "middle" }}
            />
          ) : null}
        </button>
      </div>

      {productsView === "help" && (
        <AdminHelpRequestsPanel
          data={helpRequests}
          onEdit={(product) => openProduct(product, "edit")}
          onResolved={(productId, updated) => {
            if (updated) setProductEverywhere(productId, updated);
          }}
        />
      )}

      <div hidden={productsView === "help"}>
      <SmartListingDevLink />

      <AdminReviewRequestsPanel
        refreshKey={reviewRefresh}
        workingProductId={workingProductId}
        onResolve={(product) => resolveReviewRequest(product.id)}
        onView={(product) => openProduct(product, "details")}
        onEdit={(product) => openProduct(product, "edit")}
        onApprove={(product) => approveProduct(product.id)}
        onRequestChanges={(product) => openProduct(product, "details", true)}
      />

      <div className={styles.toolbar}>
        <input
          type="text"
          className={styles.search}
          placeholder="Caută după titlu, vendor, slug, categorie, ID..."
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />

        <select
          className={styles.select}
          value={moderationFilter}
          onChange={(e) => setModerationFilter(e.target.value)}
        >
          <option value="">Toate verificările</option>
          <option value="PENDING">În verificare</option>
          <option value="APPROVED">Aprobate</option>
          <option value="CHANGES_REQUESTED">Necesită modificări</option>
          <option value="REJECTED">Respinse</option>
        </select>

        <select
          className={styles.select}
          value={availability}
          onChange={(e) => setAvailability(e.target.value)}
        >
          <option value="">Toată disponibilitatea</option>
          <option value="READY">READY</option>
          <option value="MADE_TO_ORDER">MADE_TO_ORDER</option>
          <option value="PREORDER">PREORDER</option>
          <option value="SOLD_OUT">SOLD_OUT</option>
        </select>

        <select
          className={styles.select}
          value={activeFilter}
          onChange={(e) => setActiveFilter(e.target.value)}
        >
          <option value="">Toate statusurile produsului</option>
          <option value="active">Produse active</option>
          <option value="inactive">Produse inactive</option>
        </select>

        <select
          className={styles.select}
          value={hiddenFilter}
          onChange={(e) => setHiddenFilter(e.target.value)}
        >
          <option value="">Vizibile + ascunse</option>
          <option value="visible">Doar vizibile</option>
          <option value="hidden">Doar ascunse</option>
        </select>

        <select
          className={styles.select}
          value={storeStatusFilter}
          onChange={(e) => setStoreStatusFilter(e.target.value)}
        >
          <option value="">Toate store-urile</option>
          <option value="ACTIVE">Store ACTIVE</option>
          <option value="DRAFT">Store DRAFT</option>
          <option value="INACTIVE">Store INACTIVE</option>
        </select>

        {/* un singur filtru GPSR (înlocuiește „Doar GPSR incomplet”) */}
        <select
          className={styles.select}
          value={gpsrFilter}
          onChange={(e) => {
            setGpsrFilter(e.target.value);
            setGpsrIncompleteFilter(false);
          }}
          aria-label="Filtru GPSR"
        >
          {ADMIN_GPSR_FILTER_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </div>

      <div className={styles.metaRow}>
        <p className={styles.metaText}>
          Total produse:{" "}
          <b>{shouldFetchOwnData ? totalProducts : products.length}</b>
        </p>

        <p className={styles.metaText}>
          Rezultate afișate pe pagina curentă: <b>{filtered.length}</b>
        </p>
      </div>

      <div className={styles.metaRow}>
        <button
          type="button"
          className={styles.actionBtn}
          disabled={page <= 1 || loading}
          onClick={() => setPage((p) => Math.max(1, p - 1))}
        >
          ← Înapoi
        </button>

        <p className={styles.metaText}>
          Pagina <b>{page}</b> din <b>{totalPages}</b>
        </p>

        <button
          type="button"
          className={styles.actionBtn}
          disabled={page >= totalPages || loading}
          onClick={() => setPage((p) => p + 1)}
        >
          Înainte →
        </button>
      </div>

      {loading ? (
        <div className={styles.empty}>Se încarcă produsele...</div>
      ) : error ? (
        <div className={styles.empty}>{error}</div>
      ) : !filtered.length ? (
        <div className={styles.empty}>
          Nu există produse care să corespundă filtrelor.
        </div>
      ) : (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Produs</th>
                <th>Vendor / Store</th>
                <th>Preț</th>
                <th>Categorie</th>
                <th>Disponibilitate</th>
                <th>Verificare</th>
                <th>Status produs</th>
                <th>Status store</th>
                <th>Creat la</th>
                <th>Acțiuni</th>
              </tr>
            </thead>

            <tbody>
              {filtered.map((p) => {
                const image =
                  Array.isArray(p.images) && p.images.length ? p.images[0] : "";

                const storeStatus = String(
                  p.service?.status || ""
                ).toUpperCase();

                const storeStatusTone =
                  storeStatus === "ACTIVE"
                    ? "success"
                    : storeStatus === "DRAFT"
                    ? "warn"
                    : "danger";

                const moderationStatus = String(
                  p.moderationStatus || "PENDING"
                ).toUpperCase();

                const isApproved = moderationStatus === "APPROVED";
                const openChangeRequest = p.changeRequest?.open ? p.changeRequest : null;
                const openReviewRequest = p.reviewRequest?.open ? p.reviewRequest : null;
                const displayModeration = getDisplayModeration(p);

                return (
                  <tr
                    key={p.id}
                    className={styles.clickableRow}
                    onClick={() => {
                      openProduct(p);
                    }}
                  >
                    <td>
                      <div className={styles.productCell}>
                        <div className={styles.thumbWrap}>
                          {image ? (
                            <img
                              src={image}
                              alt={p.title || "Produs"}
                              className={styles.thumb}
                            />
                          ) : (
                            <div className={styles.thumbPlaceholder}>
                              Fără poză
                            </div>
                          )}
                        </div>

                        <div className={styles.productInfo}>
                          <div className={styles.productTitle}>
                            {p.title || "Fără titlu"}
                          </div>

                          <div className={styles.productId}>ID: {p.id}</div>

                          {p.description ? (
                            <div className={styles.productDesc}>
                              {String(p.description).slice(0, 110)}
                              {String(p.description).length > 110 ? "…" : ""}
                            </div>
                          ) : null}
                        </div>
                      </div>
                    </td>

                    <td>
  <div className={styles.vendorBlock}>
    <div className={styles.vendorName}>
      {p.vendor?.displayName ||
        p.service?.displayName ||
        "—"}
    </div>

    <div className={styles.vendorMeta}>
      email: {p.vendor?.email || p.service?.email || "—"}
    </div>

    <div className={styles.vendorMeta}>
      telefon: {p.vendor?.phone || p.service?.phone || "—"}
    </div>

    <div className={styles.vendorMeta}>
      oraș: {p.vendor?.city || p.service?.city || "—"}
    </div>

    <div className={styles.vendorMeta}>
      slug: {p.service?.slug || "—"}
    </div>

    <div className={styles.vendorMeta}>
      vendorId: {p.vendor?.id || p.service?.vendorId || "—"}
    </div>

    <div className={styles.vendorMeta}>
      serviceId: {p.service?.id || "—"}
    </div>
  </div>
</td>

                    <td className={styles.nowrap}>
                      {formatPrice(p.price, p.currency)}
                    </td>

                    <td>
                      <div>{p.category ? getCanonicalLabel("category", p.category) : "—"}</div>

                      {p.color ? (
                        <div className={styles.subtleLine}>
                          Culoare: {getCanonicalLabel("color", p.color)}
                        </div>
                      ) : null}
                    </td>

                    <td>
                      <div className={styles.badgesCol}>
                        <StatusBadge tone="info">
                          {p.availability ? getCanonicalLabel("availability", p.availability) : "—"}
                        </StatusBadge>

                        {p.availability === "READY" && p.readyQty != null ? (
                          <span className={styles.inlineMeta}>
                            Qty: {p.readyQty}
                          </span>
                        ) : null}

                        {p.availability === "MADE_TO_ORDER" &&
                        p.leadTimeDays != null ? (
                          <span className={styles.inlineMeta}>
                            {p.leadTimeDays} zile
                          </span>
                        ) : null}

                        {p.availability === "PREORDER" && p.nextShipDate ? (
                          <span className={styles.inlineMeta}>
                            Livrare: {formatDate(p.nextShipDate)}
                          </span>
                        ) : null}
                      </div>
                    </td>

                    <td>
                      <div className={styles.badgesCol}>
                        <StatusBadge tone={displayModeration.tone}>
                          {displayModeration.label}
                        </StatusBadge>

                        {isApproved && openChangeRequest ? (
                          <StatusBadge tone="warn">
                            {openChangeRequest.stage === "REREVIEW"
                              ? "De reverificat (vizibil)"
                              : "Modificări solicitate (vizibil)"}
                          </StatusBadge>
                        ) : null}

                        {openReviewRequest ? (
                          <StatusBadge tone="info">
                            Verificare solicitată de vendor
                          </StatusBadge>
                        ) : null}

                        {p.aiModeration?.decision ? (
                          <span className={styles.inlineMeta}>
                            {AI_DECISION_LABELS[p.aiModeration.decision]?.label ||
                              p.aiModeration.decision}
                            {p.aiModeration.decision !== "AUTO_APPROVE" &&
                            p.aiModeration.reasons?.length
                              ? ` (${issueList(p.aiModeration.reasons.slice(0, 3))})`
                              : ""}
                          </span>
                        ) : null}

                        {p.moderationMessage ? (
                          <span className={styles.inlineMeta}>
                            {String(p.moderationMessage).slice(0, 80)}
                            {String(p.moderationMessage).length > 80 ? "…" : ""}
                          </span>
                        ) : null}

                        {p.gpsrComplete === false && (
                          <StatusBadge tone="warn">
                            GPSR incomplet
                          </StatusBadge>
                        )}
                      </div>
                    </td>

                    <td>
                      <div className={styles.badgesCol}>
                        <StatusBadge tone={p.isActive ? "success" : "danger"}>
                          {p.isActive ? "Activ" : "Inactiv"}
                        </StatusBadge>

                        <StatusBadge tone={p.isHidden ? "warn" : "neutral"}>
                          {p.isHidden ? "Ascuns" : "Vizibil"}
                        </StatusBadge>
                      </div>
                    </td>

                    <td>
                      <div className={styles.badgesCol}>
                        <StatusBadge tone={storeStatusTone}>
                          {storeStatus || "—"}
                        </StatusBadge>

                        <StatusBadge
                          tone={p.service?.isActive ? "success" : "danger"}
                        >
                          {p.service?.isActive
                            ? "Store activ"
                            : "Store inactiv"}
                        </StatusBadge>
                      </div>
                    </td>

                    <td className={styles.nowrap}>{formatDate(p.createdAt)}</td>

                    <td>
                      <div className={styles.badgesCol}>
                        <button
                          type="button"
                          className={styles.actionBtn}
                          onClick={(e) => {
                            e.stopPropagation();
                            openProduct(p);
                          }}
                        >
                          Verifică
                        </button>

                        <button
                          type="button"
                          className={styles.approveBtn}
                          disabled={(isApproved && !openChangeRequest && !openReviewRequest) || workingProductId === p.id}
                          onClick={(e) => {
                            e.stopPropagation();
                            approveProduct(p.id);
                          }}
                        >
                          {isApproved && !openChangeRequest && !openReviewRequest
                            ? "Aprobat"
                            : workingProductId === p.id
                            ? "Se procesează..."
                            : "Aprobă"}
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      </div>

      {selectedProduct ? (
       <ProductReviewModal
  product={selectedProduct}
  initialMode={selectedMode.mode}
  initialShowChangeRequest={selectedMode.changes}
  working={
    workingProductId ===
    selectedProduct.id
  }
  moderationMessage={
    moderationMessage
  }
  setModerationMessage={
    setModerationMessage
  }
  onClose={() => {
    setSelectedProduct(
      null
    );

    setSelectedMode({ mode: "details", changes: false });

    setModerationMessage(
      ""
    );

    // titlul sau imaginea pot fi schimbate în editor
    if (productsView === "help") setReviewRefresh((n) => n + 1);
  }}
  onApprove={() =>
    approveProduct(
      selectedProduct.id
    )
  }
  onRequestChanges={(
    request
  ) =>
    requestChangesProduct(
      selectedProduct.id,
      request
    )
  }
  onReject={(message) =>
    rejectProduct(
      selectedProduct.id,
      message
    )
  }
  onProductSaved={(
    updatedProduct
  ) => {
    setProductEverywhere(
      selectedProduct.id,
      updatedProduct
    );
  }}
/>
      ) : null}
    </div>
  );
}

function ProductReviewModal({
  product,
  initialMode = "details",
  initialShowChangeRequest = false,
  working,
  moderationMessage,
  setModerationMessage,
  onClose,
  onApprove,
  onRequestChanges,
  onReject,
  onProductSaved,
}) {
  const [modalMode, setModalMode] =
    useState(initialMode);

  const [showChangeRequest, setShowChangeRequest] =
    useState(initialShowChangeRequest);

  const openChangeRequest =
    product.changeRequest?.open
      ? product.changeRequest
      : null;

  // „Verificare solicitată de vendor” (voluntar, separat de moderare)
  const openReviewRequest =
    product.reviewRequest?.open
      ? product.reviewRequest
      : null;

  const displayModeration =
    getDisplayModeration(product);

  const images =
    Array.isArray(product.images)
      ? product.images
      : [];

  const moderationStatus =
    String(
      product.moderationStatus ||
        "PENDING"
    ).toUpperCase();

  const isApproved =
    moderationStatus ===
    "APPROVED";

  return (
    <div
      className={
        styles.modalBackdrop
      }
      onClick={onClose}
    >
      <div
        className={
          styles.modal
        }
        onClick={(e) =>
          e.stopPropagation()
        }
      >
        {showChangeRequest ? (
          <ProductChangeRequestModal
            product={product}
            working={working}
            onClose={() =>
              setShowChangeRequest(false)
            }
            onSubmit={async (request) => {
              const ok =
                await onRequestChanges(
                  request
                );

              if (ok) setShowChangeRequest(false);
              return ok;
            }}
          />
        ) : null}

        {/* =========================
            HEADER
        ========================== */}

        <div
          className={
            styles.modalHead
          }
        >
          <div>
            <h3
              className={
                styles.modalTitle
              }
            >
              {product.title ||
                "Produs fără titlu"}
            </h3>

            <p
              className={
                styles.modalSub
              }
            >
              ID: {product.id}
            </p>
          </div>

          <button
            type="button"
            className={
              styles.closeBtn
            }
            onClick={onClose}
          >
            ×
          </button>
        </div>

        {/* =========================
            TABS
        ========================== */}

        <div
          style={{
            display: "flex",
            gap: 8,
            marginBottom: 18,
            paddingBottom: 10,
            borderBottom:
              "1px solid #e5e7eb",
          }}
        >
          <button
            type="button"
            onClick={() =>
              setModalMode(
                "details"
              )
            }
            style={{
              padding:
                "9px 14px",

              borderRadius:
                8,

              cursor:
                "pointer",

              border:
                modalMode ===
                "details"
                  ? "1px solid #111827"
                  : "1px solid #d1d5db",

              background:
                modalMode ===
                "details"
                  ? "#111827"
                  : "#ffffff",

              color:
                modalMode ===
                "details"
                  ? "#ffffff"
                  : "#111827",

              fontWeight:
                600,
            }}
          >
            Detalii produs
          </button>

          <button
            type="button"
            onClick={() =>
              setModalMode(
                "edit"
              )
            }
            style={{
              padding:
                "9px 14px",

              borderRadius:
                8,

              cursor:
                "pointer",

              border:
                modalMode ===
                "edit"
                  ? "1px solid #111827"
                  : "1px solid #d1d5db",

              background:
                modalMode ===
                "edit"
                  ? "#111827"
                  : "#ffffff",

              color:
                modalMode ===
                "edit"
                  ? "#ffffff"
                  : "#111827",

              fontWeight:
                600,
            }}
          >
            ✏️ Editează produsul
          </button>
        </div>

        {/* =========================
            DETALII
        ========================== */}

        {modalMode ===
          "details" && (
          <>
            <div
              className={
                styles.modalActions
              }
            >
              <button
                type="button"
                className={
                  styles.approveBtn
                }
                disabled={
                  (isApproved &&
                    !openChangeRequest &&
                    !openReviewRequest) ||
                  working
                }
                onClick={
                  onApprove
                }
              >
                {isApproved &&
                !openChangeRequest &&
                !openReviewRequest
                  ? "Produs aprobat"
                  : working
                  ? "Se procesează..."
                  : "Aprobă produsul"}
              </button>
            </div>

            {openReviewRequest ? (
              <div
                className={reviewStyles.requestBox}
                data-review-request-box
              >
                <strong>
                  Verificare solicitată de vendor
                  {openReviewRequest.requestedAt
                    ? ` - ${formatDate(openReviewRequest.requestedAt)}`
                    : ""}
                </strong>
                <span>
                  {openReviewRequest.note
                    ? `„${openReviewRequest.note}”`
                    : "Vânzătorul nu a lăsat un mesaj."}
                </span>
                {reviewRequestPublicNotice({
                  ...product,
                  reviewRequest: openReviewRequest,
                }) ? (
                  <span data-review-public-notice>
                    {reviewRequestPublicNotice({
                      ...product,
                      reviewRequest: openReviewRequest,
                    })}
                  </span>
                ) : null}
                <span>
                  „Aprobă” închide solicitarea și îl anunță pe vânzător;
                  „Cere modificări” continuă în fluxul de modificări solicitate.
                </span>
              </div>
            ) : null}

            <AiModerationPanel
              aiModeration={
                product.aiModeration
              }
            />

            {/* =========================
                MODERARE
            ========================== */}

            <div
              className={
                styles.moderationBox
              }
            >
              <div
                className={
                  styles.badgesCol
                }
              >
                <StatusBadge
                  tone={
                    displayModeration.tone
                  }
                >
                  {
                    displayModeration.label
                  }
                </StatusBadge>
              </div>

              <ChangeRequestHistory
                productId={product.id}
                refreshKey={`${product.moderationStatus}:${openChangeRequest?.id || ""}:${openChangeRequest?.confirmedAt || ""}`}
              />

              {product.moderationMessage ? (
                <p
                  className={
                    styles.moderationOldMessage
                  }
                >
                  Ultimul mesaj:{" "}
                  {
                    product.moderationMessage
                  }
                </p>
              ) : null}

              <textarea
                className={
                  styles.textarea
                }
                placeholder="Motivul respingerii (pentru „Cere modificări” se deschide o fereastră separată)..."
                value={
                  moderationMessage
                }
                onChange={(e) =>
                  setModerationMessage(
                    e.target.value
                  )
                }
              />

              <div
                className={
                  styles.modalActions
                }
              >
                <button
                  type="button"
                  className={
                    styles.warnBtn
                  }
                  disabled={working}
                  onClick={() =>
                    setShowChangeRequest(
                      true
                    )
                  }
                >
                  Cere modificări
                </button>

                <button
                  type="button"
                  className={
                    styles.rejectBtn
                  }
                  disabled={
                    working ||
                    !moderationMessage.trim()
                  }
                  onClick={() =>
                    onReject(
                      moderationMessage
                    )
                  }
                >
                  Respinge
                </button>
              </div>
            </div>

            {/* =========================
                POZE + DETALII
            ========================== */}

            <div
              className={
                styles.modalGrid
              }
            >
              <div>
                {images.length ? (
                  <div
                    className={
                      styles.gallery
                    }
                  >
                    {images.map(
                      (
                        src,
                        index
                      ) => (
                        <a
                          key={`${src}-${index}`}
                          href={src}
                          target="_blank"
                          rel="noreferrer"
                        >
                          <img
                            src={
                              src
                            }
                            alt={`Produs ${
                              index +
                              1
                            }`}
                            className={
                              styles.galleryImg
                            }
                          />
                        </a>
                      )
                    )}
                  </div>
                ) : (
                  <div
                    className={
                      styles.noImages
                    }
                  >
                    Produsul nu
                    are poze.
                  </div>
                )}

                {product.videoUrl ? (
                  <div
                    className={
                      styles.videoSection
                    }
                  >
                    <p
                      className={
                        styles.videoSectionLabel
                      }
                    >
                      Video produs
                      {" · "}
                      {product.videoMuted
                        ? "🔇 Pornește fără sunet"
                        : "🔊 Sunet activ implicit"}
                    </p>

                    <video
                      src={
                        product.videoUrl
                      }
                      poster={
                        images[0] ||
                        undefined
                      }
                      controls
                      playsInline
                      preload="metadata"
                      className={
                        styles.videoPlayer
                      }
                    />
                  </div>
                ) : null}
              </div>

              <div
                className={
                  styles.detailsPanel
                }
              >
                <Detail
                  label="Preț"
                  value={formatPrice(
                    product.price,
                    product.currency
                  )}
                />

                <Detail
                  label="Categorie"
                  value={
                    product.category
                      ? getCanonicalLabel(
                          "category",
                          product.category
                        )
                      : "—"
                  }
                />

                <Detail
                  label="Culoare"
                  value={
                    product.color
                      ? getCanonicalLabel(
                          "color",
                          product.color
                        )
                      : "—"
                  }
                />

                <Detail
                  label="Mod comandă"
                  value={
                    product.orderMode ||
                    "—"
                  }
                />

                <Detail
                  label="Disponibilitate"
                  value={
                    product.availability
                      ? getCanonicalLabel(
                          "availability",
                          product.availability
                        )
                      : "—"
                  }
                />

                <Detail
                  label="Stoc ready"
                  value={
                    product.readyQty ??
                    "—"
                  }
                />

                <Detail
                  label="Lead time"
                  value={
                    product.leadTimeDays
                      ? `${product.leadTimeDays} zile`
                      : "—"
                  }
                />

                <Detail
                  label="Livrare preorder"
                  value={formatDate(
                    product.nextShipDate
                  )}
                />

                <Detail
                  label="Acceptă custom"
                  value={
                    product.acceptsCustom
                      ? "Da"
                      : "Nu"
                  }
                />

                <hr
                  className={
                    styles.modalSep
                  }
                />

                <Detail
                  label="Vendor"
                  value={
                    product.vendor
                      ?.displayName ||
                    "—"
                  }
                />

                <Detail
                  label="Vendor ID"
                  value={
                    product.vendor
                      ?.id ||
                    product.service
                      ?.vendorId ||
                    "—"
                  }
                />

                <Detail
                  label="Email vendor"
                  value={
                    product.vendor
                      ?.email ||
                    product.service
                      ?.email ||
                    "—"
                  }
                />

                <Detail
                  label="Telefon vendor"
                  value={
                    product.vendor
                      ?.phone ||
                    product.service
                      ?.phone ||
                    "—"
                  }
                />

                <Detail
                  label="Oraș vendor"
                  value={
                    product.vendor
                      ?.city ||
                    product.service
                      ?.city ||
                    "—"
                  }
                />

                <Detail
                  label="Adresă vendor"
                  value={
                    product.vendor
                      ?.address ||
                    product.service
                      ?.address ||
                    "—"
                  }
                />

                <Detail
                  label="Website vendor"
                  value={
                    product.vendor
                      ?.website ||
                    product.service
                      ?.website ||
                    "—"
                  }
                />

                <Detail
                  label="Vendor activ"
                  value={
                    product.vendor
                      ?.isActive
                      ? "Da"
                      : "Nu"
                  }
                />

                <Detail
                  label="Store"
                  value={
                    product.service
                      ?.displayName ||
                    "—"
                  }
                />

                <Detail
                  label="Slug store"
                  value={
                    product.service
                      ?.slug ||
                    "—"
                  }
                />

                <Detail
                  label="Service ID"
                  value={
                    product.service
                      ?.id ||
                    "—"
                  }
                />

                <Detail
                  label="Status store"
                  value={
                    product.service
                      ?.status ||
                    "—"
                  }
                />

                <Detail
                  label="Store activ"
                  value={
                    product.service
                      ?.isActive
                      ? "Da"
                      : "Nu"
                  }
                />

                <hr
                  className={
                    styles.modalSep
                  }
                />

                <Detail
                  label="Produs activ"
                  value={
                    product.isActive
                      ? "Da"
                      : "Nu"
                  }
                />

                <Detail
                  label="Produs ascuns"
                  value={
                    product.isHidden
                      ? "Da"
                      : "Nu"
                  }
                />

                <Detail
                  label="Trimis la"
                  value={formatDate(
                    product.submittedAt
                  )}
                />

                <Detail
                  label="Verificat la"
                  value={formatDate(
                    product.reviewedAt
                  )}
                />

                <Detail
                  label="Aprobat la"
                  value={formatDate(
                    product.approvedAt
                  )}
                />

                <Detail
                  label="Creat la"
                  value={formatDate(
                    product.createdAt
                  )}
                />

                <Detail
                  label="Actualizat la"
                  value={formatDate(
                    product.updatedAt
                  )}
                />
              </div>
            </div>

            {/* =========================
                DESCRIERE
            ========================== */}

            <div
              className={
                styles.descriptionBox
              }
            >
              <h4>
                Descriere
              </h4>

              <p>
                {product.description ||
                  "Fără descriere."}
              </p>
            </div>

            {/* =========================
                DETALII PRODUS
            ========================== */}

            <div
              className={
                styles.descriptionBox
              }
            >
              <h4>
                Detalii produs
              </h4>

              <Detail
                label="Material"
                value={
                  product.materialMain ||
                  "—"
                }
              />

              <Detail
                label="Tehnică"
                value={
                  product.technique ||
                  "—"
                }
              />

              <Detail
                label="Dimensiuni"
                value={
                  product.dimensions ||
                  "—"
                }
              />

              <Detail
                label="Îngrijire"
                value={
                  product.careInstructions ||
                  "—"
                }
              />

              <Detail
                label="Note speciale"
                value={
                  product.specialNotes ||
                  "—"
                }
              />
            </div>

            {/* =========================
                GPSR (Reg. UE 2023/988)
                Read-only - adminul nu completează
                date GPSR în locul vendorului.
            ========================== */}

            <div
              className={
                styles.descriptionBox
              }
            >
              <h4>
                Producător și siguranță (GPSR)
              </h4>

              <AdminGpsrProductPanel productId={product.id} />

              <Detail
                label="Stare GPSR"
                value={
                  product.gpsrComplete
                    ? "Complet"
                    : "Incomplet"
                }
              />

              <Detail
                label="Vendorul este producătorul"
                value={
                  product.isOwnManufacturer === true
                    ? "Da"
                    : product.isOwnManufacturer === false
                    ? "Nu"
                    : "Necompletat"
                }
              />

              {product.isOwnManufacturer === false && (
                <>
                  <Detail
                    label="Producător"
                    value={product.manufacturerName || "—"}
                  />
                  <Detail
                    label="Adresă producător"
                    value={product.manufacturerAddress || "—"}
                  />
                  <Detail
                    label="Email producător"
                    value={product.manufacturerEmail || "—"}
                  />
                  <Detail
                    label="Producător în UE"
                    value={
                      product.manufacturerInEU === true
                        ? "Da"
                        : product.manufacturerInEU === false
                        ? "Nu"
                        : "Necompletat"
                    }
                  />
                  {product.manufacturerInEU === false && (
                    <>
                      <Detail
                        label="Persoană responsabilă UE"
                        value={product.responsiblePersonName || "—"}
                      />
                      <Detail
                        label="Adresă persoană responsabilă"
                        value={product.responsiblePersonAddress || "—"}
                      />
                      <Detail
                        label="Email persoană responsabilă"
                        value={product.responsiblePersonEmail || "—"}
                      />
                    </>
                  )}
                </>
              )}

              <Detail
                label="Avertismente de siguranță"
                value={
                  product.safetyWarnings === null ||
                  product.safetyWarnings === undefined
                    ? "Necompletat"
                    : product.safetyWarnings || "Nu se aplică"
                }
              />

              <Detail
                label="Destinat copiilor"
                value={
                  product.isForChildren === true
                    ? "Da"
                    : product.isForChildren === false
                    ? "Nu"
                    : "Necompletat"
                }
              />
            </div>

            {/* =========================
                TAG-URI
            ========================== */}

            <div
              className={
                styles.descriptionBox
              }
            >
              <h4>
                Tag-uri
              </h4>

              <p>
                Stil:{" "}
                {Array.isArray(
                  product.styleTags
                ) &&
                product.styleTags
                  .length
                  ? product.styleTags.join(
                      ", "
                    )
                  : "—"}
              </p>

              <p>
                Ocazii:{" "}
                {Array.isArray(
                  product.occasionTags
                ) &&
                product
                  .occasionTags
                  .length
                  ? product.occasionTags.join(
                      ", "
                    )
                  : "—"}
              </p>
            </div>
          </>
        )}

        {/* =========================
            EDITARE
        ========================== */}

        {modalMode ===
          "edit" && (
          <AdminProductEditForm
            product={
              product
            }
            onCancel={() =>
              setModalMode(
                "details"
              )
            }
            onSaved={(
              updatedProduct
            ) => {
              onProductSaved?.(
                updatedProduct
              );

              setModalMode(
                "details"
              );
            }}
          />
        )}
      </div>
    </div>
  );
}

function Detail({ label, value }) {
  return (
    <div className={styles.detailRow}>
      <span>{label}</span>
      <b>{value}</b>
    </div>
  );
}

/* =========================================================
   Verdict moderare AI (backend: services/productAiModeration.js)
========================================================= */

const AI_DECISION_LABELS = {
  AUTO_APPROVE: { label: "AI: conform - aprobat automat", color: "#166534" },
  NEEDS_ADMIN_REVIEW: { label: "AI: necesită verificare", color: "#92400e" },
  BLOCK_PUBLICATION: { label: "AI: publicare blocată", color: "#b91c1c" },
};

const AI_ISSUE_LABELS = {
  PHONE_NUMBER: "număr de telefon",
  EMAIL: "adresă de email",
  URL: "website / link",
  SOCIAL_HANDLE: "cont social media",
  QR_CODE: "cod QR",
  PROMOTIONAL_MATERIAL: "material promoțional",
  POSSIBLE_PROMOTIONAL_MATERIAL: "posibil material promoțional",
  LOGO: "logo",
  WATERMARK: "watermark",
  PROMOTIONAL_TEXT: "text promoțional suprapus",
  PRODUCT_NOT_VISIBLE: "produsul nu e vizibil clar",
  POSSIBLE_STOCK_PHOTO: "posibilă poză de catalog/stoc",
  LOW_CONFIDENCE: "AI nesigur",
  AI_ANALYSIS_UNAVAILABLE: "analiză AI indisponibilă",
  POSSIBLE_RESELL: "posibil resell",
  POSSIBLE_INDUSTRIAL: "posibil produs de serie",
  PROHIBITED_ITEM: "posibil produs interzis (magazin independent)",
  COUNTERFEIT_RISK: "posibilă contrafacere (magazin independent)",
  SAFETY_RISK: "posibil risc de siguranță (magazin independent)",
  IP_RISK: "posibilă încălcare de proprietate intelectuală (magazin independent)",
  MISLEADING_CLAIMS: "posibile afirmații înșelătoare (magazin independent)",
  MISSING_MANDATORY_INFO: "lipsesc informații obligatorii (magazin independent)",
  COMPLIANCE_UNAVAILABLE: "verificarea de conformitate lipsește (magazin independent)",
  DIGITAL_PRODUCT: "produs digital",
  UNCLEAR_PRODUCT_TYPE: "tip de produs neclar",
  UNCLEAR_HANDMADE: "handmade neclar",
  TEXT_CONTACT_INFO: "date de contact în text",
  PREVIOUSLY_REJECTED_BY_ADMIN: "respins anterior de admin",
  GPSR_INCOMPLETE: "GPSR incomplet (vendorul a fost rugat să completeze)",
  NO_IMAGES: "fără imagini",
};

const AI_TYPE_LABELS = {
  HANDMADE: "Handmade / artizanal",
  PERSONALIZED: "Personalizat",
  DIGITAL: "Digital",
  INDUSTRIAL: "Industrial / de serie",
  POSSIBLE_RESELL: "Posibil resell",
  UNKNOWN: "Neclar",
};

function formatPercent(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? `${Math.round(numeric * 100)}%` : "-";
}

function issueList(codes) {
  return (Array.isArray(codes) ? codes : [])
    .map((code) => AI_ISSUE_LABELS[code] || code)
    .join(", ");
}

function AiModerationPanel({ aiModeration }) {
  if (!aiModeration || !aiModeration.decision) {
    return null;
  }

  const decision =
    AI_DECISION_LABELS[aiModeration.decision] ||
    { label: aiModeration.decision, color: "#374151" };

  const classification = aiModeration.classification || {};

  const images = Array.isArray(aiModeration.images)
    ? aiModeration.images
    : [];

  return (
    <div
      style={{
        border: "1px solid #e5e7eb",
        borderRadius: 10,
        padding: 12,
        margin: "12px 0",
        display: "grid",
        gap: 8,
        fontSize: 14,
      }}
    >
      <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "baseline" }}>
        <strong style={{ color: decision.color }}>{decision.label}</strong>
        <span>Încredere: {formatPercent(aiModeration.confidence)}</span>
        {aiModeration.analyzedAt ? (
          <span style={{ color: "#6b7280" }}>
            {formatDate(aiModeration.analyzedAt)}
          </span>
        ) : null}
      </div>

      {aiModeration.reasons?.length ? (
        <div>Motive: {issueList(aiModeration.reasons)}</div>
      ) : null}

      {classification.analyzed ? (
        <div>
          Clasificare:{" "}
          <b>{AI_TYPE_LABELS[classification.type] || classification.type}</b>{" "}
          (handmade {formatPercent(classification.handmadeConfidence)}, încredere{" "}
          {formatPercent(classification.confidence)}
          {classification.possibleResell ? ", posibil resell" : ""})
          {classification.reasons?.length ? (
            <div style={{ color: "#4b5563" }}>
              {classification.reasons.join(" · ")}
            </div>
          ) : null}
        </div>
      ) : (
        <div style={{ color: "#6b7280" }}>Clasificare: indisponibilă</div>
      )}

      {images.length ? (
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
          {images.map((image) => {
            const problem =
              image.decision && image.decision !== "AUTO_APPROVE";

            return (
              <div
                key={`${image.index}-${image.url}`}
                style={{ width: 120, display: "grid", gap: 4 }}
              >
                <img
                  src={image.url}
                  alt={`Imaginea ${Number(image.index) + 1}`}
                  style={{
                    width: 120,
                    height: 120,
                    objectFit: "cover",
                    borderRadius: 8,
                    outline: problem
                      ? `3px solid ${
                          image.decision === "BLOCK_PUBLICATION"
                            ? "#dc2626"
                            : "#d97706"
                        }`
                      : "1px solid #e5e7eb",
                  }}
                />
                <span style={{ fontSize: 12 }}>
                  #{Number(image.index) + 1} ·{" "}
                  {image.analyzed === false
                    ? "neanalizată"
                    : formatPercent(image.confidence)}
                </span>
                {image.issues?.length ? (
                  <span style={{ fontSize: 12, color: "#b45309" }}>
                    {issueList(image.issues)}
                  </span>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}