// src/lib/stripe.js
import Stripe from "stripe";
import { assertTestSafeStripeKey } from "../testing/testIsolation.js";

// doar în procesele de test (node --test): o cheie Stripe LIVE e refuzată
assertTestSafeStripeKey(process.env.STRIPE_SECRET_KEY);

if (!process.env.STRIPE_SECRET_KEY) {
  console.warn("⚠️ STRIPE_SECRET_KEY missing");
}

export const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, {
  apiVersion: process.env.STRIPE_API_VERSION || "2024-06-20",
});
