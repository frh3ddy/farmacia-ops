import { assert } from 'riteway/vitest';
import { ProductArchiveService } from './product-archive';

/** A Square variation on `itemId`, shown everywhere. */
const variation = (id: string, itemId: string) => ({
  type: 'ITEM_VARIATION',
  id,
  version: 1n,
  presentAtAllLocations: true,
  itemVariationData: { itemId, name: id },
});
const item = (id: string, variationIds: string[], isArchived = false) => ({
  type: 'ITEM',
  id,
  version: 7n,
  presentAtAllLocations: true,
  itemData: { name: id, isArchived, variations: variationIds.map((v) => variation(v, id)) },
});

/** The service over a recorded Square catalog holding `items`. */
function archiveOver(items: ReturnType<typeof item>[]) {
  const variations = items.flatMap((i) => i.itemData.variations);
  const catalog = {
    batchGet: vi.fn(async ({ objectIds }: { objectIds: string[] }) => ({
      objects: variations.filter((v) => objectIds.includes(v.id)),
      relatedObjects: items,
    })),
    object: { upsert: vi.fn(async ({ object }: any) => ({ catalogObject: object })) },
  };
  const service = new ProductArchiveService({} as any);
  service['squareClient'] = { catalog } as any;
  const sent = () => catalog.object.upsert.mock.calls.map(([{ object }]: any) => object);
  return { service, catalog, sent };
}

describe('ProductArchiveService.setArchivedInSquare', () => {
  test("an item that is only this product's", async () => {
    const { service, sent } = archiveOver([item('ITEM-A', ['V1'])]);
    await service.setArchivedInSquare(['V1'], true);

    assert({
      given: "an item whose only variation is the product's",
      should: 'archive the whole item, sent back as Square returned it',
      actual: sent().map((o: any) => [o.id, o.version, o.itemData.isArchived, o.itemData.variations.map((v: any) => v.presentAtAllLocations)]),
      expected: [['ITEM-A', 7n, true, [true]]],
    });
  });

  test('an item shared with another product', async () => {
    const { service, sent } = archiveOver([item('ITEM-B', ['MINE', 'SIBLING'])]);
    await service.setArchivedInSquare(['MINE'], true);
    const [archived] = sent();

    assert({
      given: "an item holding this product's variation and another product's",
      should: "leave the item and the sibling for sale, and take only this product's variation off every store",
      actual: [
        archived.itemData.isArchived,
        archived.itemData.variations.map((v: any) => [v.id, v.presentAtAllLocations, v.presentAtLocationIds ?? null]),
      ],
      expected: [false, [['MINE', false, []], ['SIBLING', true, null]]],
    });
  });

  test('unarchiving', async () => {
    const hidden = item('ITEM-C', ['MINE', 'SIBLING']);
    hidden.itemData.variations[0] = { ...hidden.itemData.variations[0], presentAtAllLocations: false };
    const { service, sent } = archiveOver([item('ITEM-A', ['V1'], true), hidden]);
    await service.setArchivedInSquare(['V1', 'MINE'], false);

    assert({
      given: 'an archived item of the product, and its variation hidden on a shared item',
      should: 'unarchive the item and put the variation back at every store',
      actual: sent().map((o: any) => [o.id, o.itemData.isArchived, o.itemData.variations.map((v: any) => [v.id, v.presentAtAllLocations])]),
      expected: [
        ['ITEM-A', false, [['V1', true]]],
        ['ITEM-C', false, [['MINE', true], ['SIBLING', true]]],
      ],
    });
  });

  test('unarchiving a product sold at one store', async () => {
    const hidden = item('ITEM-D', ['MINE', 'SIBLING']);
    hidden.itemData.variations[0] = { ...hidden.itemData.variations[0], presentAtAllLocations: false };
    const { service, sent } = archiveOver([hidden]);
    await service.setArchivedInSquare(['MINE'], false, 'SQ-ORIENTE');

    assert({
      given: "a one-store product's variation hidden on a shared item, brought back",
      should: 'show it only at its store, and leave the sibling as it was',
      actual: sent()[0].itemData.variations.map((v: any) => [v.id, v.presentAtAllLocations, v.presentAtLocationIds ?? null]),
      expected: [['MINE', false, ['SQ-ORIENTE']], ['SIBLING', true, null]],
    });
  });

  test('a variation Square no longer has', async () => {
    const { service, sent } = archiveOver([item('ITEM-A', ['V1'])]);
    await service.setArchivedInSquare(['V1', 'GONE'], true);

    assert({
      given: 'one variation that exists and one deleted in Square',
      should: 'archive the one that exists and skip the deleted one',
      actual: sent().map((o: any) => o.id),
      expected: ['ITEM-A'],
    });
  });
});
