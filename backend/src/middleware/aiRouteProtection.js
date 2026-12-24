// backend/src/middleware/aiRouteProtection.js
//
// Protecția și atribuirea centrală a rutelor AI (decizia din 2026-12-09, docs/credite-ai-analiza.md):
//
// 1) Atribuirea: fiecare rută care face apeluri AI primește funcționalitatea din config/aiFeatures.js
//    (AsyncLocalStorage). Monitorizarea (lib/openai.js) știe astfel CE a generat apelul și CINE,
//    fără nicio informație din corpul cererii. Serviciile interne (moderare, verificări, feed)
//    își suprascriu singure funcționalitatea -> nu sunt niciodată atribuite furnizorului.
//
// 2) Anti-abuz pentru asistentul GRATUIT și căutările AI publice: limite pe IP, configurabile.
//    Implicit în modul „observe” (doar jurnalizare, nu blochează nimic) - accesul actual rămâne neschimbat.
//    AI_ASSISTANT_LIMIT_MODE=enforce pornește blocarea (429), =off le oprește.

//
// 3) Oprirea individuală din Admin (services/ai/aiSettings.js): o funcționalitate oprită răspunde 503
//    „ai_feature_disabled” ÎNAINTE de orice apel AI. Implicit totul e pornit.
//
// Limitele și modul lor se citesc la FIECARE cerere din configurarea Admin (fără deploy);
// valorile de bază vin din mediu. Fiecare depășire se înregistrează în monitorizare (fără IP).

import rateLimit from "express-rate-limit";
import { aiActorFromContext, aiFeatureMiddleware, currentAiContext } from "../services/ai/aiUsageContext.js";
import { aiSettings as defaultSettings, isAiFeatureEnabled, resolveEnvAiLimits } from "../services/ai/aiSettings.js";
import { aiUsageMonitor } from "../services/ai/aiUsageMonitor.js";
import { rateLimitIpKey } from "./serverRateLimits.js";

/*
 * Ruta -> funcționalitate. Ordinea contează doar pentru prefixe suprapuse:
 * Express rulează ambele middleware-uri, iar ultimul (cel mai specific) câștigă.
 */
export const AI_ROUTE_FEATURES = [
  // asistentul gratuit
  ["/api/assistant/chat", "assistant_chat"],
  ["/api/assistant/copilot/ask", "assistant_classify"], // copilotRouter suprascrie per apel (răspuns / acțiune)
  ["/api/assistant/vendor-platform/ask", "assistant_vendor_platform"],
  // acțiuni ale furnizorului
  ["/api/ai/product-analyze", "product_analyze"],
  ["/api/ai/product-batch-group", "product_batch_group"],
  ["/api/ai/product-order-assistant", "product_order_assistant"],
  ["/api/ai/product-image-enhance", "product_image_enhance"],
  ["/api/ai/product-image-edit", "product_image_enhance"], // editorul profesional (aceeași funcționalitate și tarif)
  ["/api/ai/price-calculator/turn", "price_calculator_turn"],
  ["/api/ai/costing/analyze-image", "costing_analyze_image"],
  ["/api/ai/assistant/command", "assistant_command"],
  ["/api/vendor/collections/:id/ai-suggest", "vendor_collections_ai"],
  // cumpărători și vizitatori
  ["/api/assistant/products", "buyer_product_search"],
  ["/api/assistant/products/search-by-image", "buyer_image_search"],
  ["/api/customer-requests/analyze", "customer_request_analyze"],
  ["/api/customer-requests/moderate-image", "image_moderation"],
  ["/api/public/customization-quantity", "customization_quantity_check"],
  // influenceri
  ["/api/influencer/collections/ai-recommend", "influencer_recommend"],
  // Admin
  ["/api/admin/homepage-features/:id/generate-image", "homepage_feature_image"],
];

/* rutele asistentului gratuit și ale căutărilor AI publice (doar POST pornește apeluri AI) */
export const AI_ASSISTANT_LIMITED_PATHS = ["/api/assistant/chat", "/api/assistant/copilot/ask", "/api/assistant/vendor-platform/ask"];
export const AI_PUBLIC_SEARCH_LIMITED_PATHS = ["/api/assistant/products", "/api/customer-requests/analyze"];

export function resolveAiAssistantLimitMode(value = process.env.AI_ASSISTANT_LIMIT_MODE) {
  const mode = String(value || "").trim().toLowerCase();
  return mode === "enforce" || mode === "off" ? mode : "observe";
}

/*
 * Limitele implicite sunt generoase: o conversație normală are câteva mesaje pe minut.
 * Pe zi: 300 de mesaje de asistent / 400 de căutări AI pe IP (rețelele partajate rămân sub ele).
 * Valorile din mediu sunt baza; Admin le poate schimba (aiSettings).
 */
export function resolveAiAssistantLimits(env = process.env) {
  return resolveEnvAiLimits(env);
}

const LIMITED_BODY = {
  error: "ai_rate_limited",
  message: "Ai trimis multe cereri către asistentul AI într-un timp scurt. Încearcă din nou peste câteva minute.",
};

const DISABLED_BODY = {
  error: "ai_feature_disabled",
  message: "Această funcție AI este oprită temporar. Te rugăm să încerci mai târziu.",
};

function postOnly(limiter) {
  return (req, res, next) => (req.method === "POST" ? limiter(req, res, next) : next());
}

/**
 * Limitatoarele anti-abuz. Fără settings (teste): valorile vin din env, ca înainte.
 * Cu settings: limita și modul se citesc la fiecare cerere (modificările din Admin se aplică imediat;
 * contoarele rămân, doar pragul se schimbă).
 */
export function createAiAbuseLimiters({ env = process.env, logger = console, settings = null, monitor = aiUsageMonitor } = {}) {
  const current = () => (settings ? settings.get().limits : resolveEnvAiLimits(env));
  const make = (name, group, field, windowMs) => {
    let lastLogAt = 0;
    return postOnly(
      rateLimit({
        windowMs,
        limit: () => current()[group][field],
        standardHeaders: false,
        legacyHeaders: false,
        skip: () => current().mode === "off",
        keyGenerator: (req) => rateLimitIpKey(req),
        handler: (req, res, next) => {
          const mode = current().mode;
          const actor = aiActorFromContext({ req });
          monitor?.recordEvent?.({ kind: "limit", name: `${name}:${mode}`, role: actor.role, userId: actor.userId });
          if (mode === "enforce") return res.status(429).json(LIMITED_BODY);
          const at = Date.now();
          if (at - lastLogAt > 60_000) {
            lastLogAt = at;
            logger.warn?.(`[RATE] ${name} would block (observe mode):`, { limit: current()[group][field], windowMinutes: Math.round(windowMs / 60000) });
          }
          return next();
        },
      })
    );
  };
  return {
    config: current(),
    assistant: [
      make("ai_assistant_10min", "assistant", "burst", 10 * 60 * 1000),
      make("ai_assistant_day", "assistant", "daily", 24 * 60 * 60 * 1000),
    ],
    search: [
      make("ai_search_10min", "search", "burst", 10 * 60 * 1000),
      make("ai_search_day", "search", "daily", 24 * 60 * 60 * 1000),
    ],
  };
}

/**
 * Funcționalitate oprită din Admin -> 503 înainte de handler (doar metodele care pornesc AI).
 * Citește funcționalitatea din context: montat DUPĂ toate atribuirile, vede ruta cea mai specifică
 * (ex. căutarea după fotografie nu e oprită când e oprită doar căutarea text).
 */
export function aiFeatureEnabledGuard({ settings = defaultSettings } = {}) {
  return (req, res, next) => {
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return next();
    const feature = currentAiContext()?.feature;
    return !feature || isAiFeatureEnabled(feature, settings.get()) ? next() : res.status(503).json(DISABLED_BODY);
  };
}

/**
 * Montează atribuirea, oprirea din Admin și limitele ÎNAINTEA routerelor AI (server.js).
 * Nu schimbă răspunsurile implicit: limitele sunt în „observe”, toate funcționalitățile pornite.
 */
export function mountAiRouteProtection(app, { env = process.env, logger = console, settings = defaultSettings, monitor = aiUsageMonitor } = {}) {
  const limiters = createAiAbuseLimiters({ env, logger, settings, monitor });
  for (const path of AI_ASSISTANT_LIMITED_PATHS) app.use(path, ...limiters.assistant);
  for (const path of AI_PUBLIC_SEARCH_LIMITED_PATHS) app.use(path, ...limiters.search);
  for (const [path, feature] of AI_ROUTE_FEATURES) app.use(path, aiFeatureMiddleware(feature));
  const guard = aiFeatureEnabledGuard({ settings });
  for (const path of new Set(AI_ROUTE_FEATURES.map(([p]) => p))) app.use(path, guard);
  return limiters.config;
}
