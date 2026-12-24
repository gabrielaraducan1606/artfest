// src/App.jsx

import { isSmartListingEnabled } from "./features/smartListing/smartListingAccess.js";
import {
  BrowserRouter,
  Routes,
  Route,
  Navigate,
  Outlet,
  useSearchParams,
  useParams,
  useLocation,
} from "react-router-dom";

import {
  useEffect,
  useState,
  lazy,
  Suspense,
} from "react";

import { ToastContainer } from "react-toastify";
import "react-toastify/dist/ReactToastify.css";

import ScrollManager from "./components/ScrollManager/ScrollManager.jsx";
import InfluencerAttributionCapture from "./components/InfluencerAttributionCapture.jsx";
import AppLayout from "./components/Navbar/AppLayout.jsx";
import Navbar from "./components/Navbar/Navbar.jsx";

import Home from "./pages/Home";

import Checkout from "./pages/Checkout/Checkout";
import ThankYou from "./pages/Checkout/Thankyou.jsx";

import CookiesPolicy from "./pages/CookieBanner/CookiePolicy";
import ReturnPolicy from "./pages/CookieBanner/ReturnPolicy";
import CookiePreferences from "./pages/CookieBanner/CookiePreferences";
import CookieBanner from "./pages/CookieBanner/CookieBanner";

import PublicCollectionPage from "./pages/Collections/PublicCollections.jsx";
import CollectionsIndexPage from "./pages/Collections/CollectionsIndex.jsx";
import PublicCampaignPage from "./pages/Campaigns/PublicCampaignPage.jsx";
import PublicInfluencerCollectionPage
  from "./pages/Influencer/PublicInfluencerCollectionPage/PublicInfluencerCollectionPage.jsx";
import PublicVendorCollectionPage
  from "./pages/VendorCollections/PublicVendorCollectionPage.jsx";
import Login from "./pages/Auth/Login/Login";
import { getSafeLoginRedirect, loginPathFor } from "./pages/Auth/Login/loginRedirect.js";
import {
  hasGuestLoginIntent,
  legacyRequestLinkTarget,
  useGuestRequestsEnabled,
} from "./pages/Home/CustomerRequestsSection/guestRequest.js";
import { AdminArea } from "./pages/Admin/AdminArea.jsx";
import Register from "./pages/Auth/Register/Register";
import ForgotPassword from "./pages/Auth/ForgotPassword";
import ResetPassword from "./pages/Auth/ResetPassword";
import VerifyEmail from "./pages/Auth/VerifyEmail/VerifyEmail";

import Desktop from "./pages/Dasboard/Desktop";

import OnboardingServices from "./pages/Vendor/Onboarding/OnBoardingServices/OnBoardingServices";
import { EXPLORE_PATH } from "./pages/Vendor/Onboarding/OnBoardingServices/onboardingChoice.js";
import OnboardingDetails from "./pages/Vendor/Onboarding/OnBoardingDetails/OnBoardingDetails";

// Lazy - profil magazin public, fișier mare; nu are ce căuta în
// bundle-ul inițial al Products/Home. Prefetch-uit explicit la
// hover/focus/touch pe cardul magazinului sau pe linkul vânzătorului
// din ProductDetails.
const ProfilMagazin = lazy(() =>
  import("./pages/Vendor/ProfilMagazin/ProfilMagazin")
);
import StoreRedirect from "./pages/Vendor/ProfilMagazin/StoreRedirect";
// Cereri fără cont (vizitatori din QR): confirmarea din email și accesul la cereri
const GuestRequestConfirmPage = lazy(() =>
  import("./pages/Home/CustomerRequestsSection/GuestRequestConfirmPage.jsx")
);
const GuestRequestAccessPage = lazy(() =>
  import("./pages/Home/CustomerRequestsSection/GuestRequestAccessPage.jsx")
);
const QrRequestRedirect = lazy(() =>
  import("./pages/Home/CustomerRequestsSection/QrRequestRedirect.jsx")
);
const VendorStoresPage = lazy(() =>
  import("./pages/Vendor/VendorStoresPage/VendorStoresPage")
);
// Lazy - fișier mare (4700+ linii); nu are ce căuta în bundle-ul
// inițial al paginii Produse. Prefetch-uit explicit la hover/focus
// pe ProductCard, ca tranziția să rămână instantă în fluxul normal.
const DetaliiProdus = lazy(() =>
  import("./pages/Vendor/Produse/ProductDetails")
);

import WishlistPage from "./pages/Wishlist/Wishlist";
import CartPage from "./pages/Cart/Cart";

import VendorVisitorsPage from "./pages/Vendor/Visitors/Visitors";
import VendorMessagesPage from "./pages/Vendor/Mesaje/Messages.jsx";
import UserMessagesPage from "./pages/User/Messages/UserMessages.jsx";

import VendorSupportPage from "./pages/Vendor/VendorSupport/VendorSupportPage.jsx";
import UserSupportPage from "./pages/User/UserSupport/UserSupportPage.jsx";
import GuestSupportPage from "./pages/Guest/GuestSupport/GuestSupportPage.jsx";
import AdminSupportPage from "./pages/Admin/AdminSupport/AdminSupportPage.jsx";

import GuestOrderPage from "./pages/Guest/GuestOrder/GuestOrder.jsx";
import GuestReturnsPage from "./pages/Guest/GuestReturns/GuestReturnsPage.jsx";

import SettingsPage from "./pages/Vendor/Settings/Settings";
import ConfirmDeactivateVendor from "./pages/Vendor/Settings/ConfirmDeactivateVendor.jsx";
import NotificationsPage from "./pages/Vendor/Notifications/Notifications";

import OrdersPage from "./pages/User/Orders/UserOrders.jsx";
import MyOrderDetailsPage from "./pages/User/Orders/UserOrderDetails.jsx";

const VendorOrdersPlanningPage = lazy(() =>
  import("./pages/Vendor/Orders/VendorOrdersPlaningPage.jsx")
);
const VendorFairPage = lazy(() => import("./pages/Vendor/Fair/FairPage.jsx"));
// Smart Listing (adăugare + editare produse): activ DOAR cu VITE_SMART_LISTING_ENABLED=1
// (Vercel / .env); fără flag nu se montează nimic și nici nu se încarcă codul lui.
// Accesul efectiv (rol): features/smartListing/smartListingAccess.js
const SMART_LISTING_ENABLED = isSmartListingEnabled();
const SmartListingRoute = SMART_LISTING_ENABLED
  ? lazy(() => import("./features/smartListing/SmartListingRoute.jsx"))
  : null;
const SmartListingModal = SMART_LISTING_ENABLED
  ? lazy(() => import("./features/smartListing/SmartListingModal.jsx"))
  : null;
const FairRulesDraftPage = lazy(() => import("./pages/Vendor/Fair/FairRulesDraftPage.jsx"));
const SecretSantaPage = lazy(() => import("./pages/SecretSanta/SecretSantaPage.jsx"));
// catalogul public al târgului (artfest.ro/cadou) - pagină independentă, fără bara marketplace
const CadouPage = lazy(() => import("./pages/Cadou/CadouPage.jsx"));
const StoreDesignPage = lazy(() => import("./pages/Vendor/StoreDesign/StoreDesignPage.jsx"));
const StoreCategoriesPage = lazy(() => import("./features/storeCategories/StoreCategoriesPage.jsx"));
const StoreBuilderPage = STORE_BUILDER_ENABLED
  ? lazy(() => import("./features/storeBuilder/StoreBuilderPage.jsx"))
  : null;
// previzualizarea completă a site-ului propriu (ciorna, privată): pe tot ecranul, fără bara marketplace
const StorefrontPreviewPage = STORE_BUILDER_ENABLED
  ? lazy(() => import("./features/storefront/StorefrontPreviewPage.jsx"))
  : null;
import { STORE_BUILDER_ENABLED } from "./config/features.js";
import ProductsPage from "./pages/Products/Products";
import StoresPage from "./pages/Stores/StoresPage";
import AccountPage from "./pages/AccountPage/AccountPage";
import MobileCategories from "./pages/Categories/MobileCategories";

const ShopPlanner = lazy(() =>
  import("./pages/Vendor/Planner/ShopPlanner")
);

import VendorOrdersPage from "./pages/Vendor/Orders/Orders";
// Lazy - fișier mare (2500+ linii); prefetch-uit explicit la
// hover/focus/touch pe un rând din tabelul de comenzi, ca navigarea
// efectivă să nu mai aștepte descărcarea codului paginii.
const OrderDetailsPage = lazy(() =>
  import("./pages/Vendor/Orders/OrdersDetailsPage")
);

import CatalogProdusePage from "./pages/Vendor/CatalogProduse/CatalogProduse.jsx";

const VendorInvoicesPage = lazy(() =>
  import("./pages/Vendor/Invoices/InvoicePage.jsx")
);
const VendorStoreCustomersPage = lazy(() => import("./pages/Vendor/StoreCustomers/StoreCustomersPage.jsx"));
const StoreCustomerDocumentsPage = lazy(() => import("./pages/StoreCustomerDocuments/StoreCustomerDocumentsPage.jsx"));
const CostLibraryPage = lazy(() =>
  import("./pages/Vendor/CostsProfit/CostLibraryPage.jsx")
);
const ProfitabilityPage = lazy(() =>
  import("./pages/Vendor/CostsProfit/ProfitabilityPage.jsx")
);
const ProductCostingDetailPage = lazy(() =>
  import("./pages/Vendor/CostsProfit/ProductCostingDetailPage.jsx")
);
const ProductChangesPage = lazy(() =>
  import("./pages/Vendor/ProductChanges/ProductChangesPage.jsx")
);
const UserInvoicesPage = lazy(() =>
  import("./pages/User/Invoices/UserInvoicesPage")
);

import UserDesktop from "./pages/User/UserDesktop/UserDesktop.jsx";

const AdminDesktop = lazy(() =>
  import("./pages/Admin/AdminDesktop/AdminDesktop.jsx")
);
const AdminMarketingPage = lazy(() =>
  import("./pages/Admin/AdminMarketing/AdminMarketingPage.jsx")
);
const AdminMaintenance = lazy(() =>
  import("./pages/Admin/AdminMaintenance/AdminMaintenancePage.jsx")
);
const AdminVendorPlansPage = lazy(() =>
  import("./pages/Admin/AdminVendorPlansPage/AdminVendorPlansPage.jsx")
);
const AdminVendorSubscriptionsPage = lazy(() =>
  import("./pages/Admin/AdminPlanServices/AdminVendorSubscriptionsPage.jsx")
);
const AdminMeetingsPage = lazy(() =>
  import("./pages/Admin/AdminPlanServices/AdminMeetingsPage.jsx")
);
const AdminDomainsPage = lazy(() =>
  import("./pages/Admin/AdminDomains/AdminDomainsPage.jsx")
);
const AdminMarketplacePage = lazy(() =>
  import("./pages/Admin/AdminMarketplace/AdminMarketplacePage.jsx")
);
const AdminAiUsagePage = lazy(() =>
  import("./pages/Admin/AdminAiUsagePage/AdminAiUsagePage.jsx")
);
const AdminCouriersPage = lazy(() =>
  import("./pages/Admin/AdminCouriersPage/AdminCouriersPage.jsx")
);
const AdminPickupsPage = lazy(() =>
  import("./pages/Admin/AdminPickupsPage/AdminPickupsPage.jsx")
);
const AdminBillingToClientPage = lazy(() =>
  import("./pages/Admin/AdminBillingToClient/AdminBillingToClient.jsx")
);

import CategoryPage from "./pages/CategoryPage/CategoryPage.jsx";
const RouteIncidentsPage = lazy(() =>
  import("./pages/Admin/AdminIncidentsPage/AdminIncidentsPage.jsx")
);

import UserSettingsPage from "./pages/User/UserSettings/UserSettingsPage.jsx";
import UserNotificationsPage from "./pages/User/Notification/UserNotaificationPage.jsx";

import AmbassadorsPage from "./pages/Home/AmbassadorPage/AmbassadorPage.jsx";
import ServiciiDigitale from "./pages/ServiciiDigitale/ServiciiDigitale.jsx";
import CustomerRequestDetailsPage
  from "./pages/Home/CustomerRequestsSection/CustomerRequestDetailsPage.jsx";
  import CustomerRequestsPage
  from "./pages/Home/CustomerRequestsSection/CustomerRequestsPage.jsx";

  import InfluencerRegisterPage from "./pages/Influencer/InfluencerRegisterPage.jsx";
/*
 * Audit performanță 2026-09-23 - lazy la nivel de rută, mirror al
 * AdminDesktop/ProfilMagazin de mai sus. Dashboardul influencer (3456
 * linii + secțiunea de resurse + cele 4 modale, toate importate static
 * din interiorul lui) intra azi în bundle-ul PRINCIPAL, descărcat de
 * orice vizitator - indiferent dacă e influencer sau nu. Prefetch-uit
 * explicit la hover/focus/touchstart pe linkurile către /influencer
 * (Navbar.jsx), ca navigarea efectivă să nu mai aștepte chunk-ul.
 */
const InfluencerCompliancePage = lazy(() =>
  import("./pages/Influencer/InfluencerCompliancePage/InfluencerCompliancePage.jsx")
);
// Artfest Creators (etapa 1a) - rute lazy, disponibile permanent (doar pentru influenceri autentificați)
const CreatorsHomePage = lazy(() => import("./features/creators/CreatorsHomePage.jsx"));
const CreatorOnboardingPage = lazy(() => import("./features/creators/CreatorOnboardingPage.jsx"));
const CreatorOffersPage = lazy(() => import("./features/creators/CreatorOffersPage.jsx"));
// Artfest Creators (etapa 1b) - catalogul influencerilor pentru vânzători
const CreatorsCatalogPage = lazy(() => import("./features/creators/vendor/CreatorsCatalogPage.jsx"));
const CreatorCatalogProfilePage = lazy(() => import("./features/creators/vendor/CreatorCatalogProfilePage.jsx"));
// Artfest Creators (etapa 2a) - colaborări în schimbul produselor (vânzător + influencer)
const VendorCollabsPage = lazy(() => import("./features/creators/collabs/VendorCollabsPage.jsx"));
const VendorCollabDetailPage = lazy(() => import("./features/creators/collabs/VendorCollabDetailPage.jsx"));
const ProposeCollabPage = lazy(() => import("./features/creators/collabs/ProposeCollabPage.jsx"));
const CreatorCollabsPage = lazy(() => import("./features/creators/collabs/CreatorCollabsPage.jsx"));
const CreatorCollabDetailPage = lazy(() => import("./features/creators/collabs/CreatorCollabDetailPage.jsx"));
const InfluencerDashboardPage = lazy(() =>
  import("./pages/Influencer/InfluencerDashboardPage/InfluencerDashboardPage.jsx")
);
import {
  SEOProvider,
} from "./components/Seo/SeoProvider";

import {
  useAuth,
} from "./pages/Auth/Context/context.js";

/* ================= Helpers ================= */

function ResetOrForgot() {
  const [params] =
    useSearchParams();

  const token =
    params.get("token");

  return token
    ? <ResetPassword />
    : <ForgotPassword />;
}

/*
 * Ruta veche "/vendor/promovari" a devenit tabul "Promoții" din
 * /vendor/catalog (vezi CatalogProduse.jsx) - păstrăm ruta veche ca
 * redirect (nu link mort), păstrând `featureId` dacă vine dintr-un
 * link mai vechi (email/notificare) care deschide direct o promovare.
 */
function VendorPromotionsRedirect() {
  const [searchParams] =
    useSearchParams();

  const featureId =
    searchParams.get("featureId");

  const target = featureId
    ? `/vendor/catalog?tab=promotions&featureId=${encodeURIComponent(
        featureId
      )}`
    : "/vendor/catalog?tab=promotions";

  return (
    <Navigate
      to={target}
      replace
    />
  );
}

function AtSlugRedirect() {
  const { slug } =
    useParams();

  return (
    <Navigate
      to={`/magazin/${slug}`}
      replace
    />
  );
}

function getLegalBase() {
  return (
    import.meta.env.VITE_API_URL ||
    window.location.origin
  )
    .replace(/\/+$/, "")
    .replace(/\/api$/i, "");
}

function LegalHtmlRoute({
  path,
  title,
}) {
  const [html, setHtml] =
    useState("");

  const [loading, setLoading] =
    useState(true);

  const [err, setErr] =
    useState("");

  useEffect(() => {
    const ctrl =
      new AbortController();

    async function load() {
      try {
        setLoading(true);
        setErr("");

        const res =
          await fetch(
            `${getLegalBase()}${path}`,
            {
              signal:
                ctrl.signal,

              credentials:
                "include",
            }
          );

        if (!res.ok) {
          throw new Error(
            `HTTP ${res.status}`
          );
        }

        const text =
          await res.text();

        setHtml(text);
      } catch (e) {
        if (
          e.name ===
          "AbortError"
        ) {
          return;
        }

        setErr(
          `Nu am putut încărca ${title}.`
        );
      } finally {
        setLoading(false);
      }
    }

    load();

    return () =>
      ctrl.abort();
  }, [path, title]);

  if (loading) {
    return (
      <div
        style={{
          padding: 24,
        }}
      >
        Se încarcă…
      </div>
    );
  }

  if (err) {
    return (
      <div
        style={{
          padding: 24,
        }}
      >
        {err}
      </div>
    );
  }

  return (
    <section
      style={{
        maxWidth: 900,
        margin: "40px auto",
        padding: "0 16px",
      }}
    >
      <div
        dangerouslySetInnerHTML={{
          __html: html,
        }}
      />
    </section>
  );
}

/*
 * Regulamentul Târgului Artfest, pe versiuni: /targ-artfest/regulament/v1.0.0.
 * Backend-ul servește doar versiunile PUBLICATE (altfel 404 => mesaj de eroare).
 */
function FairRulesRoute() {
  const { version = "" } = useParams();
  const clean = /^v?\d+\.\d+\.\d+$/i.test(version) ? version.replace(/^v/i, "") : "";

  return (
    <LegalHtmlRoute
      path={`/legal/artfest-fair-rules/v/${clean || "0.0.0"}.html`}
      title="regulamentul Târgului Artfest"
    />
  );
}

/* ================= Guards ================= */

/*
 * /autentificare?redirect=... - același redirect contextual ca modalul global
 * (Navbar.jsx, ?auth=login&redirect=...), trimis la <Login redirectTo>.
 * Utilizator deja autentificat + redirect -> direct la destinație (fără să
 * mai vadă formularul, ex. „Înapoi” în browser după login).
 */
function LoginPage() {
  const location = useLocation();
  const { me, loading } = useAuth();
  const redirectTo = getSafeLoginRedirect(location.search);
  const guestRequestsEnabled = useGuestRequestsEnabled();

  if (redirectTo && !loading && me) {
    return <Navigate to={redirectTo} replace />;
  }

  /*
   * Link vechi /autentificare?redirect=...create-customer-request (QR-uri
   * tipărite): cu cererile fără cont active -> formularul nou, fără login.
   */
  const legacyRequestTarget = legacyRequestLinkTarget(
    `${location.search}${location.search ? "&" : "?"}auth=login`
  );

  if (
    legacyRequestTarget &&
    guestRequestsEnabled === true &&
    !hasGuestLoginIntent()
  ) {
    return <Navigate to={legacyRequestTarget} replace />;
  }

  return <Login redirectTo={redirectTo} />;
}

function RequireUser({
  children,
}) {
  const location = useLocation();
  const {
    me,
    loading,
  } = useAuth();

  if (loading) {
    return (
      <div
        style={{
          padding: 24,
        }}
      >
        Se verifică sesiunea…
      </div>
    );
  }

  // după login, înapoi EXACT la pagina cerută (ex. link din email)
  if (!me) {
    return (
      <Navigate
        to={loginPathFor(location)}
        replace
      />
    );
  }

  if (
    me.role !==
    "USER"
  ) {
    return (
      <Navigate
        to="/"
        replace
      />
    );
  }

  return children;
}

function RequireAuthenticated({
  children,
}) {
  const location = useLocation();
  const {
    me,
    loading,
  } = useAuth();

  if (loading) {
    return (
      <div
        style={{
          padding: 24,
        }}
      >
        Se verifică sesiunea…
      </div>
    );
  }

  // după login, înapoi EXACT la pagina cerută (ex. link din email)
  if (!me) {
    return (
      <Navigate
        to={loginPathFor(location)}
        replace
      />
    );
  }

  return children;
}

function RequireVendor({
  children,
}) {
  const location = useLocation();
  const {
    me,
    loading,
  } = useAuth();

  if (loading) {
    return (
      <div
        style={{
          padding: 24,
        }}
      >
        Se verifică sesiunea…
      </div>
    );
  }

  // după login, înapoi EXACT la pagina cerută (ex. link din email)
  if (!me) {
    return (
      <Navigate
        to={loginPathFor(location)}
        replace
      />
    );
  }

  if (
    me.role !==
    "VENDOR"
  ) {
    return (
      <Navigate
        to="/"
        replace
      />
    );
  }

  return children;
}

/*
 * Simetric cu RequireVendor/RequireAdmin - InfluencerDashboardPage
 * face oricum propria verificare server-side (GET /api/influencer/me),
 * dar fără acest guard un user neautorizat vedea un ecran gol/loading
 * înainte de redirectul client-side (consistență, nu bug de securitate).
 */
function RequireInfluencer({
  children,
}) {
  const location = useLocation();
  const {
    me,
    loading,
  } = useAuth();

  if (loading) {
    return (
      <div
        style={{
          padding: 24,
        }}
      >
        Se verifică sesiunea…
      </div>
    );
  }

  // după login, înapoi EXACT la pagina cerută (ex. link din email)
  if (!me) {
    return (
      <Navigate
        to={loginPathFor(location)}
        replace
      />
    );
  }

  if (
    me.role !==
    "INFLUENCER"
  ) {
    return (
      <Navigate
        to="/"
        replace
      />
    );
  }

  return children;
}

function RequireAdmin({
  children,
}) {
  const location = useLocation();
  const {
    me,
    loading,
  } = useAuth();

  if (loading) {
    return (
      <div
        style={{
          padding: 24,
        }}
      >
        Se verifică sesiunea…
      </div>
    );
  }

  // după login, înapoi EXACT la pagina cerută (ex. link din email)
  if (!me) {
    return (
      <Navigate
        to={loginPathFor(location)}
        replace
      />
    );
  }

  if (
    me.role !==
    "ADMIN"
  ) {
    return (
      <Navigate
        to="/"
        replace
      />
    );
  }

  return children;
}

/* ================= Admin layout ================= */

function AdminLayout() {
  return (
    <>
      <Navbar />
      {/* zona admin: reguli de mobil + tabele -> carduri (AdminArea.jsx) */}
      <AdminArea>
        <Outlet />
      </AdminArea>
    </>
  );
}

/* ================= SEO const ================= */

const ORIGIN =
  typeof window !==
    "undefined" &&
  window.location?.origin
    ? window.location.origin
    : "";

/* ================= App ================= */

export default function App() {
  return (
    <BrowserRouter>
      <ScrollManager />
      <InfluencerAttributionCapture />
      <ToastContainer position="top-center" autoClose={3500} />

      <SEOProvider
        defaults={{
          siteName:
            "Artfest",

          baseUrl:
            ORIGIN ||
            "https://www.artfest.ro",

          titleTemplate:
            "%s • Artfest",

          defaultTitle:
            "Artfest — cadouri și produse artizanale",

          defaultDescription:
            "Descoperă produse unicat create de artizani români pe Artfest.",

          defaultImage:
            `${ORIGIN}/img/share-fallback.jpg`,

          twitterSite:
            "@artfest_ro",
        }}
      >
        <Suspense fallback={null}>
        <Routes>
          {/* Catalogul de cadouri al târgului: fără AppLayout (meniu și design propriu) */}
          <Route path="/cadou" element={<CadouPage />} />
          <Route path="/cadou/p/:id" element={<CadouPage />} />

          {StorefrontPreviewPage ? (
            <Route
              path="/vendor/store-builder/site/:serviceId/*"
              element={
                <RequireVendor>
                  <StorefrontPreviewPage />
                </RequireVendor>
              }
            />
          ) : null}

          {/* ================= PUBLIC / USER / VENDOR ================= */}

          <Route
            element={
              <AppLayout />
            }
          >
            {/* Public */}

            <Route
              path="/"
              element={
                <Home />
              }
            />

            <Route
  path="/cereri"
  element={
    <CustomerRequestsPage />
  }
/>

<Route
  path="/cereri/:id"
  element={
    <CustomerRequestDetailsPage />
  }
/>

{/* Cereri fără cont: link de confirmare / acces din email + link scurt pentru QR */}
<Route
  path="/cereri/confirmare"
  element={
    <GuestRequestConfirmPage />
  }
/>

<Route
  path="/cereri/acces"
  element={
    <GuestRequestAccessPage />
  }
/>

<Route
  path="/cerere"
  element={
    <QrRequestRedirect />
  }
/>
            <Route
              path="/comanda-guest/:id"
              element={
                <GuestOrderPage />
              }
            />

            {/* Retururi guest (token comandă / token de urmărire retur) */}
            <Route
              path="/retur-guest/:id"
              element={
                <GuestReturnsPage />
              }
            />

            {/* Checkout */}

            <Route
              path="/checkout"
              element={
                <Checkout />
              }
            />

            <Route
              path="/multumim"
              element={
                <ThankYou />
              }
            />

            {/* Legal */}

            <Route
              path="/politica-cookie"
              element={
                <CookiesPolicy />
              }
            />

            <Route
              path="/politica-de-retur"
              element={
                <ReturnPolicy />
              }
            />

            <Route
              path="/preferinte-cookie"
              element={
                <CookiePreferences />
              }
            />

            <Route
              path="/colectii"
              element={
                <CollectionsIndexPage />
              }
            />

            <Route
              path="/colectii/:slug"
              element={
                <PublicCollectionPage />
              }
            />

            <Route
              path="/c/:slug"
              element={
                <PublicCampaignPage />
              }
            />
<Route
  path="/selectii/:slug"
  element={
    <PublicInfluencerCollectionPage />
  }
/>
<Route
  path="/colectie-vendor/:slug"
  element={
    <PublicVendorCollectionPage />
  }
/>
            <Route
              path="/confidentialitate"
              element={
                <LegalHtmlRoute
                  path="/legal/privacy.html"
                  title="politica de confidențialitate"
                />
              }
            />

            <Route
              path="/termenii-si-conditiile"
              element={
                <LegalHtmlRoute
                  path="/legal/tos.html"
                  title="termenii și condițiile"
                />
              }
            />

            <Route
              path="/acord-vanzatori"
              element={
                <LegalHtmlRoute
                  path="/legal/vendor_terms.html"
                  title="acordul pentru vânzători"
                />
              }
            />

            <Route
              path="/acord-influenceri"
              element={
                <LegalHtmlRoute
                  path="/legal/influencer_terms.html"
                  title="acordul programului de influenceri"
                />
              }
            />

            <Route
              path="/politica-retur"
              element={
                <LegalHtmlRoute
                  path="/legal/returns_policy_ack.html"
                  title="politica de retur"
                />
              }
            />

            <Route
              path="/anexa-expediere"
              element={
                <LegalHtmlRoute
                  path="/legal/shipping_addendum.html"
                  title="anexa de expediere"
                />
              }
            />

            <Route
              path="/anexa-produse"
              element={
                <LegalHtmlRoute
                  path="/legal/products_addendum.html"
                  title="anexa produse"
                />
              }
            />

            <Route
              path="/cookies"
              element={
                <LegalHtmlRoute
                  path="/legal/cookies.html"
                  title="politica cookies"
                />
              }
            />

            {/* Regulamentul Târgului Artfest - versiuni publicate */}
            <Route
              path="/targ-artfest/regulament/:version"
              element={<FairRulesRoute />}
            />

            {/* Draftul regulamentului - doar citire, autentificat; NU e versiunea oficială */}
            <Route
              path="/targ-artfest/regulament-draft"
              element={<FairRulesDraftPage />}
            />

            {/* Secret Santa Artfest - pagină publică; înscrierea doar pentru vânzători */}
            <Route path="/secret-santa" element={<SecretSantaPage />} />

            {/* Servicii digitale */}

            <Route
              path="/servicii-digitale"
              element={
                <ServiciiDigitale />
              }
            />

            {/* Auth */}

            <Route
              path="/autentificare"
              element={
                <LoginPage />
              }
            />

            <Route
              path="/inregistrare"
              element={
                <Register />
              }
            />

<Route
  path="/influencer/register"
  element={<InfluencerRegisterPage />}
/>
<Route
  path="/influencer"
  element={
    <RequireInfluencer>
      <InfluencerDashboardPage />
    </RequireInfluencer>
  }
/>
{/* formular de conformitate (ex. acord părinte/tutore), cerut manual de admin */}
<Route
  path="/influencer/conformitate"
  element={
    <RequireInfluencer>
      <InfluencerCompliancePage />
    </RequireInfluencer>
  }
/>
{/* Artfest Creators: profil profesional (separat de afiliere), doar pentru influenceri */}
<Route path="/influencer/creatori" element={<RequireInfluencer><CreatorsHomePage /></RequireInfluencer>} />
<Route path="/influencer/creatori/configurare" element={<RequireInfluencer><CreatorOnboardingPage /></RequireInfluencer>} />
<Route path="/influencer/creatori/oferte" element={<RequireInfluencer><CreatorOffersPage /></RequireInfluencer>} />
{/* Artfest Creators 2a: cererile de colaborare primite */}
<Route path="/influencer/creatori/colaborari" element={<RequireInfluencer><CreatorCollabsPage /></RequireInfluencer>} />
<Route path="/influencer/creatori/colaborari/:id" element={<RequireInfluencer><CreatorCollabDetailPage /></RequireInfluencer>} />
{/* Artfest Creators 1b: catalogul influencerilor aprobați, doar pentru vânzători */}
<Route path="/vendor/influenceri" element={<RequireVendor><CreatorsCatalogPage /></RequireVendor>} />
<Route path="/vendor/influenceri/:slug" element={<RequireVendor><CreatorCatalogProfilePage /></RequireVendor>} />
{/* Artfest Creators 2a: colaborările vânzătorului (rutele statice au prioritate față de :slug) */}
<Route path="/vendor/influenceri/colaborari" element={<RequireVendor><VendorCollabsPage /></RequireVendor>} />
<Route path="/vendor/influenceri/colaborari/:id" element={<RequireVendor><VendorCollabDetailPage /></RequireVendor>} />
<Route path="/vendor/influenceri/:slug/colaborare" element={<RequireVendor><ProposeCollabPage /></RequireVendor>} />
            <Route
              path="/verify-email"
              element={
                <VerifyEmail />
              }
            />

            <Route
              path="/reset-parola"
              element={
                <ResetOrForgot />
              }
            />

            {/* User */}

            <Route
              path="/wishlist"
              element={
                <WishlistPage />
              }
            />

            <Route
              path="/cos"
              element={
                <CartPage />
              }
            />

            <Route
              path="/comenzile-mele"
              element={
                <RequireAuthenticated>
                  <OrdersPage />
                </RequireAuthenticated>
              }
            />

            <Route
              path="/comanda/:id"
              element={
                <RequireAuthenticated>
                  <MyOrderDetailsPage />
                </RequireAuthenticated>
              }
            />

            <Route
              path="/cont"
              element={
                <AccountPage />
              }
            />

            <Route
              path="/cont/setari"
              element={
                <UserSettingsPage />
              }
            />

            <Route
              path="/notificari"
              element={
                <UserNotificationsPage />
              }
            />

            <Route
              path="/cont/mesaje"
              element={
                <RequireUser>
                  <UserMessagesPage />
                </RequireUser>
              }
            />

            <Route
              path="/desktop-user"
              element={
                <UserDesktop />
              }
            />

            <Route
              path="/ambasadori"
              element={
                <AmbassadorsPage />
              }
            />

            {/* Vendor */}

            <Route
              path="/desktop"
              element={
                <RequireVendor>
                  <Desktop />
                </RequireVendor>
              }
            />

            {/* Artfest Smart Listing - doar cu VITE_SMART_LISTING_ENABLED=1 */}
            {SMART_LISTING_ENABLED && <Route path="/vendor/produs-nou" element={<SmartListingRoute />} />}

            <Route
              path="/vendor/catalog"
              element={
                <RequireVendor>
                  <CatalogProdusePage />
                </RequireVendor>
              }
            />

            <Route
              path="/vendor/costs-profit"
              element={
                <RequireVendor>
                  <ProfitabilityPage />
                </RequireVendor>
              }
            />

            <Route
              path="/vendor/costs-profit/library"
              element={
                <RequireVendor>
                  <CostLibraryPage />
                </RequireVendor>
              }
            />

            <Route
              path="/vendor/costs-profit/:productId"
              element={
                <RequireVendor>
                  <ProductCostingDetailPage />
                </RequireVendor>
              }
            />

            {/* „Modificări solicitate” de Artfest pentru un produs */}
            <Route
              path="/vendor/products/:id/modificari"
              element={
                <RequireVendor>
                  <ProductChangesPage />
                </RequireVendor>
              }
            />

            <Route
              path="/onboarding"
              element={
                <RequireVendor>
                  <OnboardingServices />
                </RequireVendor>
              }
            />

            {/* aceleași pagini, pentru furnizorii existenți (din dashboard): doar vizualizare */}
            <Route
              path={EXPLORE_PATH}
              element={
                <RequireVendor>
                  <OnboardingServices mode="explore" />
                </RequireVendor>
              }
            />

            <Route
              path="/onboarding/details"
              element={
                <RequireVendor>
                  <OnboardingDetails />
                </RequireVendor>
              }
            />

            <Route
              path="/produs/:id"
              element={
                <DetaliiProdus />
              }
            />

            <Route
              path="/vendor/visitors"
              element={
                <RequireVendor>
                  <VendorVisitorsPage />
                </RequireVendor>
              }
            />

            <Route
              path="/mesaje"
              element={
                <RequireVendor>
                  <VendorMessagesPage />
                </RequireVendor>
              }
            />

            <Route
              path="/vendor/support"
              element={
                <RequireVendor>
                  <VendorSupportPage />
                </RequireVendor>
              }
            />

            <Route
              path="/setari"
              element={
                <RequireVendor>
                  <SettingsPage />
                </RequireVendor>
              }
            />

            {/*
              Confirmarea ștergerii contului vânzător (audit 2026-09-16,
              fix bug raportat) - link din email, NEÎNCONJURAT de
              RequireVendor intenționat: dacă sesiunea nu mai e validă
              în acest browser (alt device, expirat), RequireVendor ar
              redirecta la /autentificare FĂRĂ să păstreze tokenul din
              URL (Navigate nu are query param de return) - pagina își
              gestionează singură cazul neautentificat, cu mesaj clar,
              fără să piardă tokenul.
            */}
            <Route
              path="/vendor/settings/confirm-deactivate"
              element={<ConfirmDeactivateVendor />}
            />

            <Route
              path="/vendor/notifications"
              element={
                <RequireVendor>
                  <NotificationsPage />
                </RequireVendor>
              }
            />

            <Route
              path="/vendor/promovari"
              element={
                <VendorPromotionsRedirect />
              }
            />

            <Route
              path="/planner"
              element={
                <RequireVendor>
                  <ShopPlanner />
                </RequireVendor>
              }
            />

            {/* Facturi */}

            <Route
              path="/facturi"
              element={
                <UserInvoicesPage />
              }
            />

            <Route
              path="/vendor/invoices"
              element={
                <RequireVendor>
                  <VendorInvoicesPage />
                </RequireVendor>
              }
            />

            {/* clienții cu cont ai magazinelor independente (Business) */}
            <Route
              path="/vendor/clienti"
              element={
                <RequireVendor>
                  <VendorStoreCustomersPage />
                </RequireVendor>
              }
            />
            {/* documentele unui client de magazin independent, prin link primit pe email (fără cont Artfest) */}
            <Route path="/documente-magazin" element={<StoreCustomerDocumentsPage />} />

            {/* Comenzi vendor */}

            <Route
              path="/vendor/orders"
              element={
                <RequireVendor>
                  <VendorOrdersPage />
                </RequireVendor>
              }
            />

            <Route
              path="/vendor/orders/:id"
              element={
                <RequireVendor>
                  <OrderDetailsPage />
                </RequireVendor>
              }
            />

            <Route
              path="/vendor/orders/planning"
              element={
                <RequireVendor>
                  <VendorOrdersPlanningPage />
                </RequireVendor>
              }
            />

            {/* Târgul de Crăciun Artfest - înscrierea vendorului */}
            <Route
              path="/vendor/targ-artfest"
              element={
                <RequireVendor>
                  <VendorFairPage />
                </RequireVendor>
              }
            />

            {/* Magazin public */}

            <Route
              path="/magazin/:slug"
              element={
                <ProfilMagazin />
              }
            />

            <Route
              path="/produse"
              element={
                <ProductsPage />
              }
            />

            <Route
              path="/magazine"
              element={
                <StoresPage />
              }
            />

            <Route
              path="/vendor/store"
              element={
                <RequireVendor>
                  <StoreRedirect />
                </RequireVendor>
              }
            />

            {/*
              "Magazinele mele" (audit navigare 2026-09-14) - pagina
              exista deja (VendorStoresPage.jsx, folosește același
              /api/vendors/me/services ca StoreRedirect), doar nu era
              legată la nicio rută. Nu duplică /magazine (director
              public de magazine, StoresPage.jsx).
            */}
            <Route
              path="/vendor/stores"
              element={
                <RequireVendor>
                  <VendorStoresPage />
                </RequireVendor>
              }
            />

            {/*
              „Design magazin” - prezentarea serviciilor de personalizare ale
              echipei Artfest (separate de abonamente; doar prezentare, fără editor).
            */}
            {/* categoriile individuale ale magazinului (Pro / Business; pe Basic doar citire) */}
            <Route
              path="/vendor/categorii-magazin"
              element={
                <RequireVendor>
                  <StoreCategoriesPage />
                </RequireVendor>
              }
            />

            <Route
              path="/vendor/design-magazin"
              element={
                <RequireVendor>
                  <StoreDesignPage />
                </RequireVendor>
              }
            />

            {StoreBuilderPage ? (
              <Route
                path="/vendor/store-builder"
                element={
                  <RequireVendor>
                    <StoreBuilderPage />
                  </RequireVendor>
                }
              />
            ) : null}

            <Route
              path="/categorii"
              element={
                <MobileCategories />
              }
            />

            <Route
              path="/@:slug"
              element={
                <AtSlugRedirect />
              }
            />

            <Route
              path="/categorii/:slug"
              element={
                <CategoryPage />
              }
            />

            {/* Support */}

            <Route
              path="/account/support"
              element={
                <RequireUser>
                  <UserSupportPage />
                </RequireUser>
              }
            />

            <Route
              path="/account/support/tickets/:ticketId"
              element={
                <RequireUser>
                  <UserSupportPage />
                </RequireUser>
              }
            />

            <Route
              path="/support"
              element={
                <GuestSupportPage />
              }
            />

            {/* Fallback */}

            <Route
              path="*"
              element={
                <Navigate
                  to="/"
                  replace
                />
              }
            />
          </Route>

          {/* ================= ADMIN ================= */}

          <Route
            path="/admin"
            element={
              <RequireAdmin>
                <AdminLayout />
              </RequireAdmin>
            }
          >
            <Route
              index
              element={
                <AdminDesktop />
              }
            />

            <Route
              path="marketing"
              element={
                <AdminMarketingPage />
              }
            />

            <Route
              path="support"
              element={
                <AdminSupportPage />
              }
            />

            <Route
              path="maintenance"
              element={
                <AdminMaintenance />
              }
            />

            <Route
              path="incidents"
              element={
                <RouteIncidentsPage />
              }
            />

            <Route
              path="vendor-plans"
              element={
                <AdminVendorPlansPage />
              }
            />

            <Route
              path="pickups"
              element={
                <AdminPickupsPage />
              }
            />

            {/* starea integrărilor de curierat (Sameday) - doar ADMIN */}
            <Route
              path="couriers"
              element={
                <AdminCouriersPage />
              }
            />

            <Route
              path="billing"
              element={
                <AdminBillingToClientPage />
              }
            />

            {/* abonații Pro/Business: plăți, domenii, discuții - doar ADMIN (backend: adminPlanServicesRoutes) */}
            <Route path="vendor-subscriptions" element={<AdminVendorSubscriptionsPage />} />
            <Route path="meetings" element={<AdminMeetingsPage />} />
            <Route path="domains" element={<AdminDomainsPage />} />
            {/* eligibilitatea marketplace per magazin - doar ADMIN (backend: adminMarketplaceRoutes) */}
            <Route path="marketplace" element={<AdminMarketplacePage />} />

            {/* consumul și costurile AI estimate + configurarea AI - doar ADMIN */}
            <Route
              path="ai-usage"
              element={
                <AdminAiUsagePage />
              }
            />
          </Route>
        </Routes>
        </Suspense>

        {/* Smart Listing: fereastra deschisă de „Adaugă produs” / „Editează” - doar cu flagul activ */}
        {SMART_LISTING_ENABLED && (
          <Suspense fallback={null}>
            <SmartListingModal />
          </Suspense>
        )}

        {/* Banner global, disponibil pe orice rută */}
        <CookieBanner />
      </SEOProvider>
    </BrowserRouter>
  );
}