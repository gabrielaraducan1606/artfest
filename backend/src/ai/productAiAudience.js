// backend/src/ai/productAiAudience.js
//
// Formularea promptului AI pentru produse, după tipul magazinului:
//   - "marketplace" (implicit): textul de azi, pentru marketplace-ul Artfest de produse handmade;
//   - "independent": magazin exclusiv independent (INDEPENDENT_ONLY, ex. furnizor „Alt domeniu de
//     activitate”) - fără presupunerea că produsul e handmade, cu exemple neutre.
// Se schimbă DOAR textul: același model, aceeași schemă JSON, același cost în credite (meterAiRoute
// rămâne neatins). Fără magazin valid trimis => "marketplace" (comportamentul de azi).

export const AI_AUDIENCES = Object.freeze({ MARKETPLACE: "marketplace", INDEPENDENT: "independent" });

export const ANALYZE_INTRO = Object.freeze({
  marketplace: "Analizează produsul handmade din imagini pentru un marketplace românesc.",
  independent:
    "Analizează produsul din imagini pentru magazinul online independent al unei afaceri românești. Produsul poate fi din orice domeniu (fabricat în serie, revândut sau realizat manual): nu presupune că este handmade.",
});

export const ANALYZE_TITLE_EXAMPLES = Object.freeze({
  marketplace: [
    "Lumânare parfumată din ceară de soia, handmade",
    "Set mărturii botez personalizate cu nume",
    "Brățară handmade din argint cu inimioară",
  ],
  independent: [
    "Rucsac urban impermeabil cu compartiment pentru laptop",
    "Set 6 pahare din sticlă pentru apă, 300 ml",
    "Cremă hidratantă de față cu acid hialuronic, 50 ml",
  ],
});

/** Notă adăugată în promptul independent: categoriile Artfest sunt doar orientative acolo. */
export const INDEPENDENT_CATEGORY_NOTE =
  "Magazinul nu participă în marketplace-ul Artfest: dacă nicio categorie din listă nu se potrivește, alege cea mai apropiată; vânzătorul își folosește propriile categorii.";

export const ORDER_ASSISTANT_INTRO = Object.freeze({
  marketplace: "Ești asistentul conversațional ArtFest pentru configurarea comenzilor produselor handmade.",
  independent:
    "Ești asistentul conversațional ArtFest pentru configurarea comenzilor produselor unui magazin online independent (produse din orice domeniu, nu neapărat handmade).",
});

export function audienceForStatus(marketplaceStatus) {
  return marketplaceStatus === "INDEPENDENT_ONLY" ? AI_AUDIENCES.INDEPENDENT : AI_AUDIENCES.MARKETPLACE;
}

/**
 * Publicul promptului după magazinul trimis (`serviceId`, sau `productId` la editare). Doar magazinul propriu al furnizorului
 * (Admin: orice magazin); orice altceva / eroare => "marketplace" (textul de azi), fără a bloca cererea.
 */
export async function resolveProductAiAudience(db, { serviceId, productId, user } = {}) {
  const clean = (v) => (typeof v === "string" && v.trim().length <= 64 ? v.trim() : "");
  if (!user?.sub || !db?.vendorService?.findUnique) return AI_AUDIENCES.MARKETPLACE;
  try {
    // editare: magazinul produsului (același control de proprietar mai jos)
    let id = clean(serviceId);
    if (!id && clean(productId) && db.product?.findUnique) {
      const product = await db.product.findUnique({ where: { id: clean(productId) }, select: { serviceId: true } });
      id = product?.serviceId || "";
    }
    if (!id) return AI_AUDIENCES.MARKETPLACE;
    const service = await db.vendorService.findUnique({
      where: { id },
      select: { marketplaceStatus: true, vendor: { select: { userId: true } } },
    });
    if (!service) return AI_AUDIENCES.MARKETPLACE;
    const isOwner = service.vendor?.userId === user.sub;
    if (!isOwner && user.role !== "ADMIN") return AI_AUDIENCES.MARKETPLACE;
    return audienceForStatus(service.marketplaceStatus);
  } catch {
    return AI_AUDIENCES.MARKETPLACE;
  }
}

/** Aplică varianta independentă pe textul promptului de analiză (marketplace => neschimbat). */
export function adaptAnalyzePrompt(prompt, audience) {
  if (audience !== AI_AUDIENCES.INDEPENDENT) return prompt;
  let out = prompt.replace(ANALYZE_INTRO.marketplace, ANALYZE_INTRO.independent);
  ANALYZE_TITLE_EXAMPLES.marketplace.forEach((example, i) => {
    out = out.replace(`"${example}"`, `"${ANALYZE_TITLE_EXAMPLES.independent[i]}"`);
  });
  return out.replace("Categorii permise:", `${INDEPENDENT_CATEGORY_NOTE}\n\nCategorii permise:`);
}

export function adaptOrderAssistantPrompt(prompt, audience) {
  if (audience !== AI_AUDIENCES.INDEPENDENT) return prompt;
  return prompt.replace(ORDER_ASSISTANT_INTRO.marketplace, ORDER_ASSISTANT_INTRO.independent);
}
