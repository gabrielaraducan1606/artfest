import { productLimitMessage } from "./productLimitText.js";
import { useParams, useNavigate, useSearchParams, useLocation } from "react-router-dom";
import { useEffect, useMemo, useRef, useState } from "react";
import styles from "./ProfilMagazin.module.css";
import { SEO } from "../../../components/Seo/SeoProvider.jsx";
import { useAuth } from "../../Auth/Context/context.js";

import useProfilMagazin from "./hooks/useProfilMagazin";
import useStoreTracking from "./hooks/useStoreTracking";
import useStoreOwnerData from "./hooks/useStoreOwnerData";
import useStoreReviews from "./hooks/useStoreReviews";
import useStoreFollow from "./hooks/useStoreFollow";
import useStoreMediaUpload from "./hooks/useStoreMediaUpload";
import useStoreTabs from "./hooks/useStoreTabs";

import ProfilMagazinSkeleton from "./components/ProfilMagazinSkeleton";
import StoreHero from "./components/StoreHero";
import StoreSections from "./components/StoreSections";
import StoreModals from "./modals/StoreModals";
import StoreCampaignCollections from "./components/StoreCampaignCollections";
import StoreOwnerViewBar, { ClientViewBanner } from "./components/StoreOwnerViewBar.jsx";
import { CLIENT_VIEW_PARAM, CLIENT_VIEW_VALUE } from "../../../config/vendorNavigation.js";
import { api } from "../../../lib/api";
import { buildProductPayload } from "./utils/productPayload";

import { useAnnounceCurrentEntity } from "../../../components/AIAssistant/CurrentEntityContext.jsx";
import {
  QUOTE_REQUEST_INTENT_EVENT,
  isQuoteIntentForEntity,
} from "../../../components/AIAssistant/quotes/quoteRequestIntentEvent.js";
import { CONTACT_FIX_APPLY_EVENT } from "../../../components/AIAssistant/contactInfo/contactInfoFixFlow.js";
import { COLLECTIONS_HUB_URL } from "../CatalogProduse/VendorCollections/collectionsHubLinks.js";
// Smart Listing: doar cu VITE_SMART_LISTING_ENABLED=1 (smartListingAccess.js); altfel nimic nu se schimbă
import {
  SMART_LISTING_ADVANCED_EVENT,
  SMART_LISTING_EDIT_ADVANCED_EVENT,
  openSmartListing,
  openSmartListingEdit,
  isSmartListingEnabled,
  smartListingAccessFor,
} from "../../../features/smartListing/smartListingAccess.js";
import { showContactInfoFix } from "../../../components/AIAssistant/contactInfo/contactInfoFixToast.jsx";
import {
  clearCreateOperationKey,
  describeProductSaveError,
  getCreateOperationKey,
  idempotencyHeaders,
} from "../../../lib/productCreateRequest.js";
import {
  applyContactFixToProductForm,
  dispatchProductSaved,
  fetchVendorProduct,
  handleProductSaveError,
  productFormFromApi,
  showProductSaveReport,
  updateVendorProduct,
} from "./utils/productEditing.js";
import { persistFormStoreCategories } from "../../../features/storeCategories/persistStoreCategories.js";

/*
 * Instrumentare minimă de timing, doar în dev, doar în consolă - ca
 * să se poată vedea concret unde se duce timpul de la click pe
 * magazin/vânzător până la primul produs vizibil. Nu înlocuiește un
 * profiling real de browser - doar reperele cerute explicit.
 */
const PM_TIMING_ENABLED =
  typeof window !== "undefined" &&
  typeof performance !== "undefined" &&
  Boolean(import.meta.env?.DEV);

function markPmTiming(name) {
  if (!PM_TIMING_ENABLED) return;
  try {
    performance.mark(name);
  } catch {
    // ignore
  }
}

function logPmTimingSummary() {
  if (!PM_TIMING_ENABLED) return;
  try {
    const names = [
      "store:route-click",
      "store:chunk-evaluated",
      "store:mount",
      "store:fetch-start",
      "store:fetch-end",
      "store:first-paint",
      "store:first-product-visible",
      "store:secondary-content-loaded",
    ];
    const entries = names
      .map((name) => performance.getEntriesByName(name, "mark")[0])
      .filter(Boolean);
    if (entries.length < 2) return;
    const t0 = entries[0].startTime;
    // eslint-disable-next-line no-console
    console.info(
      "[ProfilMagazin] timing (ms de la primul reper):",
      entries
        .map(
          (e) =>
            `${e.name.replace("store:", "")}: ${(e.startTime - t0).toFixed(0)}ms`
        )
        .join("  →  ")
    );
  } catch {
    // ignore
  }
}

// Se evaluează o singură dată, când chunk-ul lazy e efectiv descărcat
// și executat de browser.
markPmTiming("store:chunk-evaluated");

export default function ProfilMagazinPage() {
  const { slug } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  // „Vezi cum vede clientul magazinul”: proprietarul vede pagina ca un client (fără instrumente de administrare)
  const clientView = searchParams.get(CLIENT_VIEW_PARAM) === CLIENT_VIEW_VALUE;

  /*
   * Summary trimis de un card/link (StoresPage, ProductDetails "Vândut
   * de") la click - DOAR pentru primul paint instant al skeleton-ului
   * (nume/logo), cât timp cache-ul de sesiune sau fetch-ul real e în
   * curs. Nu e folosit ca sursă de date reale - `useProfilMagazin`
   * pornește oricum fetch-ul necondiționat.
   */
  const storeSummary = useMemo(() => {
    const summary = location.state?.storeSummary;
    if (!summary || summary.slug !== slug) return null;
    return summary;
  }, [location.state, slug]);

  const onboardingProducts = searchParams.get("onboarding") === "products";
  const [showAddProductHint, setShowAddProductHint] = useState(false);
const heroActionsRef = useRef(null);
  const { me } = useAuth();
  const isUser = me?.role === "USER";

  const {
    sellerData: _sellerData,
    products,
    rating,
    isOwner,
    viewMode,
    categories,
    favorites,
    loading,
    err,
    needsOnboarding,
    cacheT,
    productsCacheT,

    editInfo,
    setEditInfo,
    savingInfo,
    infoErr,
    infoDraft,
    onChangeInfoDraft,
    saveInfoNow,
    prodModalOpen,
    setProdModalOpen,
    savingProd,
    editingProduct,
    prodForm,
    setProdForm,
    openNewProduct,
  } = useProfilMagazin(slug, { me, clientView });

  const firstPaintMarkedRef = useRef(false);
  const firstProductMarkedRef = useRef(false);
  const secondaryMarkedRef = useRef(false);

  useEffect(() => {
    markPmTiming("store:mount");
  }, []);

  useEffect(() => {
    if (!_sellerData || firstPaintMarkedRef.current) return;
    firstPaintMarkedRef.current = true;
    markPmTiming("store:first-paint");
    logPmTimingSummary();
  }, [_sellerData]);

  useEffect(() => {
    if (!products?.length || firstProductMarkedRef.current) return;
    firstProductMarkedRef.current = true;
    markPmTiming("store:first-product-visible");
    logPmTimingSummary();
  }, [products]);

  /*
   * Câmpanii/colecții - secțiune secundară, nu e necesară pentru
   * primul paint (cover/avatar/nume/rating/descriere/primele produse).
   * Amânată până browserul e liber, ca să nu concureze cu request-ul
   * principal /store/:slug/initial pe lățimea de bandă disponibilă.
   */
  const [deferredSectionsReady, setDeferredSectionsReady] = useState(false);

  useEffect(() => {
    if (!_sellerData) return undefined;

    const run = () => {
      setDeferredSectionsReady(true);
      if (!secondaryMarkedRef.current) {
        secondaryMarkedRef.current = true;
        markPmTiming("store:secondary-content-loaded");
        logPmTimingSummary();
      }
    };

    if ("requestIdleCallback" in window) {
      const idleId = window.requestIdleCallback(run, { timeout: 700 });
      return () => {
        if ("cancelIdleCallback" in window) {
          window.cancelIdleCallback(idleId);
        }
      };
    }

    const t = setTimeout(run, 100);
    return () => clearTimeout(t);
  }, [_sellerData]);

  /*
   * PAGE-AWARE / ENTITY-AWARE: pe /magazin/:slug, entitatea relevantă
   * e produsul DOAR cât timp modalul de editare e deschis (prodModalOpen
   * + editingProduct - id-ul nu vine din URL aici), altfel e chiar
   * magazinul (STORE), DOAR pentru owner - un vizitator oarecare pe
   * magazinul altcuiva nu trebuie să "anunțe" acel magazin ca
   * entitate curentă (nici n-ar avea vreo acțiune disponibilă pe el).
   */
  useAnnounceCurrentEntity(
    prodModalOpen && editingProduct
      ? {
          type: "PRODUCT",
          id: editingProduct.id || editingProduct._id,
          name: editingProduct.title || "",
        }
      : isOwner
        ? { type: "STORE", id: slug, name: slug }
        : null
  );

  useEffect(() => {
    if (!onboardingProducts) return;
    if (!isOwner) return;
    if (loading) return;

    const hasProducts = Array.isArray(products) && products.length > 0;
    if (hasProducts) return;

    setShowAddProductHint(true);
  }, [onboardingProducts, isOwner, loading, products]);

  useEffect(() => {
  if (!showAddProductHint) return;

  const t = setTimeout(() => {
    heroActionsRef.current?.scrollIntoView({
      behavior: "smooth",
      block: "center",
    });
  }, 350);

  return () => clearTimeout(t);
}, [showAddProductHint]);

  function dismissAddProductHint() {
    setShowAddProductHint(false);

    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete("onboarding");
        return next;
      },
      { replace: true }
    );
  }

  const [profilePatch, setProfilePatch] = useState({});
  const [editingOverride, setEditingOverride] = useState(null);
  // pasul la care se deschide editorul ("details" = include secțiunea
  // GPSR, pentru butonul „Completează informațiile de siguranță")
  const [productModalStep, setProductModalStep] = useState("images");
  const saveProductLockRef = useRef(false);
  const sellerData = useMemo(
    () => ({ ...(_sellerData || {}), ...profilePatch }),
    [_sellerData, profilePatch]
  );

  const {
    coverUrl,
    avatarUrl,
    setLocalCacheT,
    avatarInputRef,
    coverInputRef,
    saveStorePatch,
    onAvatarChange,
    onCoverChange,
    broadcastProfileUpdated,
  } = useStoreMediaUpload({
    sellerData,
    slug,
    cacheT,
    setProfilePatch,
  });

  const {
    shopName,
    brandStory,
    city,
    citySlug: rawCitySlug,
    country,
    tags = [],
    website,
    slug: sdSlug,
    profile,
  } = sellerData || {};

  const storeSlug = sellerData?.slug || sellerData?.profile?.slug || slug;

  const vendorId =
    sellerData?.vendorId ||
    sellerData?.profile?.vendorId ||
    sellerData?.vendor?.id ||
    sellerData?.vendor?._id ||
    sellerData?.service?.vendorId ||
    sellerData?.service?.vendor?.id ||
    sellerData?.service?.vendor?._id ||
    _sellerData?.vendorId ||
    _sellerData?.profile?.vendorId ||
    _sellerData?.vendor?.id ||
    _sellerData?.vendor?._id ||
    _sellerData?.service?.vendorId ||
    _sellerData?.service?.vendor?.id ||
    _sellerData?.service?.vendor?._id ||
    null;

  const serviceId =
    sellerData?.serviceId ||
    sellerData?.service?.id ||
    sellerData?.service?._id ||
    sellerData?.id ||
    sellerData?._id ||
    _sellerData?.serviceId ||
    _sellerData?.service?.id ||
    _sellerData?.service?._id ||
    _sellerData?.id ||
    _sellerData?._id ||
    null;

  const currentShopId = serviceId || storeSlug || sdSlug || slug;

  const { trackCTA, trackMESSAGE } = useStoreTracking({
    vendorId,
    serviceId,
  });

  const [ambassador, setAmbassador] = useState(null);
const [
  artisanWeekPromotion,
  setArtisanWeekPromotion,
] = useState(null);

  useEffect(() => {
    if (!isOwner) return;

    api("/api/ambassadors/me")
      .then(setAmbassador)
      .catch(() => setAmbassador(null));
  }, [isOwner]);
useEffect(() => {
  let alive = true;

  async function loadArtisanWeekPromotion() {
    if (!serviceId && !storeSlug) {
      setArtisanWeekPromotion(null);
      return;
    }

    try {
      const response = await api(
        "/api/public/homepage/artisan-of-the-week"
      );

      if (!alive) {
        return;
      }

      const feature =
        response?.feature || null;

      const artisan =
        response?.artisan || null;

      const featuredServiceId =
        artisan?.id ||
        artisan?.serviceId ||
        artisan?.service?.id ||
        feature?.serviceId ||
        null;

      const featuredSlug =
        artisan?.slug ||
        artisan?.profile?.slug ||
        artisan?.service?.profile?.slug ||
        null;

      const sameService =
        featuredServiceId &&
        serviceId &&
        String(featuredServiceId) ===
          String(serviceId);

      const sameSlug =
        featuredSlug &&
        storeSlug &&
        String(featuredSlug) ===
          String(storeSlug);

      const totalDiscountPercent =
        Number(
          feature?.totalDiscountPercent ??
            artisan?.discount
              ?.totalDiscountPercent ??
            0
        );

      const active =
        feature?.active === true ||
        artisan?.discount?.active === true;

      if (
        (sameService || sameSlug) &&
        active &&
        totalDiscountPercent > 0
      ) {
        setArtisanWeekPromotion({
          totalDiscountPercent,

          // Artfest nu mai contribuie la reducere (audit 2026-09-28).
          platformDiscountPercent: 0,

          vendorDiscountPercent:
            Number(
              feature
                ?.vendorDiscountPercent ??
                artisan?.discount
                  ?.vendorDiscountPercent ??
                0
            ),

          startsAt:
            feature?.startsAt ||
            null,

          endsAt:
            feature?.endsAt ||
            null,
        });

        return;
      }

      setArtisanWeekPromotion(null);
    } catch (error) {
      console.warn(
        "Nu am putut încărca Artizanul săptămânii:",
        error
      );

      if (alive) {
        setArtisanWeekPromotion(null);
      }
    }
  }

  loadArtisanWeekPromotion();

  return () => {
    alive = false;
  };
}, [
  serviceId,
  storeSlug,
]);
  const owner = useStoreOwnerData({
    isOwner,
    sellerData,
    slug,
    needsOnboarding,
    navigate,
    setProfilePatch,
    setLocalCacheT,
    broadcastProfileUpdated,
  });

  const reviews = useStoreReviews({
    slug,
    storeSlug: sdSlug || slug,
    rating,
    serviceId,
    vendorId,
  });

  const follow = useStoreFollow({
    serviceId,
    vendorId,
    slug,
    sdSlug,
    me,
    navigate,
    trackCTA,
    trackMESSAGE,
  });

  const aboutText = (brandStory ?? sellerData?.about ?? "").trim();
  const showAboutSection = isOwner || !!aboutText;

  const [editAbout, setEditAbout] = useState(false);
  const [aboutDraft, setAboutDraft] = useState(aboutText);
  const [savingAbout, setSavingAbout] = useState(false);

  useEffect(() => {
    setAboutDraft(aboutText);
  }, [aboutText]);

  async function handleSaveAbout() {
    if (!isOwner) return;

    const val = (aboutDraft || "").trim();

    try {
      setSavingAbout(true);

      const profileResp = await saveStorePatch({
        about: val,
        brandStory: val,
      });

      setProfilePatch((p) => ({
        ...p,
        about: profileResp.about ?? val,
        brandStory: profileResp.brandStory ?? val,
      }));

      setEditAbout(false);
      setLocalCacheT(Date.now());
      broadcastProfileUpdated(sdSlug || slug);
    } catch (er) {
      // date de contact externe -> mesaj + „Corectează cu ajutorul asistentului”
      if (showContactInfoFix(er)) return;

      alert(er?.message || "Nu am putut salva descrierea magazinului.");
    } finally {
      setSavingAbout(false);
    }
  }

 function handleVendorMessage() {
  if (isOwner) {
    return;
  }

  if (!vendorId) {
    alert("Nu am găsit vendorul pentru acest magazin.");
    return;
  }

  if (!me) {
    const redir = encodeURIComponent(
      window.location.pathname +
        window.location.search
    );

    navigate(
      `/autentificare?redirect=${redir}`
    );

    return;
  }

  trackCTA?.("Request quote from store");

  window.dispatchEvent(
    new CustomEvent(
      "artfest:quote-request",
      {
        detail: {
          productId: null,
          productTitle: null,

          vendorId,
          vendorName:
            shopName ||
            sellerData?.profile?.displayName ||
            sellerData?.displayName ||
            "Magazin Artfest",

          image:
            avatarUrl ||
            coverUrl ||
            null,

          quoteSchema: [],

          fromStore: true,
          storeSlug:
            sdSlug ||
            slug ||
            null,

          storeName:
            shopName ||
            null,
        },
      }
    )
  );
}

  /*
   * "vreau o ofertă" scris liber în AI Assistant pe această pagină ->
   * ACELAȘI handler ca butonul existent (handleVendorMessage,
   * neschimbat), cu vendorId-ul REAL al magazinului (asistentul știe
   * doar slug-ul din URL). Preluăm intenția doar dacă butonul ar face
   * ceva (nu e owner, vendorId cunoscut) - altfel asistentul răspunde
   * singur. Ref, pentru că handleVendorMessage se recreează la fiecare
   * render.
   */
  const quoteIntentStateRef = useRef(null);

  quoteIntentStateRef.current = {
    canHandle: !isOwner && Boolean(vendorId),
    slugs: [slug, sdSlug, storeSlug],
    run: handleVendorMessage,
  };

  useEffect(() => {
    function handleQuoteRequestIntent(event) {
      const state = quoteIntentStateRef.current;

      if (
        !state?.canHandle ||
        !isQuoteIntentForEntity(event, "STORE", state.slugs)
      ) {
        return;
      }

      event.preventDefault();
      state.run();
    }

    window.addEventListener(
      QUOTE_REQUEST_INTENT_EVENT,
      handleQuoteRequestIntent
    );

    return () =>
      window.removeEventListener(
        QUOTE_REQUEST_INTENT_EVENT,
        handleQuoteRequestIntent
      );
  }, []);

  const tabs = useStoreTabs({
    showAboutSection,
    ensureReviewsLoaded: reviews.ensureReviewsLoaded,
  });

  const [cityLabelMap, setCityLabelMap] = useState(null);

  useEffect(() => {
    let alive = true;

    (async () => {
      try {
        const res = await fetch("/api/public/stores/cities");
        if (!res.ok) return;

        const data = await res.json();
        const map = {};

        if (Array.isArray(data?.cities)) {
          for (const c of data.cities) {
            if (c.slug && c.label) map[c.slug] = c.label;
          }
        }

        if (alive) setCityLabelMap(map);
      } catch {
        // noop
      }
    })();

    return () => {
      alive = false;
    };
  }, []);

  const citySlug =
    profile?.citySlug ||
    rawCitySlug ||
    sellerData?.service?.citySlug ||
    sellerData?.vendor?.citySlug ||
    null;

  const niceCity =
    (citySlug && cityLabelMap && cityLabelMap[citySlug]) ||
    profile?.city ||
    sellerData?.service?.city ||
    sellerData?.vendor?.city ||
    city ||
    "";

  const shortText = (
    sellerData?.shortDescription ??
    profile?.shortDescription ??
    profile?.tagline ??
    ""
  ).trim();

  const origin =
    typeof window !== "undefined" && window.location?.origin
      ? window.location.origin
      : "https://www.artfest.ro";

  /*
   * BUGFIX (SEO/canonical) - canonicalul magazinului trebuie să fie
   * determinist (mereu www.artfest.ro, mereu slug-ul din rută), NU
   * derivat din window.location.origin (poate fi non-www) și NU din
   * sdSlug (vine din sellerData, deci e undefined cât timp fetch-ul e
   * în curs - vezi `storeSlug`, care deja are fallback corect pe
   * slug-ul din rută).
   */
  const canonicalSlug = storeSlug || slug || "";
  const pageUrl = `https://www.artfest.ro/magazin/${encodeURIComponent(
    canonicalSlug
  )}`;
  const shareImage =
    coverUrl || avatarUrl || `${origin}/img/share-fallback.jpg`;


  const seoPreloads = coverUrl
    ? [{ href: coverUrl, as: "image", useInDom: true }]
    : [];
const gateServiceId =
  serviceId ||
  sellerData?.service?.id ||
  sellerData?.serviceId ||
  sellerData?.id ||
  _sellerData?.service?.id ||
  _sellerData?.serviceId ||
  _sellerData?.id ||
  null;
const [gateState, setGateState] = useState({
  open: false,
  loading: false,
  error: "",
  docs: null,
  serviceId: null,
  profile: null,
  sellerData: null,
});

  /*
   * „Adaugă produs”: local (flag activ) deschide Smart Listing; în producție,
   * ProductModal - EXACT ca înainte. Editarea (openEditProduct) nu trece pe aici.
   */
  function openNewProductEntry() {
    // venit din Smart Listing („Editorul avansat”): direct în ProductModal
    if (forceAdvancedEditorRef.current) {
      forceAdvancedEditorRef.current = false;
      openNewProduct();
      return;
    }
    // doar cu VITE_SMART_LISTING_ENABLED=1 (altfel ProductModal, ca înainte)
    if (smartListingAccessFor(me).canSave && storeSlug) {
      openSmartListing(storeSlug);
      return;
    }
    openNewProduct();
  }

  /*
   * „Continuă în Editorul avansat” din Smart Listing: ciorna e deja în cheia
   * de ciornă a ProductModal (artfest-product-draft-<slug>), care o restaurează
   * la deschiderea unui produs NOU. Doar proprietarul; parametrul se șterge.
   */
  const forceAdvancedEditorRef = useRef(false);
  // o singură deschidere: filtrele listei pot rescrie URL-ul cu parametrul vechi,
  // iar o a doua deschidere ar goli formularul transferat
  const advancedEditorOpenedRef = useRef(false);

  useEffect(() => {
    // doar local (Smart Listing e doar în `vite dev`) - în producție nimic nu se schimbă
    if (!isSmartListingEnabled()) return;
    if (searchParams.get("editorAvansat") !== "1" || !isOwner || !storeSlug) return;
    if (advancedEditorOpenedRef.current) return;
    advancedEditorOpenedRef.current = true;
    const next = new URLSearchParams(searchParams);
    next.delete("editorAvansat");
    setSearchParams(next, { replace: true });
    // aceleași verificări ca „Adaugă produs” (limită de plan, declarația pentru primul produs)
    forceAdvancedEditorRef.current = true;
    handleAddProduct();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, isOwner, storeSlug]);

  // „Continuă în Editorul avansat” din modal, chiar pe pagina acestui magazin: fără navigare
  useEffect(() => {
    if (!isSmartListingEnabled()) return undefined;
    const onAdvanced = (event) => {
      if (event.detail?.storeSlug !== storeSlug || !isOwner) return;
      event.preventDefault();
      forceAdvancedEditorRef.current = true;
      handleAddProduct();
    };
    window.addEventListener(SMART_LISTING_ADVANCED_EVENT, onAdvanced);
    return () => window.removeEventListener(SMART_LISTING_ADVANCED_EVENT, onAdvanced);
  });

  // editare în Smart Listing -> „Editorul avansat”: ProductModal-ul existent, pentru același produs
  useEffect(() => {
    if (!isSmartListingEnabled()) return undefined;
    const onEditAdvanced = (event) => {
      if (event.detail?.storeSlug !== storeSlug || !isOwner || !event.detail?.productId) return;
      event.preventDefault();
      openEditProduct({ id: event.detail.productId }, { advanced: true });
    };
    window.addEventListener(SMART_LISTING_EDIT_ADVANCED_EVENT, onEditAdvanced);
    return () => window.removeEventListener(SMART_LISTING_EDIT_ADVANCED_EVENT, onEditAdvanced);
  });

  async function handleAddProduct() {
    dismissAddProductHint();

    if (!isOwner) return;

    if (owner.prodLimits?.canAdd === false) {
      alert(
        productLimitMessage(owner.prodLimits) || "Ai atins limita de produse a planului."
      );
      navigate("/setari?tab=subscription");
      return;
    }

    const hasProducts = Array.isArray(products) && products.length > 0;

    if (hasProducts) {
      openNewProductEntry();
      return;
    }

    try {
      setGateState((s) => ({ ...s, loading: true, error: "" }));

      const resp = await api("/api/vendor/product-declaration/status", {
        method: "GET",
      });

      if (resp?.accepted) {
  setGateState((s) => ({
    ...s,
    loading: false,
    open: false,
  }));

  openNewProductEntry();
  return;
}

      setGateState({
  open: true,
  loading: false,
  error: "",
  docs: {
    products_addendum: {
      doc_key: "PRODUCTS_ADDENDUM",
      url: resp?.productsAddendumUrl || "/anexa-produse",
      version: resp?.productsAddendumVersion || null,
    },
    returns_policy_ack: {
      doc_key: "RETURNS_POLICY_ACK",
      url: resp?.returnsPolicyUrl || "/politica-retur",
      version: resp?.returnsPolicyVersion || null,
    },
    shipping_addendum: {
      doc_key: "SHIPPING_ADDENDUM",
      url: resp?.shippingAddendumUrl || "/anexa-expediere",
      version: resp?.shippingAddendumVersion || null,
    },
    product_declaration: {
      doc_key: "PRODUCT_DECLARATION",
      version: resp?.version || "1.0.0",
    },
  },
 serviceId: gateServiceId,
  profile,
  sellerData,
});
    } catch (e) {
      console.error("product-declaration/status error", e);

      setGateState((s) => ({
        ...s,
        loading: false,
        error:
          e?.message ||
          "Nu am putut verifica declarația produselor. Poți continua să adaugi produsul.",
      }));

      openNewProductEntry();
    }
  }
async function handleAcceptGate() {
  setGateState((s) => ({
    ...s,
    open: false,
    loading: false,
    error: "",
  }));

  openNewProductEntry();
}

  // formularul produsului cum a fost încărcat: la salvare se trimit doar diferențele
  const editOriginalFormRef = useRef(null);

  async function openEditProduct(p, options = {}) {
    if (!p) return;

    const id = p.id || p._id;
    if (!id) return;

    // local (`vite dev` + flag): editarea în Smart Listing; „Editorul avansat” revine aici
    // cu `advanced: true`. Fără VITE_SMART_LISTING_ENABLED=1 -> ProductModal, ca înainte.
    if (!options.advanced && smartListingAccessFor(me).canSave && storeSlug) {
      openSmartListingEdit({ storeSlug, productId: id });
      return;
    }

    try {
      const full = await fetchVendorProduct(id);

      const loadedForm = productFormFromApi(full);
      editOriginalFormRef.current = loadedForm;
      setProdForm(loadedForm);

      setEditingOverride(full);
      setProductModalStep(options?.step || "images");
      setProdModalOpen(true);
    } catch (er) {
      console.error("Nu am putut încărca produsul pentru editare:", er);
      alert("Nu am putut încărca produsul pentru editare.");
    }
  }

  function closeProductModal() {
    saveProductLockRef.current = false;
    setProdModalOpen(false);
    setEditingOverride(null);
    setProductModalStep("images");
  }

  async function handleSaveProduct(e) {
    e?.preventDefault?.();

    if (saveProductLockRef.current) return;
    saveProductLockRef.current = true;

    // cheia operațiunii de creare: aceeași la reîncercări (și după reîncărcare), nouă după o creare confirmată
    const isEdit =
      !!editingOverride && (editingOverride.id || editingOverride._id);
    const createStore = sellerData?.slug || sellerData?.profile?.slug || slug;
    const createKeyScope = `modal:${me?.id || "anon"}:${createStore || "default"}`;

    try {
      let saved;

      if (isEdit) {
        saved = await updateVendorProduct(
          editingOverride.id || editingOverride._id,
          prodForm,
          editOriginalFormRef.current
        );
      } else {
        if (!createStore) throw new Error("Slug lipsă la creare produs.");

        saved = await api(
          `/api/vendors/store/${encodeURIComponent(createStore)}/products`,
          {
            method: "POST",
            body: buildProductPayload(prodForm),
            headers: idempotencyHeaders(getCreateOperationKey(localStorage, createKeyScope)),
          }
        );
        // creare confirmată (serverul a întors produsul) -> următorul produs are altă cheie
        clearCreateOperationKey(localStorage, createKeyScope);
      }

      // categoriile individuale ale magazinului (Pro / Business): după produs, separat; o eroare aici nu
      // anulează salvarea produsului
      const savedId = saved?.id || saved?.product?.id || (isEdit ? editingOverride.id || editingOverride._id : null);
      const storeCategoriesResult = await persistFormStoreCategories(savedId, prodForm);

      dispatchProductSaved(saved, { isEdit, shopId: currentShopId });

      closeProductModal();

      if (storeCategoriesResult.error) window.alert(storeCategoriesResult.error);

      showProductSaveReport(saved);
    } catch (er) {
      // cheia a creat deja alt produs (date diferite): următoarea salvare pornește o operațiune nouă
      if (!isEdit && describeProductSaveError(er).kind === "conflict") {
        clearCreateOperationKey(localStorage, createKeyScope);
      }
      handleProductSaveError(er, { navigate, creating: !isEdit });
      // formularul și ciorna rămân (ProductModal le golește doar după o salvare reușită)
      throw er;
    } finally {
      saveProductLockRef.current = false;
    }
  }

  /*
   * „Aplică varianta propusă” din Asistent pentru o salvare blocată
   * (date de contact externe): textul corectat intră ÎNAPOI în formularul
   * deschis - vendorul verifică și salvează din nou (celelalte modificări
   * nesalvate din formular nu se pierd). Ref, pentru valorile curente.
   */
  const contactFixApplyRef = useRef(null);

  contactFixApplyRef.current = {
    prodModalOpen,
    editingId: editingOverride?.id || editingOverride?._id || null,
  };

  useEffect(() => {
    function handleContactFixApply(event) {
      const detail = event?.detail || {};
      const state = contactFixApplyRef.current || {};

      if (
        applyContactFixToProductForm(detail, {
          open: state.prodModalOpen,
          editingId: state.editingId,
          setForm: setProdForm,
        })
      ) {
        return;
      }

      if (detail.entityType === "STORE" && detail.field === "about") {
        setAboutDraft(detail.text);
        setEditAbout(true);
      }
    }

    window.addEventListener(CONTACT_FIX_APPLY_EVENT, handleContactFixApply);

    return () =>
      window.removeEventListener(CONTACT_FIX_APPLY_EVENT, handleContactFixApply);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const hasData = !!(
    _sellerData?.slug ||
    _sellerData?.profile?.slug ||
    _sellerData?.serviceId ||
    _sellerData?.vendorId
  );

  if (loading && !hasData) {
    /*
     * BUGFIX (SEO/canonical) - canonicalul trebuie să existe din
     * primul render, nu doar după ce se termină fetch-ul de
     * sellerData. slug-ul e deja disponibil din useParams(), deci
     * pageUrl e corect chiar și aici (vezi calculul de mai sus).
     */
    return (
      <>
        <SEO canonical={pageUrl} url={pageUrl} />
        <ProfilMagazinSkeleton preview={storeSummary} />
      </>
    );
  }

  if (owner.shouldShowOnboardingGate) {
    return (
      <div style={{ padding: "2rem" }}>
        <h2 style={{ marginBottom: 8 }}>Încă nu ai configurat magazinul</h2>

        <p style={{ marginBottom: 16 }}>
          Pentru a-ți publica magazinul, completează pașii de onboarding.
        </p>

        <button
          type="button"
          className={styles.followBtn}
          onClick={() => navigate("/onboarding")}
        >
          Continuă crearea magazinului
        </button>
      </div>
    );
  }

  if (!loading && !hasData && err) {
    return (
      <div style={{ padding: "2rem" }}>
        {err}

        {isOwner && (
          <div style={{ marginTop: 16 }}>
            <button
              type="button"
              className={styles.followBtn}
              onClick={() => navigate("/onboarding")}
            >
              Continuă crearea magazinului
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <>
      <SEO
        title={shopName}
        description={
          shortText ||
          brandStory ||
          sellerData?.about ||
          "Descoperă produse unicat create de artizani pe Artfest."
        }
        url={pageUrl}
        image={shareImage}
        canonical={pageUrl}
        preloads={seoPreloads}
        jsonLd={[
          {
            "@context": "https://schema.org",
            "@type": "Organization",
            name: shopName,
            url: pageUrl,
            logo: shareImage,
          },
          /*
           * BUGFIX (SEO) - WebSite/SearchAction eliminat: ținta
           * (/cauta?q={search_term_string}) nu corespunde vreunei
           * rute reale din App.jsx, iar acest bloc se emitea
           * identic (doar cu url:origin, nespecific magazinului) pe
           * FIECARE pagină de magazin, ceea ce îl duplica inutil de
           * N ori. Google descoperea și încerca să acceseze URL-ul
           * literal cu acolade, apărând apoi în GSC ca
           * "Crawled - currently not indexed". Se poate reintroduce,
           * o singură dată la nivel de site (nu per magazin), doar
           * după ce există o rută /cauta funcțională.
           */
        ]}
      />

      <div className={styles.wrapper}>
      {clientView ? <ClientViewBanner pathname={location.pathname} /> : null}
      {isOwner ? (
        <StoreOwnerViewBar
          pathname={location.pathname}
          serviceId={serviceId}
          marketplaceStatus={owner.ownerStores?.find((s) => s.id === serviceId)?.marketplaceStatus}
        />
      ) : null}
      <StoreHero
  isOwner={isOwner}
  isUser={isUser}
  shopName={shopName}
  shortText={shortText}
  artisanWeekPromotion={artisanWeekPromotion}
  origin={origin}
  sdSlug={sdSlug || slug}
  coverUrl={coverUrl}
  avatarUrl={avatarUrl}
  coverInputRef={coverInputRef}
  avatarInputRef={avatarInputRef}
  onCoverChange={onCoverChange}
  onAvatarChange={onAvatarChange}
  ownerStores={owner.ownerStores}
  ownerStoresLoading={owner.ownerStoresLoading}
  handleGoToOwnerStore={owner.handleGoToOwnerStore}
  handleCreateNewStoreFromProfile={
    owner.handleCreateNewStoreFromProfile
  }
  sellerType={sellerData?.sellerType}
  sellerTypeLabel={sellerData?.sellerTypeLabel}
  serviceIsActive={owner.serviceIsActive}
  activationBusy={owner.activationBusy}
  ownerChecksLoading={owner.ownerChecksLoading}
  handleToggleActive={owner.handleToggleActive}
  activationError={owner.activationError}
  serviceId={serviceId}
  followersCount={follow.followersCount}
  canAddProduct={owner.canAddProduct}
  prodLimits={owner.prodLimits}
  handleAddProduct={handleAddProduct}
  onOpenCampaigns={() => navigate(COLLECTIONS_HUB_URL)}
  showAddProductHint={showAddProductHint}
  heroActionsRef={heroActionsRef}
  onDismissAddProductHint={dismissAddProductHint}
  handleContactVendor={handleVendorMessage}
  ambassador={ambassador}
  following={follow.following}
  followLoading={follow.followLoading}
  toggleFollow={follow.toggleFollow}
  trackCTA={trackCTA}
/>

{deferredSectionsReady && (
  <StoreCampaignCollections storeSlug={storeSlug} />
)}
<div className={styles.card}>

          <StoreSections
            tabs={tabs.tabs}
            activeTab={tabs.activeTab}
            onJump={tabs.onJump}
            showAboutSection={showAboutSection}
            aboutRef={tabs.aboutRef}
            infoRef={tabs.infoRef}
            productsRef={tabs.productsRef}
            reviewsRef={tabs.reviewsRef}
            aboutText={aboutText}
            traderStatus={sellerData?.traderStatus}
            traderStatusLabel={sellerData?.traderStatusLabel}
            isOwner={isOwner}
            editAbout={editAbout}
            aboutDraft={aboutDraft}
            onToggleEditAbout={() => setEditAbout((x) => !x)}
            onChangeAbout={setAboutDraft}
            onSaveAbout={handleSaveAbout}
            savingAbout={savingAbout}
            tags={tags}
            niceCity={niceCity}
            country={country}
            website={website}
            editInfo={editInfo}
            savingInfo={savingInfo}
            infoErr={infoErr}
            infoDraft={infoDraft}
            onChangeInfoDraft={onChangeInfoDraft}
            setEditInfo={setEditInfo}
            saveInfoNow={saveInfoNow}
            trackCTA={trackCTA}
            products={products}
            storeSlug={storeSlug}
            productsLoading={loading}
            shopId={currentShopId}
            serviceId={serviceId}
            viewMode={viewMode}
            favorites={favorites}
            navigate={navigate}
            handleAddProduct={handleAddProduct}
            productsCacheT={productsCacheT}
            openEditProduct={openEditProduct}
            categories={categories}
            rating={rating}
            revState={reviews.revState}
            me={me}
            changeQueryFromUI={reviews.changeQueryFromUI}
            onSubmitUserReview={reviews.onSubmitUserReview}
            onHelpful={reviews.onHelpful}
            onReport={reviews.onReport}
            onVendorReply={reviews.onVendorReply}
            onDeleteUserReview={reviews.onDeleteUserReview}
            onVendorDeleteReply={reviews.onVendorDeleteReply}
          />
        </div>
      </div>

      <StoreModals
        gateState={gateState}
        setGateState={setGateState}
        handleAcceptGate={handleAcceptGate}
        prodModalOpen={prodModalOpen}
        closeProductModal={closeProductModal}
        savingProd={savingProd}
        editingProduct={editingProduct}
        editingOverride={editingOverride}
        prodForm={prodForm}
        setProdForm={setProdForm}
        categories={categories}
        handleSaveProduct={handleSaveProduct}
        storeSlug={storeSlug}
        serviceId={serviceId}
        sellerData={_sellerData}
        productModalStep={productModalStep}
      />
    </>
  );
}