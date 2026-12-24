// backend/src/services/ai/aiCreditWalletRules.js
//
// Regulile PURE ale portofelului de credite AI (decizii 2026-12-10, docs/credite-ai-analiza.md §14-§15).
// Fără bază de date: aiCreditWallet.js le aplică în tranzacții, sub blocarea rândului portofelului.
//
// Prioritatea este experiența furnizorului:
//  - o operațiune ÎNCEPUTĂ cu credite disponibile se finalizează integral, chiar dacă soldul nu acoperă
//    tot costul; diferența devine DEFICIT INTERN (în credite, nu datorie financiară, fără plată automată);
//  - o operațiune EȘUATĂ nu se debitează;
//  - soldul afișat furnizorului nu e niciodată negativ (minimum 0);
//  - deficitul se compensează DOAR dintr-un pachet cumpărat voluntar; alocarea lunară și bonusurile NU îl compensează
//    și nu sunt diminuate de el;
//  - protecție împotriva deficitului necontrolat: o singură operațiune „neacoperită integral” odată, un număr maxim
//    de operațiuni simultane și un plafon de deficit care nu se depășește niciodată (nici la finalizări întârziate).
//
// Găleți: monthly (alocarea lunară, expiră la următoarea alocare), bonus (din Admin, nu expiră),
// purchased (cumpărate, nu expiră), deficit (intern). Consumul: întâi lunare, apoi bonus, apoi cumpărate.

/*
 * Toleranța de deficit (decizia 2026-12-22): ELIMINATĂ pentru operațiunile NOI - o operațiune începe doar dacă
 * soldul liber acoperă integral costul. allowOverdraft NU se poate seta din Admin (sanitizeAiSettingsPatch
 * respinge cheia); rămâne doar în cod pentru comportamentul istoric. Deficitele deja înregistrate și
 * rezervările pornite înainte (overdraft = true) se finalizează exact ca până acum (applyCharge, maxDeficitCredits).
 */
export const DEFAULT_WALLET_LIMITS = Object.freeze({
  allowOverdraft: false,
  maxDeficitCredits: 10,
  maxConcurrentOperations: 3,
  reservationMinutes: 15,
});

export const WALLET_TIME_ZONE = "Europe/Bucharest";

const int = (v) => Math.max(0, Math.trunc(Number(v) || 0));

export function normalizeWallet(w = {}) {
  return {
    monthly: int(w.monthly),
    bonus: int(w.bonus),
    purchased: int(w.purchased),
    deficit: int(w.deficit),
    monthlyAllowance: int(w.monthlyAllowance),
    monthlyPeriod: w.monthlyPeriod || null,
  };
}

/** Creditele afișate furnizorului: niciodată negative. */
export function displayAvailable(wallet) {
  const w = normalizeWallet(wallet);
  return Math.max(0, w.monthly + w.bonus + w.purchased);
}

/**
 * Se poate ÎNCEPE o operațiune taxabilă?
 * @param {{ wallet, active: Array<{credits, overdraft}>, cost, limits }} input
 *   active = rezervările încă în desfășurare ale furnizorului (neexpirate).
 * @returns {{ ok: true, overdraft, covered, expectedDeficit } | { ok: false, reason, free? }}
 */
export function decideReservation({ wallet, active = [], cost, limits = DEFAULT_WALLET_LIMITS }) {
  const w = normalizeWallet(wallet);
  const credits = int(cost);
  const lim = { ...DEFAULT_WALLET_LIMITS, ...(limits || {}) };
  if (credits <= 0) return { ok: true, overdraft: false, covered: 0, expectedDeficit: 0 };
  if (active.length >= lim.maxConcurrentOperations) return { ok: false, reason: "too_many_operations" };

  const held = active.reduce((n, r) => n + int(r.credits), 0);
  const free = w.monthly + w.bonus + w.purchased - held;
  if (free >= credits) return { ok: true, overdraft: false, covered: credits, expectedDeficit: 0 };

  // nu sunt credite libere: dacă alte operațiuni le țin ocupate, furnizorul așteaptă finalizarea lor
  if (free <= 0) return { ok: false, reason: active.length ? "operation_in_progress" : "no_credits" };
  // fără toleranță: soldul liber nu acoperă tot costul -> refuzată ÎNAINTE să înceapă (nimic pierdut, nimic debitat)
  if (lim.allowOverdraft !== true) return { ok: false, reason: "operation_too_large", free };
  // o singură operațiune „neacoperită integral” odată (altfel deficitul s-ar putea multiplica)
  if (active.some((r) => r.overdraft)) return { ok: false, reason: "operation_in_progress" };

  const expectedDeficit = credits - free;
  // are credite, dar operațiunea depășește prea mult soldul: refuzată ÎNAINTE să înceapă (nimic pierdut)
  if (w.deficit + expectedDeficit > lim.maxDeficitCredits) return { ok: false, reason: "operation_too_large", free };
  return { ok: true, overdraft: true, covered: free, expectedDeficit };
}

/**
 * Debitarea la FINALIZAREA operațiunii: lunare, bonus, cumpărate; restul devine deficit.
 * Nu refuză niciodată (operațiunea a fost deja permisă la început). Deficitul nu depășește niciodată
 * maxDeficit: ce ar trece peste (ex. finalizare întârziată, după expirarea rezervării) e iertat (waived).
 */
export function applyCharge(wallet, credits, { maxDeficit = Infinity } = {}) {
  const w = normalizeWallet(wallet);
  const total = int(credits);
  const fromMonthly = Math.min(w.monthly, total);
  const fromBonus = Math.min(w.bonus, total - fromMonthly);
  const fromPurchased = Math.min(w.purchased, total - fromMonthly - fromBonus);
  const rest = total - fromMonthly - fromBonus - fromPurchased;
  const room = Math.max(0, (Number.isFinite(maxDeficit) ? int(maxDeficit) : Infinity) - w.deficit);
  const deficitAdded = Math.min(rest, room);
  const waived = rest - deficitAdded;
  const next = {
    ...w,
    monthly: w.monthly - fromMonthly,
    bonus: w.bonus - fromBonus,
    purchased: w.purchased - fromPurchased,
    deficit: w.deficit + deficitAdded,
  };
  return { wallet: next, charged: total, fromMonthly, fromBonus, fromPurchased, deficitAdded, waived, availableAfter: displayAvailable(next) };
}

/** Ce primește furnizorul dintr-un pachet (afișat ÎNAINTE de confirmarea achiziției). */
export function quotePurchase(wallet, packCredits) {
  const w = normalizeWallet(wallet);
  const credits = int(packCredits);
  const compensated = Math.min(w.deficit, credits);
  const willBecomeAvailable = credits - compensated;
  return {
    packCredits: credits,
    deficit: w.deficit,
    compensated,
    willBecomeAvailable,
    remainingDeficit: w.deficit - compensated,
    availableNow: displayAvailable(w),
    availableAfter: displayAvailable(w) + willBecomeAvailable,
  };
}

/** Cumpărarea voluntară a unui pachet: întâi se compensează deficitul, restul devine disponibil. */
export function applyPurchase(wallet, packCredits) {
  const w = normalizeWallet(wallet);
  const q = quotePurchase(w, packCredits);
  const next = { ...w, purchased: w.purchased + q.willBecomeAvailable, deficit: q.remainingDeficit };
  return { wallet: next, ...q };
}

/** Credite bonus din Admin: găleată separată; nu compensează deficitul și nu expiră lunar. */
export function applyBonus(wallet, credits) {
  const w = normalizeWallet(wallet);
  const granted = int(credits);
  return { wallet: { ...w, bonus: w.bonus + granted }, granted };
}

/**
 * Alocarea lunară, idempotentă pe perioadă (YYYY-MM, Europe/Bucharest):
 *  - perioadă nouă: creditele lunare rămase expiră, se acordă alocarea întreagă a planului efectiv;
 *    deficitul NU o diminuează. Creditele lunare ținute de operațiuni încă în desfășurare (`held`) se
 *    reportează, ca o operațiune pornită la final de lună să nu consume din alocarea lunii noi;
 *  - aceeași perioadă, alocare mai mare (upgrade, reactivare, mărire din Admin): se acordă DOAR diferența
 *    față de cea mai mare alocare deja acordată în perioadă (deci fără dublări la anulare + reactivare);
 *  - aceeași perioadă, alocare mai mică (downgrade, anulare, micșorare din Admin): nimic retras; noua valoare
 *    se aplică de la perioada următoare.
 * @returns {{ wallet, changed, entries: Array<{kind, credits, reference}> }}
 */
export function applyMonthlyUpdate(wallet, { period, allowance, held = 0 }) {
  const w = normalizeWallet(wallet);
  const target = int(allowance);
  if (w.monthlyPeriod !== period) {
    const carry = Math.min(w.monthly, int(held));
    const expired = w.monthly - carry;
    const entries = [];
    if (expired > 0) entries.push({ kind: "monthly_expired", credits: expired, reference: period });
    if (carry > 0) entries.push({ kind: "monthly_carry", credits: carry, reference: period });
    entries.push({ kind: "monthly_grant", credits: target, reference: period });
    return { wallet: { ...w, monthly: target + carry, monthlyAllowance: target, monthlyPeriod: period }, changed: true, entries };
  }
  if (target > w.monthlyAllowance) {
    const topup = target - w.monthlyAllowance;
    return {
      wallet: { ...w, monthly: w.monthly + topup, monthlyAllowance: target },
      changed: true,
      entries: [{ kind: "monthly_topup", credits: topup, reference: `${period}:${target}` }],
    };
  }
  return { wallet: w, changed: false, entries: [] };
}

/* ---------------- perioada (Europe/Bucharest) ---------------- */

function zoned(date, timeZone = WALLET_TIME_ZONE) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(date)
      .filter((p) => p.type !== "literal")
      .map((p) => [p.type, Number(p.value)])
  );
  return parts;
}

/** Perioada alocării lunare: „YYYY-MM” în Europe/Bucharest. */
export function walletPeriod(date = new Date()) {
  const p = zoned(date);
  return `${p.year}-${String(p.month).padStart(2, "0")}`;
}

function offsetMs(date) {
  const p = zoned(date);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(date.getTime() / 1000) * 1000;
}

/** Momentul următoarei alocări: 1 ale lunii următoare, 00:00 ora României. */
export function nextGrantAt(date = new Date()) {
  const p = zoned(date);
  const guess = Date.UTC(p.month === 12 ? p.year + 1 : p.year, p.month === 12 ? 0 : p.month, 1, 0, 0, 0);
  let at = guess - offsetMs(new Date(guess));
  at = guess - offsetMs(new Date(at));
  return new Date(at);
}

/* ---------------- mesaje pentru furnizor ---------------- */

export const creditsText = (n) => (n === 1 ? "1 credit AI" : `${n} credite AI`);

/** Informarea de după operațiune (doar când creditele s-au epuizat). Fără sume negative, fără „datorie”. */
export function noticeAfterCharge(charge) {
  if (!charge || charge.availableAfter > 0) return null;
  return {
    type: "credits_exhausted",
    message:
      "Operațiunea s-a finalizat. Ai folosit toate creditele AI disponibile. Poți cumpăra credite suplimentare oricând; " +
      "întrebările către asistent și funcțiile manuale rămân disponibile.",
  };
}

/** Mesajul când o operațiune NOUĂ nu poate începe. Nimic din ce e deja salvat nu se pierde. */
export function reservationDeniedMessage(reason, { free = 0, cost = 0 } = {}) {
  switch (reason) {
    case "operation_in_progress":
      return "Așteaptă finalizarea operațiunii AI în curs, apoi încearcă din nou. Fotografiile și informațiile introduse rămân salvate.";
    case "too_many_operations":
      return "Ai deja mai multe operațiuni AI în desfășurare. Încearcă din nou după finalizarea lor.";
    case "operation_too_large":
      return (
        `Operațiunea necesită ${creditsText(int(cost))}, iar soldul tău acoperă ${creditsText(int(free))}. ` +
        "Poți alege mai puține fotografii, poți continua manual sau poți cumpăra credite suplimentare. Informațiile introduse rămân salvate."
      );
    case "no_credits":
    default:
      return "Nu mai ai credite AI disponibile. Poți continua manual sau poți cumpăra credite suplimentare; întrebările către asistent rămân gratuite.";
  }
}

/** Textul transparent din confirmarea achiziției. */
export function purchaseQuoteText(q) {
  if (!q) return "";
  if (!q.compensated) return `Vei primi ${creditsText(q.willBecomeAvailable)} disponibile imediat.`;
  return (
    `Pachetul are ${creditsText(q.packCredits)}. ${creditsText(q.compensated)} acoperă creditele folosite peste sold ` +
    `la ultima operațiune, deci vor deveni disponibile ${creditsText(q.willBecomeAvailable)}.`
  );
}
