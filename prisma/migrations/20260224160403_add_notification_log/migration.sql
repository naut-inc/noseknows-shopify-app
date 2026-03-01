-- CreateTable
CREATE TABLE "NotificationLog" (
    "id" TEXT NOT NULL,
    "shopifyCustomerId" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "dropId" TEXT NOT NULL,
    "drawId" TEXT NOT NULL,
    "notificationType" TEXT NOT NULL,
    "customerState" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "errorMessage" TEXT,
    "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "NotificationLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "NotificationLog_drawId_idx" ON "NotificationLog"("drawId");

-- CreateIndex
CREATE INDEX "NotificationLog_shopifyCustomerId_idx" ON "NotificationLog"("shopifyCustomerId");

-- CreateIndex
CREATE INDEX "NotificationLog_status_idx" ON "NotificationLog"("status");
