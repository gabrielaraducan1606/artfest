// src/features/storefront/checkoutLogic.js
//
// Logica (fără React) a checkout-ului de pe domeniul propriu. Serverul rămâne sursa de adevăr pentru prețuri,
// stoc, transport și total; aici doar: formularul, cererea trimisă, cheia de idempotență (dublu-clic /
// retrimitere = aceeași comandă), tokenul de acces la confirmare și nota „fotografii față de bucăți”.

import { classifyQuantityLocally, photosLabel, productsLabel } from "../../pages/Vendor/Produse/hooks/customizationQuantity.js";
import { linesForServer } from "./storefrontCart.js";
import { paymentDeadlineText } from "../../lib/cardPaymentExpired.js";

export const EMPTY_CHECKOUT_FORM = Object.freeze({
  customerType: "PF",
  firstName: "",
  lastName: "",
  email: "",
  phone: "",
  county: "",
  city: "",
  street: "",
  postalCode: "",
  notes: "",
  companyName: "",
  companyCui: "",
  companyRegCom: "",
  companyCounty: "",
  companyCity: "",
  companyStreet: "",
  companyPostalCode: "",
});

/** Nota din coșul marketplace: mai multe fotografii decât bucăți (fără să schimbăm cantitatea). */
export function photoQuantityNote(serverLine, qty) {
  const photos = Number(serverLine?.photoCount || 0);
  if (!(photos > 1) || photos <= Number(qty || 1)) return null;
  if (classifyQuantityLocally({ title: serverLine?.product?.title }) === "single_product") return null;
  return `Ai încărcat ${photosLabel(photos)} pentru ${productsLabel(Number(qty || 1))}. Verifică dacă ai nevoie de mai multe bucăți.`;
}

export function addressFromForm(form) {
  return {
    firstName: form.firstName,
    lastName: form.lastName,
    email: form.email,
    phone: form.phone,
    county: form.county,
    city: form.city,
    street: form.street,
    postalCode: form.postalCode,
    notes: form.notes,
  };
}

export function billingFromForm(form) {
  return form.customerType === "PJ"
    ? {
        companyName: form.companyName,
        companyCui: form.companyCui,
        companyRegCom: form.companyRegCom,
        county: form.companyCounty,
        city: form.companyCity,
        street: form.companyStreet,
        postalCode: form.companyPostalCode,
      }
    : null;
}

/** Câmpurile obligatorii lipsă (doar ajutor; validarea completă e pe server, aceeași ca în marketplace). */
export function missingFields(form) {
  const required = [
    ["firstName", "Prenume"],
    ["lastName", "Nume"],
    ["email", "Email"],
    ["phone", "Telefon"],
    ["county", "Județ"],
    ["city", "Localitate"],
    ["street", "Adresă"],
  ];
  if (form.customerType === "PJ") {
    required.push(["companyName", "Denumirea firmei"], ["companyCui", "CUI"], ["companyCounty", "Județul sediului"], ["companyCity", "Localitatea sediului"], ["companyStreet", "Adresa sediului"]);
  }
  return required.filter(([key]) => !String(form[key] || "").trim()).map(([key, label]) => ({ key, label }));
}

export function placeOrderBody({ form, lines, selection, paymentMethod, acceptedDocuments, expectedTotalCents, idempotencyKey }) {
  return {
    lines: linesForServer(lines),
    customerType: form.customerType === "PJ" ? "PJ" : "PF",
    address: addressFromForm(form),
    billingAddress: billingFromForm(form),
    notes: form.notes,
    selection,
    paymentMethod,
    acceptedDocuments,
    expectedTotalCents,
    idempotencyKey,
  };
}

function randomKey(cryptoImpl = globalThis.crypto) {
  const bytes = new Uint8Array(24);
  if (cryptoImpl?.getRandomValues) cryptoImpl.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Cheia de idempotență a încercării de plasare: aceeași cât timp coșul e același (dublu-clic, reîncercare după
 * o eroare de rețea => serverul întoarce aceeași comandă), nouă când coșul se schimbă.
 */
export function checkoutKeyFor(scope, signature, storage, cryptoImpl) {
  const storageKey = `artfest:storefront-checkout-key:${scope}`;
  try {
    const saved = JSON.parse(storage?.getItem(storageKey) || "null");
    if (saved && saved.signature === signature && typeof saved.key === "string") return saved.key;
  } catch {
    /* cheie nouă */
  }
  const key = randomKey(cryptoImpl);
  try {
    storage?.setItem(storageKey, JSON.stringify({ signature, key }));
  } catch {
    /* fără stocare: cheia rămâne valabilă doar în pagina curentă */
  }
  return key;
}

export function clearCheckoutKey(scope, storage) {
  try {
    storage?.removeItem(`artfest:storefront-checkout-key:${scope}`);
  } catch {
    /* nimic */
  }
}

/** Tokenul de acces vine în fragmentul URL (#t=...), nu ajunge în loguri; se mută în sessionStorage. */
export function readOrderToken(orderId, hash, storage) {
  const storageKey = `artfest:storefront-order:${orderId}`;
  const match = /(?:^#|&)t=([a-f0-9]{64})(?:&|$)/.exec(String(hash || ""));
  if (match) {
    try {
      storage?.setItem(storageKey, match[1]);
    } catch {
      /* nimic */
    }
    return { token: match[1], fromHash: true };
  }
  try {
    const saved = storage?.getItem(storageKey);
    return { token: saved && /^[a-f0-9]{64}$/.test(saved) ? saved : null, fromHash: false };
  } catch {
    return { token: null, fromHash: false };
  }
}

/** Tokenul comenzii, salvat înainte de plecarea spre Stripe (revenirea îl găsește și dacă fragmentul se pierde). */
export function saveOrderToken(orderId, token, storage) {
  try {
    storage?.setItem(`artfest:storefront-order:${orderId}`, token);
  } catch {
    /* nimic */
  }
}

/** Parametrul pus de server în adresa de întoarcere din Stripe (?plata=confirmare | anulata). */
export function paymentReturnParam(search) {
  const value = new URLSearchParams(String(search || "")).get("plata");
  return value === "confirmare" || value === "anulata" ? value : null;
}

/**
 * Mesajul despre plată pe pagina comenzii. Starea vine DOAR de la server (paidAt scris de webhook-ul Stripe):
 * revenirea din Stripe cu „confirmare” înseamnă doar „verificăm”, niciodată „plătit”.
 * @returns {{ title, message, tone, showPay, poll }}
 */
export function orderPaymentNotice(payment, returnParam, { waitedOut = false } = {}) {
  const state = payment?.state;
  if (!payment || state === "cod") return { title: null, message: null, tone: null, showPay: false, poll: false };
  if (state === "paid") {
    return { title: "Mulțumim! Plata a fost confirmată.", message: "Comanda a fost înregistrată și plătită cu cardul.", tone: "ok", showPay: false, poll: false };
  }
  if (state === "cancelled" || state === "refunded_or_cancelled") {
    return { title: "Comanda a fost anulată.", message: state === "refunded_or_cancelled" ? "Dacă plata a fost încasată, vei primi informații despre rambursare." : null, tone: "muted", showPay: false, poll: false };
  }
  // awaiting
  if (returnParam === "confirmare" && !waitedOut) {
    return { title: "Confirmăm plata…", message: "Așteptăm confirmarea plății de la procesatorul de plăți. Pagina se actualizează singură.", tone: "info", showPay: false, poll: true };
  }
  return {
    title: "Comanda așteaptă plata.",
    message:
      returnParam === "anulata"
        ? "Plata nu a fost finalizată. Nu s-a încasat nimic. Poți încerca din nou."
        : returnParam === "confirmare"
          ? "Nu am primit încă confirmarea plății. Dacă suma a fost retrasă, confirmarea apare în câteva minute; altfel poți încerca din nou."
          : "Plata cu cardul nu a fost încă finalizată.",
    deadline: paymentDeadlineText(payment.payUntil),
    tone: "warn",
    showPay: payment.canPay === true,
    poll: false,
  };
}
