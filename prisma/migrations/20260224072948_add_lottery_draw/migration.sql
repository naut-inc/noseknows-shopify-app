-- CreateTable
CREATE TABLE "LotteryDraw" (
    "id" TEXT NOT NULL,
    "dropId" TEXT NOT NULL,
    "quotaRequested" INTEGER NOT NULL,
    "winnersSelected" INTEGER NOT NULL,
    "totalApplicants" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'completed',
    "drawnAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LotteryDraw_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "LotteryDraw_dropId_key" ON "LotteryDraw"("dropId");

-- CreateIndex
CREATE INDEX "LotteryDraw_status_idx" ON "LotteryDraw"("status");
