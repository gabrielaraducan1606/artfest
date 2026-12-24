// src/pages/Vendor/Subscription/commissionTexts.js
//
// Textele despre comisionul comenzilor proprii, cu procentele planului EFECTIV al vânzătorului
// (GET /api/billing/subscription -> commissions). Fără JSX și fără apeluri API.
//
// Valabile pentru regulile actuale (OWN_ATTRIBUTION_ENABLED = false): codul, colecția sau linkul
// propriu aplică procentul pentru comenzi proprii. Până se încarcă planul, textul nu are procente.
// Sub politica de comision unică (rates.flat; backend/src/config/commissionPolicy.js) procentul e același
// pentru orice comandă, deci codul, colecția sau linkul nu mai schimbă comisionul.

import { formatBpsPercent } from "./subscriptionPlansContent.js";

const valid = (rates) =>
  Number.isInteger(rates?.artfestOrdersBps) && Number.isInteger(rates?.ownOrdersBps) ? rates : null;

// Politica pe canal (rates.byChannel): codurile, colecțiile și linkurile se folosesc în marketplace, deci
// procentul lor este cel MARKETPLACE (artfestOrdersBps); ownOrdersBps înseamnă acolo domeniul propriu.
const marketplaceBps = (rates) => (rates.byChannel ? rates.artfestOrdersBps : rates.ownOrdersBps);

/** „5%” sau, fără plan încărcat, „cel pentru comenzi proprii al planului tău”. */
export function ownOrdersRate(rates) {
  return valid(rates) ? formatBpsPercent(marketplaceBps(rates)) : "cel pentru comenzi proprii al planului tău";
}

/** Avantajul codului pe toate produsele proprii. */
export function ownCodeAdvantage(rates) {
  if (!valid(rates)) return "Pentru aceste vânzări plătești comisionul pentru comenzi proprii al planului tău.";
  // politica de comision unică: același procent pentru orice comandă, codul nu schimbă comisionul
  if (rates.byChannel) {
    return (
      `Pentru comenzile plasate în Artfest Marketplace comisionul este ${formatBpsPercent(rates.artfestOrdersBps)}, ` +
      "indiferent de unde vine clientul: codul nu schimbă comisionul. Reducerea oferită prin cod este suportată din marja magazinului."
    );
  }
  if (rates.flat) {
    return (
      `Comisionul Artfest este ${formatBpsPercent(rates.ownOrdersBps)} din vânzări pentru toate comenzile tale, ` +
      "indiferent de unde vine clientul: codul nu schimbă comisionul. Reducerea oferită prin cod este suportată din marja magazinului."
    );
  }

  const { artfestOrdersBps, ownOrdersBps } = rates;
  const own = formatBpsPercent(ownOrdersBps);
  const gain = artfestOrdersBps - ownOrdersBps;
  if (gain <= 0) return `Comisionul Artfest pentru aceste vânzări este ${own}.`;

  const points = formatBpsPercent(gain).replace("%", "");
  return (
    `Artfest îți reduce comisionul de la ${formatBpsPercent(artfestOrdersBps)} la ${own} pentru aceste vânzări: ` +
    `ai un avantaj de ${points} puncte procentuale, pe care îl poți transforma în reducere pentru clienți sau ` +
    `îl poți păstra în marja ta. Peste ${points}%, diferența e suportată din marja magazinului.`
  );
}
