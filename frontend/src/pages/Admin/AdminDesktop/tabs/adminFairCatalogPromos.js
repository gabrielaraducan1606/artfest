// src/pages/Admin/AdminDesktop/tabs/adminFairCatalogPromos.js
//
// Funcții pure + textele secțiunii „Reduceri” din catalogul /cadou (testate separat).

/**
 * Ce trebuie configurat / decis înainte de publicarea reducerilor, privind prețul anterior. Listă de lucru,
 * NU o interpretare juridică: regulile aplicabile se confirmă cu un consultant juridic.
 */
export const PREVIOUS_PRICE_CHECKLIST = Object.freeze([
  "Ce preț se afișează tăiat („preț anterior”) și din ce sursă: azi catalogul afișează prețul normal din inventarul târgului de dinaintea campaniei.",
  "Perioada de referință pentru prețul anterior (ex. cel mai mic preț practicat într-un interval anterior reducerii) - de confirmat juridic.",
  "Istoricul prețurilor pe produs pentru acea perioadă: inventarul târgului înregistrează schimbările de preț ca evenimente (sincronizare / preț final), dar NU există încă un calcul automat al prețului de referință; de verificat dacă evenimentele acoperă toate modificările.",
  "Produse recepționate de curând sau cu preț schimbat recent: cum se tratează dacă nu au istoric suficient.",
  "Reduceri succesive / campanii consecutive pe același produs: ce preț de referință rămâne.",
  "Textul afișat clientului lângă reducere (procent, perioadă, „doar pentru rezervări online”).",
  "Cine aprobă publicarea și unde se păstrează dovada verificării (nota din aprobare).",
]);

/** Perioada campaniei, pe scurt (formatarea datei e primită din afară). */
export function promoPeriodText(p, fmt = (d) => new Date(d).toISOString()) {
  if (!p?.startsAt && !p?.endsAt) return "fără limită";
  if (p.startsAt && p.endsAt) return `${fmt(p.startsAt)} - ${fmt(p.endsAt)}`;
  if (p.startsAt) return `de la ${fmt(p.startsAt)}`;
  return `până la ${fmt(p.endsAt)}`;
}
