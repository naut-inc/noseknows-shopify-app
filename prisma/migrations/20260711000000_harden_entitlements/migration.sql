-- Lottery applications can be created before Shopify returns a customer ID.
ALTER TABLE "LotteryApply"
  ALTER COLUMN "shopifyCustomerId" DROP NOT NULL,
  ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "drawId" TEXT,
  ADD COLUMN "wonAt" TIMESTAMP(3),
  ADD COLUMN "selectionCommittedAt" TIMESTAMP(3),
  ADD COLUMN "purchaseExpiresAt" TIMESTAMP(3),
  ADD COLUMN "weightTarget" INTEGER,
  ADD COLUMN "weightDelta" INTEGER,
  ADD COLUMN "processingAttempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "applicationLeaseToken" TEXT,
  ADD COLUMN "applicationLeaseUntil" TIMESTAMP(3),
  ADD COLUMN "notificationStatus" TEXT,
  ADD COLUMN "notificationReadyAt" TIMESTAMP(3),
  ADD COLUMN "lastError" TEXT;

ALTER TABLE "LotteryDraw"
  ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "isFinalDay" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "completedAt" TIMESTAMP(3),
  ADD COLUMN "leaseToken" TEXT,
  ADD COLUMN "leaseUntil" TIMESTAMP(3),
  ADD COLUMN "lastError" TEXT,
  ADD COLUMN "algorithmVersion" TEXT NOT NULL DEFAULT 'weighted-v2',
  ADD COLUMN "randomSeed" TEXT,
  ADD COLUMN "eligibleSnapshotHash" TEXT;

ALTER TABLE "LotteryDraw"
  ADD COLUMN "selectionFinalizedAt" TIMESTAMP(3),
  ADD COLUMN "initialSelectionCount" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "PurchaseRecord"
  ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "status" TEXT NOT NULL DEFAULT 'processing',
  ADD COLUMN "entitlementId" TEXT,
  ADD COLUMN "fragment" TEXT,
  ADD COLUMN "weightBonus" INTEGER,
  ADD COLUMN "targetWeight" INTEGER,
  ADD COLUMN "attemptCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "penaltyCleanupRequired" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "penaltyReconciledAt" TIMESTAMP(3),
  ADD COLUMN "completedAt" TIMESTAMP(3),
  ADD COLUMN "lastError" TEXT;

-- Existing purchase rows predate processing states and are already complete.
UPDATE "PurchaseRecord"
SET "status" = 'completed', "completedAt" = "purchasedAt";

CREATE TABLE "LineIdentity" (
  "id" TEXT NOT NULL,
  "lineUserId" TEXT NOT NULL,
  "shopifyCustomerId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "LineIdentity_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "BackfillJob" (
  "id" TEXT NOT NULL,
  "sourceApplicationId" TEXT NOT NULL,
  "replacementApplicationId" TEXT,
  "drawId" TEXT NOT NULL,
  "dropId" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "attemptCount" INTEGER NOT NULL DEFAULT 0,
  "revocationAttemptCount" INTEGER NOT NULL DEFAULT 0,
  "leaseToken" TEXT,
  "leaseUntil" TIMESTAMP(3),
  "lastError" TEXT,
  "randomSeed" TEXT,
  "eligibleSnapshotHash" TEXT,
  "replacementNotificationState" TEXT NOT NULL DEFAULT 'not_ready',
  "replacementNotificationToken" TEXT,
  "replacementNotificationCommittedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "completedAt" TIMESTAMP(3),
  CONSTRAINT "BackfillJob_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "WebhookInbox" (
  "id" TEXT NOT NULL,
  "shop" TEXT NOT NULL,
  "webhookId" TEXT NOT NULL,
  "topic" TEXT NOT NULL,
  "payload" JSONB NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "attemptCount" INTEGER NOT NULL DEFAULT 0,
  "leaseToken" TEXT,
  "leaseUntil" TIMESTAMP(3),
  "lastError" TEXT,
  "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "completedAt" TIMESTAMP(3),
  CONSTRAINT "WebhookInbox_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "NotificationAttempt" (
  "id" TEXT NOT NULL,
  "eventKey" TEXT NOT NULL,
  "shopifyCustomerId" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "dropId" TEXT NOT NULL,
  "drawId" TEXT,
  "channel" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "providerKey" TEXT NOT NULL,
  "attemptCount" INTEGER NOT NULL DEFAULT 0,
  "lastError" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "sentAt" TIMESTAMP(3),
  CONSTRAINT "NotificationAttempt_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CustomerCommerceState" (
  "shopifyCustomerId" TEXT NOT NULL,
  "baseWeight" INTEGER NOT NULL,
  "legacyPurchasedDropIds" JSONB NOT NULL DEFAULT '[]',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CustomerCommerceState_pkey" PRIMARY KEY ("shopifyCustomerId")
);

CREATE TABLE "WeightEvent" (
  "id" TEXT NOT NULL,
  "eventKey" TEXT NOT NULL,
  "shopifyCustomerId" TEXT NOT NULL,
  "delta" INTEGER NOT NULL,
  "kind" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "WeightEvent_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "PaidOrderFact" (
  "id" TEXT NOT NULL,
  "shop" TEXT NOT NULL,
  "shopifyOrderId" TEXT NOT NULL,
  "shopifyCustomerId" TEXT NOT NULL,
  "productIds" JSONB NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PaidOrderFact_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ManualReview" (
  "id" TEXT NOT NULL,
  "eventKey" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "severity" TEXT NOT NULL DEFAULT 'high',
  "status" TEXT NOT NULL DEFAULT 'open',
  "shopifyCustomerId" TEXT,
  "shopifyOrderId" TEXT,
  "dropId" TEXT,
  "details" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "resolvedAt" TIMESTAMP(3),
  CONSTRAINT "ManualReview_pkey" PRIMARY KEY ("id")
);

-- Preserve the immutable fact that these rows already consumed an original
-- draw slot, regardless of their current purchase/expiry lifecycle state.
UPDATE "LotteryApply"
SET "selectionCommittedAt" = COALESCE("wonAt", "updatedAt")
WHERE "drawId" IS NOT NULL
  AND "status" IN (
    'winner_processing', 'won', 'purchase_processing', 'purchased',
    'expiring', 'expired'
  );

-- Legacy applications had no drawId column. Never auto-resume an ambiguous
-- partial draw until operations explicitly reconcile its selected rows.
UPDATE "LotteryDraw"
SET "status" = 'legacy_manual_review',
    "lastError" = 'LEGACY_DRAW_REQUIRES_SELECTION_RECONCILIATION'
WHERE "status" <> 'completed';

UPDATE "LotteryDraw"
SET "selectionFinalizedAt" = COALESCE("completedAt", "drawnAt"),
    "initialSelectionCount" = "winnersSelected"
WHERE "status" = 'completed';

-- Email changes could produce duplicate rows for the same Shopify customer.
-- Preserve duplicates for audit but remove them from automatic eligibility.
WITH ranked AS (
  SELECT "id", ROW_NUMBER() OVER (
    PARTITION BY "shopifyCustomerId", "dropId"
    ORDER BY "appliedAt", "id"
  ) AS rn
  FROM "LotteryApply"
  WHERE "shopifyCustomerId" IS NOT NULL
)
UPDATE "LotteryApply" AS target
SET "shopifyCustomerId" = NULL,
    "status" = 'duplicate_manual_review',
    "lastError" = 'LEGACY_DUPLICATE_CUSTOMER_DROP'
FROM ranked
WHERE target."id" = ranked."id" AND ranked.rn > 1;

CREATE UNIQUE INDEX "LineIdentity_lineUserId_key" ON "LineIdentity"("lineUserId");
CREATE UNIQUE INDEX "LineIdentity_shopifyCustomerId_key" ON "LineIdentity"("shopifyCustomerId");
CREATE UNIQUE INDEX "BackfillJob_sourceApplicationId_key" ON "BackfillJob"("sourceApplicationId");
CREATE UNIQUE INDEX "BackfillJob_replacementApplicationId_key" ON "BackfillJob"("replacementApplicationId");
CREATE INDEX "BackfillJob_dropId_status_idx" ON "BackfillJob"("dropId", "status");
CREATE INDEX "BackfillJob_drawId_status_idx" ON "BackfillJob"("drawId", "status");
CREATE INDEX "BackfillJob_status_leaseUntil_idx" ON "BackfillJob"("status", "leaseUntil");
CREATE UNIQUE INDEX "WebhookInbox_shop_webhookId_key" ON "WebhookInbox"("shop", "webhookId");
CREATE INDEX "WebhookInbox_status_leaseUntil_idx" ON "WebhookInbox"("status", "leaseUntil");
CREATE UNIQUE INDEX "NotificationAttempt_eventKey_key" ON "NotificationAttempt"("eventKey");
CREATE UNIQUE INDEX "PurchaseRecord_entitlementId_key" ON "PurchaseRecord"("entitlementId");
CREATE UNIQUE INDEX "PaidOrderFact_shopifyOrderId_key" ON "PaidOrderFact"("shopifyOrderId");
CREATE INDEX "PaidOrderFact_shopifyCustomerId_status_idx" ON "PaidOrderFact"("shopifyCustomerId", "status");
CREATE UNIQUE INDEX "ManualReview_eventKey_key" ON "ManualReview"("eventKey");
CREATE INDEX "ManualReview_status_createdAt_idx" ON "ManualReview"("status", "createdAt");
CREATE UNIQUE INDEX "WeightEvent_eventKey_key" ON "WeightEvent"("eventKey");
CREATE INDEX "WeightEvent_shopifyCustomerId_createdAt_idx" ON "WeightEvent"("shopifyCustomerId", "createdAt");
CREATE INDEX "NotificationAttempt_status_updatedAt_idx" ON "NotificationAttempt"("status", "updatedAt");
CREATE INDEX "NotificationAttempt_shopifyCustomerId_dropId_idx" ON "NotificationAttempt"("shopifyCustomerId", "dropId");
CREATE INDEX "LotteryApply_drawId_status_idx" ON "LotteryApply"("drawId", "status");
CREATE INDEX "LotteryApply_drawId_selectionCommittedAt_idx" ON "LotteryApply"("drawId", "selectionCommittedAt");
CREATE UNIQUE INDEX "LotteryApply_shopifyCustomerId_dropId_key" ON "LotteryApply"("shopifyCustomerId", "dropId");
CREATE INDEX "LotteryApply_status_purchaseExpiresAt_idx" ON "LotteryApply"("status", "purchaseExpiresAt");
CREATE INDEX "LotteryApply_status_applicationLeaseUntil_idx" ON "LotteryApply"("status", "applicationLeaseUntil");
CREATE INDEX "PurchaseRecord_status_idx" ON "PurchaseRecord"("status");

ALTER TABLE "LotteryApply"
  ADD CONSTRAINT "LotteryApply_drawId_fkey"
  FOREIGN KEY ("drawId") REFERENCES "LotteryDraw"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "BackfillJob"
  ADD CONSTRAINT "BackfillJob_sourceApplicationId_fkey"
  FOREIGN KEY ("sourceApplicationId") REFERENCES "LotteryApply"("id")
  ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "BackfillJob_replacementApplicationId_fkey"
  FOREIGN KEY ("replacementApplicationId") REFERENCES "LotteryApply"("id")
  ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT "BackfillJob_drawId_fkey"
  FOREIGN KEY ("drawId") REFERENCES "LotteryDraw"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
