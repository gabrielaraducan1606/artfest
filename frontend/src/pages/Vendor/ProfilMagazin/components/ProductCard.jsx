import React, {
  useMemo,
  useCallback,
  useState,
  useRef,
  useEffect,
} from "react";
import { Link, useNavigate, useLocation } from "react-router-dom";
import { toast } from "react-toastify";
import {
  FaEdit,
  FaTrash,
  FaShoppingCart,
  FaHeart,
  FaRegHeart,
  FaChevronLeft,
  FaChevronRight,
  FaBan,
  FaSlidersH,
  FaFileInvoice,
} from "react-icons/fa";
import styles from "./css/ProductCard.module.css";
import { vendorChangesPath } from "../../../../features/productChanges/changeRequestReasons.js";
import {
  productPlaceholder,
  onImgError,
} from "../../../../components/utils/imageFallback";
import { resolveFileUrl } from "../hooks/useProfilMagazin";
import { api } from "../../../../lib/api";
import { useSamedayShipping } from "../../../../utils/useSamedayShipping.js";
import { addToGuestCart } from "../../../../utils/guestCart";
import { trackAddToCart } from "../../../../../services/analytics.js";
import {
  getQuoteCardPriceLabel,
  getQuoteOrientativePrice,
} from "../../Produse/hooks/priceDisplayMode.js";
import { productPrefetchKey } from "../../../../lib/smartPrefetch";
import {
  useSmartPrefetchItem,
  useVisibleStableTrigger,
} from "../../../../hooks/useSmartPrefetch";

const humanizeSlug = (slug = "", { dropPrefix = false } = {}) => {
  if (!slug || typeof slug !== "string") return "";
  let s = slug;
  if (dropPrefix) s = s.replace(/^[^_]+_/, "");
  return s.replace(/[_-]+/g, " ").replace(/\b\w/g, (m) => m.toUpperCase());
};

const LOCAL_COLOR_LABELS = {
  white: "Alb",
  ivory: "Ivory / ivoire",
  cream: "Crem",
  beige: "Bej",
  grey_light: "Gri deschis",
  grey_dark: "Gri închis",
  black: "Negru",
  brown_light: "Maro deschis",
  brown: "Maro",
  brown_dark: "Maro închis",
  taupe: "Taupe",
  red: "Roșu",
  burgundy: "Burgundy / vișiniu",
  pink_light: "Roz deschis",
  pink_dusty: "Roz pudră",
  pink_hot: "Roz aprins",
  lilac: "Lila",
  purple: "Mov",
  yellow: "Galben",
  mustard: "Muștar",
  orange: "Portocaliu",
  peach: "Piersică",
  blue_light: "Albastru deschis",
  blue: "Albastru",
  blue_royal: "Albastru regal",
  navy: "Bleumarin",
  turquoise: "Turcoaz",
  teal: "Teal",
  green_light: "Verde deschis",
  green: "Verde",
  green_olive: "Verde olive",
  green_dark: "Verde închis",
  mint: "Mentă",
  gold: "Auriu",
  rose_gold: "Rose gold",
  silver: "Argintiu",
  copper: "Cupru",
  transparent: "Transparent",
  multicolor: "Multicolor",
};

function moderationMeta(status) {
  switch (String(status || "PENDING").toUpperCase()) {
    case "APPROVED":
      return { label: "Aprobat", tone: "success" };
    case "CHANGES_REQUESTED":
      return { label: "Necesită modificări", tone: "warning" };
    case "REREVIEW":
      return { label: "De reverificat", tone: "info" };
    case "REJECTED":
      return { label: "Respins", tone: "danger" };
    case "PENDING":
    default:
      return { label: "În verificare", tone: "info" };
  }
}

function badgeToneClass(tone) {
  if (tone === "danger") return styles.badgeDanger;
  if (tone === "warning") return styles.badgeWarning;
  if (tone === "info") return styles.badgeInfo;
  if (tone === "success") return styles.badgeSuccess;
  return "";
}

function getSchemaFields(schema) {
  if (Array.isArray(schema)) return schema;
  if (Array.isArray(schema?.fields)) return schema.fields;
  return [];
}

function ProductCard({
  p,
  viewMode,
  isFav,
  navigate,
  onToggleFavorite,
  onAddToCart,
  onEdit,
  onDelete,
  categoryLabelMap,
  categoryGroupLabelMap,
  colorLabelMap,
  onEditProduct,
  vendorActionsOverride,
  priorityImage = false,
  autoPrefetch = false,
  linkQuery = "",
}) {
  const nav = useNavigate();
  const loc = useLocation();
  const go = navigate || nav;

  const [idx, setIdx] = useState(0);
  const [deleting, setDeleting] = useState(false);
  const [favBusy, setFavBusy] = useState(false);
  const [cartBusy, setCartBusy] = useState(false);
  const [localFav, setLocalFav] = useState(!!isFav);

  const touchStartX = useRef(null);
  const cardRootRef = useRef(null);

  const isLoggedIn = viewMode === "user" || viewMode === "vendor";

  useEffect(() => {
    setLocalFav(!!isFav);
  }, [isFav]);

  const safe = useMemo(() => {
    const images = Array.isArray(p?.images) ? p.images : [];

    const readyQtyRaw = p?.readyQty;
    const readyQty =
      readyQtyRaw === null || readyQtyRaw === undefined || readyQtyRaw === ""
        ? null
        : Number.isFinite(Number(readyQtyRaw))
        ? Number(readyQtyRaw)
        : null;

    const availability =
      typeof p?.availability === "string" ? p.availability.toUpperCase() : null;
const orderMode =
  p?.orderMode === "DIRECT"
    ? "READY_TO_BUY"
    : p?.orderMode === "CUSTOMIZABLE"
      ? "OPTIONS"
      : p?.orderMode || "READY_TO_BUY";
 const hasValue = (value) =>
  value !== null &&
  value !== undefined &&
  value !== "" &&
  Number.isFinite(
    Number(value)
  );

/*
 * Prețul curent/final.
 *
 * Backendul poate trimite:
 * - finalPriceCents;
 * - discountedPriceCents;
 * - priceCents deja redus.
 */
const finalPriceCents =
  hasValue(
    p?.finalPriceCents
  )
    ? Number(
        p.finalPriceCents
      )
    : hasValue(
          p?.discountedPriceCents
        )
      ? Number(
          p.discountedPriceCents
        )
      : hasValue(
            p?.priceCents
          )
        ? Number(
            p.priceCents
          )
        : hasValue(
              p?.price
            )
          ? Math.round(
              Number(p.price) *
                100
            )
          : null;

/*
 * Prețul normal, înainte de reducere.
 */
const originalPriceCents =
  hasValue(
    p?.originalPriceCents
  )
    ? Number(
        p.originalPriceCents
      )
    : hasValue(
          p?.originalPrice
        )
      ? Math.round(
          Number(
            p.originalPrice
          ) * 100
        )
      : null;

const discountPercent =
  hasValue(
    p?.totalDiscountPercent
  )
    ? Number(
        p.totalDiscountPercent
      )
    : hasValue(
          p?.discountPercent
        )
      ? Number(
          p.discountPercent
        )
      : hasValue(
            p?.discount
              ?.totalDiscountPercent
          )
        ? Number(
            p.discount
              .totalDiscountPercent
          )
        : 0;

/*
 * Nu mai condiționăm afișarea de
 * hasActiveHomepageDiscount.
 *
 * Este suficient ca backendul să confirme reducerea
 * și prețul final să fie mai mic decât cel inițial.
 */
const hasDiscount =
  (
    p?.hasDiscount === true ||
    p?.hasActiveHomepageDiscount ===
      true ||
    discountPercent > 0
  ) &&
  finalPriceCents !== null &&
  originalPriceCents !== null &&
  finalPriceCents <
    originalPriceCents;

const price =
  finalPriceCents !== null
    ? finalPriceCents / 100
    : null;

const originalPrice =
  hasDiscount
    ? originalPriceCents /
      100
    : null;

    return {
      id: p?.id || p?._id || "",
      title: p?.title || "Produs",
      images,
      price,

originalPrice,

hasDiscount,

discountPercent,

promoLabel:
  hasDiscount
    ? p?.promoLabel ||
      p?.discount?.label ||
      "Reducere"
    : null,
      orderMode,
      currency: p?.currency || "RON",
      category: p?.category || null,
      color: p?.color || null,
      isActive: p?.isActive !== false,
      isHidden: !!p?.isHidden,
      moderationStatus: String(p?.moderationStatus || "PENDING").toUpperCase(),
      moderationMessage: p?.moderationMessage || null,
      moderationReport: p?.moderationReport || null,
      changeRequest: p?.changeRequest || null,
      availability,
      leadTimeDays: Number.isFinite(Number(p?.leadTimeDays))
        ? Number(p.leadTimeDays)
        : null,
      readyQty,
      acceptsCustom: !!p?.acceptsCustom,
      nextShipDate: p?.nextShipDate || null,
     
      optionsSchema: getSchemaFields(p?.optionsSchema),
      customSchema: getSchemaFields(p?.customSchema),
      quoteSchema: getSchemaFields(p?.quoteSchema),
      repeatedGroups: getSchemaFields(p?.repeatedGroups),
    };
  }, [p]);

  const hasOptions =
    safe.orderMode === "OPTIONS" && safe.optionsSchema.length > 0;

  const hasPersonalization =
    safe.orderMode === "OPTIONS" && safe.customSchema.length > 0;

  /*
   * Un produs are nevoie de configurare înainte de a fi adăugat în
   * coș nu doar când orderMode === "OPTIONS" (câmp independent în
   * schemă, fără constrângere care să-l lege de acceptsCustom/
   * customSchema/repeatedGroups) - verificăm și acestea explicit,
   * ca butonul din card să nu adauge niciodată o configurație
   * incompletă direct în coș.
   */
  const needsConfiguration =
    safe.orderMode === "OPTIONS" ||
    safe.acceptsCustom ||
    safe.customSchema.length > 0 ||
    safe.repeatedGroups.length > 0;

  const isQuoteOnly = safe.orderMode === "QUOTE_ONLY";

  // fără greutatea coletului, transportul Sameday nu se poate calcula
  // (checkout-ul folosește tariful de rezervă) - doar pentru proprietar
  const samedayShipping = useSamedayShipping();
  const showShippingWeightMissing =
    viewMode === "vendor" && samedayShipping && !isQuoteOnly && p?.shippingWeightMissing === true;

  const href = safe.id
  ? `/produs/${safe.id}${linkQuery ? `?${linkQuery}` : ""}`
  : null;

  const imgCount = safe.images.length;
  const activeIndex = imgCount ? Math.min(idx, imgCount - 1) : 0;

  const resolvedImages = useMemo(() => {
    return safe.images.map((img) => {
      const src = resolveFileUrl(img);
      return src || "";
    });
  }, [safe.images]);

  const imgSrc = useMemo(() => {
    const src = resolvedImages[activeIndex];
    return src || productPlaceholder(600, 450, "Produs");
  }, [resolvedImages, activeIndex]);

  const priceLabel = useMemo(() => {
    if (isQuoteOnly) return null;
    if (!Number.isFinite(safe.price)) return null;

    try {
      return new Intl.NumberFormat("ro-RO", {
        style: "currency",
        currency: safe.currency || "RON",
        maximumFractionDigits: 2,
      }).format(safe.price);
    } catch {
      return `${safe.price} ${safe.currency || "RON"}`;
    }
  }, [safe.price, safe.currency, isQuoteOnly]);

  const originalPriceLabel = useMemo(() => {
    if (isQuoteOnly) return null;
    if (!safe.hasDiscount || !Number.isFinite(safe.originalPrice)) return null;

    try {
      return new Intl.NumberFormat("ro-RO", {
        style: "currency",
        currency: safe.currency || "RON",
        maximumFractionDigits: 2,
      }).format(safe.originalPrice);
    } catch {
      return `${safe.originalPrice} ${safe.currency || "RON"}`;
    }
  }, [safe.hasDiscount, safe.originalPrice, safe.currency, isQuoteOnly]);

  /*
   * QUOTE_ONLY: prețul orientativ („De la X”), fără reducere - aceeași
   * regulă ca în ProductDetails (Produse/hooks/priceDisplayMode.js).
   */
  const quotePriceLabel = useMemo(
    () =>
      isQuoteOnly
        ? getQuoteCardPriceLabel({ ...p, orderMode: "QUOTE_ONLY" })
        : null,
    [isQuoteOnly, p]
  );

  const nextShipDateLabel = useMemo(() => {
    if (!safe.nextShipDate) return null;
    try {
      return new Date(safe.nextShipDate).toLocaleDateString("ro-RO");
    } catch {
      return null;
    }
  }, [safe.nextShipDate]);

  const catKey = safe.category;
  const catGroupKey = catKey ? catKey.split("_")[0] || null : null;

  const catLabel = useMemo(() => {
    if (!catKey) return null;
    if (categoryLabelMap?.[catKey]) return categoryLabelMap[catKey];
    return humanizeSlug(catKey, { dropPrefix: true });
  }, [catKey, categoryLabelMap]);

  const catGroupLabel = useMemo(() => {
    if (!catGroupKey) return null;
    if (categoryGroupLabelMap?.[catGroupKey]) {
      return categoryGroupLabelMap[catGroupKey];
    }
    return humanizeSlug(catGroupKey);
  }, [catGroupKey, categoryGroupLabelMap]);

  const colorLabel = useMemo(() => {
    if (!safe.color) return null;
    if (colorLabelMap?.[safe.color]) return colorLabelMap[safe.color];
    if (LOCAL_COLOR_LABELS[safe.color]) return LOCAL_COLOR_LABELS[safe.color];
    return safe.color;
  }, [safe.color, colorLabelMap]);

  const isSoldOut =
    safe.availability === "SOLD_OUT" ||
    (safe.availability === "READY" && safe.readyQty === 0);

  const isApproved = safe.moderationStatus === "APPROVED";

  const isDisabled =
    viewMode === "vendor"
      ? false
      : !safe.isActive || safe.isHidden || !isApproved;

  /*
   * Starea butonului de coș - un singur loc, folosit identic în
   * ambele variante de randare de mai jos. Iconul și clasa CSS
   * diferă vizibil pe stare - nu ne bazăm doar pe tooltip (hover)
   * sau pe atributul disabled nativ, ca un produs epuizat/cu ofertă
   * să nu arate identic cu unul cumpărabil direct.
   */
  const cartButtonState = isDisabled
    ? "unavailable"
    : isSoldOut
    ? "soldout"
    : cartBusy
    ? "busy"
    : needsConfiguration
    ? "options"
    : safe.orderMode === "QUOTE_ONLY"
    ? "quote"
    : "buy";

  const cartButtonLabel = {
    unavailable: "Produs indisponibil",
    soldout: "Epuizat",
    busy: "Se adaugă…",
    options: "Alege opțiuni",
    quote: "Cere ofertă",
    buy: "Adaugă în coș",
  }[cartButtonState];

  const CartButtonIcon =
    cartButtonState === "unavailable" || cartButtonState === "soldout"
      ? FaBan
      : cartButtonState === "options"
      ? FaSlidersH
      : cartButtonState === "quote"
      ? FaFileInvoice
      : FaShoppingCart;

  // solicitare de modificări deschisă -> stage (CHANGES_REQUESTED / REREVIEW)
  const moderationStage = safe.changeRequest?.open
    ? safe.changeRequest.stage
    : safe.moderationStatus;

  const moderation = useMemo(
    () => moderationMeta(moderationStage),
    [moderationStage]
  );

  const status = useMemo(() => {
    if (safe.availability === "SOLD_OUT" || isSoldOut) {
      return { label: "Epuizat", tone: "danger" };
    }
    if (safe.availability === "PREORDER") {
      return { label: "Precomandă", tone: "info" };
    }
    if (safe.availability === "MADE_TO_ORDER") {
      return { label: "La comandă", tone: "warning" };
    }
    if (safe.availability === "READY") {
      return { label: "Gata de livrare", tone: "success" };
    }
    return null;
  }, [safe.availability, isSoldOut]);

  const goTo = useCallback(
    (path, options) => {
      if (path) go(path, options);
    },
    [go]
  );

  const goLogin = useCallback(() => {
    goTo(`/autentificare?redirect=${encodeURIComponent(href || "/")}`);
  }, [goTo, href]);

  // Prefetch predictiv (chunk-ul ProductDetails + datele reale ale
  // produsului + imaginea principală) prin serviciul central - vezi
  // src/lib/smartPrefetch.js. Nu prefetch-uim niciodată pentru
  // cardul propriu al unui vendor (viewMode "vendor") sau pentru un
  // card dezactivat.
  const prefetchEligible = !isDisabled && viewMode !== "vendor";

  const prefetchDescriptor = useMemo(
    () => ({
      getKey: (p) => productPrefetchKey(p.id),
      routeChunk: () => import("../../Produse/ProductDetails"),
      fetchData: (p) =>
        api(`/api/public/products/${encodeURIComponent(p.id)}`),
      getDataUrl: (p) => `/api/public/products/${encodeURIComponent(p.id)}`,
      getImageUrl: () => resolvedImages[0],
    }),
    [resolvedImages]
  );

  const triggerPrefetch = useSmartPrefetchItem(
    prefetchEligible ? safe : null,
    prefetchDescriptor
  );

  const prefetchProduct = useCallback(() => {
    triggerPrefetch("intent");
  }, [triggerPrefetch]);

  // Primul rând vizibil (index < 4 pe /produse) - prefetch automat,
  // dar doar după ce cardul a fost vizibil ȘI stabil un moment, ca
  // să nu pornim request-uri pentru carduri care doar "trec" prin
  // viewport la un scroll rapid.
  useVisibleStableTrigger(
    cardRootRef,
    useCallback(() => triggerPrefetch("auto"), [triggerPrefetch]),
    { enabled: autoPrefetch && prefetchEligible }
  );

  const handleOpenProduct = useCallback(
    (e) => {
      if (!href || isDisabled) return;
      e?.preventDefault?.();

      // Reper de timing (doar dev) - citit de ProductDetails ca să
      // măsoare click → chunk → produs → primul paint. Nu importăm
      // helperul din ProductDetails.jsx ca să nu forțăm încărcarea
      // chunk-ului lazy de aici.
      if (import.meta.env?.DEV && typeof performance !== "undefined") {
        try {
          performance.mark("productdetails:route-click");
        } catch {
          // ignore
        }
      }

      /*
       * Doar pentru primul paint instant al ProductDetails (poză
       * principală, titlu, preț) - NU sursă finală pentru pricing
       * sau personalizare. ProductDetails revalidează din API
       * imediat, indiferent de acest summary.
       */
      goTo(href, {
        state: {
          productSummary: {
            id: safe.id,
            title: safe.title,
            images: safe.images,
            // QUOTE_ONLY: prețul orientativ de bază, fără reducere
            price: isQuoteOnly ? getQuoteOrientativePrice(p) : safe.price,
            currency: safe.currency,
            orderMode: safe.orderMode,
            hasDiscount: isQuoteOnly ? false : safe.hasDiscount,
            originalPrice: isQuoteOnly ? null : safe.originalPrice,
            discountPercent: isQuoteOnly ? 0 : safe.discountPercent,
            promoLabel: safe.promoLabel,
          },
        },
      });
    },
    [href, isDisabled, goTo, safe, isQuoteOnly, p]
  );

  const handleFav = useCallback(
    async (e) => {
      e?.stopPropagation?.();
      if (!safe.id || favBusy) return;

      if (!isLoggedIn) {
        goLogin();
        return;
      }

      if (typeof onToggleFavorite === "function") {
        onToggleFavorite(safe.id, !localFav);
        return;
      }

      const prev = localFav;
      setLocalFav(!prev);
      setFavBusy(true);

      try {
        const r = await api("/api/favorites/toggle", {
          method: "POST",
          body: { productId: safe.id },
        });

        if (r?.error === "cannot_favorite_own_product") {
          setLocalFav(prev);
          alert("Nu poți adăuga la favorite un produs care îți aparține.");
          return;
        }
      } catch (err) {
        setLocalFav(prev);
        const msg =
          err?.message ||
          (err?.status === 403
            ? "Nu poți adăuga la favorite un produs care îți aparține."
            : "Nu am putut actualiza favoritele.");
        alert(msg);
      } finally {
        setFavBusy(false);
      }
    },
    [safe.id, favBusy, isLoggedIn, goLogin, onToggleFavorite, localFav]
  );

const handleCart = useCallback(
  async (e) => {
    e?.preventDefault?.();
    e?.stopPropagation?.();

    if (!safe.id || cartBusy) {
      return;
    }

    if (isSoldOut) {
      toast.warning("Produs epuizat momentan.");
      return;
    }

    if (isDisabled) {
      toast.warning("Produsul nu este disponibil momentan.");
      return;
    }

    if (safe.orderMode === "OPTIONS") {
      toast.info("Alege mai întâi opțiunile produsului.");
      goTo(href);
      return;
    }

    if (
      safe.acceptsCustom ||
      safe.customSchema.length > 0 ||
      safe.repeatedGroups.length > 0
    ) {
      toast.info("Completează personalizarea înainte de adăugarea în coș.");
      goTo(href);
      return;
    }

    if (safe.orderMode === "QUOTE_ONLY") {
      toast.info("Acest produs se comandă prin cerere de ofertă.");
      goTo(href);
      return;
    }

    try {
      setCartBusy(true);

      /*
       * ProductsPage trimite doAddToCart,
       * iar acea funcție decide singură:
       * - utilizator logat -> API
       * - guest -> localStorage
       */
      if (typeof onAddToCart === "function") {
        await onAddToCart(safe.id);
        return;
      }

      /*
       * Fallback pentru paginile unde ProductCard
       * nu primește onAddToCart.
       */
      if (isLoggedIn) {
        const response = await api("/api/cart/add", {
          method: "POST",
          body: {
            productId: safe.id,
            qty: 1,
          },
        });

        if (response?.error === "cannot_add_own_product") {
          toast.error(
            response?.message ||
              "Nu poți adăuga în coș propriul produs."
          );
          return;
        }

        window.dispatchEvent(
          new CustomEvent("cart:changed")
        );

        trackAddToCart(safe, { quantity: 1 });
        toast.success("Produs adăugat în coș.");
      } else {
        addToGuestCart(safe.id, 1);

        trackAddToCart(safe, { quantity: 1 });
        toast.success("Produs adăugat în coș.");
      }
    } catch (err) {
      const message =
        err?.data?.message ||
        err?.message ||
        (err?.status === 403
          ? "Nu poți adăuga în coș propriul produs."
          : "Nu am putut adăuga produsul în coș.");

      toast.error(message);
    } finally {
      setCartBusy(false);
    }
  },
  [
    safe,
    isDisabled,
    isSoldOut,
    cartBusy,
    onAddToCart,
    isLoggedIn,
    goTo,
    href,
  ]
);

  const handleEdit = useCallback(
    (e) => {
      e?.stopPropagation?.();
      if (!safe.id) return;
      if (typeof onEditProduct === "function") {
        onEditProduct(p);
        return;
      }
      if (typeof onEdit === "function") {
        onEdit(p);
      }
    },
    [safe.id, onEditProduct, onEdit, p]
  );

  // „Completează informațiile de siguranță" -> editorul direct la pasul
  // cu secțiunea GPSR ("details")
  const handleEditGpsr = useCallback(
    (e) => {
      e?.stopPropagation?.();
      if (!safe.id) return;
      if (typeof onEditProduct === "function") {
        onEditProduct(p, { step: "details" });
        return;
      }
      if (typeof onEdit === "function") {
        onEdit(p);
      }
    },
    [safe.id, onEditProduct, onEdit, p]
  );

  const handleDelete = useCallback(
    async (e) => {
      e?.stopPropagation?.();
      if (!safe.id || deleting) return;

      if (typeof onDelete === "function") {
        onDelete(safe.id);
        return;
      }

      if (!window.confirm("Sigur vrei să ștergi acest produs?")) return;

      try {
        setDeleting(true);
        await api(`/api/vendor/products/${encodeURIComponent(safe.id)}`, {
          method: "DELETE",
        });
        // lista magazinului (ProductList) ascultă evenimentul și scoate cardul
        window.dispatchEvent(new CustomEvent("vendor:productDeleted", { detail: { id: safe.id } }));
        alert("Produs șters.");
      } catch (err) {
        alert(err?.message || "Nu am putut șterge produsul.");
      } finally {
        setDeleting(false);
      }
    },
    [safe.id, deleting, onDelete]
  );

  const next = useCallback(
    (e) => {
      e?.stopPropagation?.();
      if (imgCount <= 1) return;
      setIdx((i) => (i + 1) % imgCount);
    },
    [imgCount]
  );

  const prev = useCallback(
    (e) => {
      e?.stopPropagation?.();
      if (imgCount <= 1) return;
      setIdx((i) => (i - 1 + imgCount) % imgCount);
    },
    [imgCount]
  );

  const onTouchStart = useCallback((e) => {
    touchStartX.current = e.changedTouches?.[0]?.clientX ?? null;
  }, []);

  const onTouchEnd = useCallback(
    (e) => {
      const startX = touchStartX.current;
      const endX = e.changedTouches?.[0]?.clientX ?? null;
      if (startX == null || endX == null) return;

      const dx = endX - startX;
      if (Math.abs(dx) > 40) {
        if (dx < 0) next();
        else prev();
      }
      touchStartX.current = null;
    },
    [next, prev]
  );

  if (!safe.id) return null;

  return (
    <article
      ref={cardRootRef}
      className={`${styles.card} ${isDisabled ? styles.cardInactive : ""}`}
      data-product-id={safe.id}
      aria-labelledby={`prod-title-${safe.id}`}
      role="group"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === "Enter" && href) handleOpenProduct(e);
      }}
      onMouseEnter={prefetchProduct}
      onFocus={prefetchProduct}
      onTouchStart={prefetchProduct}
    >
      <div
        className={styles.media}
        onTouchStart={onTouchStart}
        onTouchEnd={onTouchEnd}
      >
        <div className={styles.badges}>
          {!safe.isActive && (
            <span className={`${styles.badge} ${styles.badgeInactive}`}>
              Inactiv
            </span>
          )}

         {safe.hasDiscount &&
  !isQuoteOnly && (
    <span
      className={`${styles.badge} ${styles.badgeSuccess}`}
    >
      -
      {
        safe.discountPercent
      }
      %{" "}
      {
        safe.promoLabel
      }
    </span>
  )}

          {safe.isHidden && <span className={styles.badge}>Ascuns</span>}

          {viewMode === "vendor" && (
            <span
              className={`${styles.badge} ${badgeToneClass(moderation.tone)}`}
            >
              {moderation.label}
            </span>
          )}

          {status && (
            <span className={`${styles.badge} ${badgeToneClass(status.tone)}`}>
              {status.label}
            </span>
          )}

          {hasOptions && (
            <span className={`${styles.badge} ${styles.badgeOutline}`}>
              Opțiuni
            </span>
          )}

          {hasPersonalization && (
            <span className={`${styles.badge} ${styles.badgeOutline}`}>
              Personalizabil
            </span>
          )}

          {isQuoteOnly && (
            <span className={`${styles.badge} ${styles.badgeOutline}`}>
              Cere ofertă
            </span>
          )}

          {viewMode === "vendor" && p?.gpsrComplete === false && (
            <span className={`${styles.badge} ${styles.badgeWarning}`}>
              Informații de siguranță incomplete
            </span>
          )}

          {showShippingWeightMissing && (
            <span
              className={`${styles.badge} ${styles.badgeWarning}`}
              title="Opțional. La livrarea Sameday prin Artfest, clientul plătește tariful standard Artfest; greutatea reală a coletului o confirmi la generarea AWB-ului."
            >
              Lipsește greutatea coletului
            </span>
          )}
        </div>

        {isSoldOut && (
          <div className={styles.soldOutOverlay} aria-hidden="true" />
        )}

        {imgCount > 1 && <span className={styles.badgeImgs}>{imgCount}</span>}

        {href && !isDisabled ? (
          <Link
            to={href}
            onClick={handleOpenProduct}
            aria-label={`Deschide ${safe.title}`}
          >
            <img
              src={imgSrc}
              alt={`${safe.title}${catLabel ? ` - ${catLabel}` : ""}`}
              className={styles.image}
              loading={priorityImage ? "eager" : "lazy"}
              fetchPriority={priorityImage ? "high" : "auto"}
              decoding="async"
              width={600}
              height={450}
              sizes="(max-width: 480px) 45vw, (max-width: 1024px) 30vw, 280px"
              onError={(e) => onImgError(e, 600, 450, "Produs")}
            />
          </Link>
        ) : (
          <img
            src={imgSrc}
            alt={`${safe.title}${catLabel ? ` - ${catLabel}` : ""}`}
            className={styles.image}
            loading={priorityImage ? "eager" : "lazy"}
            fetchPriority={priorityImage ? "high" : "auto"}
            decoding="async"
            width={600}
            height={450}
            sizes="(max-width: 480px) 45vw, (max-width: 1024px) 30vw, 280px"
            onError={(e) => onImgError(e, 600, 450, "Produs")}
            aria-disabled="true"
          />
        )}

        {imgCount > 1 && (
          <>
            <button
              type="button"
              className={`${styles.navBtn} ${styles.navPrev}`}
              onClick={prev}
              aria-label="Imagine anterioară"
            >
              <FaChevronLeft />
            </button>
            <button
              type="button"
              className={`${styles.navBtn} ${styles.navNext}`}
              onClick={next}
              aria-label="Imagine următoare"
            >
              <FaChevronRight />
            </button>
          </>
        )}

        {imgCount > 1 && (
          <div
            className={styles.dots}
            role="tablist"
            aria-label="Navigare imagini produs"
          >
            {safe.images.map((_, i) => {
              const active = i === activeIndex;
              return (
                <button
                  key={`dot-${safe.id}-${i}`}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  aria-label={`Imaginea ${i + 1} din ${imgCount}`}
                  className={`${styles.dot} ${active ? styles.dotActive : ""}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setIdx(i);
                  }}
                />
              );
            })}
          </div>
        )}
      </div>

      <div className={styles.cardBody}>
        <h4
          id={`prod-title-${safe.id}`}
          className={styles.cardTitle}
          title={safe.title}
        >
          {href && !isDisabled ? (
            <Link
              to={href}
              onClick={handleOpenProduct}
              style={{ color: "inherit", textDecoration: "none" }}
            >
              {safe.title}
            </Link>
          ) : (
            safe.title
          )}
        </h4>

        {viewMode === "vendor" && safe.changeRequest?.open && (
          <Link
            to={vendorChangesPath(safe.id)}
            className={styles.moderationMessage}
            style={{ display: "block", fontWeight: 600 }}
          >
            {safe.changeRequest.stage === "REREVIEW"
              ? "Modificări confirmate - vezi detalii →"
              : "Vezi modificările solicitate →"}
          </Link>
        )}

        {/*
         * Verificare automată (AI): la blocare, vendorul vede exact
         * imaginea și ce trebuie corectat; la verificare suplimentară,
         * doar un mesaj neutru. Mesajele unui admin rămân ca înainte.
         */}
        {viewMode === "vendor" &&
          safe.moderationReport?.decision === "BLOCK_PUBLICATION" && (
            <div className={styles.moderationMessage} role="alert">
              <p style={{ margin: 0 }}>{safe.moderationReport.message}</p>

              {(safe.moderationReport.images || []).map((image) => (
                <div
                  key={`${image.index}-${image.url}`}
                  style={{
                    display: "flex",
                    gap: 8,
                    alignItems: "flex-start",
                    marginTop: 6,
                  }}
                >
                  {image.url && (
                    <img
                      src={image.url}
                      alt={`Imaginea ${image.position}`}
                      width={40}
                      height={40}
                      style={{
                        objectFit: "cover",
                        borderRadius: 6,
                        flexShrink: 0,
                        outline: "2px solid #dc2626",
                      }}
                    />
                  )}

                  <span>
                    <strong>Imaginea {image.position}:</strong>{" "}
                    {(image.messages || []).join(" ")}
                  </span>
                </div>
              ))}
            </div>
          )}

        {/* Oprit doar de GPSR: mesaj acționabil + ce lipsește
            (butonul de completare e cel existent, imediat dedesubt) */}
        {viewMode === "vendor" &&
          safe.moderationReport?.action === "COMPLETE_GPSR" && (
            <div className={styles.moderationMessage}>
              <p style={{ margin: 0 }}>{safe.moderationReport.message}</p>

              {safe.moderationReport.missing?.length ? (
                <ul style={{ margin: "4px 0 0", paddingLeft: 18 }}>
                  {safe.moderationReport.missing.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          )}

        {viewMode === "vendor" &&
          safe.moderationReport?.decision === "NEEDS_ADMIN_REVIEW" &&
          safe.moderationReport?.action !== "COMPLETE_GPSR" && (
            <p className={styles.moderationMessage}>
              {safe.moderationReport.message}
            </p>
          )}

        {viewMode === "vendor" &&
          !safe.moderationReport &&
          !safe.changeRequest?.open &&
          safe.moderationMessage && (
            <p className={styles.moderationMessage}>
              Mesaj admin: {safe.moderationMessage}
            </p>
          )}

        {viewMode === "vendor" && p?.gpsrComplete === false && (
          <button
            type="button"
            className={styles.catPill}
            onClick={handleEditGpsr}
          >
            Completează informațiile de siguranță
          </button>
        )}

        {colorLabel && (
          <p className={styles.colorHint} title={safe.color || ""}>
            Culoare: <span className={styles.metaInline}>{colorLabel}</span>
          </p>
        )}

        <div className={styles.cardMetaRow}>
          <div className={styles.metaLeft}>
            {isQuoteOnly ? (
              <div className={styles.priceBox}>
                {quotePriceLabel ? (
                  <p
                    className={`${styles.price} ${styles.quotePrice}`}
                    aria-label={`Preț orientativ: ${quotePriceLabel}`}
                  >
                    {quotePriceLabel}
                  </p>
                ) : (
                  <p className={styles.price}>Cere ofertă</p>
                )}
              </div>
            ) : (
              priceLabel != null && (
                <div className={styles.priceBox}>
                  {safe.hasDiscount && originalPriceLabel ? (
                    <span className={styles.oldPrice}>
                      {originalPriceLabel}
                    </span>
                  ) : null}

                  <div className={styles.priceRow}>
                    <p className={styles.price} aria-label={`Preț ${priceLabel}`}>
                      {priceLabel}
                    </p>

                    {safe.hasDiscount ? (
                      <span className={styles.discountBadge}>
                        -{safe.discountPercent}%
                      </span>
                    ) : null}
                  </div>

                  {safe.hasDiscount && p?.promoLabel ? (
                    <span className={styles.promoLabel}>{p.promoLabel}</span>
                  ) : null}
                </div>
              )
            )}

            {safe.availability === "READY" && safe.readyQty != null && (
              <span className={styles.metaHint}>
                Stoc:{" "}
                <span className={styles.metaInline}>{safe.readyQty} buc</span>
              </span>
            )}

            {safe.availability === "MADE_TO_ORDER" && safe.leadTimeDays && (
              <span className={styles.metaHint}>
                Timp execuție:{" "}
                <span className={styles.metaInline}>
                  {safe.leadTimeDays} zile
                </span>
              </span>
            )}

            {safe.availability === "PREORDER" && nextShipDateLabel && (
              <span className={styles.metaHint}>
                Expediere:{" "}
                <span className={styles.metaInline}>{nextShipDateLabel}</span>
              </span>
            )}
          </div>

          {catKey && catLabel && (
            <button
              type="button"
              className={styles.catPill}
              title={
                catGroupLabel
                  ? `${catGroupLabel} · ${catLabel}`
                  : `Vezi produse în ${catLabel}`
              }
              onClick={(e) => {
                e.stopPropagation();
                const qp = new URLSearchParams(loc.search);
                qp.set("category", catKey);
                const qs = qp.toString();
                goTo(`/produse${qs ? `?${qs}` : ""}`);
              }}
              aria-label={`Vezi produse în categoria ${catLabel}`}
            >
              {catLabel}
            </button>
          )}
        </div>

        <div className={styles.cardActions}>
          {viewMode === "vendor" ? (
            <div className={styles.ownerRow}>
              {vendorActionsOverride ? (
                vendorActionsOverride
              ) : (
                <>
                  <button
                    type="button"
                    className={`${styles.ownerIconBtn} ${styles.ownerIconTip}`}
                    data-tip="Editează"
                    onClick={handleEdit}
                    aria-label="Editează produs"
                  >
                    <FaEdit />
                    <span className={styles.srOnly}>Editează</span>
                  </button>

                  <button
                    type="button"
                    className={`${styles.ownerIconBtn} ${styles.ownerIconDanger} ${styles.ownerIconTip}`}
                    data-tip={deleting ? "Se șterge…" : "Șterge"}
                    onClick={handleDelete}
                    disabled={deleting}
                    aria-label="Șterge produs"
                  >
                    <FaTrash />
                    <span className={styles.srOnly}>
                      {deleting ? "Se șterge…" : "Șterge"}
                    </span>
                  </button>
                </>
              )}
            </div>
          ) : viewMode === "user" ? (
            <div className={styles.iconRow}>
              <button
                type="button"
                className={`${styles.iconBtnOutline} ${
                  localFav ? styles.heartFilled : ""
                }`}
                onClick={handleFav}
                title={localFav ? "Elimină din favorite" : "Adaugă la favorite"}
                aria-pressed={!!localFav}
                aria-label={
                  localFav ? "Elimină din favorite" : "Adaugă la favorite"
                }
                disabled={favBusy}
              >
                {localFav ? <FaHeart /> : <FaRegHeart />}
              </button>

              <button
                type="button"
                className={`${styles.iconBtn} ${
                  cartButtonState === "soldout" ||
                  cartButtonState === "unavailable"
                    ? styles.iconBtnUnavailable
                    : ""
                }`}
                onClick={handleCart}
                title={cartButtonLabel}
                aria-label={cartButtonLabel}
                aria-disabled={isDisabled || isSoldOut || cartBusy}
                disabled={cartBusy}
              >
                <CartButtonIcon />
              </button>
            </div>
          ) : (
            <div className={styles.iconRow}>
              <button
                type="button"
                className={styles.iconBtnOutline}
                onClick={(e) => {
                  e.stopPropagation();
                  goLogin();
                }}
                title="Autentifică-te pentru a salva la favorite"
                aria-label="Autentifică-te pentru a salva la favorite"
              >
                <FaRegHeart />
              </button>

            <button
  type="button"
  className={`${styles.iconBtn} ${
    cartButtonState === "soldout" || cartButtonState === "unavailable"
      ? styles.iconBtnUnavailable
      : ""
  }`}
  onClick={handleCart}
  title={cartButtonLabel}
  aria-label={cartButtonLabel}
  aria-disabled={
    isDisabled ||
    isSoldOut ||
    cartBusy
  }
  disabled={cartBusy}
>
  <CartButtonIcon />
</button>
            </div>
          )}
        </div>
      </div>
    </article>
  );
}

function areEqual(prevProps, nextProps) {
  return (
    prevProps.p === nextProps.p &&
    prevProps.viewMode === nextProps.viewMode &&
    prevProps.isFav === nextProps.isFav &&
    prevProps.navigate === nextProps.navigate &&
    prevProps.productsCacheT === nextProps.productsCacheT &&
    prevProps.onToggleFavorite === nextProps.onToggleFavorite &&
    prevProps.onAddToCart === nextProps.onAddToCart &&
    prevProps.onEdit === nextProps.onEdit &&
    prevProps.onDelete === nextProps.onDelete &&
    prevProps.onEditProduct === nextProps.onEditProduct &&
    prevProps.categoryLabelMap === nextProps.categoryLabelMap &&
    prevProps.categoryGroupLabelMap === nextProps.categoryGroupLabelMap &&
    prevProps.colorLabelMap === nextProps.colorLabelMap &&
    prevProps.vendorActionsOverride === nextProps.vendorActionsOverride &&
    prevProps.priorityImage === nextProps.priorityImage &&
    prevProps.autoPrefetch === nextProps.autoPrefetch
  );
}

export default React.memo(ProductCard, areEqual);