// backend/src/config/financialRules.js
//
// Două reguli financiare noi, fiecare cu propriul comutator, OPRITE implicit (aprobat 2026-12-21, varianta B).
// Cât timp sunt oprite, calculul este identic cu cel din producție de dinainte:
//
//  - ARTFEST_DISCOUNT_FULL_COVERAGE_ENABLED=true
//      Comenzile NOI își fixează în snapshot regula "full": Artfest suportă integral reducerea finanțată de el,
//      chiar peste comision (comisionul poate deveni negativ = suma datorată vânzătorului). Oprit: regula
//      "capped" (reducerea Artfest se scade doar din comision, fără valori negative), ca până acum.
//      Comenzile deja plasate își păstrează regula din snapshot; nimic istoric nu se recalculează.
//
//  - COMMISSION_CREDIT_CARRY_ENABLED=true
//      Lunile încheiate pe minus (credit din retururi) se scad din prima factură de comision următoare.
//      Oprit: fiecare factură conține doar luna ei, ca până acum. Facturile emise nu se modifică niciodată.

const isOn = (value) => String(value ?? "").trim().toLowerCase() === "true";

export const discountFullCoverageEnabled = (env = process.env) => isOn(env.ARTFEST_DISCOUNT_FULL_COVERAGE_ENABLED);
export const commissionCreditCarryEnabled = (env = process.env) => isOn(env.COMMISSION_CREDIT_CARRY_ENABLED);

/** Regula fixată pe o comandă nouă la plasare. */
export const platformDiscountRuleForNewOrders = (env = process.env) => (discountFullCoverageEnabled(env) ? "full" : "capped");
