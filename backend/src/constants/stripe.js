export const STRIPE_CURRENCY = "ron";

export const STRIPE_WEBHOOK_EVENTS = [
  "checkout.session.completed",
  // achizițiile de credite AI (plăți asincrone și abandonate)
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "checkout.session.expired",
  "payment_intent.succeeded",
  "charge.refunded",
  "account.updated",
  // pentru abonamente:
  "invoice.paid",
  "invoice.payment_failed",
  "customer.subscription.updated",
];
