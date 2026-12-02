-- #21: a product's extra and retired barcodes; the main code stays in Product.gtin.
ALTER TABLE "Product" ADD COLUMN "gtinSince" TIMESTAMP(3);

CREATE TYPE "BarcodeKind" AS ENUM ('EXTRA', 'RETIRED');

CREATE TABLE "ProductBarcode" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "kind" "BarcodeKind" NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "retiredAt" TIMESTAMP(3),
    CONSTRAINT "ProductBarcode_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ProductBarcode_productId_code_key" ON "ProductBarcode"("productId", "code");
CREATE INDEX "ProductBarcode_code_idx" ON "ProductBarcode"("code");
ALTER TABLE "ProductBarcode" ADD CONSTRAINT "ProductBarcode_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A barcode change reaches the phones' sync like any other product change.
CREATE TRIGGER product_barcode_touch_product AFTER INSERT OR UPDATE OR DELETE ON "ProductBarcode"
  FOR EACH ROW EXECUTE FUNCTION product_touch_from_child();
