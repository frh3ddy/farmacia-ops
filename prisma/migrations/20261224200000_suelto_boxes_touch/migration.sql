-- A suelto's row shows the boxes behind it, and a box's alert counts its sueltos'
-- sales: a change on one side re-sends the other to the phones (product_touch).

-- A box's stock at a store: its sueltos there.
CREATE FUNCTION box_stock_touch_sueltos() RETURNS trigger AS $$
BEGIN
  PERFORM product_touch(ARRAY(
    SELECT "looseProductId" FROM "ProductLooseLink"
     WHERE (TG_OP <> 'DELETE' AND "boxProductId" = NEW."productId" AND "locationId" = NEW."locationId")
        OR (TG_OP <> 'INSERT' AND "boxProductId" = OLD."productId" AND "locationId" = OLD."locationId")));
  RETURN NULL;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER inventory_touch_sueltos AFTER INSERT OR UPDATE OR DELETE ON "Inventory"
  FOR EACH ROW EXECUTE FUNCTION box_stock_touch_sueltos();

-- A suelto's sales stats: its boxes there.
CREATE FUNCTION suelto_stats_touch_boxes() RETURNS trigger AS $$
BEGIN
  PERFORM product_touch(ARRAY(
    SELECT "boxProductId" FROM "ProductLooseLink" WHERE "looseProductId" = NEW."productId" AND "locationId" = NEW."locationId"));
  RETURN NULL;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER product_stock_stats_insert_touch_boxes AFTER INSERT ON "ProductStockStats"
  FOR EACH ROW EXECUTE FUNCTION suelto_stats_touch_boxes();
CREATE TRIGGER product_stock_stats_update_touch_boxes AFTER UPDATE ON "ProductStockStats"
  FOR EACH ROW WHEN (
    (OLD."windowDays", OLD."unitsSold", OLD."weeksWithSales", OLD."lastSoldAt")
    IS DISTINCT FROM (NEW."windowDays", NEW."unitsSold", NEW."weeksWithSales", NEW."lastSoldAt")
  ) EXECUTE FUNCTION suelto_stats_touch_boxes();

-- A link made, moved or removed: both products (the older box-only trigger goes).
DROP TRIGGER loose_link_touch_box ON "ProductLooseLink";
DROP FUNCTION loose_link_touch_box();

CREATE FUNCTION loose_link_touch_products() RETURNS trigger AS $$
BEGIN
  IF TG_OP <> 'DELETE' THEN
    PERFORM product_touch(ARRAY[NEW."boxProductId", NEW."looseProductId"]);
  END IF;
  IF TG_OP <> 'INSERT' THEN
    PERFORM product_touch(ARRAY[OLD."boxProductId", OLD."looseProductId"]);
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER loose_link_touch_products AFTER INSERT OR UPDATE OR DELETE ON "ProductLooseLink"
  FOR EACH ROW EXECUTE FUNCTION loose_link_touch_products();

-- A box's pieces per box, or whether stores list it: its sueltos.
CREATE FUNCTION box_pieces_touch_sueltos() RETURNS trigger AS $$
BEGIN
  PERFORM product_touch(ARRAY(SELECT "looseProductId" FROM "ProductLooseLink" WHERE "boxProductId" = NEW.id));
  RETURN NULL;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER box_pieces_touch_sueltos AFTER UPDATE OF quantity, "isDiscontinued", "tracksInventory", "soldOnlyAtLocationId" ON "Product"
  FOR EACH ROW WHEN (
    (OLD.quantity, OLD."isDiscontinued", OLD."tracksInventory", OLD."soldOnlyAtLocationId")
    IS DISTINCT FROM (NEW.quantity, NEW."isDiscontinued", NEW."tracksInventory", NEW."soldOnlyAtLocationId")
  ) EXECUTE FUNCTION box_pieces_touch_sueltos();
