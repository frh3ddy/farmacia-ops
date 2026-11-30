import { assert } from 'riteway/vitest';
import { ProductsService } from './products.service';

/** A Square item as Square returns it: two variations, sold at two stores, with a custom attribute. */
const item = () => ({
  type: 'ITEM',
  id: 'ITEM-1',
  version: BigInt(9),
  presentAtAllLocations: false,
  presentAtLocationIds: ['SQ-CENTRO', 'SQ-NORTE'],
  customAttributeValues: { marca: { name: 'Marca', stringValue: 'Genérico' } },
  itemData: {
    name: 'Viejo',
    description: 'Descripción vieja',
    descriptionHtml: '<p>Descripción vieja</p>',
    descriptionPlaintext: 'Descripción vieja',
    imageIds: ['IMG-1'],
    variations: [
      { type: 'ITEM_VARIATION', id: 'VAR-1', itemVariationData: { itemId: 'ITEM-1', name: 'Regular', sku: 'OLD', upc: '111111111111' } },
      { type: 'ITEM_VARIATION', id: 'VAR-2', itemVariationData: { itemId: 'ITEM-1', name: 'Otra', sku: 'SIB', upc: '222222222222' } },
    ],
  },
});

/** The service over a recorded Square client holding that item. */
function productsWithSquare() {
  const products = new ProductsService({} as any);
  const get = vi.fn(async ({ objectId }: { objectId: string }) =>
    objectId === 'ITEM-1'
      ? { object: item() }
      : { object: { type: 'ITEM_VARIATION', id: objectId, itemVariationData: { itemId: objectId === 'VAR-ELSEWHERE' ? 'ITEM-2' : 'ITEM-1' } } },
  );
  const upsert = vi.fn().mockResolvedValue({});
  products['squareClient'] = { catalog: { object: { get, upsert } } } as any;
  return { products, upsert };
}

describe('ProductsService.updateItemInSquare', () => {
  test('every field changed', async () => {
    const { products, upsert } = productsWithSquare();
    await products.updateItemInSquare(['VAR-1'], { name: 'Nuevo', description: 'Descripción nueva', sku: 'NEW', upc: '333333333333' });

    const base = item();
    const { descriptionPlaintext, ...baseData } = base.itemData;
    assert({
      given: 'a new name, description, SKU and barcode for the variation of an item with a sibling',
      should: "send the item back as Square returned it, with the description as HTML (which Square keeps over description), without the server-made plaintext, and only that variation's SKU and barcode changed",
      actual: upsert.mock.calls[0][0].object,
      expected: {
        ...base,
        itemData: {
          ...baseData,
          name: 'Nuevo',
          description: 'Descripción nueva',
          descriptionHtml: '<p>Descripción nueva</p>',
          variations: [
            { ...base.itemData.variations[0], itemVariationData: { ...base.itemData.variations[0].itemVariationData, sku: 'NEW', upc: '333333333333' } },
            base.itemData.variations[1],
          ],
        },
      },
    });
  });

  test('only some fields', async () => {
    const { products, upsert } = productsWithSquare();
    await products.updateItemInSquare(['VAR-1'], { name: 'Nuevo' });

    const base = item();
    assert({
      given: 'a new name alone',
      should: 'leave the description, SKU and barcode as they were',
      actual: upsert.mock.calls[0][0].object,
      expected: { ...base, itemData: { ...base.itemData, name: 'Nuevo' } },
    });
  });

  test('fields cleared', async () => {
    const { products, upsert } = productsWithSquare();
    await products.updateItemInSquare(['VAR-1'], { description: null, sku: null, upc: null });

    const { description, descriptionHtml, descriptionPlaintext, ...itemData } = item().itemData;
    const [first, second] = itemData.variations;
    const { sku, upc, ...firstData } = first.itemVariationData;
    assert({
      given: 'a cleared description, SKU and barcode',
      should: 'omit them (the description in all its forms) from the item and the variation, which is how Square clears them',
      actual: upsert.mock.calls[0][0].object,
      expected: { ...item(), itemData: { ...itemData, variations: [{ ...first, itemVariationData: firstData }, second] } },
    });
  });

  test('one item behind several variations', async () => {
    const { products, upsert } = productsWithSquare();
    await products.updateItemInSquare(['VAR-1', 'VAR-1', 'VAR-2'], { name: 'Nuevo' });

    assert({
      given: 'a product mapped to two variations of the same item, one of them twice',
      should: 'save the item once',
      actual: upsert.mock.calls.length,
      expected: 1,
    });
  });

  test('a description with markup characters and lines', async () => {
    const { products, upsert } = productsWithSquare();
    await products.updateItemInSquare(['VAR-1'], { description: 'A & B <x>\nOtra línea' });

    assert({
      given: 'a description with &, < and > and two lines',
      should: 'escape them and keep the line break in the HTML',
      actual: upsert.mock.calls[0][0].object.itemData.descriptionHtml,
      expected: '<p>A &amp; B &lt;x&gt;<br>Otra línea</p>',
    });
  });

  test('a variation on another Square item', async () => {
    const { products, upsert } = productsWithSquare();
    const error = await products.updateItemInSquare(['VAR-1', 'VAR-ELSEWHERE'], { name: 'Nuevo' }).catch((e) => e);

    assert({
      given: 'a product mapped to variations of two different Square items',
      should: 'refuse with 502 in Spanish and save neither item',
      actual: [error?.status, error?.message, upsert.mock.calls.length],
      expected: [502, 'Este producto está en más de un artículo de Square; no se cambió nada', 0],
    });
  });
});
