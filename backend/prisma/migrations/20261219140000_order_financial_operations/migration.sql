-- Operațiuni financiare per comandă. Aditivă: 3 tabele noi; nicio coloană sau înregistrare existentă nu se modifică.

-- Intenția de transfer, salvată ÎNAINTE de apelul Stripe. Un rând INTENT / UNKNOWN blochează rambursarea.
CREATE TABLE "OrderTransfer" (
  "id"               TEXT PRIMARY KEY,
  "orderId"          TEXT NOT NULL REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "vendorId"         TEXT NOT NULL REFERENCES "Vendor"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "stripeChargeId"   VARCHAR(255) NOT NULL,
  "stripeTransferId" VARCHAR(255),
  "idempotencyKey"   VARCHAR(255) NOT NULL,
  "status"           VARCHAR(20)  NOT NULL DEFAULT 'INTENT'
                     CHECK ("status" IN ('INTENT','UNKNOWN','CREATED','FAILED')),
  "amountCents"      INTEGER NOT NULL CHECK ("amountCents" > 0),
  "currency"         VARCHAR(8) NOT NULL,
  "error"            TEXT,
  "createdAt"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"        TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX "OrderTransfer_stripeTransferId_key" ON "OrderTransfer"("stripeTransferId");
CREATE UNIQUE INDEX "OrderTransfer_idempotencyKey_key" ON "OrderTransfer"("idempotencyKey");
CREATE UNIQUE INDEX "OrderTransfer_order_vendor_charge_key" ON "OrderTransfer"("orderId","vendorId","stripeChargeId");

-- Operațiunea de rambursare: aceeași pentru Admin, client, webhook și Stripe Dashboard.
CREATE TABLE "OrderRefund" (
  "id"               TEXT PRIMARY KEY,
  "orderId"          TEXT NOT NULL REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "stripeChargeId"   VARCHAR(255) NOT NULL,
  "stripeRefundId"   VARCHAR(255),
  "idempotencyKey"   VARCHAR(255) NOT NULL,
  "scope"            VARCHAR(20) NOT NULL CHECK ("scope" IN ('FULL','PARTIAL')),
  "source"           VARCHAR(20) NOT NULL CHECK ("source" IN ('ADMIN','CUSTOMER','WEBHOOK','STRIPE_DASHBOARD')),
  "status"           VARCHAR(20) NOT NULL DEFAULT 'STARTED'
                     CHECK ("status" IN ('STARTED','RECOVERING','REFUNDING','PENDING','BLOCKED','SUCCEEDED','FAILED','CANCELLED')),
  "amountCents"      INTEGER NOT NULL CHECK ("amountCents" > 0),
  "currency"         VARCHAR(8) NOT NULL,
  "blockCode"        VARCHAR(64),
  "error"            TEXT,
  "actorId"          TEXT,
  "createdAt"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"        TIMESTAMP(3) NOT NULL,
  "completedAt"      TIMESTAMP(3)
);
CREATE UNIQUE INDEX "OrderRefund_stripeRefundId_key" ON "OrderRefund"("stripeRefundId");
CREATE UNIQUE INDEX "OrderRefund_idempotencyKey_key" ON "OrderRefund"("idempotencyKey");
CREATE INDEX "OrderRefund_orderId_idx" ON "OrderRefund"("orderId");
-- cel mult o rambursare activă per comandă, indiferent de numărul de instanțe backend
CREATE UNIQUE INDEX "OrderRefund_one_active_per_order" ON "OrderRefund"("orderId")
  WHERE "status" IN ('STARTED','RECOVERING','REFUNDING','PENDING','BLOCKED');

-- Suma recuperată de la fiecare vânzător, pentru reluare exactă dacă rambursarea clientului eșuează.
CREATE TABLE "OrderTransferReversal" (
  "id"               TEXT PRIMARY KEY,
  "refundId"         TEXT NOT NULL REFERENCES "OrderRefund"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "stripeTransferId" VARCHAR(255) NOT NULL,
  "stripeReversalId" VARCHAR(255),
  "idempotencyKey"   VARCHAR(255) NOT NULL,
  "status"           VARCHAR(20) NOT NULL DEFAULT 'INTENT'
                     CHECK ("status" IN ('INTENT','UNKNOWN','SUCCEEDED','INSUFFICIENT_FUNDS','FAILED')),
  "amountCents"      INTEGER NOT NULL CHECK ("amountCents" > 0),
  "error"            TEXT,
  "createdAt"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"        TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX "OrderTransferReversal_stripeReversalId_key" ON "OrderTransferReversal"("stripeReversalId");
CREATE UNIQUE INDEX "OrderTransferReversal_idempotencyKey_key" ON "OrderTransferReversal"("idempotencyKey");
CREATE UNIQUE INDEX "OrderTransferReversal_refund_transfer_key" ON "OrderTransferReversal"("refundId","stripeTransferId");
