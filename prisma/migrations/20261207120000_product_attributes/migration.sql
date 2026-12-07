-- #21 6c: free-form product attributes and per-category suggested keys.
CREATE TABLE "ProductAttribute" (
    "productId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    CONSTRAINT "ProductAttribute_pkey" PRIMARY KEY ("productId", "key")
);
ALTER TABLE "ProductAttribute" ADD CONSTRAINT "ProductAttribute_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "CategoryAttributeKey" (
    "categoryId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    CONSTRAINT "CategoryAttributeKey_pkey" PRIMARY KEY ("categoryId", "key")
);
ALTER TABLE "CategoryAttributeKey" ADD CONSTRAINT "CategoryAttributeKey_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "Category"("id") ON DELETE CASCADE ON UPDATE CASCADE;
