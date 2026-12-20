// Starea rambursării plății cu cardul, pentru client. `refundStatus` vine din backend (customerRefundStatus).
const INFO = {
  SUCCEEDED: {
    label: "Rambursată",
    text: "Plata a fost rambursată integral. Banii ajung pe card în funcție de banca emitentă, de obicei în 5–10 zile lucrătoare.",
    done: true,
  },
  PENDING: { label: "Rambursare în curs", text: "Rambursarea a fost inițiată, dar nu este încă finalizată. Te anunțăm când este confirmată." },
  REVIEW: { label: "Rambursare în verificare", text: "Rambursarea nu este finalizată. Echipa Artfest o verifică și te contactează." },
};

export const cardRefundInfo = (refundStatus) => INFO[refundStatus] || null;
