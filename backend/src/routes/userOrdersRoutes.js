// backend/src/routes/userOrdersRoutes.js
import { Router } from "express";
import { prisma } from "../db.js";
import { authRequired } from "../api/auth.js";
import { sendOrderCancelledByUserNotifications } from "../services/orderMessaging.js";
import { sendOrderCancelledByUserEmail } from "../lib/mailer.js";
import { listReturnRequestsForOrder } from "../services/returnRequestService.js";
import { classifyPersonalization } from "../services/returnRequestRules.js";
import {
  createDepositPaymentForShipment,
  createPaymentForOrder,
} from "../payments/orchestrator.js";
import { CardPaymentUnavailableError } from "../payments/vendorStripeStatus.js";
import { findOrderCancelAwbBlock } from "../couriers/awb/activeAwbGuard.js";
import {
  restoreStockFromItems,
} from "../services/stockRestore.js";
import { LOCK_TX, lockOrder } from "../services/orderFinance.js";
import {
  refundCardOrderFully,
} from "../services/orderRefundService.js";
import { customerRefundStatus } from "../services/orderPaymentBlock.js";
import {
  DEPOSIT_BLOCK_MESSAGES,
  DepositPaymentBlockedError,
  getDepositBlockReason,
} from "../payments/depositGuards.js";
import {
  expirePendingDepositsForOrder,
} from "../services/depositInvalidation.js";
import {
  cardPaymentDeadline,
  guardUnpaidCardCancellation,
  isCardPaymentExpiredOrder,
  isUnpaidCardOrder,
  releaseOrderDiscountCodes,
} from "../services/cardPaymentExpiry.js";

const router = Router();

/* ----------------------------------------------------
   Middleware global: doar user logat (indiferent de rol)
----------------------------------------------------- */
router.use(authRequired);

/* ----------------------------------------------------
   Helper: map OrderStatus + ShipmentStatus -> UI status
   UI: PENDING | PROCESSING | SHIPPED | DELIVERED | CANCELED | RETURNED
----------------------------------------------------- */
export function computeUiStatus(
  order,
  shipments = []
) {
  const orderStatus =
    String(
      order?.status || ""
    )
      .trim()
      .toUpperCase();

  const paymentMethod =
    String(
      order?.paymentMethod || ""
    )
      .trim()
      .toUpperCase();

  const shipmentStatuses =
    shipments.map(
      (shipment) =>
        String(
          shipment?.status || ""
        )
          .trim()
          .toUpperCase()
    );

  /*
   * 1. Anulare / retur au prioritate.
   */

  if (
    shipmentStatuses.some(
      (status) =>
        status ===
        "RETURNED"
    )
  ) {
    return "RETURNED";
  }

  if (
    shipmentStatuses.some(
      (status) =>
        status ===
        "REFUSED"
    )
  ) {
    return "CANCELED";
  }

  if (
    orderStatus ===
    "CANCELLED"
  ) {
    return "CANCELED";
  }

  /*
   * 2. Livrat.
   */

  if (
    shipmentStatuses.length >
      0 &&
    shipmentStatuses.every(
      (status) =>
        status ===
        "DELIVERED"
    )
  ) {
    return "DELIVERED";
  }

  if (
    orderStatus ===
    "FULFILLED"
  ) {
    return "DELIVERED";
  }

  /*
   * 3. Expediere.
   */

  if (
    shipmentStatuses.some(
      (status) =>
        [
          "AWB",
          "IN_TRANSIT",
        ].includes(
          status
        )
    )
  ) {
    return "SHIPPED";
  }

  /*
   * 4. Vendorul a început procesarea.
   */

  if (
    shipmentStatuses.some(
      (status) =>
        [
          "PREPARING",
          "READY_FOR_PICKUP",
          "PICKUP_SCHEDULED",
        ].includes(
          status
        )
    )
  ) {
    return "PROCESSING";
  }

  /*
   * 5. CARD plătit.
   *
   * Chiar dacă Shipment este încă PENDING,
   * comanda este confirmată și trebuie
   * afișată ca PROCESSING.
   */

  if (
    paymentMethod ===
      "CARD" &&
    (
      orderStatus ===
        "PAID" ||
      Boolean(
        order?.paidAt
      )
    )
  ) {
    return "PROCESSING";
  }

  /*
   * 6. Shipment încă PENDING.
   *
   * Pentru:
   * - COD nou
   * - CARD încă neplătit
   */

  if (
    shipmentStatuses.some(
      (status) =>
        status ===
        "PENDING"
    )
  ) {
    return "PENDING";
  }

  /*
   * 7. Fallback.
   */

  switch (
    orderStatus
  ) {
    case "PAID":
      return "PROCESSING";

    case "FULFILLED":
      return "DELIVERED";

    case "CANCELLED":
      return "CANCELED";

    case "PENDING":
    default:
      return "PENDING";
  }
}

function computeShippingStage(shipments = []) {
  const st = shipments.map((s) => s.status);

  // pickup cerut / programat (fără AWB)
  if (st.some((x) => ["READY_FOR_PICKUP", "PICKUP_SCHEDULED"].includes(x))) {
    return { code: "AWAITING_COURIER_PICKUP", label: "Urmează să fie predată curierului" };
  }

  if (st.some((x) => x === "AWB")) {
    return { code: "AWB_ISSUED", label: "AWB emis – pregătită de expediere" };
  }

  if (st.some((x) => x === "IN_TRANSIT")) {
    return { code: "IN_TRANSIT", label: "Predată curierului" };
  }

  if (st.length > 0 && st.every((x) => x === "DELIVERED")) {
    return { code: "DELIVERED", label: "Livrată" };
  }

  return null;
}

/* ----------------------------------------------------
   Helper: este anulabilă comanda?
   - nu e deja CANCELLED/FULFILLED
   - niciun shipment nu a depășit PENDING
----------------------------------------------------- */
export function isOrderCancellable(order, shipments = []) {
  const orderStatus = order?.status || null;

  // dacă e deja CANCELLED sau FULFILLED, clar nu
  if (["CANCELLED", "FULFILLED"].includes(orderStatus)) return false;

  // dacă vreun shipment este deja trecut de PENDING -> nu mai e anulabilă
  const hasStartedOrBeyond = shipments.some((s) =>
    [
      "PREPARING",
      "READY_FOR_PICKUP",
      "AWB",
      "IN_TRANSIT",
      "PICKUP_SCHEDULED",
      "DELIVERED",
      "RETURNED",
      "REFUSED",
    ].includes(s.status)
  );

  if (hasStartedOrBeyond) return false;

  return true;
}

function parseStatusList(statusParam) {
  return statusParam
    ? String(statusParam)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
}

function toInsensitiveContains(q) {
  return { contains: q, mode: "insensitive" };
}

function computeTotalsCents(order) {
  const currency = order.currency || "RON";
  const subtotal = Number(order.subtotal || 0);
  const shippingTotal = Number(order.shippingTotal || 0);
  const total = Number(order.total || subtotal + shippingTotal);
  return { currency, totalCents: Math.round(total * 100) };
}

/* ----------------------------------------------------
   Helper: status plată comandă
----------------------------------------------------- */

function computeOrderPaymentState(
  order
) {
  const paymentMethod =
    String(
      order?.paymentMethod ||
        ""
    )
      .trim()
      .toUpperCase();

  const orderStatus =
    String(
      order?.status ||
        ""
    )
      .trim()
      .toUpperCase();

  const isCard =
    paymentMethod ===
    "CARD";

  const isPaid =
    isCard &&
    (
      orderStatus ===
        "PAID" ||
      Boolean(
        order?.paidAt
      )
    );

  /*
   * COD nu are o "plată online"
   * care trebuie confirmată.
   */
  const paymentStatus =
    paymentMethod ===
    "COD"
      ? "COD"
      : isPaid
        ? "PAID"
        : "PENDING";

  const canRetryPayment =
    isCard &&
    !isPaid &&
    orderStatus ===
      "PENDING";

  return {
    paymentMethod,

    paymentStatus,

    paid:
      isPaid,

    canRetryPayment,
    // termenul de plată afișat clientului: doar când regula de expirare e activă (null în DRY_RUN / inactivă)
    paymentDeadline:
      canRetryPayment
        ? cardPaymentDeadline(order)?.toISOString() || null
        : null,
  };
}

function serializeShipmentDeposit(
  shipment
) {
  if (!shipment) {
    return null;
  }

  return {
    shipmentId:
      shipment.id,

    status:
      shipment.depositStatus ||
      "NOT_REQUESTED",

    percent:
      shipment.depositPercent !=
      null
        ? Number(
            shipment.depositPercent
          )
        : null,

    requestedAmount:
      shipment.depositRequestedAmount !=
      null
        ? Number(
            shipment.depositRequestedAmount
          )
        : null,

    paidAmount:
      shipment.depositPaidAmount !=
      null
        ? Number(
            shipment.depositPaidAmount
          )
        : null,

    remainingCodAmount:
      shipment.remainingCodAmount !=
      null
        ? Number(
            shipment.remainingCodAmount
          )
        : null,

    requestedAt:
      shipment.depositRequestedAt ||
      null,

    paidAt:
      shipment.depositPaidAt ||
      null,

    expiresAt:
      shipment.depositExpiresAt ||
      null,

    payable:
      shipment.depositStatus ===
        "PENDING" &&
      (
        !shipment.depositExpiresAt ||
        new Date(
          shipment.depositExpiresAt
        ).getTime() >
          Date.now()
      ),
  };
}

function getOrderDeposits(
  shipments = []
) {
  return shipments
    .map(
      serializeShipmentDeposit
    )
    .filter(
      (deposit) =>
        deposit &&
        deposit.status !==
          "NOT_REQUESTED"
    );
}

function getActiveOrderDeposit(
  shipments = []
) {
  const deposits =
    getOrderDeposits(
      shipments
    );

  return (
    deposits.find(
      (deposit) =>
        deposit.status ===
        "PENDING"
    ) ||
    deposits.find(
      (deposit) =>
        deposit.status ===
        "PAID"
    ) ||
    deposits.find(
      (deposit) =>
        deposit.status ===
        "FAILED"
    ) ||
    deposits.find(
      (deposit) =>
        deposit.status ===
        "EXPIRED"
    ) ||
    deposits[0] ||
    null
  );
}

/* ----------------------------------------------------
   GET /api/user/orders/my

   Lista comenzilor utilizatorului.
   Include și statusul plății pentru CARD.
----------------------------------------------------- */

router.get(
  "/my",

  async (req, res) => {
    try {
      const userId =
        req.user.sub;

      const q =
        String(
          req.query.q ||
            ""
        ).trim();

      const statusParam =
        String(
          req.query.status ||
            ""
        );

      const page =
        Math.max(
          1,
          parseInt(
            req.query.page ||
              "1",
            10
          )
        );

      const limit =
        Math.min(
          50,
          Math.max(
            1,
            parseInt(
              req.query.limit ||
                "10",
              10
            )
          )
        );

      const statusList =
        parseStatusList(
          statusParam
        );

      /*
       * =====================================================
       * FILTRARE DB
       * =====================================================
       */

      const where = {
        userId,

        ...(q
          ? {
              OR: [
                {
                  orderNumber:
                    toInsensitiveContains(
                      q
                    ),
                },

                {
                  id:
                    toInsensitiveContains(
                      q
                    ),
                },

                {
                  shipments: {
                    some: {
                      items: {
                        some: {
                          title:
                            toInsensitiveContains(
                              q
                            ),
                        },
                      },
                    },
                  },
                },
              ],
            }
          : {}),
      };

      const totalDb =
        await prisma.order.count({
          where,
        });

      /*
       * =====================================================
       * OVERFETCH
       *
       * uiStatus este calculat din Order + Shipment,
       * deci filtrarea finală se face în memorie.
       * =====================================================
       */

      const INTERNAL_CHUNK =
        Math.min(
          200,
          limit * 8
        );

      const startIndexWanted =
        (page - 1) *
        limit;

      let collected =
        [];

      let scanned =
        0;

      let skip =
        0;

      let filteredOffsetToSkip =
        startIndexWanted;

      const MAX_LOOPS =
        25;

      for (
        let loop = 0;
        loop < MAX_LOOPS;
        loop++
      ) {
        const rows =
          await prisma.order.findMany({
            // join: testat A/B cu date reale din DEV, rezultat
            // identic, 3->1 query-uri. Nu afectează payment/comision -
            // doar citire, shape identic.
            relationLoadStrategy:
              "join",

            where,

            orderBy: {
              createdAt:
                "desc",
            },

            skip,

            take:
              INTERNAL_CHUNK,

            select: {
              id:
                true,

              orderNumber:
                true,

              createdAt:
                true,

              /*
               * Status real:
               * PENDING | PAID | CANCELLED | FULFILLED
               */
              status:
                true,

              /*
               * =================================================
               * PLATĂ
               * =================================================
               */
              paymentMethod:
                true,

              paidAt:
                true,

              stripeCheckoutSessionId:
                true,

              stripePaymentIntentId:
                true,

              currency:
                true,

              subtotal:
                true,

              shippingTotal:
                true,

              total:
                true,

              shippingAddress:
                true,

              shipments: {
                select: {
                  id:
                    true,

                  status:
                    true,

                  depositStatus:
                    true,

                  depositPercent:
                    true,

                  depositRequestedAmount:
                    true,

                  depositPaidAmount:
                    true,

                  remainingCodAmount:
                    true,

                  depositRequestedAt:
                    true,

                  depositPaidAt:
                    true,

                  depositExpiresAt:
                    true,

                  items: {
                    select: {
                      id:
                        true,

                      productId:
                        true,

                      title:
                        true,

                      qty:
                        true,

                      price:
                        true,

                      originalPrice:
                        true,

                      discountAmount:
                        true,

                      promoCollectionId:
                        true,

                      promoFundingSource:
                        true,

                      selectedOptions:
                        true,

                      customAnswers:
                        true,

                      repeatedGroupAnswers:
                        true,

                      configurationKey:
                        true,
                    },
                  },
                },
              },
            },
          });

        if (
          !rows.length
        ) {
          break;
        }

        skip +=
          rows.length;

        scanned +=
          rows.length;

        /*
         * ===================================================
         * IMAGINI PRODUSE
         * ===================================================
         */

        const productIdSet =
          new Set();

        for (
          const order of
          rows
        ) {
          for (
            const shipment of
            order.shipments
          ) {
            for (
              const item of
              shipment.items
            ) {
              if (
                item.productId
              ) {
                productIdSet.add(
                  item.productId
                );
              }
            }
          }
        }

        let imageMap =
          new Map();

        if (
          productIdSet.size
        ) {
          const products =
            await prisma.product.findMany({
              where: {
                id: {
                  in:
                    Array.from(
                      productIdSet
                    ),
                },
              },

              select: {
                id:
                  true,

                images:
                  true,
              },
            });

          imageMap =
            new Map(
              products.map(
                (
                  product
                ) => [
                  product.id,

                  Array.isArray(
                    product.images
                  ) &&
                  product.images[0]
                    ? product.images[0]
                    : null,
                ]
              )
            );
        }

        /*
         * ===================================================
         * MAPARE UI
         * ===================================================
         */

        for (
          const order of
          rows
        ) {
          const uiStatus =
            computeUiStatus(
              order,
              order.shipments
            );

          if (
            statusList.length &&
            !statusList.includes(
              uiStatus
            )
          ) {
            continue;
          }

          if (
            filteredOffsetToSkip >
            0
          ) {
            filteredOffsetToSkip--;

            continue;
          }

          const shippingStage =
            computeShippingStage(
              order.shipments
            );

          const returnEligible =
            uiStatus ===
            "DELIVERED";

          const {
            currency,
            totalCents,
          } =
            computeTotalsCents(
              order
            );

          const address =
            order.shippingAddress ||
            {};

          const isCompany =
            Boolean(
              address.companyName ||
                address.companyCui
            );

          const customerType =
            isCompany
              ? "PJ"
              : "PF";

          /*
           * =================================================
           * STATUS PLATĂ
           * =================================================
           */

          const paymentState =
            computeOrderPaymentState(
              order
            );

          /*
           * =================================================
           * PRODUSE
           * =================================================
           */

          const flatItems =
            order.shipments.flatMap(
              (
                shipment
              ) =>
                shipment.items.map(
                  (
                    item
                  ) => {
                    const price =
                      Number(
                        item.price ||
                          0
                      );

                    const originalPrice =
                      item.originalPrice !=
                      null
                        ? Number(
                            item.originalPrice
                          )
                        : null;

                    const hasDiscount =
                      originalPrice !=
                        null &&
                      originalPrice >
                        price;

                    const discountPercent =
                      hasDiscount &&
                      originalPrice >
                        0
                        ? Math.round(
                            (
                              (
                                originalPrice -
                                price
                              ) /
                              originalPrice
                            ) *
                              100
                          )
                        : 0;

                    return {
                      id:
                        item.id,

                      productId:
                        item.productId,

                      title:
                        item.title,

                      qty:
                        item.qty,

                      price,

                      priceCents:
                        Math.round(
                          price *
                            100
                        ),

                      originalPrice:
                        hasDiscount
                          ? originalPrice
                          : null,

                      originalPriceCents:
                        hasDiscount
                          ? Math.round(
                              originalPrice *
                                100
                            )
                          : null,

                      hasDiscount,

                      discountPercent,

                      discountAmount:
                        Number(
                          item.discountAmount ||
                            0
                        ),

                      promoCollectionId:
                        item.promoCollectionId ||
                        null,

                      promoFundingSource:
                        item.promoFundingSource ||
                        null,

                      selectedOptions:
                        item.selectedOptions ||
                        {},

                      customAnswers:
                        item.customAnswers ||
                        {},

                      repeatedGroupAnswers:
                        item.repeatedGroupAnswers ||
                        {},

                      configurationKey:
                        item.configurationKey ||
                        null,

                      image:
                        item.productId
                          ? imageMap.get(
                              item.productId
                            ) ||
                            null
                          : null,

                      shipmentId:
                        shipment.id,
                    };
                  }
                )
            );

          const deposits =
            getOrderDeposits(
              order.shipments
            );

          const activeDeposit =
            getActiveOrderDeposit(
              order.shipments
            );

          collected.push({
            id:
              order.id,

            orderNumber:
              order.orderNumber ||
              null,

            createdAt:
              order.createdAt,

            /*
             * Status pentru UI:
             * PENDING / PROCESSING / etc.
             */
            status:
              uiStatus,

            /*
             * Status real din Order.
             */
            orderStatus:
              order.status,

            /*
             * =================================================
             * PLATĂ
             * =================================================
             */

            paymentMethod:
              paymentState
                .paymentMethod,

            /*
             * COD | PENDING | PAID
             */
            paymentStatus:
              paymentState
                .paymentStatus,

            paidAt:
              order.paidAt ||
              null,

            canRetryPayment:
              paymentState
                .canRetryPayment,

            paymentDeadline:
              paymentState
                .paymentDeadline,

            stripeCheckoutSessionId:
              order
                .stripeCheckoutSessionId ||
              null,

            totalCents,

            currency,

            items:
              flatItems,

            cancellable:
              isOrderCancellable(
                order,
                order.shipments
              ),

            customerType,

            shippingAddress:
              address,

            shippingStage,

            returnEligible,

            deposits,

            deposit:
              activeDeposit,
          });

          if (
            collected.length >=
            limit
          ) {
            break;
          }
        }

        if (
          collected.length >=
          limit
        ) {
          break;
        }
      }

      const hasMore =
        collected.length ===
          limit &&
        scanned <
          totalDb;

      return res.json({
        total:
          totalDb,

        items:
          collected,

        hasMore,
      });
    } catch (
      error
    ) {
      console.error(
        "GET /api/user/orders/my failed:",
        error
      );

      return res
        .status(500)
        .json({
          error:
            "orders_read_failed",

          message:
            "Nu am putut încărca comenzile.",
        });
    }
  }
);
/* ----------------------------------------------------
   GET /api/user/orders/:id

   Detalii comandă.
   Include statusul real al plății.
----------------------------------------------------- */

router.get(
  "/:id",

  async (req, res) => {
    try {
      const userId =
        req.user.sub;

      const ref =
        String(
          req.params.id ||
            ""
        ).trim();

      if (!ref) {
        return res
          .status(400)
          .json({
            error:
              "order_id_missing",

            message:
              "Comanda nu a putut fi identificată.",
          });
      }

      const order =
        await prisma.order.findFirst({
          // join: testat A/B cu date reale din DEV, rezultat identic,
          // 4->1 query-uri. Doar citire - totalurile/calculul de
          // plată se fac pe rezultatul deja primit, neschimbat.
          relationLoadStrategy:
            "join",

          where: {
            userId,

            OR: [
              {
                id:
                  ref,
              },

              {
                orderNumber:
                  ref,
              },
            ],
          },

          include: {
            shipments: {
              include: {
                items:
                  true,

                vendor: {
                  select: {
                    id:
                      true,

                    displayName:
                      true,

                    address:
                      true,

                    city:
                      true,
                  },
                },
              },
            },

            // comandă dintr-o ofertă -> clasificare de retur neclară
            quoteRequest: {
              select: {
                id: true,
              },
            },
          },
        });

      if (!order) {
        return res
          .status(404)
          .json({
            error:
              "not_found",

            message:
              "Comanda nu a fost găsită.",
          });
      }

      /*
       * =====================================================
       * STATUS COMANDĂ
       * =====================================================
       */

      const status =
        computeUiStatus(
          order,
          order.shipments
        );

      const shippingStage =
        computeShippingStage(
          order.shipments
        );

      const returnEligible =
        status ===
        "DELIVERED";

      /*
       * =====================================================
       * STATUS PLATĂ
       * =====================================================
       */

      const paymentState =
        computeOrderPaymentState(
          order
        );

      /*
       * =====================================================
       * TOTALURI
       * =====================================================
       */

      const currency =
        order.currency ||
        "RON";

      const subtotal =
        Number(
          order.subtotal ||
            0
        );

      const shippingTotal =
        Number(
          order.shippingTotal ||
            0
        );

      const total =
        Number(
          order.total ||
            subtotal +
              shippingTotal
        );

      const subtotalCents =
        Math.round(
          subtotal *
            100
        );

      const shippingCents =
        Math.round(
          shippingTotal *
            100
        );

      const totalCents =
        Math.round(
          total *
            100
        );

      /*
       * =====================================================
       * ADRESĂ / CLIENT
       * =====================================================
       */

      const address =
        order.shippingAddress ||
        {};

      const isCompany =
        Boolean(
          order.customerType ===
            "PJ" ||
          address.companyName ||
          address.companyCui
        );

      const customerType =
        isCompany
          ? "PJ"
          : "PF";

      /*
       * =====================================================
       * IMAGINI PRODUSE
       * =====================================================
       */

      const productIdSet =
        new Set();

      for (
        const shipment of
        order.shipments
      ) {
        for (
          const item of
          shipment.items
        ) {
          if (
            item.productId
          ) {
            productIdSet.add(
              item.productId
            );
          }
        }
      }

      let imageMap =
        new Map();

      let productById =
        new Map();

      if (
        productIdSet.size
      ) {
        const products =
          await prisma.product.findMany({
            where: {
              id: {
                in:
                  Array.from(
                    productIdSet
                  ),
              },
            },

            select: {
              id:
                true,

              images:
                true,

              // definiția câmpurilor -> clasificarea de retur (personalizat?)
              optionsSchema:
                true,

              customSchema:
                true,

              repeatedGroups:
                true,
            },
          });

        productById =
          new Map(
            products.map(
              (product) => [
                product.id,
                product,
              ]
            )
          );

        imageMap =
          new Map(
            products.map(
              (
                product
              ) => [
                product.id,

                Array.isArray(
                  product.images
                ) &&
                product.images[0]
                  ? product.images[0]
                  : null,
              ]
            )
          );
      }

      /*
       * =====================================================
       * PRODUSE
       * =====================================================
       */

      const flatItems =
        order.shipments.flatMap(
          (
            shipment
          ) =>
            shipment.items.map(
              (
                item
              ) => {
                const price =
                  Number(
                    item.price ||
                      0
                  );

                const originalPrice =
                  item.originalPrice !=
                  null
                    ? Number(
                        item.originalPrice
                      )
                    : null;

                const hasDiscount =
                  originalPrice !=
                    null &&
                  originalPrice >
                    price;

                const discountPercent =
                  hasDiscount &&
                  originalPrice >
                    0
                    ? Math.round(
                        (
                          (
                            originalPrice -
                            price
                          ) /
                          originalPrice
                        ) *
                          100
                      )
                    : 0;

                return {
                  id:
                    item.id,

                  productId:
                    item.productId,

                  title:
                    item.title,

                  qty:
                    item.qty,

                  price,

                  priceCents:
                    Math.round(
                      price *
                        100
                    ),

                  originalPrice:
                    hasDiscount
                      ? originalPrice
                      : null,

                  originalPriceCents:
                    hasDiscount
                      ? Math.round(
                          originalPrice *
                            100
                        )
                      : null,

                  hasDiscount,

                  discountPercent,

                  discountAmount:
                    Number(
                      item.discountAmount ||
                        0
                    ),

                  promoCollectionId:
                    item.promoCollectionId ||
                    null,

                  promoFundingSource:
                    item.promoFundingSource ||
                    null,

                  selectedOptions:
                    item.selectedOptions ||
                    {},

                  customAnswers:
                    item.customAnswers ||
                    {},

                  repeatedGroupAnswers:
                    item.repeatedGroupAnswers ||
                    {},

                  configurationKey:
                    item.configurationKey ||
                    null,

                  image:
                    item.productId
                      ? imageMap.get(
                          item.productId
                        ) ||
                        null
                      : null,

                  shipmentId:
                    shipment.id,

                  /*
                   * STANDARD | PERSONALIZED | UNCLEAR - ce motive de
                   * retur vede clientul în formular (OUG 34/2014, art.
                   * 16 lit. c). Aceeași regulă e validată în
                   * POST /api/user/returns.
                   */
                  returnPersonalization:
                    classifyPersonalization(
                      item,
                      productById.get(
                        item.productId
                      ) || null,
                      {
                        fromQuote:
                          Boolean(
                            order.quoteRequest
                          ),
                      }
                    ),
                };
              }
            )
        );

      /*
       * =====================================================
       * AVANSURI
       * =====================================================
       */

      const deposits =
        getOrderDeposits(
          order.shipments
        );

      const activeDeposit =
        getActiveOrderDeposit(
          order.shipments
        );

      /*
       * Cererile de retur ale CLIENTULUI pentru această comandă (status,
       * produse, ultimul răspuns al vânzătorului, conversația) - doar
       * citire, vezi services/returnRequestService.js. Eșecul nu blochează
       * pagina comenzii.
       */
      const returnRequests =
        await listReturnRequestsForOrder({
          orderId: order.id,
          userId,
          audience: "USER",
        }).catch((error) => {
          console.error(
            "GET /api/user/orders/:id returnRequests failed:",
            error
          );
          return [];
        });

      /*
       * =====================================================
       * RESPONSE
       * =====================================================
       */

      return res.json({
        id:
          order.id,

        returnRequests,

        orderNumber:
          order.orderNumber ||
          null,

        createdAt:
          order.createdAt,

        /*
         * Status calculat pentru UI.
         */
        status,

        /*
         * Status real:
         * PENDING | PAID | CANCELLED | FULFILLED
         */
        orderStatus:
          order.status,

        /*
         * ===================================================
         * PLATĂ
         * ===================================================
         */

        paymentMethod:
          paymentState
            .paymentMethod,

        /*
         * COD | PENDING | PAID
         */
        paymentStatus:
          paymentState
            .paymentStatus,

        /*
         * true doar pentru:
         * CARD + PENDING + neplătită
         */
        canRetryPayment:
          paymentState
            .canRetryPayment,

        paymentDeadline:
          paymentState
            .paymentDeadline,

        paidAt:
          order.paidAt ||
          null,

        // rambursarea plății cu cardul: SUCCEEDED | PENDING | REVIEW | null
        refundStatus:
          await customerRefundStatus(
            prisma,
            order
          ),

        stripeCheckoutSessionId:
          order
            .stripeCheckoutSessionId ||
          null,

        stripePaymentIntentId:
          order
            .stripePaymentIntentId ||
          null,

        stripeChargeId:
          order
            .stripeChargeId ||
          null,

        shippingStage,

        returnEligible,

        currency,

        subtotal,

        shippingTotal,

        total,

        subtotalCents,

        shippingCents,

        totalCents,

        shippingAddress:
          address,

        billingAddress:
          order.billingAddress ||
          null,

        contactPerson:
          order.contactPerson ||
          null,

        customerType,

        shipToDifferentAddress:
          order
            .shipToDifferentAddress ===
          true,

        items:
          flatItems,

        deposits,

        deposit:
          activeDeposit,

        shipments:
          order.shipments.map(
            (
              shipment
            ) => ({
              id:
                shipment.id,

              provider:
                shipment
                  .courierProvider,

              service:
                shipment
                  .courierService,

              status:
                shipment.status,

              trackingUrl:
                shipment
                  .trackingUrl,

              awb:
                shipment.awb,

              vendorId:
                shipment.vendorId ||
                null,

              vendorName:
                shipment.vendor
                  ? shipment.vendor
                      .displayName ||
                    "Artizan"
                  : shipment.vendorId
                    ? "Artizan"
                    : null,

              deposit:
                serializeShipmentDeposit(
                  shipment
                ),

              storeAddress:
                shipment.vendor
                  ? {
                      name:
                        shipment.vendor
                          .displayName ||
                        "Magazin",

                      street:
                        shipment.vendor
                          .address ||
                        "",

                      city:
                        shipment.vendor
                          .city ||
                        "",

                      county:
                        address.county ||
                        "",

                      postalCode:
                        address.postalCode ||
                        "",

                      country:
                        "România",
                    }
                  : null,
            })
          ),

        cancellable:
          isOrderCancellable(
            order,
            order.shipments
          ),

        // anulată automat: plata cu cardul nu a fost finalizată la termen
        cardPaymentExpired:
          isCardPaymentExpiredOrder(
            order
          ),
      });
    } catch (
      error
    ) {
      console.error(
        "GET /api/user/orders/:id failed:",
        error
      );

      return res
        .status(500)
        .json({
          error:
            "order_read_failed",

          message:
            "Nu am putut încărca această comandă.",
        });
    }
  }
);
/* ----------------------------------------------------
   POST /api/user/orders/:id/payment

   Reia plata unei comenzi cu CARD.
----------------------------------------------------- */

router.post(
  "/:id/payment",

  async (req, res) => {
    try {
      const userId =
        req.user.sub;

      const orderId =
        String(
          req.params.id ||
            ""
        ).trim();

      if (!orderId) {
        return res
          .status(400)
          .json({
            error:
              "order_id_missing",

            message:
              "Comanda nu a putut fi identificată.",
          });
      }

      /*
       * Comanda trebuie să aparțină
       * utilizatorului autentificat.
       */
      const order =
        await prisma.order.findFirst({
          where: {
            userId,

            OR: [
              {
                id:
                  orderId,
              },

              {
                orderNumber:
                  orderId,
              },
            ],
          },
        });

      if (!order) {
        return res
          .status(404)
          .json({
            error:
              "order_not_found",

            message:
              "Comanda nu a fost găsită.",
          });
      }

      const paymentState =
        computeOrderPaymentState(
          order
        );

      /*
       * Doar CARD.
       */
      if (
        paymentState
          .paymentMethod !==
        "CARD"
      ) {
        return res
          .status(409)
          .json({
            error:
              "order_not_card",

            message:
              "Această comandă nu necesită plată online.",
          });
      }

      /*
       * Deja achitată.
       */
      if (
        paymentState
          .paid
      ) {
        return res
          .status(409)
          .json({
            error:
              "order_already_paid",

            message:
              "Această comandă este deja plătită.",

            orderId:
              order.id,
          });
      }

      /*
       * Doar o comandă încă PENDING
       * poate fi achitată.
       */
      if (
        String(
          order.status ||
            ""
        )
          .trim()
          .toUpperCase() !==
        "PENDING"
      ) {
        return res
          .status(409)
          .json({
            error:
              "order_not_payable",

            message:
              "Această comandă nu mai poate fi achitată în starea actuală.",
          });
      }

      /*
       * Cream o sesiune Stripe nouă.
       *
       * createPaymentForOrder()
       * actualizează și
       * stripeCheckoutSessionId.
       */
      const payment =
        await createPaymentForOrder(
          order
        );

      const redirectUrl =
        payment?.redirectUrl ||
        payment?.url ||
        null;

      if (!redirectUrl) {
        return res
          .status(500)
          .json({
            error:
              "payment_url_missing",

            message:
              "Plata a fost inițiată, dar nu am primit linkul de plată.",
          });
      }

      return res.json({
        ok:
          true,

        orderId:
          order.id,

        orderNumber:
          order.orderNumber,

        orderStatus:
          order.status,

        paymentMethod:
          order.paymentMethod,

        paymentStatus:
          "PENDING",

        payment: {
          ...payment,

          redirectUrl,
        },
      });
    } catch (error) {
      console.error(
        "POST /api/user/orders/:id/payment failed:",
        error
      );

      if (
        error instanceof
        CardPaymentUnavailableError
      ) {
        return res
          .status(error.status || 400)
          .json({
            error: error.code,
            message: error.message,
          });
      }

      return res
        .status(500)
        .json({
          error:
            "payment_restart_failed",

          message:
            "Plata nu a putut fi reluată. Te rugăm să încerci din nou.",
        });
    }
  }
);

/* ----------------------------------------------------
   POST /api/user/orders/:orderId/shipments/:shipmentId/pay-deposit
----------------------------------------------------- */
router.post(
  "/:orderId/shipments/:shipmentId/pay-deposit",
  async (req, res) => {
    try {
      const userId =
        req.user.sub;

      const orderId =
        String(
          req.params.orderId ||
            ""
        ).trim();

      const shipmentId =
        String(
          req.params.shipmentId ||
            ""
        ).trim();

      const shipment =
        await prisma.shipment.findFirst({
          where: {
            id:
              shipmentId,

            orderId,

            order: {
              userId,
            },
          },

          select: {
            id:
              true,

            orderId:
              true,

            depositStatus:
              true,

            depositRequestedAmount:
              true,

            depositPaidAmount:
              true,

            depositExpiresAt:
              true,

            depositMeta:
              true,

            stripeDepositSessionId:
              true,

            status:
              true,

            order: {
              select: {
                status:
                  true,
              },
            },
          },
        });

      if (!shipment) {
        return res.status(404).json({
          error:
            "deposit_not_found",

          message:
            "Solicitarea de avans nu a fost găsită.",
        });
      }

      if (
        shipment.depositStatus ===
        "PAID"
      ) {
        return res.status(409).json({
          error:
            "deposit_already_paid",

          message:
            "Avansul a fost deja achitat.",
        });
      }

      /*
       * Comandă/livrare anulată: avansul nu mai poate fi plătit (verificat
       * pe statusul curent din DB; depositStatus rămâne PENDING după
       * anulare).
       */
      const depositBlockReason =
        getDepositBlockReason({
          order:
            shipment.order,
          shipment,
        });

      if (depositBlockReason) {
        return res.status(409).json({
          error:
            `deposit_${depositBlockReason}`,

          message:
            DEPOSIT_BLOCK_MESSAGES[
              depositBlockReason
            ],
        });
      }

      if (
        shipment.depositStatus !==
        "PENDING"
      ) {
        return res.status(409).json({
          error:
            "deposit_not_payable",

          message:
            shipment.depositStatus ===
            "EXPIRED"
              ? "Solicitarea de avans a expirat."
              : "Acest avans nu poate fi achitat în starea actuală.",
        });
      }

      const expired =
        shipment.depositExpiresAt &&
        new Date(
          shipment.depositExpiresAt
        ).getTime() <=
          Date.now();

      if (expired) {
        await prisma.shipment.updateMany({
          where: {
            id:
              shipment.id,

            depositStatus:
              "PENDING",
          },

          data: {
            depositStatus:
              "EXPIRED",

            depositPaymentError:
              "deposit_expired",
          },
        });

        return res.status(409).json({
          error:
            "deposit_expired",

          message:
            "Solicitarea de avans a expirat. Vânzătorul trebuie să trimită o solicitare nouă.",
        });
      }
const payment =
  await createDepositPaymentForShipment({
    shipmentId:
      shipment.id,
  });

if (!payment?.url) {
  return res.status(500).json({
    error:
      "deposit_checkout_missing",

    message:
      "Nu am putut deschide plata avansului.",
  });
}

return res.json({
  ok:
    true,

  shipmentId:
    shipment.id,

  orderId:
    shipment.orderId,

  amount:
    shipment.depositRequestedAmount !=
    null
      ? Number(
          shipment.depositRequestedAmount
        )
      : null,

  provider:
    payment.provider ||
    "stripe",

  checkoutSessionId:
    payment.checkoutSessionId ||
    null,

  url:
    payment.url,
});
    } catch (error) {
      if (
        error instanceof
        DepositPaymentBlockedError
      ) {
        return res.status(409).json({
          error:
            `deposit_${error.code}`,

          message:
            error.message,
        });
      }

      console.error(
        "POST user pay deposit failed:",
        error
      );

      return res.status(500).json({
        error:
          "deposit_payment_open_failed",

        message:
          "Nu am putut deschide plata avansului.",
      });
    }
  }
);

/* ----------------------------------------------------
   POST /api/user/orders/:id/cancel
----------------------------------------------------- */
/*
 * Logica reală de anulare, extrasă ca funcție reutilizabilă -
 * ACEEAȘI logică folosită de ruta HTTP de mai jos ȘI de action
 * registry-ul copilotului (vezi userOrderActions.js), ca să nu
 * existe două implementări care pot diverge. Nu face nimic diferit
 * de ce făcea ruta înainte de extragere - doar mutat, neschimbat.
 */
/*
 * Refund automat după anularea de către client a unei comenzi CARD deja
 * plătite (audit legal: până acum banii rămâneau încasați, fără niciun
 * refund, până la o acțiune manuală de admin).
 *
 * Reutilizează EXACT logica financiară a rutei admin
 * (services/orderRefundService.js): transfer reversal către vendori +
 * refund client + reversal ledger. Idempotent - chei de idempotență
 * dedicate anulării de client; dacă adminul reia ulterior POST
 * /api/admin/orders/:id/refund, suma deja rambursată/reversată e citită
 * din Stripe, deci nu se poate rambursa de două ori.
 *
 * Rulează DUPĂ anularea în DB (shipment-urile sunt deja REFUSED, stocul
 * restaurat): dacă Stripe eșuează, comanda rămâne corect anulată, iar
 * refund-ul rămâne "PENDING" cu urmă în adminNotes pentru procesare
 * manuală. Ordinea inversă ar putea lăsa o comandă activă (posibil
 * expediată) deja rambursată.
 */
async function refundPaidCardOrderAfterUserCancel({
  orderId,
  userId,
}) {
  const appendAdminNote = async (text) => {
    try {
      const current = await prisma.order.findUnique({
        where: { id: orderId },
        select: { adminNotes: true },
      });

      const line = `[${new Date().toISOString()} | client:${userId}] ${text}`;
      const old = String(current?.adminNotes || "").trim();

      await prisma.order.update({
        where: { id: orderId },
        data: {
          adminNotes: old ? `${old}
${line}` : line,
        },
      });
    } catch (noteError) {
      console.error(
        "user cancel refund: adminNotes update failed:",
        noteError
      );
    }
  };

  try {
    const fresh = await prisma.order.findUnique({
      where: { id: orderId },
      include: { shipments: true },
    });

    if (!fresh) {
      return { status: "PENDING", reason: "order_not_found" };
    }

    const result = await refundCardOrderFully({
      order: fresh,
      actor: `client:${userId}`,
      metaKind: "user_cancel_refund",
      source: "CUSTOMER",
      prisma,
    });

    if (result.status === 200) {
      if (result.body?.dbReversalNeedsAttention) {
        await appendAdminNote(
          "Anulare client: plata a fost rambursată în Stripe, dar reversal-ul ledger-ului financiar a eșuat pentru cel puțin un shipment. Reapelați POST /api/admin/orders/:id/refund (idempotent)."
        );
      }

      return { status: result.body?.refundStatus === "pending" ? "PROCESSING" : "REFUNDED" };
    }

    await appendAdminNote(
      `Anulare client: refund automat OPRIT (${result.body?.error || "unknown"}). Necesită refund manual: POST /api/admin/orders/:id/refund.`
    );

    return {
      status: "PENDING",
      reason: result.body?.error || "refund_not_completed",
    };
  } catch (error) {
    console.error(
      "user cancel refund failed:",
      orderId,
      error
    );

    const reason =
      error?.code === "balance_insufficient"
        ? "stripe_reversal_failed"
        : "refund_failed";

    await appendAdminNote(
      `Anulare client: refund automat EȘUAT (${reason}: ${error?.message || "eroare necunoscută"}). Necesită refund manual: POST /api/admin/orders/:id/refund.`
    );

    return { status: "PENDING", reason };
  }
}

export async function cancelOwnOrder({
  userId,
  orderId,
}) {
  const id = String(orderId);

  const o = await prisma.order.findFirst({
    // Pin explicit pe "query" - adiacent anulare/refund comandă.
    relationLoadStrategy: "query",
    where: {
      id,
      userId,
    },

    include: {
      shipments: {
        include: {
          items: {
            select: {
              id: true,
              shipmentId: true,
              productId: true,
              qty: true,
              variantIdSnapshot: true,
            },
          },
        },
      },

      user: true,
    },
  });

  if (!o) {
    return {
      ok: false,
      status: 404,
      error: "not_found",
      message: "Comanda nu a fost găsită.",
    };
  }

  const uiStatus = computeUiStatus(
    o,
    o.shipments
  );

  if (
    !["PENDING", "PROCESSING"].includes(
      uiStatus
    ) ||
    !isOrderCancellable(
      o,
      o.shipments
    )
  ) {
    return {
      ok: false,
      status: 409,
      error: "not_cancellable",
      message:
        "Comanda nu mai poate fi anulată în această etapă.",
    };
  }

  /*
   * Vânzătorul a generat deja AWB-ul (încă activ la curier): clientul nu
   * poate anula singur - anularea ar ascunde AWB-ul (vezi activeAwbGuard.js).
   */
  const awbBlock = await findOrderCancelAwbBlock(prisma, o.shipments, { audience: "client" });
  if (awbBlock) {
    return { ok: false, status: awbBlock.status, error: awbBlock.error, message: awbBlock.message };
  }

  const isCardOrder =
    String(o.paymentMethod || "").toUpperCase() === "CARD";

  /*
   * CARD deja plătit -> după anulare facem refund automat.
   */
  const needsCardRefund =
    isCardOrder &&
    (o.status === "PAID" ||
      Boolean(o.paidAt) ||
      Boolean(o.stripeChargeId));

  /*
   * Avans Stripe deja încasat pe o comandă ramburs: rambursarea
   * avansului rămâne acțiune de admin (POST /api/admin/orders/:id/refund,
   * CAZ 2). La fel ca ruta admin de anulare
   * ("deposit_refund_required_before_cancel"), NU anulăm comanda lăsând
   * avansul încasat fără refund.
   */
  const hasPaidDeposit = o.shipments.some(
    (shipment) =>
      shipment.depositStatus === "PAID"
  );

  if (!isCardOrder && hasPaidDeposit) {
    return {
      ok: false,
      status: 409,
      error: "deposit_refund_required_before_cancel",
      message:
        "Această comandă are un avans plătit online. Pentru anulare și rambursarea avansului, te rugăm să contactezi suportul Artfest.",
    };
  }

  /*
   * CARD încă neplătit: înainte de a elibera stocul, plata nu mai trebuie
   * să poată fi finalizată - toate sesiunile Stripe ale comenzii se închid;
   * o plată reușită sau în curs oprește anularea (services/cardPaymentExpiry.js).
   */
  const unpaidCard = isUnpaidCardOrder(o);

  if (unpaidCard) {
    const blocked = await guardUnpaidCardCancellation({ order: o });
    if (blocked) {
      return { ok: false, ...blocked };
    }
  }

  try {
    await prisma.$transaction(
      async (tx) => {
        // pe rând cu transferul din webhook și cu rambursarea
        await lockOrder(tx, o.id);

        /*
         * Schimbăm condiționat shipment-urile.
         * Astfel doar prima anulare reușește.
         */
        const updated =
          await tx.shipment.updateMany({
            where: {
              orderId: o.id,
              // doar coletele de vânzare (coletul RETURN are flux separat)
              direction: "OUTBOUND",
              status: "PENDING",
            },

            data: {
              status: "REFUSED",
              refusedAt: new Date(),
              cancelReason:
                "Anulată de client",
              cancelReasonNote:
                null,
            },
          });

        if (
          updated.count !==
          o.shipments.length
        ) {
          throw new Error(
            "order_already_changed"
          );
        }

        /*
         * Restaurăm stocul - sursă canonică unică
         * (src/services/stockRestore.js), aceeași folosită și de
         * vendor cancel și admin cancel. Regulă (audit 2026-09-14):
         * doar produse ÎN CONTINUARE stock-tracked (readyQty!==null)
         * aflate în READY/SOLD_OUT - MADE_TO_ORDER/PREORDER nu sunt
         * niciodată atinse.
         */
        const allItems =
          o.shipments.flatMap(
            (shipment) =>
              shipment.items || []
          );

        await restoreStockFromItems(
          tx,
          allItems
        );

        // comandă neplătită anulată: utilizarea codului de reducere se eliberează (idempotent)
        if (unpaidCard) {
          await releaseOrderDiscountCodes(tx, o.id);
        }

        /*
         * Update CONDIȚIONAT de statusul citit la început: dacă webhook-ul
         * Stripe a marcat între timp comanda ca PAID, update-ul nu se
         * potrivește (P2025), tranzacția se derulează înapoi, iar Clientul
         * reîncearcă (acum comanda plătită va fi și rambursată). Altfel,
         * anularea ar fi scris CANCELLED peste o plată deja încasată, fără
         * refund.
         */
        await tx.order.update({
          where: {
            id: o.id,
            status: o.status,
          },

          data: {
            status: "CANCELLED",
          },
        });
      },
      LOCK_TX
    );
  } catch (error) {
    console.error(
      "User cancel order failed:",
      error
    );

    if (
      error?.message ===
        "order_already_changed" ||
      error?.code === "P2025"
    ) {
      return {
        ok: false,
        status: 409,
        error: "order_already_changed",
        message:
          "Comanda a fost deja modificată și nu mai poate fi anulată.",
      };
    }

    return {
      ok: false,
      status: 500,
      error: "order_cancel_failed",
      message:
        "Comanda nu a putut fi anulată.",
    };
  }

  /*
   * Avans COD încă PENDING (link/sesiune Stripe deja create): după
   * anulare nu mai trebuie să poată fi plătit.
   */
  try {
    await expirePendingDepositsForOrder({
      orderId: o.id,
      reason: "order_cancelled",
      prisma,
    });
  } catch (error) {
    console.error(
      "user cancel: expire pending deposits failed:",
      o.id,
      error
    );
  }

  /*
   * Sesiunile Stripe ale unei comenzi CARD neplătite au fost închise ÎNAINTE
   * de anulare (guardUnpaidCardCancellation). O plată pe o sesiune
   * necunoscută rămâne acoperită de webhook (rambursare automată).
   */

  let refund = { status: "NOT_REQUIRED" };

  if (needsCardRefund) {
    refund =
      await refundPaidCardOrderAfterUserCancel({
        orderId: o.id,
        userId,
      });
  }

  try {
    await sendOrderCancelledByUserNotifications({
      orderId: o.id,
      userId,
    });
  } catch (error) {
    console.error(
      "sendOrderCancelledByUserNotifications failed:",
      error
    );
  }

  try {
    const to =
      o.user?.email ||
      o.shippingAddress?.email ||
      null;

    if (to) {
      await sendOrderCancelledByUserEmail({
        to,
        order: o,
      });
    }
  } catch (error) {
    console.error(
      "sendOrderCancelledByUserEmail failed:",
      error
    );
  }

  const message =
    refund.status === "REFUNDED"
      ? "Comanda a fost anulată, iar plata cu cardul a fost rambursată. Suma ajunge în cont în funcție de banca emitentă."
      : refund.status === "PROCESSING"
      ? "Comanda a fost anulată, iar rambursarea plății cu cardul a fost inițiată și este în curs de procesare."
      : refund.status === "PENDING"
      ? "Comanda a fost anulată. Rambursarea plății cu cardul nu a putut fi finalizată automat; echipa Artfest o va procesa manual."
      : null;

  return {
    ok: true,
    orderId: o.id,
    refund,
    message,
  };
}

router.post("/:id/cancel", async (req, res) => {
  const result = await cancelOwnOrder({
    userId: req.user.sub,
    orderId: req.params.id,
  });

  if (!result.ok) {
    return res.status(result.status).json({
      error: result.error,
      message: result.message,
    });
  }

  return res.json({
    ok: true,
    refund: result.refund,
    message: result.message,
  });
});

/* ----------------------------------------------------
   POST /api/user/orders/:id/reorder
----------------------------------------------------- */
router.post(
  "/:id/reorder",
  async (req, res) => {
    const userId =
      req.user.sub;

    const id =
      String(
        req.params.id || ""
      ).trim();

    const order =
      await prisma.order.findFirst({
        // Pin explicit pe "query" - feed direct în coș/preț la reorder.
        relationLoadStrategy:
          "query",

        where: {
          userId,

          OR: [
            {
              id,
            },
            {
              orderNumber:
                id,
            },
          ],
        },

        include: {
          shipments: {
            include: {
              items:
                true,
            },
          },
        },
      });

    if (!order) {
      return res.status(
        404
      ).json({
        error:
          "not_found",

        message:
          "Comanda nu a fost găsită.",
      });
    }

    const allItems =
      order.shipments.flatMap(
        (shipment) =>
          shipment.items ||
          []
      );

    if (!allItems.length) {
      return res.status(
        409
      ).json({
        error:
          "order_has_no_items",

        message:
          "Comanda nu conține produse care pot fi adăugate din nou în coș.",
      });
    }

    const productIds =
      Array.from(
        new Set(
          allItems
            .map(
              (item) =>
                item.productId
            )
            .filter(Boolean)
        )
      );

    const products =
      productIds.length
        ? await prisma.product.findMany({
            where: {
              id: {
                in:
                  productIds,
              },
            },

            select: {
              id:
                true,

              orderMode:
                true,

              availability:
                true,

              readyQty:
                true,

              isActive:
                true,

              isHidden:
                true,

              moderationStatus:
                true,
            },
          })
        : [];

    const productsById =
      new Map(
        products.map(
          (product) => [
            product.id,
            product,
          ]
        )
      );

    let added = 0;
    let skipped = 0;

    for (
      const item of
      allItems
    ) {
      if (
        !item.productId
      ) {
        skipped++;
        continue;
      }

      const product =
        productsById.get(
          item.productId
        );

      /*
       * Nu readăugăm produse șterse,
       * ascunse, neaprobate, epuizate
       * sau disponibile doar prin ofertă.
       */
      if (
        !product ||
        product.isActive !==
          true ||
        product.isHidden ===
          true ||
        product.moderationStatus !==
          "APPROVED" ||
        product.availability ===
          "SOLD_OUT" ||
        String(
          product.orderMode ||
            ""
        ).toUpperCase() ===
          "QUOTE_ONLY"
      ) {
        skipped++;
        continue;
      }

      const qty =
        Math.min(
          99,
          Math.max(
            1,
            Number.parseInt(
              item.qty,
              10
            ) || 1
          )
        );

      const selectedOptions =
        item.selectedOptions &&
        typeof item.selectedOptions ===
          "object" &&
        !Array.isArray(
          item.selectedOptions
        )
          ? item.selectedOptions
          : {};

      const customAnswers =
        item.customAnswers &&
        typeof item.customAnswers ===
          "object" &&
        !Array.isArray(
          item.customAnswers
        )
          ? item.customAnswers
          : {};

          const repeatedGroupAnswers =
  item.repeatedGroupAnswers &&
  typeof item.repeatedGroupAnswers === "object" &&
  !Array.isArray(
    item.repeatedGroupAnswers
  )
    ? item.repeatedGroupAnswers
    : {};

      /*
       * Folosim configurația originală.
       *
       * Pentru comenzile vechi care nu aveau
       * configurationKey, folosim id-ul liniei
       * ca identificator stabil, ca să nu unim
       * accidental două personalizări diferite.
       */
      const configurationKey =
        String(
          item.configurationKey ||
            ""
        ).trim() ||
        `reorder:${item.id}`;

      const existing =
        await prisma.cartItem.findUnique({
          where: {
            userId_productId_configurationKey:
              {
                userId,

                productId:
                  item.productId,

                configurationKey,
              },
          },

          select: {
            qty:
              true,
          },
        });

      const currentQty =
        Number(
          existing?.qty ||
            0
        );

      const nextQty =
        Math.min(
          99,
          currentQty +
            qty
        );

      /*
       * Verificăm stocul total al produsului
       * din toate configurațiile din coș.
       */
      if (
        product.readyQty !=
        null
      ) {
        const cartProductQty =
          await prisma.cartItem.aggregate({
            where: {
              userId,

              productId:
                item.productId,
            },

            _sum: {
              qty:
                true,
            },
          });

        const currentProductQty =
          Number(
            cartProductQty
              ?._sum?.qty ||
              0
          );

        const stockLimit =
          Math.max(
            0,
            Number(
              product.readyQty ||
                0
            )
          );

        if (
          currentProductQty +
            qty >
          stockLimit
        ) {
          skipped++;
          continue;
        }
      }

      await prisma.cartItem.upsert({
        where: {
          userId_productId_configurationKey:
            {
              userId,

              productId:
                item.productId,

              configurationKey,
            },
        },

        update: {
  qty: nextQty,

  selectedOptions,

  customAnswers,

  repeatedGroupAnswers,
},

       create: {
  userId,

  productId:
    item.productId,

  qty,

  selectedOptions,

  customAnswers,

  repeatedGroupAnswers,

  configurationKey,
},
      });

      added++;
    }

    if (
      added === 0
    ) {
      return res.status(
        409
      ).json({
        error:
          "no_items_reordered",

        message:
          "Produsele din această comandă nu mai sunt disponibile în forma comandată.",

        added,
        skipped,
      });
    }

    return res.json({
      ok:
        true,

      added,

      skipped,

      message:
        skipped > 0
          ? `${added} produse au fost adăugate în coș, iar ${skipped} au fost omise deoarece nu mai sunt disponibile.`
          : "Produsele au fost adăugate din nou în coș.",
    });
  }
);
export default router;
