ALTER TABLE "WalletMovement" ADD COLUMN "clientRequestId" TEXT, ADD COLUMN "createdBy" TEXT;
ALTER TABLE "YastasOperation" ADD COLUMN "clientRequestId" TEXT;
ALTER TABLE "YastasSettlement" ADD COLUMN "clientRequestId" TEXT;
ALTER TABLE "YastasWalletTransfer" ADD COLUMN "clientRequestId" TEXT;
CREATE UNIQUE INDEX "WalletMovement_clientRequestId_key" ON "WalletMovement"("clientRequestId");
CREATE UNIQUE INDEX "YastasOperation_clientRequestId_key" ON "YastasOperation"("clientRequestId");
CREATE UNIQUE INDEX "YastasSettlement_clientRequestId_key" ON "YastasSettlement"("clientRequestId");
CREATE UNIQUE INDEX "YastasWalletTransfer_clientRequestId_key" ON "YastasWalletTransfer"("clientRequestId");
