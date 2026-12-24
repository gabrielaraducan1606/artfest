// backend/src/services/ai/aiCreditMetering.js
//
// Conectarea acțiunilor AI taxabile ale furnizorului la portofelul de credite (docs/credite-ai-analiza.md §15.6).
// O singură instanță a mecanismului centralizat (aiMeteredOperation.js), folosită de:
//  - rutele AI dedicate: meterAiRoute(feature), montat DUPĂ autentificare și verificarea rolului;
//  - acțiunile executate de asistent în cont: meteredAiRun(...) (copilotRouter).
//
// Cu debitarea oprită (implicit; imposibil de pornit pe un server publicat - aiCreditFlags.js) nimic nu se
// citește din portofel și ruta rulează exact ca înainte (nicio interogare în plus).
//
// Cine plătește: DOAR furnizorul activ al sesiunii (rol VENDOR). Adminul care folosește o unealtă AI nu e
// taxat (operațiune internă), iar o sesiune fără furnizor activ nu ajunge la apelul AI (ruta o refuză singură).
import { prisma } from "../../db.js";
import { isAiCreditDebitActive } from "./aiCreditFlags.js";
import { createAiCreditWallet } from "./aiCreditWallet.js";
import { createMeteredOperations } from "./aiMeteredOperation.js";
import { aiSettings } from "./aiSettings.js";

let instance = null;

/** Mecanismul comun (portofel + prețuri din Admin). Creat la prima folosire. */
export function aiCreditMeter() {
  if (!instance) {
    instance = createMeteredOperations({
      wallet: createAiCreditWallet({ db: prisma, limits: () => aiSettings.get().wallet }),
      settings: aiSettings,
    });
  }
  return instance;
}

/** Furnizorul care plătește acțiunea: doar un VENDOR cu magazin activ; altfel null. */
export async function payingVendorId(user, { db = prisma } = {}) {
  if (!user || user.role !== "VENDOR") return null;
  const userId = user.sub || user.id;
  if (!userId) return null;
  const vendor = await db.vendor.findUnique({ where: { userId: String(userId) }, select: { id: true, isActive: true } });
  return vendor && vendor.isActive !== false ? vendor.id : null;
}

/**
 * Middleware pentru o rută AI taxabilă (după authRequired + requireRole).
 * @param {string} feature cheia din config/aiFeatures.js
 * @param {{ input?: (req) => object, meter?: () => object, isActive?: () => boolean, resolveVendor?: Function }} opts
 *   input = datele care stabilesc costul (ex. numărul de fotografii la grupare).
 */
export function meterAiRoute(feature, { input, meter = aiCreditMeter, isActive = () => isAiCreditDebitActive(), resolveVendor = payingVendorId } = {}) {
  return async (req, res, next) => {
    if (!isActive()) return next();
    let vendorId;
    try {
      vendorId = await resolveVendor(req.user);
    } catch {
      // nu putem stabili cine plătește: nu rulăm gratuit
      return res.status(503).json({ error: "ai_credits_temporarily_unavailable", message: "Creditele AI nu pot fi verificate momentan. Încearcă din nou în câteva minute." });
    }
    if (!vendorId) return next();
    req.aiVendorId = vendorId;
    return meter().middleware(feature, input ? { input } : {})(req, res, next);
  };
}

/** Operațiune taxabilă în interiorul unui serviciu (ex. acțiunea asistentului). */
export function meteredAiRun(args, { meter = aiCreditMeter } = {}) {
  return meter().run(args);
}
