-- #21: non-medication product info (medida, estéril, piezas; marca reuses labId)
-- and building a product's name from parts instead of editing it directly.
CREATE TYPE "NameMode" AS ENUM ('WHOLE', 'PARTS');

ALTER TABLE "Product" ADD COLUMN "size" TEXT;
ALTER TABLE "Product" ADD COLUMN "isSterile" BOOLEAN;
ALTER TABLE "Product" ADD COLUMN "pieces" INTEGER;
ALTER TABLE "Product" ADD COLUMN "nameMode" "NameMode" NOT NULL DEFAULT 'WHOLE';
ALTER TABLE "Product" ADD COLUMN "baseName" TEXT;
ALTER TABLE "Product" ADD COLUMN "nameParts" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
