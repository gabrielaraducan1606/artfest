// backend/scripts/checkOrderStripeState.mjs
//
// Verificare READ-ONLY în Stripe a unei comenzi plătite cu cardul: plată, rambursări, transferuri.
// Nu citește .env, nu se conectează la baza de date și nu scrie nimic nicăieri.
//
// Acceptă DOAR o cheie restricționată (rk_...), pe care o creezi în Stripe Dashboard cu drept de
// citire (Read) pe: Charges and Refunds, PaymentIntents, Transfers. Cheia se cere ascuns, la rulare.
//
//   node scripts/checkOrderStripeState.mjs --order=<orderId> --payment-intent=<pi_...> [--ledger-transfers=tr_1,tr_2]

import readline from "node:readline";
import Stripe from "stripe";
import { loadOrderStripeState, platformRefundBlockers } from "../src/services/orderStripeState.js";

const option = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=").slice(1).join("=") || "";
const orderId = option("order");
const paymentIntentId = option("payment-intent");

if (!orderId || !paymentIntentId.startsWith("pi_")) {
  console.error("Utilizare: node scripts/checkOrderStripeState.mjs --order=<orderId> --payment-intent=<pi_...>");
  process.exit(2);
}

async function askHidden(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  process.stdout.write(question);
  rl._writeToOutput = () => {};
  const answer = await new Promise((resolve) => rl.question("", resolve));
  rl.close();
  process.stdout.write("\n");
  return answer.trim();
}

const key = process.env.STRIPE_CHECK_KEY || (await askHidden("Cheia Stripe restricționată, doar citire (rk_...): "));
if (!/^rk_(live|test)_/.test(key)) {
  console.error("Refuzat: e nevoie de o cheie restricționată (rk_...), nu de cheia secretă.");
  process.exit(2);
}

const money = (cents, currency) => `${(cents / 100).toFixed(2)} ${currency.toUpperCase()}`;

try {
  const state = await loadOrderStripeState({
    stripe: new Stripe(key, { apiVersion: "2024-06-20" }),
    orderId,
    paymentIntentId,
    knownTransferIds: option("ledger-transfers").split(",").filter(Boolean),
  });
  const m = (cents) => money(cents, state.currency);

  console.log(`Mediu:                 ${state.livemode ? "PRODUCȚIE" : "TEST"}`);
  console.log(`Charge:                ${state.chargeId}`);
  console.log(`Achitat de client:     ${m(state.paidCents)}`);
  console.log(`Rambursat / în curs:   ${m(state.refundedCents.succeeded)} / ${m(state.refundedCents.pending)}`);
  console.log(`Rămas de rambursat:    ${m(state.remainingCents)}`);
  console.log(`Contestată (dispute):  ${state.disputed ? "DA" : "nu"}`);
  console.log(`Transferuri:           ${state.transfers.state}${state.transfers.reason ? ` (${state.transfers.reason})` : ""}`);
  for (const t of state.transfers.transfers) {
    console.log(`  ${t.id} -> ${t.destination}: ${m(t.amountCents)}, reversat ${m(t.reversedCents)} [${t.matchedBy.join(", ")}]`);
  }
  for (const issue of state.transfers.issues) console.log(`  ! ${issue.code} ${issue.transferId || ""} ${issue.destination || ""}`);

  const blockers = platformRefundBlockers(state);
  console.log(
    blockers.length
      ? `\nNU RAMBURSA încă. Motive: ${blockers.join(", ")}`
      : `\nOK: niciun transfer și nicio rambursare. Rambursarea integrală (${m(state.remainingCents)}) ar pleca din soldul Artfest.`
  );
  process.exitCode = blockers.length ? 1 : 0;
} catch (error) {
  console.error(`Verificarea NU s-a încheiat (${error?.code || error?.type || error?.message}). Nu rambursa pe baza ei.`);
  process.exitCode = 3;
}
