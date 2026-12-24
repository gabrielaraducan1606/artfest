// Designul experimental (Basic): păstrat DOAR în acest browser (localStorage), niciodată pe server, ca
// furnizorul să nu-l refacă după activarea Pro / Business. Pe server ajunge numai prin „Salvează ciorna”,
// iar serverul o permite doar cu abonamentul confirmat (independentStoreService.saveDraft).
//
// Funcții pure + acces la storage injectabil (testabile cu node --test). Copia expiră după 30 de zile.

const PREFIX = "artfest:storeDesignDraft:";
export const DESIGN_DRAFT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_BYTES = 200_000;

const defaultStorage = () => {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null; // stocare blocată (mod privat / setări): designul rămâne doar în pagină
  }
};

export const designDraftKey = (serviceId) => `${PREFIX}${serviceId}`;

/** Salvează local copia designului. false = nu s-a putut (stocare indisponibilă / prea mare). */
export function keepDesignDraft(serviceId, { config, baseRevision }, { storage = defaultStorage(), now = Date.now() } = {}) {
  if (!storage || !serviceId || !config) return false;
  try {
    const value = JSON.stringify({ v: 1, serviceId: String(serviceId), baseRevision: baseRevision ?? null, savedAt: now, config });
    if (value.length > MAX_BYTES) return false;
    storage.setItem(designDraftKey(serviceId), value);
    return true;
  } catch {
    return false;
  }
}

/** Copia locală validă (același magazin, neexpirată) sau null; cele expirate / stricate se șterg. */
export function readDesignDraft(serviceId, { storage = defaultStorage(), now = Date.now() } = {}) {
  if (!storage || !serviceId) return null;
  let parsed = null;
  try {
    parsed = JSON.parse(storage.getItem(designDraftKey(serviceId)) || "null");
  } catch {
    parsed = null;
  }
  const valid =
    parsed &&
    parsed.v === 1 &&
    parsed.serviceId === String(serviceId) &&
    Number.isFinite(parsed.savedAt) &&
    now - parsed.savedAt <= DESIGN_DRAFT_TTL_MS &&
    parsed.config &&
    typeof parsed.config === "object";
  if (!valid) {
    if (parsed !== null) clearDesignDraft(serviceId, { storage });
    return null;
  }
  return parsed;
}

export function clearDesignDraft(serviceId, { storage = defaultStorage() } = {}) {
  try {
    storage?.removeItem(designDraftKey(serviceId));
  } catch {
    /* stocare indisponibilă */
  }
}

/** Copia locală diferă de ciorna salvată (altfel nu are rost s-o propunem). */
export function differsFromSaved(draft, savedConfig) {
  return Boolean(draft?.config) && JSON.stringify(draft.config) !== JSON.stringify(savedConfig);
}

/**
 * Configurația afișată în previzualizarea completă când există copia locală: designul local, dar meniul
 * rămâne cel validat de server (meniul personalizat e oricum doar Pro / Business).
 */
export function previewConfigWithDesignDraft(serverConfig, draft) {
  if (!draft?.config || !serverConfig) return serverConfig;
  return { ...draft.config, navigation: serverConfig.navigation };
}

/**
 * Verificare de formă (fără zod în browser): copia locală trebuie să aibă structura unei configurații din
 * aceeași versiune de schemă, cu un șablon existent. Validarea completă o face serverul la salvare.
 */
export function isUsableDesignConfig(config, { templates, schemaVersion }) {
  const obj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
  return (
    obj(config) &&
    config.schemaVersion === schemaVersion &&
    Object.prototype.hasOwnProperty.call(templates || {}, config.templateKey) &&
    obj(config.branding) &&
    Array.isArray(config.sections) &&
    config.sections.every((s) => obj(s) && typeof s.id === "string" && obj(s.settings)) &&
    Array.isArray(config.navigation) &&
    Array.isArray(config.pages) &&
    obj(config.footer) &&
    obj(config.contact) &&
    obj(config.social) &&
    obj(config.seo)
  );
}
