// server.js
import express from "express";
import cookieParser from "cookie-parser";
import compression from "compression";
import { createServerRateLimiters } from "./src/middleware/serverRateLimits.js";
import helmet from "helmet";
import dotenv from "dotenv";

// 👇 middleware-ul "oficial" de auth din proiect
import { authRequired } from "./src/api/auth.js";
// 👇 prisma
import { prisma } from "./src/db.js";
import {
  createGlobalErrorHandler,
  createIncidentLoggingMiddleware,
} from "./src/lib/routeIncidentLogging.js";
import { createAiImageSearchLimiter } from "./src/middleware/aiImageSearchRateLimit.js";
import { mountAiRouteProtection } from "./src/middleware/aiRouteProtection.js";
import adminAiUsageRoutes, { aiCostAlerts } from "./src/routes/adminAiUsageRoutes.js";
import vendorAiCreditsRoutes from "./src/routes/vendorAiCreditsRoutes.js";
import { createAiCreditWallet, createMonthlyGrantScheduler, loadPlanAllowances } from "./src/services/ai/aiCreditWallet.js";
import { isAiCreditDebitActive, isAiCreditWalletVisible } from "./src/services/ai/aiCreditFlags.js";
import { aiUsageMonitor } from "./src/services/ai/aiUsageMonitor.js";
import { aiSettings } from "./src/services/ai/aiSettings.js";

/* ---------------- IMPORT RUTE EXISTENTE ---------------- */
import authRouter from "./src/routes/authRoutes.js";
import vendorsRouter from "./src/routes/vendorRoutes.js";
import serviceTypesRouter from "./src/routes/serviceTypesRoutes.js";
import uploadRoutes from "./src/routes/uploadRoutes.js";
import directImageUploadRoutes from "./src/routes/directImageUploadRoutes.js";
import billingRoutes from "./src/routes/billingRoutes.js";
import subscriptionRoutes from "./src/routes/subscriptionRoutes.js";
import publicStoreRoutes from "./src/routes/publicStoreRoutes.js";
import vendorProductRoutes from "./src/routes/vendorProductRoutes.js";
import publicProductRoutes from "./src/routes/publicProductRoutes.js";
import customizationQuantityRoutes from "./src/routes/customizationQuantityRoutes.js";
import { secretSantaAdminRoutes, secretSantaPublicRoutes, secretSantaVendorRoutes } from "./src/routes/secretSantaRoutes.js";
import { getOptionPresets } from "./src/controllers/productController.js";
import publicCollectionsRoutes from "./src/routes/publicCollectionsRoutes.js";
import favoritesRoutes, { mountWishlistCountAlias } from "./src/routes/favoritesRoutes.js";
import cartRoutes from "./src/routes/cartRoutes.js";
import productCommentsRouter from "./src/routes/commentProductRoutes.js";
import vendorStoreBuilderRoutes from "./src/routes/vendorStoreBuilderRoutes.js";
import vendorSalesChannelsRoutes from "./src/routes/vendorSalesChannelsRoutes.js";
import vendorStoreCategoriesRoutes from "./src/routes/vendorStoreCategoriesRoutes.js";
import vendorOnboardingRoutes from "./src/routes/vendorOnboardingRoutes.js";
import vendorVisitorsRoutes from "./src/routes/vendorVisitorsRoutes.js";
import vendorVisitorsPublicRoutes from "./src/routes/vendorVisitorsPublicRoutes.js";
import checkoutRoutes from "./src/routes/chekoutRoutes.js";
import shippingRoutes from "./src/routes/shippingRoutes.js";
import userAddressesRoutes from "./src/routes/userAddressesRoutes.js";
// import samedayRoutes from "./src/routes/samedayRoutes.js"; // legacy, nemontat - vezi mai jos (audit 2026-10-31)
// import samedayWebhookRoutes from "./src/routes/samedayWebhookRoutes.js"; // dezactivat, vezi montarea de mai jos
import vendorCourierRoutes from "./src/routes/vendorCourierRoutes.js";
import vendorShipmentAwbRoutes from "./src/routes/vendorShipmentAwbRoutes.js";
import notificationsRoutes from "./src/routes/vendorNotificationsRoutes.js";
import geoRoutes from "./src/routes/geoRoutes.js";
import shareRoutes from "./src/routes/shareRoutes.js";
import agreementsRoutes from "./src/routes/agreementsRoutes.js";
import vendorStoreRouter from "./src/routes/vendorStoreRoutes.js";
import VendorSupportRoutes from "./src/routes/vendorSupportRoutes.js";
import vendorOrdersRoutes from "./src/routes/vendorOrdersRoutes.js";
import vendorMessagesRoutes from "./src/routes/vendorMessageRoutes.js";
import publicContactRoutes from "./src/routes/publicMessagesRoutes.js";
import changePassword from "./src/routes/changePasswordRoutes.js";
import accountDeleteRoutes from "./src/routes/accountDeleteRoutes.js";
import userOrdersRoutes from "./src/routes/userOrdersRoutes.js";
import userReturnsRoutes from "./src/routes/userReturnsRoutes.js";
import guestReturnsRoutes from "./src/routes/guestReturnsRoutes.js";
import {
  userWithdrawalRouter,
  guestWithdrawalRouter,
} from "./src/routes/withdrawalRoutes.js";
import PublicSupportRoutes from "./src/routes/publicSupportRoutes.js";
import UserSupportRoutes from "./src/routes/userSupportRoutes.js";
import checkoutNetopiaRoutes from "./src/routes/checkoutNetopiaRoutes.js";
import adminRoutes from "./src/routes/adminRoutes.js";
import adminOrdersRoutes from "./src/routes/adminOrdersRoutes.js";
import adminMarketingRoutes from "./src/routes/adminMarketingRoutes.js";
import adminMaintenanceRoutes from "./src/routes/adminMaintenanceRoutes.js";
import storeFollowRoutes from "./src/routes/storeFollowRoutes.js";
import marketingRoutes from "./src/routes/userMarketingRoutes.js";
import accountSettingsRouter from "./src/routes/userSettingsRoutes.js";
import legalRoutes from "./src/routes/legalRoutes.js";
import AdminSupportRoutes from "./src/routes/adminSupportRoutes.js";
import userMessagesRoutes from "./src/routes/userMessagesRoutes.js";
import productContactRoutes from "./src/routes/productContactRoutes.js";
import vendorInvoicesRouter from "./src/routes/vendorInvoices.js";
import vendorInboxThreadsRouter from "./src/routes/vendorInboxThreadsRoutes.js";
import userConsentsRoutes from "./src/routes/adminUserConsentPolicies.js";
import vendorPoliciesRoutes from "./src/routes/vendorPoliciesRoutes.js";
import adminVendorAcceptancesRoutes from "./src/routes/adminVendorPolicies.js";
import productReviewsRouter from "./src/routes/reviewsProductRoutes.js";
import { GuestSupportRoutes } from "./src/routes/guestSupportRoutes.js";
import userRoutes from "./src/routes/userRoutes.js";
import userNotificationsRoutes from "./src/routes/userNotificationsRoutes.js";
import storeReviewsRouter from "./src/routes/reviewsStoreRoutes.js";
import adminCitiesRouter from "./src/routes/adminCitiesRoutes.js";
import userInvoicesRouter from "./src/routes/userInvoicesRoutes.js";
import accountRoutes from "./src/routes/accountRoutes.js";
import vendorSettingsRoutes from "./src/routes/vendorSettingRoutes.js";
import digitalWaitlistRoutes from "./src/routes/digitalWaitListRoutes.js";
import adminDigitalWaitlistRoutes from "./src/routes/adminDigitalWaitListRoutes.js";
import publicAdsRoutes from "./src/routes/publicAdsRoutes.js";
import adminEmailLogsRoutes from "./src/routes/adminEmailLogRoutes.js";
import adminIncidentsRoutes from "./src/routes/adminIncidentsRoutes.js";
import unsubscribeRouter from "./src/routes/unsubscribeRoutes.js";
import publicCategories from "./src/routes/categoriesRoutes.js";
import adminPolicyNotificationsRoutes from "./src/routes/adminPolicyNotificationsRoutes.js";
import marketplaceWaitlistRouter from "./src/routes/waitlistMarketplaceRoutes.js";
import adminMarketplaceWaitlistRouter from "./src/routes/adminMarketplaceWaitlistRoutes.js";
import adminSubscriptions from "./src/routes/adminSubscriptionRoutes.js";
import adminSubscriptionBillingRoutes from "./src/routes/adminSubscriptionBillingRoutes.js";
import adminOnboardingChoicesRoutes from "./src/routes/adminOnboardingChoicesRoutes.js";
// Pro/Business: abonamente efective, solicitări de domeniu, discuții telefonice (services/planServices)
import adminPlanServicesRoutes from "./src/routes/adminPlanServicesRoutes.js";
// Administrare domenii (Admin) + rezolvarea publică domeniu -> magazin independent publicat
import adminDomainsRoutes from "./src/routes/adminDomainsRoutes.js";
// Admin „Marketplace și magazine” (eligibilitate per magazin, motiv obligatoriu + istoric)
import adminMarketplaceRoutes from "./src/routes/adminMarketplaceRoutes.js";
import storefrontRoutes from "./src/routes/storefrontRoutes.js";
import storefrontAccountRoutes, { createStoreCustomerDocumentsRouter } from "./src/routes/storefrontAccountRoutes.js";
import vendorStoreCustomersRoutes from "./src/routes/vendorStoreCustomersRoutes.js";
import { isDevStorefrontOrigin } from "./src/lib/devStorefrontOrigin.js";
import { createStorefrontOriginCheck, isStorefrontOriginPath, storefrontCorsEnabled } from "./src/lib/storefrontOrigin.js";
import { resolveStorefrontHost } from "./src/services/storefront/artfestStoreAddress.js";
import vendorPlanServicesRoutes from "./src/routes/vendorPlanServicesRoutes.js";
import { runPlanServiceJobs } from "./src/services/planServices/planServiceJobs.js";
import adminPickupsRoutes from "./src/routes/adminPickupsRoutes.js";
import adminCouriersRoutes from "./src/routes/adminCouriersRoutes.js";
import adminSamedayDeliveryRoutes from "./src/routes/adminSamedayDeliveryRoutes.js";
import vendorSamedayDeliveryRoutes from "./src/routes/vendorSamedayDeliveryRoutes.js";
import platformBillingRouter from "./src/routes/platformBillingRoutes.js";
import adminInvoicesRoutes from "./src/routes/adminInvoicesRoutes.js";
import adminInfluencersRoutes from "./src/routes/adminInfluencersRoutes.js";
// Artfest Creators (etapa 1a) - disponibil permanent (rute autentificate, fără API public)
import creatorRoutes from "./src/routes/creatorRoutes.js";
import adminCreatorsRoutes from "./src/routes/adminCreatorsRoutes.js";
// Artfest Creators (etapa 1b) - catalogul influencerilor pentru vânzători (doar citire)
import vendorCreatorsCatalogRoutes from "./src/routes/vendorCreatorsCatalogRoutes.js";
// Artfest Creators (etapa 2a) - colaborări în schimbul produselor (vânzător <-> influencer)
import vendorCreatorCollaborationsRoutes from "./src/routes/vendorCreatorCollaborationsRoutes.js";
import creatorCollaborationRoutes from "./src/routes/creatorCollaborationRoutes.js";
import { retryCreatorProfileEmails } from "./src/services/creators/creatorProfileService.js";
import { retryCreatorCollaborationEmails } from "./src/services/creators/creatorCollaborationService.js";
import adminInfluencerTermsRoutes from "./src/routes/adminInfluencerTermsRoutes.js";
import adminLegalRoutes from "./src/routes/adminLegalRoutes.js";
import adminInfluencerPayoutRoutes from "./src/routes/adminInfluencerPayoutRoutes.js";
import adminInfluencerPayoutActionsRoutes from "./src/routes/adminInfluencerPayoutActionsRoutes.js";
import adminInfluencerResourcesRoutes from "./src/routes/adminInfluencerResourcesRoutes.js";
import adminVendorDiscountCodesRoutes from "./src/routes/adminVendorDiscountCodesRoutes.js";
import adminVendorCampaignsRoutes from "./src/routes/adminVendorCampaignsRoutes.js";
import adminArtfestFairRoutes from "./src/routes/adminArtfestFairRoutes.js";
import { adminVendorCostsRouter, vendorCostsRouter } from "./src/routes/vendorCostsRoutes.js";
import { adminCodSettlementRouter, vendorCodSettlementRouter } from "./src/routes/codSettlementRoutes.js";
import vendorInvoicingRoutes from "./src/routes/vendorInvoicingRoutes.js";
// catalogul public al târgului (artfest.ro/cadou) + rezervări online
import publicFairCatalogRoutes from "./src/routes/publicFairCatalogRoutes.js";
import adminFairCatalogRoutes from "./src/routes/adminFairCatalogRoutes.js";
import fairCatalogShareRoutes from "./src/routes/fairCatalogShareRoutes.js";
import vendorArtfestFairRoutes from "./src/routes/vendorArtfestFairRoutes.js";
import vendorArtfestFairInventoryRoutes from "./src/routes/vendorArtfestFairInventoryRoutes.js";
import vendorArtfestFairDeliveryNoteRoutes from "./src/routes/vendorArtfestFairDeliveryNoteRoutes.js";
import vendorsStripeConnectRoutes from "./src/routes/vendors.stripeConnect.js";
import adminProductsRoutes from "./src/routes/adminProducts.js";
import adminGpsrRoutes from "./src/routes/adminGpsrRoutes.js";
import newsletterRoutes from "./src/routes/newsletterRoutes.js";
import stripeWebhookRoutes from "./src/routes/stripeWebhookRoutes.js";
import sitemapRoutes from "./src/routes/sitemap.js";
import googleShoppingFeedRoutes from "./src/routes/googleShoppingFeed.js";
import adminCollectionsRoutes from "./src/routes/adminCollectionsroutes.js";
import aiRoutes from "./src/routes/aiRoutes.js";
import vendorCostProfitRoutes from "./src/routes/vendorCostProfitRoutes.js";
import vendorCostProfitAiRoutes from "./src/routes/vendorCostProfitAiRoutes.js";
import vendorProductManagementRoutes from "./src/routes/vendorProductManagementRoutes.js";
import vendorAssistantCommandsRoutes from "./src/routes/vendorAssistantCommandsRoutes.js";
import ambassadorRoutes from "./src/routes/ambassadorRoutes.js"
import assistantRouter from "./src/routes/assistantRoutes/assistantRoutes.js";
import guestOrdersRoutes from "./src/routes/guestOrderRoutes.js";
import productAiRoutes from "./src/routes/vendorProductAIRoutes.js";
import publicHomepageRoutes from "./src/routes/homepagePublicRoutes.js";
import adminHomepageFeatureRoutes from "./src/routes/adminHomepageFeatureRoutes.js";
import vendorHomepageFeatureRoutes from "./src/routes/vendorHomepageFeatureRoutes.js";
import vendorQuotesRouter from "./src/routes/assistantRoutes/assistant/vendorQuotesRoutes.js";
import adminProductsEditRoutes
  from "./src/routes/adminProductEditRoutes.js";
import cookiesRoutes from "./src/routes/cookiesRoutes.js";
import ownAttributionRoutes from "./src/routes/ownAttributionRoutes.js";
import metaCatalogFeedRoutes from "./src/routes/metaCatalogFeedRoutes.js";
import vendorCatalogImportRoutes from "./src/routes/vendorCatalogImportRoutes.js";
import vendorIntegrationsRoutes from "./src/routes/vendorIntegrationsRoutes.js";
// 🔔 JOB: follow-up notifications
import { runFollowUpNotificationJob } from "./src/jobs/followupChecker.js";
// 🔔 JOB: preț orientativ lipsă la produse QUOTE_ONLY
import { runQuotePriceReminderJob } from "./src/jobs/quotePriceReminderJob.js";
// 🔔 JOB: reminder plată CARD neterminată (comenzi guest)
import { runGuestPaymentReminderJob } from "./src/jobs/guestPaymentReminderJob.js";
import { cardPaymentExpiryConfig, runCardPaymentExpiryJob } from "./src/services/cardPaymentExpiry.js";
import { runReturnVendorReminderJob } from "./src/jobs/returnVendorReminderJob.js";
import { runReturnNoticeJob } from "./src/jobs/returnNoticeJob.js";
// 🔔 JOB: notificare vendor/influencer la expirarea unui cod de reducere
import { runDiscountCodeExpiryJob } from "./src/jobs/discountCodeExpiryJob.js";
import { runHomepageFeatureEmailJob } from "./src/jobs/homepageFeatureEmailJob.js";
// 🔔 JOB: statusurile AWB Sameday (status-sync) - OPRIT implicit
import { startCourierStatusSyncJob } from "./src/couriers/tracking/statusSyncWorker.js";
import { runPlatformStatusSync } from "./src/couriers/tracking/statusSyncStore.js";
import { createStatusSyncNotifier } from "./src/couriers/tracking/statusSyncNotifications.js";
import { createVendorNotification } from "./src/services/notifications.js";
// 🔔 JOB: reconcilierea ledger-ului SALE / influencer / referral - OPRIT implicit
import { runSubscriptionMaintenance } from "./src/payments/stripe.subscriptions.js";
import { invoicingEnabled } from "./src/config/subscriptionInvoicing.js";
import { processInvoiceRequests } from "./src/services/subscriptionInvoices.js";
import { aiCreditInvoicingSettings, processAiCreditInvoiceRequests } from "./src/services/ai/aiCreditInvoices.js";
import { startShipmentLedgerReconcileJob } from "./src/services/shipmentLedgerReconcile.js";
import { startProductModerationWorker } from "./src/services/productModerationQueue.js";
import { openai as productModerationOpenai } from "./src/lib/openai.js";
import { retryFailedMessageEmails } from "./src/services/messageEmailNotifications.js";
import vendorCatalogProductsRoutes
  from "./src/routes/vendorCatalogProductsRoutes.js";
import customerRequestsRouter
  from "./src/routes/customerRequestsRoutes.js";
import customerRequestGuestRouter
  from "./src/routes/customerRequestGuestRoutes.js";
import vendorCampaignRoutes
  from "./src/routes/vendorCampaignRoutes.js";
  import publicCampaignRoutes
  from "./src/routes/publicCampaignRoutes.js";
  import publicInfluencerRoutes
  from "./src/routes/publicInfluencerRoutes.js";
  import influencerRoutes from "./src/routes/influencerRoutes.js";
  import influencerPayoutsRoutes from "./src/routes/influencerPayoutsRoutes.js";
  import influencerDiscountCodesRoutes
  from "./src/routes/influencerDiscountCodesRoutes.js";
  import influencerCollectionsRoutes from "./src/routes/influencerCollectionRoutes.js";
  import influencerFilesRoutes from "./src/routes/influencerFilesRoutes.js";
  import publicVendorReferralRoutes
  from "./src/routes/publicVendorReferralRoutes.js";
  import vendorDiscountCodesRoutes
  from "./src/routes/vendorDiscountCodesRoutes.js";
  import vendorCollectionsRoutes, {
    vendorCollectionsPublicRouter,
  } from "./src/routes/vendorCollectionsRoutes.js";
// Încarcă .env DOAR în development
if (process.env.NODE_ENV !== "production") {
  dotenv.config(); // fără override
}

/* ---------------- APP + CORS ---------------- */
const app = express();
const PORT = process.env.PORT || 5000;

// CORS_ORIGIN în env (Render): ex.
// CORS_ORIGIN=http://localhost:5173,https://artfest-marketplace.netlify.app
const rawOrigins = (process.env.CORS_ORIGIN || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

if (!rawOrigins.length) {
  console.error("❌ CORS_ORIGIN is missing or empty in env!");
  process.exit(1);
}

const allowedOrigins = rawOrigins.map((s) => s.replace(/\/$/, "").toLowerCase());

// (opțional) permite preview-urile Netlify pentru proiectul tău
const allowNetlifyPreviewsFor = "artfest-marketplace";

const isAllowed = (origin) => {
  if (!origin) return true; // healthchecks/curl etc
  const o = String(origin).replace(/\/$/, "").toLowerCase();
  if (allowedOrigins.includes(o)) return true;
  // doar local (nu în producție): magazinele independente pe subdomenii *.localhost (domenii simulate)
  if (isDevStorefrontOrigin(o, { allowedOrigins })) return true;

  if (
    allowNetlifyPreviewsFor &&
    o.endsWith(".netlify.app") &&
    o.includes(allowNetlifyPreviewsFor)
  ) {
    return true;
  }
  return false;
};

app.set("trust proxy", 1);

const isApprovedStorefrontOrigin = createStorefrontOriginCheck({ resolve: ({ host }) => resolveStorefrontHost({ host }) });

// CORS middleware
app.use((req, res, next) => {
  const origin = req.headers.origin;

  if (isAllowed(origin)) {
    res.header("Access-Control-Allow-Origin", origin || "*");
    res.header("Vary", "Origin");
    res.header("Access-Control-Allow-Credentials", "true");

    const reqHeaders = req.headers["access-control-request-headers"];
    if (reqHeaders) res.header("Access-Control-Allow-Headers", reqHeaders);

    res.header("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");

    if (req.method === "OPTIONS") return res.sendStatus(204);
    return next();
  }

  // domeniile proprii ale magazinelor (oprit implicit, STOREFRONT_DOMAIN_CORS=on): doar rutele magazinului,
  // doar domenii conectate + aprobate ale unor magazine live, fără cookie-uri (src/lib/storefrontOrigin.js)
  if (origin && storefrontCorsEnabled() && isStorefrontOriginPath(req.path)) {
    return isApprovedStorefrontOrigin(origin)
      .then((ok) => {
        if (!ok) {
          res.locals.__skipIncidentLog = true;
          return res.status(403).json({ error: "cors_blocked" });
        }
        res.header("Access-Control-Allow-Origin", origin);
        res.header("Vary", "Origin");
        const reqHeaders = req.headers["access-control-request-headers"];
        if (reqHeaders) res.header("Access-Control-Allow-Headers", reqHeaders);
        res.header("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
        if (req.method === "OPTIONS") return res.sendStatus(204);
        return next();
      })
      .catch(next);
  }

  // ✅ ca să NU logăm cors_blocked ca incident (zgomot)
  res.locals.__skipIncidentLog = true;
  console.warn("CORS blocked:", origin, "allowed:", allowedOrigins);
  return res.status(403).json({ error: "cors_blocked" });
});

/* ---------------- SEC & COMMON MIDDLEWARE ---------------- */
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
  })
);
app.use(compression());
app.use(cookieParser());
app.use(
  "/api/stripe/webhook",
  express.raw({ type: "application/json" }),
  stripeWebhookRoutes
);
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));

/* ---------------- RATE LIMIT (IMPORTANT: înainte de rutele /api) ----------------
   Cheia corectă + modul observe/enforce/off (RATE_LIMIT_IP_MODE, implicit
   observe) - vezi src/middleware/serverRateLimits.js.
----------------------------------------------------------------------------- */
const {
  apiChain,
  authMeLimiter,
  authExistsLimiter,
  authLoginLimiter,
} = createServerRateLimiters();

// 1) aplicăm global pe /api
app.use("/api", ...apiChain);

// căutare vizuală AI a Asistentului: 10 / oră / IP (înainte de app.use("/api/assistant", ...))
app.use("/api/assistant/products/search-by-image", createAiImageSearchLimiter());

// AI: atribuirea funcționalității (monitorizare) + limite anti-abuz pentru asistentul gratuit și
// căutările AI publice (implicit „observe”: nu blochează) - src/middleware/aiRouteProtection.js
aiSettings.setDb(() => prisma);
mountAiRouteProtection(app);
aiUsageMonitor.setDb(() => prisma);
aiUsageMonitor.startPersistence();
aiCostAlerts.start();
app.use("/api/admin/ai-usage", adminAiUsageRoutes);
// „Creditele tale AI” (doar cu AI_CREDIT_WALLET_UI; implicit local da, producție nu) + alocarea lunară
// (Europe/Bucharest, idempotentă). Debitarea rămâne oprită (AI_CREDIT_DEBIT, imposibilă în producție).
app.use("/api/vendor/ai-credits", vendorAiCreditsRoutes);
createMonthlyGrantScheduler({
  wallet: createAiCreditWallet({ db: prisma, limits: () => aiSettings.get().wallet }),
  loadPlans: (ids) => loadPlanAllowances(ids, { db: prisma }),
  isEnabled: () => isAiCreditWalletVisible() || isAiCreditDebitActive(),
}).start();

// Preseturi pentru variante (culori / materiale / arome) - liste statice, publice.
// Înaintea routerelor cu /products/:id (altfel „option-presets” e tratat ca id).
app.get("/api/products/option-presets", getOptionPresets);

// 2) aplicăm limitere specifice pe endpoint-uri auth (înainte de router)
app.use("/api/auth/me", authMeLimiter);
app.use("/api/auth/exists", authExistsLimiter);
app.use("/api/auth/login", authLoginLimiter);

/* =========================================================
   INCIDENT LOGGING - persistă 5xx + 403 + 404(/api, sampling) în DB
   (best-effort, fără să blocheze răspunsul - src/lib/routeIncidentLogging.js)
========================================================= */
app.use(createIncidentLoggingMiddleware());

/* =========================================================
   ADMIN MONITOR ENDPOINTS (incidente)
========================================================= */
function requireAdminMonitorToken(req, res, next) {
  const expected = process.env.ADMIN_MONITOR_TOKEN;
  if (!expected || !String(expected).trim()) {
    return res.status(500).json({ error: "ADMIN_MONITOR_TOKEN_NOT_CONFIGURED" });
  }

  const auth = req.headers.authorization || "";
  const m = String(auth).match(/^Bearer\s+(.+)$/i);
  const bearer = m?.[1];
  const legacy = req.headers["x-admin-token"];
  const token = bearer || legacy;

  if (!token || token !== expected) {
    return res.status(401).json({ error: "UNAUTHORIZED" });
  }

  next();
}

// GET /api/admin/monitor/incidents?ack=0&status=500&limit=50
app.get("/api/admin/monitor/incidents", requireAdminMonitorToken, async (req, res, next) => {
  try {
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit || "50", 10)));
    const status = parseInt(req.query.status || "", 10);
    const ack = String(req.query.ack || "").trim(); // "0" / "1" / ""

    const where = {};
    if (!Number.isNaN(status)) where.statusCode = status;
    if (ack === "0") where.acknowledgedAt = null;
    if (ack === "1") where.acknowledgedAt = { not: null };

    const items = await prisma.routeIncident.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: limit,
    });

    res.json({ items });
  } catch (e) {
    next(e);
  }
});

// POST /api/admin/monitor/incidents/:id/ack
app.post("/api/admin/monitor/incidents/:id/ack", requireAdminMonitorToken, async (req, res, next) => {
  try {
    const id = String(req.params.id || "").trim();
    if (!id) return res.status(400).json({ error: "invalid_id" });

    const by = (req.body?.by || "admin").toString().slice(0, 120);

    const item = await prisma.routeIncident.update({
      where: { id },
      data: { acknowledgedAt: new Date(), acknowledgedBy: by },
    });

    res.json({ ok: true, item });
  } catch (e) {
    next(e);
  }
});

/* ---------------- RUTE PUBLICE ---------------- */

// Publicitate / categorii
app.use(
  "/api/public",
  publicAdsRoutes
);

app.use(
  "/api/public",
  publicCategories
);

// ✅ CAMPANII PUBLICE
// IMPORTANT: trebuie montate înainte de routerele /api
// care pot aplica autentificare.
app.use(
  "/api/public/campaigns",
  publicCampaignRoutes
);

// ✅ ATRIBUIRE PUBLICĂ INFLUENCER
// La fel ca la campanii - montată înainte de routerele /api care
// pot aplica autentificare. Endpoint separat, NU reutilizează
// vreo rută de campanie.
app.use(
  "/api/public/influencer",
  publicInfluencerRoutes
);

// ✅ ATRIBUIRE PUBLICĂ REFERRAL VENDOR
// La fel ca la influencer - montată înainte de routerele /api care
// pot aplica autentificare.
app.use(
  "/api/public/vendor-referral",
  publicVendorReferralRoutes
);

// ✅ COLECȚII PUBLICE VENDOR (pagina publică /:slug a unei
// VendorCollection) - la fel ca la influencer, montată înainte de
// routerele /api care pot aplica autentificare.
app.use(
  "/api/public/vendor-collections",
  vendorCollectionsPublicRouter
);

app.use(
  "/api",
  metaCatalogFeedRoutes
);

app.use(
  "/api/cookies",
  cookiesRoutes
);

app.use(
  "/api/attribution",
  ownAttributionRoutes
);

app.use(adminEmailLogsRoutes);

app.use("/api/admin/influencers", adminInfluencersRoutes);
app.use("/api/admin/creators", adminCreatorsRoutes);
app.use("/api/admin/influencers", adminInfluencerPayoutRoutes);
app.use(
  "/api/admin/vendor-discount-codes",
  adminVendorDiscountCodesRoutes
);
app.use(
  "/api/admin/vendor-campaigns",
  adminVendorCampaignsRoutes
);
// Târgul de Crăciun Artfest: înscrieri + invitație (doar manual, din Admin)
// Costuri nerecuperabile per vânzător (evidență; recuperarea efectivă oprită până la aprobarea regulilor)
app.use("/api/admin/vendor-costs", adminVendorCostsRouter);
app.use("/api/vendor/costs", vendorCostsRouter);
// Rambursuri Sameday + decontări către furnizori (oprit: COD_SETTLEMENT_ENABLED)
app.use("/api/admin/cod-settlements", adminCodSettlementRouter);
app.use("/api/vendor/cod-settlements", vendorCodSettlementRouter);
// Setări -> Facturare: programul de facturare al furnizorului (separat de contul SmartBill al Artfest)
app.use("/api/vendor/invoicing", vendorInvoicingRoutes);
app.use("/api/admin/artfest-fair", adminArtfestFairRoutes);
app.use("/api/admin/fair-catalog", adminFairCatalogRoutes);
app.use("/api/admin/secret-santa", secretSantaAdminRoutes);
app.use(
  "/api/admin/influencer-payouts",
  adminInfluencerPayoutActionsRoutes
);
app.use("/api/admin/legal", adminInfluencerTermsRoutes);
app.use("/api/admin/legal", adminLegalRoutes);
app.use(
  "/api/admin/influencer-resources",
  adminInfluencerResourcesRoutes
);
app.use(
  "/api/influencer/collections",
  influencerCollectionsRoutes
);
app.use(
  "/api/influencer/discount-codes",
  influencerDiscountCodesRoutes
);
app.use(
  "/api/influencer/files",
  influencerFilesRoutes
);
app.use(
  "/api/vendor/discount-codes",
  vendorDiscountCodesRoutes
);
app.use(
  "/api/vendor/collections",
  vendorCollectionsRoutes
);
app.use("/api/ambassadors", ambassadorRoutes);
app.use("/api/admin/maintenance", adminMaintenanceRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/admin", adminOrdersRoutes);
app.use("/api/admin/marketing", adminMarketingRoutes);
app.use("/api/admin/support", AdminSupportRoutes);
app.use("/api/admin", userConsentsRoutes);
app.use("/api/admin", adminVendorAcceptancesRoutes);
app.use("/api/admin", adminCitiesRouter);
app.use("/api/admin/monitor", adminIncidentsRoutes);
app.use("/api/public/cadou", publicFairCatalogRoutes);
app.use("/api/public", digitalWaitlistRoutes);
app.use("/api/admin", adminDigitalWaitlistRoutes);
app.use("/api", marketplaceWaitlistRouter);
app.use("/api/admin", adminMarketplaceWaitlistRouter);
app.use("/api/admin", adminSubscriptions);
// oferta de lansare Pro + cererile de factură pentru abonamente (doar ADMIN)
app.use("/api/admin", adminSubscriptionBillingRoutes);
app.use("/api/admin", adminOnboardingChoicesRoutes);
app.use("/api/admin", adminPlanServicesRoutes);
app.use("/api/admin", adminDomainsRoutes);
app.use("/api/admin", adminMarketplaceRoutes);
// conturile clienților magazinelor independente (Business; STOREFRONT_CUSTOMER_ACCOUNTS_ENABLED) - înaintea rutelor magazinului
app.use("/api/storefront/account", storefrontAccountRoutes);
app.use("/api/store-customer-documents", createStoreCustomerDocumentsRouter());
app.use("/api/vendors/me/store-customers", vendorStoreCustomersRoutes);
app.use("/api/storefront", storefrontRoutes);
// Admin „Curieri”: starea integrărilor (Sameday) + verificare read-only (doar ADMIN)
app.use("/api/admin/couriers", adminCouriersRoutes);
// livrarea Sameday prin Artfest per magazin: restricția Admin (nu atinge magazinul)
app.use("/api/admin/sameday-delivery", adminSamedayDeliveryRoutes);
app.use("/api/admin", adminPickupsRoutes);
app.use("/api/admin", adminInvoicesRoutes);
app.use("/api/admin", adminProductsRoutes);
// evidența GPSR (doar citire, doar ADMIN)
app.use("/api/admin/gpsr", adminGpsrRoutes);
app.use("/api/admin", adminCollectionsRoutes);
// Creators 2a: cererile de colaborare ale influencerului (înaintea rutelor /api/creator)
app.use("/api/creator/collaborations", creatorCollaborationRoutes);
app.use("/api/creator", creatorRoutes);
app.use("/api/influencer", influencerRoutes);
app.use("/api/influencer", influencerPayoutsRoutes);
app.use("/api", platformBillingRouter);
app.use("/api/ai", aiRoutes);
app.use("/api/ai", vendorCostProfitAiRoutes);
app.use("/api/ai", vendorAssistantCommandsRoutes);
app.use(
  "/api/public/homepage",
  publicHomepageRoutes
);
app.use(
  "/api/admin/homepage-features",
  adminHomepageFeatureRoutes
);
app.use(
  "/api/vendor/homepage-features",
  vendorHomepageFeatureRoutes
);

app.use(
  "/api/admin",
  adminProductsEditRoutes
);
app.use("/api", productAiRoutes);
// în app.js / routes index
app.use("/api", adminPolicyNotificationsRoutes);
app.use("/", sitemapRoutes);
app.use("/", googleShoppingFeedRoutes);
/* ---------------- RUTE GUEST ---------------- */
// upload direct în R2 (URL semnat) - oprit implicit, vezi DIRECT_IMAGE_UPLOAD_ENABLED
app.use("/api/upload/direct", directImageUploadRoutes);
app.use("/api/upload", uploadRoutes);
app.use("/api/guest", GuestSupportRoutes);
app.use("/api/newsletter", newsletterRoutes);
/* ---------------- RUTE USER ---------------- */
app.use("/api/support", UserSupportRoutes);
app.post("/api/account/change-password", authRequired, changePassword);
// Retragere online (user) - rute /:id/withdrawal, înainte de userOrdersRoutes.
app.use("/api/user/orders", userWithdrawalRouter);
app.use("/api/user/orders", userOrdersRoutes);
// Înainte de /api/user (userRoutes cere rol USER pe toate rutele).
app.use("/api/user/returns", userReturnsRoutes);
app.use("/api/notifications", userNotificationsRoutes);
app.use("/api/user", userRoutes);
app.use("/api/account", accountRoutes);
// Lista publică de colecții (linkuri interne Home/meniu) - GET /collections;
// GET /collections/:slug rămâne în publicProductRoutes.
app.use("/api/public", publicCollectionsRoutes);
// Verificarea cantității la produse personalizate cu mai multe fotografii.
app.use("/api/public/customization-quantity", customizationQuantityRoutes);
app.use("/api/public/secret-santa", secretSantaPublicRoutes);
app.use("/api/public", publicProductRoutes);
app.use("/api", productReviewsRouter);
app.use("/api", storeReviewsRouter);
app.use("/api/public", publicStoreRoutes);
app.use("/api", geoRoutes);
app.use("/api", userInvoicesRouter);
app.use("/api", marketingRoutes);
app.use("/api/public/support", PublicSupportRoutes);
app.use("/api/stores", storeFollowRoutes);
app.use("/api/user-inbox", userMessagesRoutes);
// „Întreabă vânzătorul” din pagina produsului (doar autentificat)
app.use("/api/product-contact", productContactRoutes);
app.use("/api/account", accountSettingsRouter);
app.use("/api", unsubscribeRouter);
app.use("/api/vendors/me/visitors", vendorVisitorsRoutes);
app.use("/api/vendors/me/store-builder", vendorStoreBuilderRoutes);
// „Canale de vânzare”: participarea fiecărui magazin în marketplace (preferința furnizorului)
app.use("/api/vendors/me/sales-channels", vendorSalesChannelsRoutes);
app.use("/api/vendors/me/store-categories", vendorStoreCategoriesRoutes);
app.use("/api/vendors/me/onboarding-choice", vendorOnboardingRoutes);
app.use("/api/vendors/me/plan-services", vendorPlanServicesRoutes);
app.use("/api/visitors", vendorVisitorsPublicRoutes);
app.use("/api", productCommentsRouter);
// Retururi guest (prin tokenul comenzii / token de urmărire) - /:id/returns*.
app.use(
  "/api/guest/orders",
  guestReturnsRoutes
);
// Retragere online (guest, prin token) - /:id/withdrawal.
app.use(
  "/api/guest/orders",
  guestWithdrawalRouter
);
app.use(
  "/api/guest/orders",
  guestOrdersRoutes
);
// cereri fără cont (vizitatori) - ÎNAINTEA routerului principal (are /:id)
app.use(
  "/api/customer-requests/guest",
  customerRequestGuestRouter
);
app.use(
  "/api/customer-requests",
  customerRequestsRouter
);
app.use("/api/assistant", assistantRouter);
/* ---------------- ALTE RUTE ---------------- */
app.use("/api", checkoutNetopiaRoutes);
app.use(legalRoutes); // include /api/legal + /legal/:type.html
app.use("/api/inbox", vendorMessagesRoutes);
app.use("/api/admin", vendorPoliciesRoutes);

app.use(
  "/api/vendor/quotes",
  vendorQuotesRouter
);
/* ---------------- HEALTH ---------------- */
app.get("/healthz", (_req, res) => res.send("ok"));
app.get("/api/health", (_req, res) => res.json({ ok: true, ts: new Date().toISOString() }));

/* ---------------- RESTUL DE RUTE /api ---------------- */

app.use("/api", checkoutRoutes);
// opțiuni de livrare pentru checkout (Sameday prin backend; SAMEDAY_CHECKOUT_ENABLED)
app.use("/api/shipping", shippingRoutes);
// agenda de adrese + ultimul easybox / Sameday Point (client autentificat)
app.use("/api/me", userAddressesRoutes);
/*
 * DEZACTIVAT (audit pre-test Sameday 2026-10-31): rutele legacy
 * /api/shipping/sameday/* (counties, localities, postal-code, lockers)
 * foloseau clientul vechi services/samedayClient.js - SAMEDAY_BASE
 * (implicit https://api.sameday.ro = PRODUCȚIE), SAMEDAY_USERNAME /
 * SAMEDAY_PASSWORD din env și endpoint-ul depreciat /api/client/lockers.
 * Orice user autentificat putea declanșa requesturi către producție (și
 * consuma limita de 12 autentificări / IP / minut a contului Artfest).
 * Checkout-ul nou folosește /api/shipping (shippingRoutes.js, contul
 * PLATFORM din CourierAccount). Codul rămâne pentru referință, nemontat.
 */
// app.use("/api", samedayRoutes);
/*
 * DEZACTIVAT TEMPORAR (audit multi-curier 2026-09-30): webhook-ul Sameday
 * era neautentificat și defect (scria în câmpul inexistent `awbNumber`,
 * fără mapare de status și fără ledger). Va fi înlocuit de webhook-ul
 * generic, autentificat per cont, în etapa de tracking.
 */
// app.use("/api", samedayWebhookRoutes);

// Târgul de Crăciun Artfest - înscrierea vendorului autentificat
app.use("/api/vendor/artfest-fair", vendorArtfestFairRoutes);
app.use("/api/vendor/secret-santa", secretSantaVendorRoutes);
// Artfest Creators 1b: catalogul influencerilor aprobați (vânzători autentificați)
app.use("/api/vendor/creators", vendorCreatorsCatalogRoutes);
// Artfest Creators 2a: colaborările vânzătorului (fără comenzi / plăți / AWB)
app.use("/api/vendor/creator-collaborations", vendorCreatorCollaborationsRoutes);
// inventarul vendorului pentru târg (etichete PDF, rezervarea stocului online)
app.use("/api/vendor/fair/inventory", vendorArtfestFairInventoryRoutes);
// avize de însoțire a mărfii (doar documente; nu modifică inventarul / stocurile)
app.use("/api/vendor/fair/delivery-notes", vendorArtfestFairDeliveryNoteRoutes);

// Conturi de curier + adrese de ridicare ale vendorului (/api/vendor/couriers, /api/vendor/pickup-addresses)
app.use("/api/vendor", vendorCourierRoutes);
// AWB (preview / creare / etichetă) - ÎNAINTEA vendorOrdersRoutes, care are GET /shipments/:id/label legacy
app.use("/api/vendor", vendorShipmentAwbRoutes);
// opt-in Sameday prin Artfest per magazin (middleware-ul de autentificare e pe rute, nu global)
app.use("/api/vendor", vendorSamedayDeliveryRoutes);

app.use("/api/auth", authRouter);
app.use("/api/vendors", vendorsRouter);
app.use("/api/service-types", serviceTypesRouter);
app.use("/api/vendors", billingRoutes);
app.use("/api", subscriptionRoutes);

/*
 * IMPORTANT: trebuie montate ÎNAINTE de vendorProductRoutes.
 * Acela definește GET /api/vendor/products/:id, care ar
 * "înghiți" /api/vendor/products/profitability sau
 * /api/vendor/products/search dacă ar fi înregistrat primul
 * (Express potrivește rutele în ordinea înregistrării, iar
 * :id se potrivește cu orice segment).
 */
app.use(
  "/api/vendor",
  vendorCostProfitRoutes
);

app.use(
  "/api/vendor",
  vendorProductManagementRoutes
);

app.use("/api", vendorProductRoutes);
app.use(
  "/api/vendor/catalog/imports",
  vendorCatalogImportRoutes
);
// magazine externe (WooCommerce): oprit implicit, EXTERNAL_INTEGRATIONS_ENABLED=true
app.use("/api/vendor/integrations", vendorIntegrationsRoutes);
app.use("/api/favorites", favoritesRoutes);
mountWishlistCountAlias(app);

app.use("/api", cartRoutes);
app.use("/api", notificationsRoutes);
app.use("/api", agreementsRoutes);
app.use("/api", vendorInboxThreadsRouter);
app.use("/api/vendors", vendorStoreRouter);
app.use("/api", vendorInvoicesRouter);
app.use("/api/vendor/support", VendorSupportRoutes);
app.use("/api/vendor", vendorOrdersRoutes);
app.use("/public", publicContactRoutes);
app.use("/api", vendorSettingsRoutes);
app.use(
  "/api/vendor/catalog/products",
  vendorCatalogProductsRoutes
);
app.use(
  "/api/vendor/campaigns",
  vendorCampaignRoutes
);
app.use("/api/vendors/stripe/connect", vendorsStripeConnectRoutes);
// 👇 aici folosim authRequired din ./src/api/auth.js
app.use("/api", accountDeleteRoutes);

// Open Graph pentru crawlerele care deschid linkurile /cadou (rescriere Vercel după user-agent)
app.use("/og", fairCatalogShareRoutes);
app.use("/share", shareRoutes);

// fix redirect string
app.get("/@:slug", (req, res) =>
  res.redirect(301, `/magazin/${encodeURIComponent(req.params.slug)}`)
);

/* ---------------- 404 HANDLER ---------------- */
app.use((req, res) => {
  res.status(404).json({ error: "not_found" });
});

/* ---------------- HANDLER GLOBAL DE ERORI ---------------- */
app.use(createGlobalErrorHandler());

/* ---------------- START SERVER ---------------- */
const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(`API up on port ${PORT}`);
  console.log("CORS allowed:", allowedOrigins);

 runFollowUpNotificationJob().catch((err) =>
  console.error("followUpNotificationJob (startup) failed:", err)
);


const intervalMs = 10 * 60 * 1000;

setInterval(() => {
  runFollowUpNotificationJob().catch((err) =>
    console.error("followUpNotificationJob (interval) failed:", err)
  );
}, intervalMs);

/*
 * dedupeKey stabil + badge deja vizibil în catalog - nu are nevoie
 * de verificare la fiecare 10 minute, doar un semnal suplimentar,
 * o dată pe zi e suficient.
 */
runQuotePriceReminderJob().catch((err) =>
  console.error("quotePriceReminderJob (startup) failed:", err)
);

const quotePriceReminderIntervalMs = 24 * 60 * 60 * 1000;

setInterval(() => {
  runQuotePriceReminderJob().catch((err) =>
    console.error("quotePriceReminderJob (interval) failed:", err)
  );
}, quotePriceReminderIntervalMs);

/*
 * Reminder plată CARD neterminată (comenzi guest) - o dată la
 * startup, apoi la fiecare 10 minute, ca followUpNotificationJob.
 */
runGuestPaymentReminderJob().catch((err) =>
  console.error("guestPaymentReminderJob (startup) failed:", err)
);

const guestPaymentReminderIntervalMs = 10 * 60 * 1000;

setInterval(() => {
  runGuestPaymentReminderJob().catch((err) =>
    console.error("guestPaymentReminderJob (interval) failed:", err)
  );
}, guestPaymentReminderIntervalMs);

/*
 * Expirarea comenzilor CARD neplătite (services/cardPaymentExpiry.js).
 * Pornește DOAR cu CARD_PAYMENT_EXPIRY_ENABLED=true; implicit în modul de
 * verificare (CARD_PAYMENT_EXPIRY_DRY_RUN != "false"), fără modificări.
 */
const cardPaymentExpiry = cardPaymentExpiryConfig();

if (cardPaymentExpiry.enabled) {
  console.log(
    `[card expiry] job pornit (${cardPaymentExpiry.dryRun ? "verificare, fără modificări" : "EXPIRARE ACTIVĂ"}; de la ${
      cardPaymentExpiry.startAt ? cardPaymentExpiry.startAt.toISOString() : "START_AT lipsă - inactiv"
    })`
  );

  const runCardPaymentExpiry = () =>
    runCardPaymentExpiryJob().catch((err) =>
      console.error("cardPaymentExpiryJob failed:", err)
    );

  runCardPaymentExpiry();
  setInterval(runCardPaymentExpiry, 10 * 60 * 1000);
}

/*
 * Retururi NEW fără răspuns: reminder vânzător la 48h, Admin la 72h.
 * dedupeKey pe cerere -> o singură notificare fiecare; rulare orară e
 * suficientă (pragurile sunt în ore). NU acceptă / respinge nimic.
 */
runReturnVendorReminderJob().catch((err) =>
  console.error("returnVendorReminderJob (startup) failed:", err)
);

const returnVendorReminderIntervalMs = 60 * 60 * 1000;

setInterval(() => {
  runReturnVendorReminderJob().catch((err) =>
    console.error("returnVendorReminderJob (interval) failed:", err)
  );
}, returnVendorReminderIntervalMs);

/*
 * Retur Sameday STANDARD: notificările persistente (ridicare comandată / anulată)
 * și pașii întrerupți după AWB confirmat / anulat - reluate fără duplicate
 * (services/returnNotices.js). Fără apeluri la Sameday. Pornește doar cu RETURN_NOTICE_JOB_ENABLED=true.
 */
const returnNoticeIntervalMs = 5 * 60 * 1000;
setTimeout(() => {
  runReturnNoticeJob().catch((err) => console.error("returnNoticeJob (startup) failed:", err?.message || err));
}, 30 * 1000).unref?.();
setInterval(() => {
  runReturnNoticeJob().catch((err) => console.error("returnNoticeJob (interval) failed:", err?.message || err));
}, returnNoticeIntervalMs).unref?.();

/*
 * Notificare vendor/influencer la expirarea unui cod de reducere
 * (audit 2026-09-23) - dedupeKey pe {id}+{endsAt}, deci nu are
 * nevoie de verificare deasă; la fel ca quotePriceReminderJob, o
 * frecvență de oră e suficientă (nu la fiecare minut).
 */
runDiscountCodeExpiryJob().catch((err) =>
  console.error("discountCodeExpiryJob (startup) failed:", err)
);

const discountCodeExpiryIntervalMs = 60 * 60 * 1000;

setInterval(() => {
  runDiscountCodeExpiryJob().catch((err) =>
    console.error("discountCodeExpiryJob (interval) failed:", err)
  );
}, discountCodeExpiryIntervalMs);

/*
 * Emailul „Produsul zilei” (cu 3 zile înainte) / „Artizanul săptămânii”
 * (cu 7 zile înainte), la 09:00 ora României - vezi
 * jobs/homepageFeatureEmailJob.js. Idempotent (vendorEmailedAt +
 * EmailLog per promovare); verificare la 15 minute.
 */
runHomepageFeatureEmailJob().catch((err) =>
  console.error("homepageFeatureEmailJob (startup) failed:", err)
);

const homepageFeatureEmailIntervalMs = 15 * 60 * 1000;

setInterval(() => {
  runHomepageFeatureEmailJob().catch((err) =>
    console.error("homepageFeatureEmailJob (interval) failed:", err)
  );
}, homepageFeatureEmailIntervalMs);

/*
 * Statusurile AWB Sameday (GET /api/client/status-sync) -> timeline
 * ShipmentTrackingEvent, la 15 minute. PORNEȘTE DOAR cu
 * COURIER_STATUS_SYNC_ENABLED=true; fără format de timestamp confirmat
 * (publicConfig.statusSyncTimestampFormat) nu face niciun request. Faza 1:
 * doar IN_TRANSIT se aplică (urmat de ledger-ul comun, SALE doar COD / CARD
 * offline); livrat / refuzat / returnat rămân în timeline, fără ledger /
 * FULFILLED / refund - vezi couriers/tracking/statusSyncWorker.js.
 */
// notificare in-app „Colet preluat” (doar IN_TRANSIT aplicat, deduplicată, fără email)
startCourierStatusSyncJob({
  runOnce: () =>
    runPlatformStatusSync({
      onImportantEvent: createStatusSyncNotifier({ db: prisma, notifyVendor: createVendorNotification }),
    }),
});

/*
 * Reconcilierea ledger-ului de vânzare (SALE vendor / influencer / referral)
 * pentru expedierile OUTBOUND în tranzit / livrate, la 6 ore. PORNEȘTE DOAR
 * cu SHIPMENT_LEDGER_RECONCILE_ENABLED=true și atunci doar RAPORTEAZĂ; reface
 * intrările lipsă doar cu SHIPMENT_LEDGER_RECONCILE_REPAIR=true. Fără CARD
 * online, fără Stripe / SmartBill - vezi services/shipmentLedgerReconcile.js.
 */
startShipmentLedgerReconcileJob();

/*
 * Abonamente: recuperează webhook-urile pierdute și oprește în Stripe abonamentele neplătite după
 * grația de 3 zile. Accesul nu depinde de job. Pornește DOAR cu SUBSCRIPTION_MAINTENANCE_ENABLED=true;
 * fără el, planurile plătite nu pot fi cumpărate (payments/stripe.subscriptions.js).
 */
if (process.env.SUBSCRIPTION_MAINTENANCE_ENABLED === "true") {
  let running = false;
  const runMaintenance = async () => {
    if (running) return;
    running = true;
    try {
      const result = await runSubscriptionMaintenance();
      if (result.checked) console.log("[subscription maintenance]", result);
    } catch (err) {
      console.error("subscriptionMaintenance failed:", err);
    } finally {
      running = false;
    }
  };
  runMaintenance();
  setInterval(runMaintenance, 30 * 60 * 1000);
}

/*
 * Pro/Business: reamintirea dinaintea discuției telefonice, reluarea emailurilor eșuate și
 * recuperarea solicitărilor de domeniu (services/planServices/planServiceJobs.js), la 10 minute.
 * PORNEȘTE DOAR cu PLAN_SERVICES_JOBS_ENABLED=true; fără migrația 20261210180000 nu face nimic.
 */
if (process.env.PLAN_SERVICES_JOBS_ENABLED === "true") {
  let running = false;
  const runPlanServices = async () => {
    if (running) return;
    running = true;
    try {
      const result = await runPlanServiceJobs();
      if (result?.reminders?.sent || result?.retries?.retried || result?.domains?.created) console.log("[plan services]", result);
    } catch (err) {
      console.error("planServiceJobs failed:", err);
    } finally {
      running = false;
    }
  };
  setInterval(runPlanServices, 10 * 60 * 1000);
}

/*
 * Facturile fiscale pentru abonamente (services/subscriptionInvoices.js). Pornește DOAR cu
 * SUBSCRIPTION_INVOICING_MODE setat; facturi reale doar cu „live” și regimul fiscal completat.
 */
if (invoicingEnabled()) {
  let running = false;
  const runInvoicing = async () => {
    if (running) return;
    running = true;
    try {
      const result = await processInvoiceRequests();
      if (Object.keys(result).length) console.log("[subscription invoices]", result);
    } catch (err) {
      console.error("subscriptionInvoices failed:", err);
    } finally {
      running = false;
    }
  };
  runInvoicing();
  setInterval(runInvoicing, 5 * 60 * 1000);
}

/*
 * Documentele fiscale ale pachetelor de credite AI (services/ai/aiCreditInvoices.js): comutator PROPRIU,
 * AI_CREDIT_INVOICING_MODE, implicit oprit; independent de facturarea abonamentelor și a comisioanelor.
 */
if (aiCreditInvoicingSettings().mode !== "off") {
  let runningAiInvoices = false;
  const runAiInvoices = async () => {
    if (runningAiInvoices) return;
    runningAiInvoices = true;
    try {
      const result = await processAiCreditInvoiceRequests();
      if (Object.keys(result).length) console.log("[ai credit invoices]", result);
    } catch (err) {
      console.error("aiCreditInvoices failed:", err?.message || err);
    } finally {
      runningAiInvoices = false;
    }
  };
  runAiInvoices();
  setInterval(runAiInvoices, 5 * 60 * 1000);
}

/*
 * Moderarea AI a produselor în coadă (services/productModerationQueue.js).
 * Pornește DOAR cu PRODUCT_MODERATION_ASYNC=on sau PRODUCT_MODERATION_WORKER=on și
 * procesează doar dacă tabelele migrației 20261122120000 există. Un job per
 * proces, la 15 s + imediat după o salvare.
 */
startProductModerationWorker({ db: prisma, client: productModerationOpenai });

/*
 * Email „mesaj nou” - reia trimiterile FAILED din ultimele 24h (max 3
 * încercări per mesaj, fără duplicate) - vezi
 * services/messageEmailNotifications.js.
 */
const messageEmailRetryIntervalMs = 10 * 60 * 1000;

setInterval(() => {
  retryFailedMessageEmails().catch((err) =>
    console.error("messageEmailRetry (interval) failed:", err)
  );
}, messageEmailRetryIntervalMs);

/*
 * Artfest Creators - reia emailurile de status ale profilului (aprobat /
 * modificări / respins / suspendat) eșuate sau rămase neterminate; cheia de
 * idempotență = evenimentul, deci fără duplicate.
 */
setInterval(() => {
  retryCreatorProfileEmails().catch((err) =>
    console.error("creatorProfileEmailRetry (interval) failed:", err?.message || err)
  );
  // colaborări Creators: emailurile evenimentelor (cheie de idempotență = eveniment + destinatar)
  retryCreatorCollaborationEmails().catch((err) =>
    console.error("creatorCollabEmailRetry (interval) failed:", err?.message || err)
  );
}, 10 * 60 * 1000);

});

/* ---------------- ENV REQUIRED ---------------- */
const must = (name) => {
  if (!process.env[name] || !String(process.env[name]).trim()) {
    console.error(`❌ Missing required env: ${name}`);
    process.exit(1);
  }
};

must("DATABASE_URL");
must("CORS_ORIGIN");
must("JWT_SECRET");
must("ADMIN_MONITOR_TOKEN");

must("STRIPE_SECRET_KEY");

must("STRIPE_WEBHOOK_SECRET");
must("APP_ORIGIN");
must("TRIAL_DEFAULT_DAYS");

// înainte de ieșire: ultima scriere a statisticilor AI (max 3 s; aiUsageStore.js)
// (pornește imediat, în paralel cu închiderea serverului; ieșirea rămâne după server.close, ca înainte)
const shutdown = () => {
  const flushed = aiUsageMonitor.flushOnShutdown(3000);
  server.close(() => flushed.finally(() => process.exit(0)));
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
