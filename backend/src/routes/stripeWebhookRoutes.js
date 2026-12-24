// src/routes/stripeWebhookRoutes.js
import { createAiCreditPurchases } from "../services/ai/aiCreditPurchases.js";
import { createAiCreditWallet } from "../services/ai/aiCreditWallet.js";
import { createAiCreditPacks } from "../services/ai/aiCreditPacks.js";
import { webhookSecrets } from "../config/localStripeTest.js";
import { Router } from "express";
import { prisma } from "../db.js";
import { stripe } from "../lib/stripe.js";
import {
  computeOrderSplits,
  allocateStripeFee,
  computeVendorPayouts,
  summarizeArtfestShipping,
} from "../payments/marketplaceCalc.js";

import {
  createVendorNotification,
} from "../services/notifications.js";

import {
  getDepositBlockReason,
} from "../payments/depositGuards.js";

import {
  refundDepositForBlockedOrder,
} from "../services/depositInvalidation.js";

import {
  claimStripeEvent,
  markStripeEventCompleted,
  markStripeEventFailed,
} from "../services/stripeEventClaim.js";

import {
  getOrderPaymentBlockReason,
  refundBlockedOrderPayment,
} from "../services/orderPaymentGuards.js";

import {
  createOrderTransfer,
  findOrderRefund,
  OrderTransferBlockedError,
} from "../services/orderFinance.js";
import { notifyOwnStorePaymentConfirmed } from "../services/storefront/ownStoreOrderEmails.js";

import {
  alertAdmins,
  applyFullRefund,
} from "../services/orderRefundEffects.js";

import {
  chargeIdOfRefundEvent,
  REFUND_EVENTS,
  syncOrderRefunds,
} from "../services/orderRefundSync.js";

import {
  sendVendorDepositPaidEmail,
} from "../lib/mailer.js";

import {
  planCardSaleEntries,
  upsertCardSaleEntries,
  buildCardSaleEntryMeta,
} from "../services/cardSaleLedger.js";

import {
  computeVendorEarningForShipment,
} from "./vendorOrdersRoutes.js";

import {
  subscriptionIdOfInvoice,
  syncCheckoutSession,
  syncStripeSubscription,
} from "../payments/stripeSubscriptionSync.js";

let aiCreditPurchasesInstance = null;
const aiCreditPurchaseService = () =>
  (aiCreditPurchasesInstance ||= createAiCreditPurchases({ db: prisma, stripe, wallet: createAiCreditWallet({ db: prisma }), packs: createAiCreditPacks({ db: prisma }) }));

const router = Router();

const SUBSCRIPTION_INVOICE_EVENTS = new Set([
  "invoice.paid",
  "invoice.payment_succeeded",
  "invoice.payment_failed",
  "invoice.payment_action_required",
  "invoice.voided",
]);

const SUBSCRIPTION_EVENTS = new Set([
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.subscription.pending_update_applied",
  "customer.subscription.pending_update_expired",
]);

function mergeMeta(oldMeta, nextMeta) {
  return {
    ...(oldMeta && typeof oldMeta === "object" ? oldMeta : {}),
    ...nextMeta,
  };
}

function isVendorCommissionInvoicePayment(obj) {
  return (
    obj?.metadata?.purpose === "vendor_commission_invoice" ||
    obj?.metadata?.type === "VENDOR_COMMISSION_INVOICE"
  );
}

function computeConnectStatus(acct) {
  if (acct.payouts_enabled) return "enabled";
  if (acct.requirements?.disabled_reason) return "restricted";
  if (acct.details_submitted || acct.id) return "pending";
  return "not_started";
}

function getRequirementsDue(acct) {
  return [
    ...(acct.requirements?.currently_due || []),
    ...(acct.requirements?.past_due || []),
  ];
}

async function persistConnectAccountStatus(acct) {
  if (!acct?.id) return;

  const vendors = await prisma.vendor.findMany({
    where: { stripeAccountId: acct.id },
    select: { id: true, stripeOnboardedAt: true },
  });

  for (const vendor of vendors) {
    await prisma.vendor.update({
      where: { id: vendor.id },
      data: {
        stripeChargesEnabled: !!acct.charges_enabled,
        stripePayoutsEnabled: !!acct.payouts_enabled,
        stripeDetailsSubmitted: !!acct.details_submitted,
        stripeConnectStatus: computeConnectStatus(acct),
        stripeRequirementsDue: getRequirementsDue(acct),
        stripeDisabledReason: acct.requirements?.disabled_reason || null,
        stripeOnboardedAt: acct.details_submitted
          ? vendor.stripeOnboardedAt || new Date()
          : vendor.stripeOnboardedAt,
      },
    });
  }
}

async function handleConnectAccountDeauthorized(acct) {
  if (!acct?.id) return;

  await prisma.vendor.updateMany({
    where: { stripeAccountId: acct.id },
    data: {
      stripeChargesEnabled: false,
      stripePayoutsEnabled: false,
      stripeDetailsSubmitted: false,
      stripeConnectStatus: "restricted",
      stripeDisabledReason: "account.application.deauthorized",
    },
  });
}

async function getPaymentIntentChargeAndFee(pi) {
  let paymentIntent = pi;

  if (!paymentIntent?.charges?.data && pi?.id) {
    paymentIntent = await stripe.paymentIntents.retrieve(pi.id, {
      expand: ["latest_charge.balance_transaction", "charges.data.balance_transaction"],
    });
  }

  const charge =
    paymentIntent?.charges?.data?.[0] ||
    (typeof paymentIntent?.latest_charge === "object"
      ? paymentIntent.latest_charge
      : null);

  const chargeId = charge?.id || null;
  // null = Stripe încă nu a calculat taxa (vezi requireStripeFee), NU zero
  let feeNet = null;

  const balanceTransaction =
    typeof charge?.balance_transaction === "object"
      ? charge.balance_transaction
      : null;

  if (balanceTransaction?.fee != null) {
    feeNet = Math.abs(Number(balanceTransaction.fee || 0) / 100);
  } else if (charge?.balance_transaction) {
    const bt = await stripe.balanceTransactions.retrieve(String(charge.balance_transaction));
    feeNet = Math.abs(Number(bt.fee || 0) / 100);
  }

  return { paymentIntent, charge, chargeId, feeNet };
}

const FEE_RETRY_MS = [500, 1000, 1500, 2000];

/**
 * Taxa Stripe, obligatorie înainte de un transfer. Stripe o calculează după captură, deci poate lipsi când
 * ajunge evenimentul: tratată ca zero, vânzătorul ar primi și taxa, iar transferul poate fi refuzat (din plată
 * rămâne doar netul). Dacă tot lipsește, evenimentul eșuează și Stripe îl reia.
 */
async function requireStripeFee(chargeId, feeNet) {
  if (feeNet != null) return feeNet;
  for (const delay of FEE_RETRY_MS) {
    await new Promise((resolve) => setTimeout(resolve, delay));
    const charge = await stripe.charges.retrieve(String(chargeId), { expand: ["balance_transaction"] });
    if (charge.balance_transaction?.fee != null) return Math.abs(Number(charge.balance_transaction.fee)) / 100;
  }
  throw new Error("stripe_fee_not_available");
}

async function handleOrderCheckoutCompleted(session) {
  const orderId = session?.metadata?.orderId;
  if (!orderId) throw new Error("missing_orderId_metadata");

  if (session.payment_intent) {
    await prisma.order.update({
      where: { id: orderId },
      data: { stripePaymentIntentId: String(session.payment_intent) },
    });
  }
}
async function handleDepositCheckoutCompleted(
  session
) {
  const shipmentId =
    session?.metadata
      ?.shipmentId;

  if (!shipmentId) {
    throw new Error(
      "missing_shipmentId_metadata"
    );
  }

  const paymentIntentId =
    session.payment_intent
      ? String(
          session.payment_intent
        )
      : null;

  await prisma.shipment.updateMany({
    where: {
      id:
        shipmentId,

      depositStatus: {
        in: [
          "PENDING",
          "FAILED",
        ],
      },
    },

    data: {
      stripeDepositSessionId:
        String(
          session.id
        ),

      stripeDepositPaymentIntentId:
        paymentIntentId,

      depositPaymentError:
        null,
    },
  });
}

async function handleDepositPaymentIntentSucceeded(
  paymentIntent
) {
  const shipmentId =
    paymentIntent?.metadata?.shipmentId;

  const vendorId =
    paymentIntent?.metadata?.vendorId;

  const orderId =
    paymentIntent?.metadata?.orderId;

  if (!shipmentId) {
    throw new Error(
      "missing_shipmentId_metadata"
    );
  }

  if (!vendorId) {
    throw new Error(
      "missing_vendorId_metadata"
    );
  }

  if (!orderId) {
    throw new Error(
      "missing_orderId_metadata"
    );
  }

  /*
   * Încărcăm shipment-ul împreună
   * cu order-ul și contul Stripe
   * al vendorului.
   */
  const shipment =
    await prisma.shipment.findUnique({
      where: {
        id: shipmentId,
      },

      include: {
        order: true,

       vendor: {
  select: {
    id: true,

    displayName: true,
    email: true,
    userId: true,

    user: {
      select: {
        email: true,
      },
    },

    stripeAccountId: true,
    stripeChargesEnabled: true,
    stripePayoutsEnabled: true,
    stripeDetailsSubmitted: true,
    stripeConnectStatus: true,
  },
},
      },
    });

  if (!shipment) {
    throw new Error(
      "shipment_not_found"
    );
  }

  /*
   * Verificăm că metadata Stripe
   * corespunde shipment-ului real.
   */
  if (
    String(shipment.vendorId) !==
    String(vendorId)
  ) {
    throw new Error(
      "deposit_vendor_mismatch"
    );
  }

  if (
    String(shipment.orderId) !==
    String(orderId)
  ) {
    throw new Error(
      "deposit_order_mismatch"
    );
  }

  /*
   * Dacă avansul a fost deja procesat,
   * nu mai facem nimic.
   *
   * Protecție suplimentară pentru
   * webhook-uri duplicate.
   */
  if (
    shipment.depositStatus ===
    "PAID"
  ) {
    return;
  }

  /*
   * Avans plătit efectiv pe o comandă/livrare ANULATĂ (sesiune Stripe
   * deschisă înainte de anulare, cursă între plată și anulare): nu
   * transferăm banii vendorului și nu marcăm PAID - refundăm integral
   * PaymentIntent-ul (încă nu există transfer de reversat).
   */
  const depositBlockReason =
    getDepositBlockReason({
      order:
        shipment.order,
      shipment,
    });

  if (depositBlockReason) {
    await refundDepositForBlockedOrder({
      shipment,
      paymentIntent,
      reason:
        depositBlockReason,
      prisma,
      stripe,
    });

    console.warn(
      "[deposit] plată avans pe comandă anulată -> refund automat:",
      shipment.id,
      depositBlockReason
    );

    return;
  }

  /*
   * Vendorul trebuie să aibă
   * Stripe Connect complet activ.
   */
  const stripeReady =
    Boolean(
      shipment.vendor
        ?.stripeAccountId
    ) &&
    shipment.vendor
      ?.stripeChargesEnabled ===
      true &&
    shipment.vendor
      ?.stripePayoutsEnabled ===
      true &&
    shipment.vendor
      ?.stripeDetailsSubmitted ===
      true &&
    shipment.vendor
      ?.stripeConnectStatus ===
      "enabled";

  if (!stripeReady) {
    throw new Error(
      "vendor_stripe_not_active"
    );
  }

  /*
   * Obținem charge-ul și taxa Stripe
   * reală aferentă plății.
   */
  const {
    chargeId,
    feeNet,
  } =
    await getPaymentIntentChargeAndFee(
      paymentIntent
    );

  if (!chargeId) {
    throw new Error(
      "deposit_charge_not_found"
    );
  }

  /*
   * Suma efectiv încasată de Stripe.
   */
  const paidAmount =
    Number(
      paymentIntent.amount_received ||
        paymentIntent.amount ||
        0
    ) / 100;

  if (
    !Number.isFinite(
      paidAmount
    ) ||
    paidAmount <= 0
  ) {
    throw new Error(
      "invalid_deposit_paid_amount"
    );
  }

  const requestedAmount =
    Number(
      shipment.depositRequestedAmount ||
        0
    );

  /*
   * Suma plătită trebuie să fie
   * aceeași cu avansul solicitat.
   */
  if (
    !Number.isFinite(
      requestedAmount
    ) ||
    requestedAmount <= 0
  ) {
    throw new Error(
      "invalid_deposit_requested_amount"
    );
  }

  if (
    Math.abs(
      paidAmount -
        requestedAmount
    ) > 0.01
  ) {
    throw new Error(
      "deposit_amount_mismatch"
    );
  }

  /*
   * =====================================================
   * REGULA FINANCIARĂ PENTRU AVANS
   * =====================================================
   *
   * Avansul NU încasează acum
   * comisionul Artfest.
   *
   * Vendorul primește:
   *
   * avans plătit
   * -
   * taxa Stripe
   *
   * Comisionul Artfest rămâne pe
   * fluxul normal COD și se calculează
   * ulterior când comanda este
   * finalizată conform regulilor
   * marketplace-ului.
   */

  const stripeFeeNet =
    await requireStripeFee(
      chargeId,
      feeNet
    );

  const vendorTransferNet =
    Math.max(
      0,
      Number(
        (
          paidAmount -
          stripeFeeNet
        ).toFixed(2)
      )
    );

  if (
    vendorTransferNet <= 0
  ) {
    throw new Error(
      "deposit_not_enough_for_transfer"
    );
  }

  /*
   * Verificăm dacă transferul a fost
   * deja creat într-o procesare
   * anterioară.
   */
  const existingMeta =
    shipment.depositMeta &&
    typeof shipment.depositMeta ===
      "object"
      ? shipment.depositMeta
      : {};

  let transferId =
    existingMeta
      ?.stripeTransferId ||
    null;

  /*
   * Dacă nu există transfer,
   * îl trimitem către contul
   * Stripe Connect al vendorului.
   */
  if (!transferId) {
    const amountCents =
      Math.round(
        vendorTransferNet *
          100
      );

    const currency =
      String(
        shipment.order
          ?.currency ||
          "RON"
      ).toLowerCase();

    const transfer =
      await stripe.transfers.create(
        {
          amount:
            amountCents,

          currency,

          destination:
            shipment.vendor
              .stripeAccountId,

          /*
           * Transferul este legat
           * direct de charge-ul
           * acestei plăți.
           */
          source_transaction:
            chargeId,

          transfer_group:
            `deposit_${shipment.id}`,

          metadata: {
            kind:
              "deposit_vendor_transfer",

            orderId:
              String(orderId),

            shipmentId:
              String(
                shipmentId
              ),

            vendorId:
              String(
                vendorId
              ),

            commissionHandling:
              "COD_LEDGER",
          },
        },

        /*
         * Protecție Stripe împotriva
         * transferurilor duplicate.
         */
        {
          idempotencyKey:
            `deposit-transfer-${shipment.id}-${paymentIntent.id}`,
        }
      );

    transferId =
      transfer.id;
  }

  const paidAt =
    new Date();

  /*
   * Salvăm rezultatul plății.
   */
  await prisma.shipment.update({
    where: {
      id: shipment.id,
    },

    data: {
      depositStatus:
        "PAID",

      depositPaidAmount:
        paidAmount,

      depositPaidAt:
        paidAt,

      stripeDepositPaymentIntentId:
        String(
          paymentIntent.id
        ),

      stripeDepositChargeId:
        String(
          chargeId
        ),

      depositPaymentError:
        null,

      depositMeta:
        mergeMeta(
          existingMeta,
          {
            stripeTransferId:
              transferId,

            stripeFeeNet,

            vendorTransferNet,

            /*
             * Foarte important:
             * Artfest nu a încasat
             * comision din avans.
             */
            commissionCollected:
              0,

            commissionHandling:
              "COD_LEDGER",

            paidAmount,

            paymentIntentId:
              String(
                paymentIntent.id
              ),

            chargeId:
              String(
                chargeId
              ),

            paidAt:
              paidAt.toISOString(),
          }
        ),
    },
  });
/*
 * =====================================================
 * NOTIFICARE VENDOR — AVANS ACHITAT
 * =====================================================
 */

const currency =
  String(
    shipment.order?.currency ||
      "RON"
  ).toUpperCase();

const displayNo =
  shipment.order?.orderNumber ||
  shipment.order?.id ||
  orderId;

const remainingCodAmount =
  shipment.remainingCodAmount != null
    ? Number(
        shipment.remainingCodAmount
      )
    : null;

/*
 * Notificare în platformă.
 *
 * createVendorNotification este dedupe-safe,
 * deci nu vom crea notificări duplicate dacă
 * Stripe retrimite același webhook.
 */
try {
  await createVendorNotification(
    vendorId,
    {
      dedupeKey:
        `deposit_paid:${shipment.id}:${paymentIntent.id}`,

      type:
        "system",

      title:
        "Avans achitat ✓",

      body:
        `Clientul a achitat avansul de ${paidAmount.toFixed(
          2
        )} ${currency} pentru comanda #${displayNo}.` +
        (
          remainingCodAmount != null
            ? ` Rest de încasat la livrare: ${remainingCodAmount.toFixed(
                2
              )} ${currency}.`
            : ""
        ) +
        " Poți începe pregătirea comenzii.",

      link:
        `/vendor/orders?order=${encodeURIComponent(
          orderId
        )}`,

      meta: {
        kind:
          "deposit_paid",

        orderId:
          String(orderId),

        orderNumber:
          String(displayNo),

        shipmentId:
          String(shipmentId),

        vendorId:
          String(vendorId),

        depositPaidAmount:
          paidAmount,

        remainingCodAmount,

        stripeFeeNet,

        vendorTransferNet,

        stripeTransferId:
          transferId,

        stripePaymentIntentId:
          String(
            paymentIntent.id
          ),

        stripeChargeId:
          String(
            chargeId
          ),
      },
    }
  );
} catch (notificationError) {
  /*
   * Plata NU trebuie anulată dacă
   * notificarea nu poate fi creată.
   */
  console.error(
    "[deposit] vendor notification failed:",
    notificationError
  );
}

/*
 * Email către vendor.
 */
const vendorEmail =
  shipment.vendor?.email ||
  shipment.vendor?.user?.email ||
  null;

if (vendorEmail) {
  try {
    await sendVendorDepositPaidEmail({
      to:
        vendorEmail,

      userId:
        shipment.vendor?.userId ||
        null,

      vendorName:
        shipment.vendor?.displayName ||
        "Artizan",

      orderId:
        String(orderId),

      orderNumber:
        String(displayNo),

      depositAmount:
        paidAmount,

      remainingCodAmount,

      stripeFeeNet,

      transferredAmount:
        vendorTransferNet,

      currency,
    });
  } catch (mailError) {
    /*
     * La fel: emailul nu trebuie să
     * transforme plata reușită într-un
     * webhook eșuat.
     */
    console.error(
      "[deposit] vendor email failed:",
      mailError
    );
  }
}
  console.log(
    "[deposit] payment processed",
    {
      orderId,
      shipmentId,
      vendorId,

      paidAmount,

      stripeFeeNet,

      vendorTransferNet,

      transferId,
    }
  );
}

async function handleDepositCheckoutExpired(
  session
) {
  const shipmentId =
    session?.metadata
      ?.shipmentId;

  if (!shipmentId) {
    return;
  }

  await prisma.shipment.updateMany({
    where: {
      id:
        shipmentId,

      depositStatus:
        "PENDING",
    },

    data: {
      depositStatus:
        "EXPIRED",

      depositPaymentError:
        "checkout_session_expired",
    },
  });
}

async function handleCommissionInvoiceCheckoutCompleted(session) {
  const invoiceId = session?.metadata?.invoiceId;
  const vendorId = session?.metadata?.vendorId;
  const piId = session?.payment_intent ? String(session.payment_intent) : null;

  if (!invoiceId) throw new Error("missing_invoiceId_metadata");

  const existing = await prisma.invoice.findFirst({
    where: {
      id: invoiceId,
      ...(vendorId ? { vendorId } : {}),
      direction: "PLATFORM_TO_VENDOR",
    },
    select: { meta: true },
  });

  await prisma.invoice.updateMany({
    where: {
      id: invoiceId,
      ...(vendorId ? { vendorId } : {}),
      direction: "PLATFORM_TO_VENDOR",
      status: { not: "PAID" },
    },
    data: {
      externalId: piId,
      stripeCheckoutSessionId: String(session.id),
      stripePaymentIntentId: piId,
      stripePaymentStatus: session.payment_status || "checkout_completed",
      meta: mergeMeta(existing?.meta, {
        stripeCheckoutSessionId: String(session.id),
        stripePaymentIntentId: piId,
        stripeCustomerId: session.customer ? String(session.customer) : null,
        stripePaymentStatus: session.payment_status || null,
        stripeCheckoutStatus: session.status || null,
        purpose: "vendor_commission_invoice",
      }),
    },
  });
}

async function handleOrderPaymentIntentSucceeded(
  pi
) {
  const orderId =
    pi?.metadata?.orderId;

  if (!orderId) {
    throw new Error(
      "missing_orderId_metadata"
    );
  }

  /*
   * ==========================================
   * CHARGE + TAXA STRIPE
   * ==========================================
   */
  const {
    chargeId,
    feeNet: initialFeeNet,
  } =
    await getPaymentIntentChargeAndFee(
      pi
    );

  if (!chargeId) {
    throw new Error(
      "order_charge_not_found"
    );
  }

  const amountReceived =
    Number(
      pi?.amount_received ||
        pi?.amount ||
        0
    ) / 100;

  if (
    !Number.isFinite(
      amountReceived
    ) ||
    amountReceived <= 0
  ) {
    throw new Error(
      "invalid_order_paid_amount"
    );
  }

  /*
   * ==========================================
   * COMANDA
   * ==========================================
   */
  const order =
    await prisma.order.findUnique({
      where: {
        id:
          orderId,
      },

      include: {
        shipments: {
          select: {
            id: true,
            status: true,
            direction: true,
          },
        },
      },
    });

  if (!order) {
    throw new Error(
      "order_not_found"
    );
  }

  /*
   * PLATĂ PE COMANDĂ ANULATĂ (sesiune Stripe deschisă înainte de
   * anulare): o comandă CANCELLED sau cu o livrare REFUSED/RETURNED NU
   * devine PAID, NU transferă bani vendorilor, NU creează SALE/comision.
   * Plata încasată se rambursează integral Clientului; Order/Shipment
   * rămân în statusul anulat. Idempotent (starea charge-ului în Stripe +
   * cheie de idempotență) și reluabil (eșec -> eveniment FAILED).
   */
  const blockedAtRead =
    getOrderPaymentBlockReason({
      order,
    });

  /*
   * REVENIRE pe o plată deja marcată PAID: înainte de orice transfer, starea plății se recitește din
   * Stripe. Rambursată între timp (anulare, Dashboard) -> doar se sincronizează, vânzătorii nu primesc bani.
   */
  const resumedCharge =
    order.paidAt && order.stripeChargeId
      ? await stripe.charges.retrieve(String(chargeId))
      : null;

  if (Number(resumedCharge?.amount_refunded || 0) > 0) {
    await syncOrderRefunds({ prisma, stripe, chargeId: String(chargeId) });
    console.warn("[order payment] plată deja rambursată -> niciun transfer:", orderId);
    return;
  }

  // plată procesată deja, comandă anulată ulterior: rambursarea o decide anularea sau Admin, nu un
  // eveniment Stripe retrimis
  if (blockedAtRead && resumedCharge) {
    throw new Error(`paid_order_cancelled_not_refunded:${blockedAtRead}`);
  }

  if (blockedAtRead) {
    await refundBlockedOrderPayment({
      order,
      paymentIntent: pi,
      chargeId,
      reason: blockedAtRead,
      prisma,
      stripe,
    });

    console.warn(
      "[order payment] plată pe comandă anulată -> refund automat:",
      orderId,
      blockedAtRead
    );

    return;
  }

  /*
   * Confirmăm plata în DB - CONDIȚIONAT: dacă între citire și scriere
   * comanda a fost anulată, update-ul nu se potrivește (P2025) și plata
   * se rambursează în loc să transforme o comandă anulată în PAID.
   */
  if (
    order.status !== "PAID" ||
    !order.stripeChargeId
  ) {
    let markedPaid = true;

    try {
      await prisma.order.update({
        where: {
          id:
            orderId,

          status: {
            not: "CANCELLED",
          },
        },

        data: {
          status:
            "PAID",

          paidAt:
            order.paidAt ||
            new Date(),

          stripeChargeId:
            String(
              chargeId
            ),
        },
      });
    } catch (updateError) {
      if (updateError?.code !== "P2025") {
        throw updateError;
      }

      markedPaid = false;
    }

    if (!markedPaid) {
      await refundBlockedOrderPayment({
        order,
        paymentIntent: pi,
        chargeId,
        reason: "order_cancelled",
        prisma,
        stripe,
      });

      console.warn(
        "[order payment] comandă anulată concurent -> refund automat:",
        orderId
      );

      return;
    }
  }

  // site propriu: confirmarea plății cu identitatea magazinului (o singură dată, non-blocant)
  await notifyOwnStorePaymentConfirmed({
    orderId,
    prisma,
  });

  /*
   * ==========================================
   * CALCUL MARKETPLACE
   * ==========================================
   *
   * Pentru fiecare vendor:
   *
   * produse + transport
   * - comision Artfest
   * - taxa Stripe alocată
   * = transfer vendor
   */
  const splits =
    await computeOrderSplits(
      orderId
    );

  const splitGross =
    Number(
      splits?.order
        ?.totalGross ||
        0
    );

  if (
    !Number.isFinite(
      splitGross
    ) ||
    splitGross <= 0
  ) {
    throw new Error(
      "invalid_order_split_total"
    );
  }

  /*
   * Nu transferăm mai mult decât
   * clientul a plătit efectiv.
   */
  if (
    splitGross -
      amountReceived >
    0.01
  ) {
    throw new Error(
      "order_payment_amount_mismatch"
    );
  }

  // plata e deja salvată ca PAID; abia transferurile așteaptă taxa
  const feeNet = await requireStripeFee(chargeId, initialFeeNet);

  const vendorsWithFee =
    allocateStripeFee({
      vendors:
        splits.vendors,

      feeNet:
        Number(
          feeNet ||
            0
        ),
    });

  // Sameday prin Artfest: transportul reținut de Artfest (nu se transferă vendorilor).
  // Doar log, și doar dacă există (comenzile existente nu au transport Artfest).
  const artfestShipping =
    summarizeArtfestShipping({
      vendors: vendorsWithFee,
      feeNet: Number(feeNet || 0),
    });
  if (artfestShipping.artfestShippingGross > 0) {
    console.log(
      "[order payment] transport Sameday reținut de Artfest:",
      JSON.stringify({ orderId: String(orderId), ...artfestShipping })
    );
  }

  const payouts =
    computeVendorPayouts({
      vendors:
        vendorsWithFee,
    });

  if (
    !Array.isArray(
      payouts
    ) ||
    payouts.length === 0
  ) {
    throw new Error(
      "order_has_no_vendor_payouts"
    );
  }

  /*
   * Protecție suplimentară:
   *
   * totalul transferurilor către vendori
   * nu trebuie să depășească suma plătită
   * minus taxa Stripe.
   */
  const totalVendorPayout =
    payouts.reduce(
      (
        total,
        payout
      ) =>
        total +
        Number(
          payout
            ?.vendorPayoutNet ||
            0
        ),
      0
    );

  const maxTransferable =
    Math.max(
      0,

      Number(
        (
          amountReceived -
          Number(
            feeNet ||
              0
          )
        ).toFixed(2)
      )
    );

  if (
    Number(
      totalVendorPayout.toFixed(
        2
      )
    ) -
      maxTransferable >
    0.01
  ) {
    throw new Error(
      "vendor_payout_exceeds_charge_net"
    );
  }

  /*
   * ==========================================
   * CONTURI STRIPE CONNECT
   * ==========================================
   */
  const vendorIds =
    payouts.map(
      (payout) =>
        String(
          payout.vendorId
        )
    );

  const vendors =
    await prisma.vendor.findMany({
      where: {
        id: {
          in:
            vendorIds,
        },
      },

      select: {
        id:
          true,

        stripeAccountId:
          true,

        stripeChargesEnabled:
          true,

        stripePayoutsEnabled:
          true,

        stripeDetailsSubmitted:
          true,

        stripeConnectStatus:
          true,
      },
    });

  const vendorById =
    new Map(
      vendors.map(
        (vendor) => [
          String(
            vendor.id
          ),
          vendor,
        ]
      )
    );

  const currency =
    String(
      pi?.currency ||
        splits?.order
          ?.currency ||
        order.currency ||
        "RON"
    ).toLowerCase();

  /*
   * ==========================================
   * TRANSFER FIECĂRUI VENDOR
   * ==========================================
   */
  for (
    const payout of
    payouts
  ) {
    const vendorId =
      String(
        payout.vendorId
      );

    const vendor =
      vendorById.get(
        vendorId
      );

    if (!vendor) {
      throw new Error(
        `vendor_not_found:${vendorId}`
      );
    }

    const stripeReady =
      Boolean(
        vendor
          .stripeAccountId
      ) &&
      vendor
        .stripeChargesEnabled ===
        true &&
      vendor
        .stripePayoutsEnabled ===
        true &&
      vendor
        .stripeDetailsSubmitted ===
        true &&
      vendor
        .stripeConnectStatus ===
        "enabled";

    if (!stripeReady) {
      throw new Error(
        `vendor_stripe_not_active:${vendorId}`
      );
    }

    const amountCents =
      Math.round(
        Number(
          payout
            .vendorPayoutNet ||
            0
        ) *
          100
      );

    if (
      !Number.isFinite(
        amountCents
      ) ||
      amountCents <= 0
    ) {
      throw new Error(
        `invalid_vendor_payout:${vendorId}`
      );
    }

    /*
     * REVENIRE / RETRIMITERE: dacă acest vendor a fost deja procesat pentru
     * ACEST PaymentIntent, nu creăm alt transfer (cheia de idempotență
     * Stripe expiră după ~24h, ledger-ul nu):
     *  - SALE cu shipmentId + stripeTransferId -> refolosim transferul
     *    (ledger-ul se upsert-ează idempotent mai jos);
     *  - SALE legacy (fără shipmentId, creat de codul vechi) -> vendor deja
     *    procesat, îl sărim (altfel s-ar dubla SALE-ul).
     */
    const alreadyBooked = (
      await prisma.vendorEarningEntry.findMany({
        where: {
          orderId: String(orderId),
          vendorId,
          type: "SALE",
          stripeTransferId: { not: null },
        },
      })
    ).filter(
      (row) =>
        !row.meta?.paymentIntentId ||
        String(row.meta.paymentIntentId) === String(pi.id)
    );

    if (alreadyBooked.some((row) => row.shipmentId == null)) {
      console.warn(
        "[order payment] vendor procesat deja de codul vechi (SALE fără shipmentId) - sărit:",
        { orderId, vendorId }
      );

      continue;
    }

    const existingTransferId =
      alreadyBooked[0]?.stripeTransferId || null;

    /*
     * Planul de ledger (doar citiri) se calculează ÎNAINTE de transfer:
     * un vendor fără shipment OUTBOUND oprește handler-ul înainte să se
     * miște bani. Shipment-urile RETURN sunt excluse.
     */
    const ledgerAllocation =
      await planCardSaleEntries({
        db: prisma,
        orderId,
        vendorId,
        payout,
        computeEarning:
          computeVendorEarningForShipment,
      });

    /*
     * Stripe Connect transfer.
     *
     * source_transaction leagă
     * transferul de plata clientului.
     *
     * Intenția se salvează înainte de apel, sub blocarea comenzii
     * (orderFinance.js): o rambursare sau o anulare începută oprește
     * transferul, iar un transfer început oprește rambursarea.
     */
    const transfer =
      existingTransferId
        ? { id: String(existingTransferId) }
        : await createOrderTransfer({
        prisma,
        stripe,
        order,
        vendorId,
        chargeId,
        charge: resumedCharge,
        idempotencyKey:
          `order-transfer-${orderId}-${vendorId}-${pi.id}`,
        params: {
          amount:
            amountCents,

          currency,

          destination:
            vendor
              .stripeAccountId,

          source_transaction:
            chargeId,

          transfer_group:
            `order_${orderId}`,

          metadata: {
            kind:
              "order_vendor_transfer",

            orderId:
              String(
                orderId
              ),

            vendorId,

            paymentIntentId:
              String(
                pi.id
              ),

            commissionBps:
              String(
                payout
                  .commissionBps ||
                  0
              ),
          },
        },
      });

    /*
     * ==========================================
     * LEDGER ARTFEST - UN SALE PER SHIPMENT OUTBOUND
     * ==========================================
     *
     * Idempotența principală e shipmentId (unic în schemă), NU
     * stripeTransferId: același transfer (unul per vendor) corespunde
     * acum mai multor rânduri când vendorul are mai multe shipment-uri
     * OUTBOUND (mai multe magazine). Dacă SALE-ul shipment-ului există
     * deja (creat de ensureSaleLedgerEntry sau de un apel anterior),
     * e ACTUALIZAT cu datele Stripe - nu se creează un al doilea.
     * Totalul commissionNet al rândurilor = commissionNet din
     * computeOrderSplits pentru vendor (vezi cardSaleLedger.js).
     */
    const ledgerResults =
      await upsertCardSaleEntries({
        db: prisma,
        orderId,
        vendorId,
        allocation: ledgerAllocation,
        transferId: transfer.id,
        currency:
          String(
            splits?.order
              ?.currency ||
              order.currency ||
              "RON"
          ).toUpperCase(),
        buildMeta: (row) =>
          buildCardSaleEntryMeta({
            payout,
            row,
            orderId,
            paymentIntentId: pi.id,
            chargeId,
            feeTotal: feeNet,
          }),
      });

    // rambursarea integrală a început după transfer și a recuperat banii înainte să existe vânzarea
    // în ledger: o anulăm acum, altfel vânzătorul ar datora comision pentru ea
    if (await findOrderRefund(prisma, orderId, { scope: "FULL", status: { in: ["PENDING", "SUCCEEDED"] } })) {
      await applyFullRefund({ prisma, orderId: String(orderId) });
    }

    console.log(
      "[order payment] vendor transfer processed",
      {
        orderId,

        vendorId,

        transferId:
          transfer.id,

        ledgerEntries:
          ledgerResults,

        vendorPayoutNet:
          Number(
            payout
              .vendorPayoutNet ||
              0
          ),

        commissionNet:
          Number(
            payout
              .commissionNet ||
              0
          ),

        stripeFeeAllocated:
          Number(
            payout
              .stripeFeeAllocated ||
              0
          ),
      }
    );
  }

  console.log(
    "[order payment] payment + vendor splits processed",
    {
      orderId,

      paymentIntentId:
        pi?.id ||
        null,

      chargeId:
        String(
          chargeId
        ),

      amountReceived,

      stripeFeeNet:
        Number(
          feeNet ||
            0
        ),

      totalVendorPayout:
        Number(
          totalVendorPayout.toFixed(
            2
          )
        ),

      platformCommissionNet:
        Number(
          splits?.order
            ?.totalCommissionNet ||
            0
        ),

      currency:
        currency.toUpperCase(),
    }
  );
}

async function handleVendorCommissionInvoicePaymentSucceeded(pi) {
  const invoiceId = pi?.metadata?.invoiceId;
  const vendorId = pi?.metadata?.vendorId || null;

  if (!invoiceId) throw new Error("missing_invoiceId_metadata");

  const { chargeId, feeNet } = await getPaymentIntentChargeAndFee(pi);

  const invoice = await prisma.invoice.findFirst({
    where: {
      id: invoiceId,
      ...(vendorId ? { vendorId } : {}),
      direction: "PLATFORM_TO_VENDOR",
    },
    include: { vendorPayout: true },
  });

  if (!invoice) throw new Error("commission_invoice_not_found");
  if (invoice.status === "PAID") return;

  const paidAt = new Date();

  const enableAutoPay =
    pi.metadata?.enableAutoPay === "1" || pi.metadata?.autoPay === "true";

  await prisma.$transaction(async (tx) => {
    await tx.invoice.update({
      where: { id: invoice.id },
      data: {
        status: "PAID",
        paidAt,
        externalId: String(pi.id),
        stripePaymentIntentId: String(pi.id),
        stripePaymentStatus: "PAID",
        stripeAutoCharge: enableAutoPay,
        stripeLastPaymentError: null,
        meta: mergeMeta(invoice.meta, {
          paidVia: "stripe",
          purpose: "vendor_commission_invoice",
          stripePaymentIntentId: String(pi.id),
          stripeChargeId: chargeId ? String(chargeId) : null,
          stripeCustomerId: pi.customer ? String(pi.customer) : null,
          stripePaymentMethodId: pi.payment_method ? String(pi.payment_method) : null,
          stripeFeeNet: feeNet ?? 0,
          autoPay: enableAutoPay,
          paidAt: paidAt.toISOString(),
        }),
      },
    });

    if (enableAutoPay && pi.customer && pi.payment_method) {
      await tx.vendorBilling.update({
        where: { vendorId: invoice.vendorId },
        data: {
          stripeCustomerId: String(pi.customer),
          stripeDefaultPaymentMethodId: String(pi.payment_method),
          autoBillingEnabled: true,
          autoBillingEnabledAt: paidAt,
          autoBillingDisabledAt: null,
        },
      });
    }

    if (invoice.vendorPayout) {
      await tx.vendorPayout.update({
        where: { id: invoice.vendorPayout.id },
        data: {
          status: "PAID",
          paidAt,
        },
      });
    }
  });
}

router.post("/", async (req, res) => {
  const sig = req.headers["stripe-signature"];
  // secretul din .env; doar în mediul local DEV verificat și cel scris de `npm run stripe:listen`
  const secrets = webhookSecrets();

  if (!secrets.length) {
    return res.status(500).json({ error: "stripe_webhook_secret_missing" });
  }

  let event;
  let lastError;

  for (const secret of secrets) {
    try {
      event = stripe.webhooks.constructEvent(req.body, sig, secret);
      break;
    } catch (err) {
      lastError = err;
    }
  }
  if (!event) {
    console.error("[stripe webhook] signature fail:", lastError?.message);
    return res.status(400).send(`Webhook Error: ${lastError?.message}`);
  }

  /*
   * Dedupe + retry pe StripeEvent (vezi services/stripeEventClaim.js):
   * COMPLETED -> duplicat real; FAILED -> se reia; PROCESSING recent -> 409;
   * o eroare DB (alta decât conflictul de unicitate) NU mai e înghițită ca
   * "duplicat" - 500, Stripe reîncearcă.
   */
  let claim;

  try {
    claim = await claimStripeEvent({ prisma, event });
  } catch (claimError) {
    console.error("[stripe webhook] event claim failed:", claimError);
    return res.status(500).json({ error: "webhook_event_claim_failed" });
  }

  if (claim.action === "duplicate") {
    return res.json({ received: true, duplicate: true });
  }

  if (claim.action === "in_progress") {
    return res
      .status(409)
      .json({ received: false, in_progress: true, reason: claim.reason });
  }

  try {
    // achizițiile de credite AI (services/ai/aiCreditPurchases.js): doar sesiunile / plățile lor;
    // orice alt eveniment își continuă drumul neschimbat
    const aiCredit = await aiCreditPurchaseService().handleStripeEvent(event);
    if (aiCredit.handled) {
      await markStripeEventCompleted({ prisma, eventId: event.id });
      return res.json({ received: true });
    }

    if (
  event.type ===
  "checkout.session.completed"
) {
  const session =
    event.data.object;

  if (
    session?.metadata
      ?.kind ===
    "deposit_payment"
  ) {
    await handleDepositCheckoutCompleted(
      session
    );
  } else if (
    session.mode ===
    "subscription"
  ) {
    await syncCheckoutSession(
      session
    );
  } else if (
    isVendorCommissionInvoicePayment(
      session
    )
  ) {
    await handleCommissionInvoiceCheckoutCompleted(
      session
    );
  } else if (
    session?.metadata
      ?.orderId
  ) {
    await handleOrderCheckoutCompleted(
      session
    );
  }
}

   if (
  event.type ===
  "checkout.session.expired"
) {
  const session =
    event.data.object;

  if (
    session?.metadata
      ?.kind ===
    "deposit_payment"
  ) {
    await handleDepositCheckoutExpired(
      session
    );
  } else {
    await syncCheckoutSession(
      session
    );
  }
}

    if (
  event.type ===
  "payment_intent.succeeded"
) {
  const pi =
    event.data.object;

  if (
    pi?.metadata?.kind ===
    "deposit_payment"
  ) {
    await handleDepositPaymentIntentSucceeded(
      pi
    );
  } else if (
    isVendorCommissionInvoicePayment(
      pi
    )
  ) {
    await handleVendorCommissionInvoicePaymentSucceeded(
      pi
    );
  } else if (
    pi?.metadata?.orderId
  ) {
    try {
      await handleOrderPaymentIntentSucceeded(
        pi
      );
    } catch (error) {
      // comanda se rambursează: vânzătorii nu mai primesc bani, iar reluarea evenimentului nu ajută
      if (!(error instanceof OrderTransferBlockedError && error.code === "refund_exists")) {
        await alertAdmins({
          prisma,
          orderId: String(pi.metadata.orderId),
          key: "payment_incomplete",
          body: "Plata cu cardul a fost încasată, dar procesarea ei nu s-a finalizat. Vezi „Plăți neprelucrate” în Comenzi.",
        });
        throw error;
      }
      console.warn("[order payment] comandă în rambursare -> niciun transfer:", pi.metadata.orderId);
    }
  }
}

    if (REFUND_EVENTS.has(event.type)) {
      const refundedChargeId = chargeIdOfRefundEvent(event.data.object);
      if (refundedChargeId) await syncOrderRefunds({ prisma, stripe, chargeId: refundedChargeId });
    }

    // starea se recitește din Stripe, deci ordinea și repetarea evenimentelor nu contează
    if (SUBSCRIPTION_INVOICE_EVENTS.has(event.type)) {
      await syncStripeSubscription(subscriptionIdOfInvoice(event.data.object));
    }

    if (SUBSCRIPTION_EVENTS.has(event.type)) {
      await syncStripeSubscription(event.data.object.id);
    }

    if (event.type === "account.updated") {
      await persistConnectAccountStatus(event.data.object);
    }

    if (event.type === "account.application.deauthorized") {
      await handleConnectAccountDeauthorized(event.data.object);
    }

    // COMPLETED doar după ce toate operațiunile critice au reușit.
    await markStripeEventCompleted({ prisma, eventId: event.id });

    return res.json({ received: true });
  } catch (e) {
    console.error("[stripe webhook] handler error:", e);

    // FAILED: processedAt rămâne null; retrimiterea evenimentului îl reia.
    try {
      await markStripeEventFailed({ prisma, eventId: event.id, error: e });
    } catch (markError) {
      console.error("[stripe webhook] mark failed error:", markError);
    }

    return res.status(500).json({ error: "webhook_handler_failed" });
  }
});

export default router;