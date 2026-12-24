-- Conteo general: link every count adjustment to its count, and keep the choice made at the end.
-- Existing counts keep canAffectProfit = false (their recounted adjustments can't be traced).
ALTER TABLE "StockCount"
  ADD COLUMN "affectsProfit" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "canAffectProfit" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "uncountedAtEnd" JSONB;

ALTER TABLE "InventoryAdjustment" ADD COLUMN "stockCountId" TEXT;
CREATE INDEX "InventoryAdjustment_stockCountId_idx" ON "InventoryAdjustment"("stockCountId");
ALTER TABLE "InventoryAdjustment" ADD CONSTRAINT "InventoryAdjustment_stockCountId_fkey"
  FOREIGN KEY ("stockCountId") REFERENCES "StockCount"("id") ON DELETE SET NULL ON UPDATE CASCADE;
