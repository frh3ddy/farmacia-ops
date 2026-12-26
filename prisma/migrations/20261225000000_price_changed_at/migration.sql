-- Since when a mapping has had its price. Existing rows stay null (unknown): no default, no backfill.
ALTER TABLE "CatalogMapping" ADD COLUMN "priceChangedAt" TIMESTAMP(3);

-- Every writer of priceCents (app, sync, migration, raw SQL) goes through here.
CREATE FUNCTION catalog_mapping_price_changed() RETURNS trigger AS $$
BEGIN
  -- A price going to or from "none" has no known date.
  NEW."priceChangedAt" := CASE WHEN OLD."priceCents" IS NOT NULL AND NEW."priceCents" IS NOT NULL THEN now() AT TIME ZONE 'UTC' END;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER catalog_mapping_price_changed
  BEFORE UPDATE OF "priceCents" ON "CatalogMapping"
  FOR EACH ROW WHEN (OLD."priceCents" IS DISTINCT FROM NEW."priceCents")
  EXECUTE FUNCTION catalog_mapping_price_changed();
