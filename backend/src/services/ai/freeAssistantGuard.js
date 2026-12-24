// backend/src/services/ai/freeAssistantGuard.js
//
// Separarea asistentului GRATUIT (întrebări despre Artfest și utilizarea platformei) de acțiunile AI
// taxabile cerute de furnizor (generare, analiză, configurare, automatizare) - decizia din 2026-12-09.
//
// Clasificarea e DETERMINISTĂ și rulează pe server, înaintea oricărui apel AI: nu depinde de
// interfață și nu poate fi ocolită din client. Nu folosește AI (nu costă nimic).
//
// Azi (creditele nu sunt lansate): cererile de generare trimise asistentului gratuit sunt doar
// NUMĂRATE în monitorizare (eveniment „guard”), răspunsul rămâne exact cel de azi.
// La lansarea creditelor (ENFORCEMENT_AVAILABLE + AI_CREDITS_MODE=enforce), aceleași cereri vor
// primi indicația către acțiunea taxabilă, cu costul confirmat înainte (aiCreditConfirmation.js).

import { resolveAiCreditsMode } from "../../config/aiFeatures.js";
import { aiActorFromContext } from "./aiUsageContext.js";
import { aiUsageMonitor } from "./aiUsageMonitor.js";

/* blocarea NU e disponibilă înainte de lansarea portofelului de credite */
export const FREE_ASSISTANT_ENFORCEMENT_AVAILABLE = false;

function normalize(text) {
  return String(text || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// verbe de cerere directă (imperativ / „poți să-mi ...”), nu întrebări „cum fac ...”
const REQUEST_VERBS =
  /\b(scrie|scrie-mi|scrii|scrieti|genereaza|genereaza-mi|generezi|creeaza|creeaza-mi|creezi|compune|compune-mi|redacteaza|redacteaza-mi|rescrie|rescrie-mi|reformuleaza|reformuleaza-mi|traduce|tradu|tradu-mi|imbunatateste|imbunatateste-mi|optimizeaza|optimizeaza-mi|fa-mi|faceti-mi|imi faci|propune-mi|da-mi)\b/;

// conținut generat (texte de vânzare, marketing, comunicare)
const GENERATED_CONTENT =
  /\b(descriere|descrierea|descrieri|titlu|titlul|titluri|text|textul|texte|postare|postari|caption|seo|cuvinte cheie|keywords|email|e-mail|newsletter|slogan|bio|prezentare|prezentarea|reclama|anunt|hashtag|hashtaguri|articol|poveste|story)\b/;

// analize pe date proprii (fotografii, costuri, prețuri)
const ANALYSIS =
  /\b(analizeaza|analizeaza-mi|evalueaza|evalueaza-mi|calculeaza|calculeaza-mi)\b.*\b(poza|poze|fotografia|fotografii|imaginea|imagini|pretul|preturile|costul|costurile|produsul|produsele)\b/;

// întrebări de utilizare: „cum scriu o descriere bună?”, „ce trebuie să conțină titlul?”
const HOW_TO = /^(cum|ce|unde|cand|de ce|care|exista|se poate|pot sa|este|e ok)\b/;

/**
 * Clasifică un mesaj trimis asistentului gratuit.
 * @returns {{ kind: "info" | "generation" | "analysis" }}
 */
export function classifyFreeAssistantRequest(message) {
  const text = normalize(message);
  if (!text) return { kind: "info" };
  const asksHowTo = HOW_TO.test(text) && !/\b(-mi|imi|pentru mine|pentru produsul meu)\b/.test(text);
  if (asksHowTo) return { kind: "info" };
  if (REQUEST_VERBS.test(text) && GENERATED_CONTENT.test(text)) return { kind: "generation" };
  if (ANALYSIS.test(text)) return { kind: "analysis" };
  return { kind: "info" };
}

export function isFreeAssistantGuardEnforced(env = process.env) {
  return FREE_ASSISTANT_ENFORCEMENT_AVAILABLE && resolveAiCreditsMode(env) === "enforce";
}

/**
 * Verificarea din rutele asistentului gratuit (înainte de apelul AI).
 * Întoarce null (continuă normal) sau un răspuns de trimis în locul apelului AI (doar după lansare).
 */
export function guardFreeAssistantRequest({ req, message, surface, observeOnly = false, env = process.env, monitor = aiUsageMonitor }) {
  const { kind } = classifyFreeAssistantRequest(message);
  if (kind === "info") return null;
  const actor = aiActorFromContext({ req });
  monitor?.recordEvent?.({ kind: "guard", name: `${surface}:${kind}`, role: actor.role, userId: actor.userId });
  // observeOnly: copilotul poate trimite cererea spre acțiunea taxabilă (assistant_platform_action), deci doar numărăm
  if (observeOnly || !isFreeAssistantGuardEnforced(env)) return null;
  return {
    resultType: "paid_action_required",
    kind,
    message:
      kind === "generation"
        ? "Asistentul gratuit răspunde la întrebări despre Artfest. Generarea de texte este o acțiune AI care folosește credite: o poți porni din editorul produsului sau cerând-o explicit, cu confirmarea costului."
        : "Asistentul gratuit răspunde la întrebări despre Artfest. Analiza fotografiilor, a costurilor sau a prețurilor este o acțiune AI care folosește credite și se confirmă înainte.",
  };
}
