-- The list and the phone's sync carry each medicine's definition and generated name, so
-- editing a definition, its ingredients or an ingredient's name must re-stamp the products
-- that use it (product_touch, see 20261102120000_product_change_stamp). Only a real change.
CREATE FUNCTION medication_definition_touch_products() RETURNS trigger AS $$
BEGIN
  PERFORM product_touch(ARRAY(SELECT id FROM "Product" WHERE "medicationDefinitionId" = NEW.id));
  RETURN NULL;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER medication_definition_touch_products AFTER UPDATE ON "MedicationDefinition"
  FOR EACH ROW WHEN (OLD.* IS DISTINCT FROM NEW.*) EXECUTE FUNCTION medication_definition_touch_products();

CREATE FUNCTION medication_ingredient_touch_products() RETURNS trigger AS $$
BEGIN
  PERFORM product_touch(ARRAY(
    SELECT id FROM "Product"
    WHERE "medicationDefinitionId" IN (CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD."medicationDefinitionId" END,
                                       CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE NEW."medicationDefinitionId" END)
  ));
  RETURN NULL;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER medication_ingredient_touch_products AFTER INSERT OR UPDATE OR DELETE ON "MedicationDefinitionIngredient"
  FOR EACH ROW EXECUTE FUNCTION medication_ingredient_touch_products();

CREATE FUNCTION active_ingredient_touch_products() RETURNS trigger AS $$
BEGIN
  PERFORM product_touch(ARRAY(
    SELECT p.id FROM "Product" p
    JOIN "MedicationDefinitionIngredient" i ON i."medicationDefinitionId" = p."medicationDefinitionId"
    WHERE i."activeIngredientId" = NEW.id
  ));
  RETURN NULL;
END $$ LANGUAGE plpgsql;

-- The name is what a row shows; aliases only help matching.
CREATE TRIGGER active_ingredient_touch_products AFTER UPDATE OF name ON "ActiveIngredient"
  FOR EACH ROW WHEN (OLD.name IS DISTINCT FROM NEW.name) EXECUTE FUNCTION active_ingredient_touch_products();
