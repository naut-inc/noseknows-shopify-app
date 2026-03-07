-- CreateTable
CREATE TABLE "PurchaseRecord" (
    "id" TEXT NOT NULL,
    "shopifyCustomerId" TEXT NOT NULL,
    "shopifyOrderId" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "dropId" TEXT NOT NULL,
    "purchasedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PurchaseRecord_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PurchaseRecord_shopifyOrderId_key" ON "PurchaseRecord"("shopifyOrderId");

-- CreateIndex
CREATE INDEX "PurchaseRecord_shopifyCustomerId_idx" ON "PurchaseRecord"("shopifyCustomerId");

-- CreateIndex
CREATE INDEX "PurchaseRecord_dropId_idx" ON "PurchaseRecord"("dropId");

-- AlterTable: Add day column to LotteryDraw
ALTER TABLE "LotteryDraw" ADD COLUMN "day" INTEGER NOT NULL DEFAULT 1;

-- DropIndex: Remove old unique constraint on dropId only
DROP INDEX "LotteryDraw_dropId_key";

-- CreateIndex: New composite unique constraint on [dropId, day]
CREATE UNIQUE INDEX "LotteryDraw_dropId_day_key" ON "LotteryDraw"("dropId", "day");
