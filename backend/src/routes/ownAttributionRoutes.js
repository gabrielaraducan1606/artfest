// backend/src/routes/ownAttributionRoutes.js
//
//   POST   /api/attribution/touch  { referralCodes: [{ code, at, firstAt? }], artfestAdAt? }
//   DELETE /api/attribution        retragerea consimțământului
//
// Apelate de frontend doar cu consimțământul „Atribuire recomandări”. Fără coduri, POST-ul după
// autentificare trece pe cont atribuirile vizitatorului. Răspunsul nu spune dacă un cod e valid.

import { Router } from "express";
import { optionalAuth } from "../api/auth.js";
import { createIpModeLimiter } from "../middleware/serverRateLimits.js";
import { ownAttributionConfig } from "../config/ownAttribution.js";
import {
  clearAttributionCookie,
  forgetOwnAttributions,
  newVisitorId,
  ownTouchesFromCodes,
  readAttributionCookie,
  recordOwnTouches,
  setAttributionCookie,
} from "../services/ownAttribution.js";

const router = Router();
const limiter = createIpModeLimiter({ name: "own_attribution", windowMs: 15 * 60 * 1000, max: 120 });

router.post("/touch", limiter, optionalAuth, async (req, res, next) => {
  try {
    const config = ownAttributionConfig();
    if (!config.enabled) return res.json({ ok: true, enabled: false });

    const now = Date.now();
    const cookie = readAttributionCookie(req);
    const sentAdAt = Number(req.body?.artfestAdAt);
    const adAt = Number.isFinite(sentAdAt) && sentAdAt > 0 ? Math.min(now, sentAdAt) : null;

    const touches = await ownTouchesFromCodes(req.body?.referralCodes, { now });

    // nimic de reținut -> fără cookie
    if (!cookie.visitorId && !touches.length && !adAt) return res.json({ ok: true, enabled: true });

    const visitorId = cookie.visitorId || newVisitorId();

    await recordOwnTouches({
      visitorId,
      userId: req.user?.sub || null,
      touches,
      adTimes: [cookie.adAt, adAt].filter(Boolean),
      now,
      config,
    });

    setAttributionCookie(req, res, { visitorId, adAt: Math.max(cookie.adAt || 0, adAt || 0) || null }, config);
    return res.json({ ok: true, enabled: true });
  } catch (error) {
    return next(error);
  }
});

// funcționează și cu regulile oprite: datele reținute trebuie să poată fi șterse oricând
router.delete("/", limiter, optionalAuth, async (req, res, next) => {
  try {
    await forgetOwnAttributions({ visitorId: readAttributionCookie(req).visitorId, userId: req.user?.sub || null });
    clearAttributionCookie(req, res);
    return res.json({ ok: true });
  } catch (error) {
    return next(error);
  }
});

export default router;
