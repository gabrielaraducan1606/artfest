// Cont șters: abonamentul plătit se oprește în Stripe. O eroare Stripe nu blochează ștergerea;
// jobul de abonamente (runSubscriptionMaintenance) reia oprirea pentru conturile șterse.
export async function stopSubscriptionsOfDeletedVendor(vendorId) {
  try {
    const { endAllVendorSubscriptions } = await import("../payments/stripe.subscriptions.js");
    await endAllVendorSubscriptions({ vendorId });
  } catch (error) {
    console.error("[account deletion] abonamentul nu a putut fi oprit în Stripe", { vendorId, message: error?.message });
  }
}
