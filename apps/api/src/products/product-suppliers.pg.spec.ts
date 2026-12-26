/**
 * A preferred supplier chosen by hand, and a supplier's quoted price, against a
 * real Postgres engine (see testing/pglite.ts).
 */
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { InventoryReceivingService } from '../inventory/inventory-receiving.service';
import { ProductArchiveService } from './product-archive';
import { ProductMergeService } from './product-merge';
import { addSupplierQuote, clearPreferredSupplier, markPreferredSupplier } from './product-suppliers';

let prisma: PrismaService;
let stop: () => Promise<void>;
let receiving: InventoryReceivingService;
let locationId: string;

beforeAll(async () => {
  ({ prisma, stop } = await startPostgres());
  receiving = new InventoryReceivingService(prisma);
  ({ id: locationId } = await prisma.location.create({ data: { squareId: 'SQ-CENTRO', name: 'Centro' } }));
  await prisma.cutoverLock.create({ data: { locationId, cutoverDate: new Date('2026-09-01') } });
}, 120_000);

afterAll(() => stop?.());

const uid = () => `${Date.now()}-${Math.random()}`;
const supplier = async (isActive = true) => (await prisma.supplier.create({ data: { name: `Prov ${uid()}`, normalizedName: `prov-${uid()}`, isActive } })).id;
const product = async () => (await prisma.product.create({ data: { name: `P-${uid()}` } })).id;
const receive = (productId: string, supplierId: string, unitCost: number) =>
  receiving.receiveInventory({ locationId, productId, supplierId, quantity: 1, unitCost });
/** [preferred, by hand, cost] of each supplier, in the order asked. */
const rows = async (productId: string, ...ids: string[]) => {
  const all = await prisma.supplierProduct.findMany({ where: { productId } });
  return ids.map((id) => {
    const r = all.find((x) => x.supplierId === id);
    return r ? [r.isPreferred, r.preferredByHand, Number(r.cost)] : null;
  });
};
const refusal = (p: Promise<unknown>) => p.then(() => 'done', (e) => [e.getStatus?.(), e.response?.code]);

describe('markPreferredSupplier', () => {
  test('a mark, then a receiving from someone else', async () => {
    const [productId, a, b, c] = [await product(), await supplier(), await supplier(), await supplier()];
    await receive(productId, a, 10);
    await receive(productId, b, 12);
    await markPreferredSupplier(prisma, productId, a);
    await receive(productId, b, 13);
    await receive(productId, c, 14);

    assert({
      given: 'receivings after a supplier was marked by hand',
      should: 'keep the mark, and still save what each one charged',
      actual: await rows(productId, a, b, c),
      expected: [[true, true, 10], [false, false, 13], [false, false, 14]],
    });
  });

  test('marking a second one', async () => {
    const [productId, a, b] = [await product(), await supplier(), await supplier()];
    await receive(productId, a, 10);
    await receive(productId, b, 12);
    await markPreferredSupplier(prisma, productId, a);
    await markPreferredSupplier(prisma, productId, b);

    assert({
      given: 'another supplier marked',
      should: 'leave only that one preferred and marked, no cost changed',
      actual: await rows(productId, a, b),
      expected: [[false, false, 10], [true, true, 12]],
    });
  });

  test('clearing the mark', async () => {
    const [productId, a, b] = [await product(), await supplier(), await supplier()];
    await receive(productId, a, 10);
    await markPreferredSupplier(prisma, productId, a);
    await clearPreferredSupplier(prisma, productId);
    const cleared = await rows(productId, a);
    await receive(productId, b, 12);

    assert({
      given: 'a cleared mark',
      should: 'stay preferred until a receiving from someone else moves it',
      actual: [cleared, await rows(productId, a, b)],
      expected: [[[true, false, 10]], [[false, false, 10], [true, false, 12]]],
    });
  });

  test('a receiving when the mark sits beside another preferred supplier', async () => {
    const [productId, a, b, c] = [await product(), await supplier(), await supplier(), await supplier()];
    await receive(productId, b, 12);
    await receive(productId, a, 10);
    await markPreferredSupplier(prisma, productId, a);
    // What a second writer of the preference could leave: the mark unpreferred, another preferred.
    await prisma.supplierProduct.updateMany({ where: { productId, supplierId: a }, data: { isPreferred: false } });
    await prisma.supplierProduct.updateMany({ where: { productId, supplierId: b }, data: { isPreferred: true } });
    await receive(productId, c, 14);

    assert({
      given: 'a hand mark that lost its preferred flag',
      should: 'keep the mark and not prefer the receiving supplier',
      actual: (await rows(productId, a, c)).map((r) => r && r.slice(0, 2)),
      expected: [[false, true], [false, false]],
    });
  });

  test('an inactive supplier', async () => {
    const [productId, a] = [await product(), await supplier()];
    await receive(productId, a, 10);
    await prisma.supplier.update({ where: { id: a }, data: { isActive: false } });
    assert({
      given: 'a supplier that is no longer active',
      should: 'refuse the mark',
      actual: await refusal(markPreferredSupplier(prisma, productId, a)),
      expected: [400, 'SUPPLIER_INACTIVE'],
    });
  });

  /** What the app reads as last paid: the newest history row that isn't a quote. */
  const lastPaid = async (productId: string) =>
    Number((await prisma.supplierCostHistory.findFirstOrThrow({ where: { productId, source: { not: 'QUOTE' } }, orderBy: { effectiveAt: 'desc' } })).unitCost);
  const current = async (productId: string) =>
    (await prisma.supplierCostHistory.findMany({ where: { productId, isCurrent: true } })).map((h) => [Number(h.unitCost), h.source]);

  test('correcting the cost of a receiving older than a quote', async () => {
    const [productId, a] = [await product(), await supplier()];
    const { receiving: first } = await receive(productId, a, 10);
    await addSupplierQuote(prisma, productId, a, 8);
    const preview = await receiving.previewCostCorrection(first.id, 11);
    await receiving.correctCost(first.id, 11);
    await receiving.correctCost(first.id, 12);

    assert({
      given: 'a quote newer than the receiving being corrected, twice',
      should: 'leave the quoted price current, and record the corrected cost as last paid',
      actual: [await rows(productId, a), await current(productId), await lastPaid(productId), preview.supplier?.changes],
      expected: [[[true, false, 8]], [[8, 'QUOTE']], 12, false],
    });
  });

  test('correcting a receiving whose quote has the same price', async () => {
    const [productId, a] = [await product(), await supplier()];
    const { receiving: first } = await receive(productId, a, 10);
    await addSupplierQuote(prisma, productId, a, 10);
    await receiving.correctCost(first.id, 11);

    assert({
      given: 'a quote equal to what the receiving charged',
      should: 'still keep the quote',
      actual: [await rows(productId, a), await current(productId), await lastPaid(productId)],
      expected: [[[true, false, 10]], [[10, 'QUOTE']], 11],
    });
  });

  test('a supplier not listed on the product', async () => {
    const productId = await product();
    assert({
      given: 'a supplier the product has no price from',
      should: 'refuse',
      actual: await refusal(markPreferredSupplier(prisma, productId, await supplier())),
      expected: [404, 'SUPPLIER_NOT_LISTED'],
    });
  });
});

describe('addSupplierQuote', () => {
  test('a new supplier, then a newer price from them', async () => {
    const [productId, a, b] = [await product(), await supplier(), await supplier()];
    await receive(productId, a, 10);
    const lots = () => prisma.inventory.findMany({ where: { productId } });
    const before = await lots();
    await addSupplierQuote(prisma, productId, b, 8);
    await addSupplierQuote(prisma, productId, b, 9);
    const history = await prisma.supplierCostHistory.findMany({ where: { productId, supplierId: b }, orderBy: { createdAt: 'asc' } });

    assert({
      given: 'a quote, and a second one from the same supplier',
      should: 'save the latest price without moving the preferred supplier',
      actual: await rows(productId, a, b),
      expected: [[true, false, 10], [false, false, 9]],
    });
    assert({
      given: 'the two quotes',
      should: 'record both as QUOTE, only the last one current',
      actual: history.map((h) => [Number(h.unitCost), h.source, h.isCurrent]),
      expected: [[8, 'QUOTE', false], [9, 'QUOTE', true]],
    });
    assert({ given: 'quotes', should: 'leave the stock as it was', actual: await lots(), expected: before });
  });

  test('what is refused', async () => {
    const [productId, a] = [await product(), await supplier()];
    assert({
      given: 'a zero, negative or text price, an inactive or unknown supplier, an unknown product',
      should: 'refuse each and save nothing',
      actual: [
        await refusal(addSupplierQuote(prisma, productId, a, 0)),
        await refusal(addSupplierQuote(prisma, productId, a, -1)),
        await refusal(addSupplierQuote(prisma, productId, a, '8' as unknown as number)),
        await refusal(addSupplierQuote(prisma, productId, await supplier(false), 8)),
        await refusal(addSupplierQuote(prisma, productId, 'nope', 8)),
        await refusal(addSupplierQuote(prisma, 'nope', a, 8)),
        await prisma.supplierProduct.count({ where: { productId } }),
      ],
      expected: [
        [400, 'INVALID_COST'], [400, 'INVALID_COST'], [400, 'INVALID_COST'],
        [400, 'SUPPLIER_INACTIVE'], [404, 'SUPPLIER_NOT_FOUND'], [404, 'PRODUCT_NOT_FOUND'], 0,
      ],
    });
  });
});

describe('merging products with a hand-marked supplier', () => {
  const merge = () => new ProductMergeService(prisma, new ProductArchiveService(prisma));
  /** Keeps `kept`, merges `merged` into it, past the parts of a merge that need Square. */
  const move = (merged: string, kept: string) => prisma.$transaction((tx) => (merge() as any).moveAll(tx, merged, kept));

  test('the merged product has the mark', async () => {
    const [kept, merged, a, b] = [await product(), await product(), await supplier(), await supplier()];
    await receive(kept, a, 10);
    await receive(merged, b, 12);
    await markPreferredSupplier(prisma, merged, b);
    await move(merged, kept);

    assert({
      given: 'a mark only on the product merged away',
      should: 'carry it to the kept product',
      actual: await rows(kept, a, b),
      expected: [[false, false, 10], [true, true, 12]],
    });
  });

  test('the mark is on a supplier both products have', async () => {
    const [kept, merged, a, b] = [await product(), await product(), await supplier(), await supplier()];
    await receive(kept, b, 11);
    await receive(kept, a, 10);
    await receive(merged, b, 12);
    await markPreferredSupplier(prisma, merged, b);
    await move(merged, kept);

    assert({
      given: 'a mark on a supplier the kept product already lists',
      should: "mark the kept product's own row, at its own cost",
      actual: await rows(kept, a, b),
      expected: [[false, false, 10], [true, true, 11]],
    });
  });

  test('both have a mark', async () => {
    const [kept, merged, a, b] = [await product(), await product(), await supplier(), await supplier()];
    await receive(kept, a, 10);
    await receive(merged, b, 12);
    await markPreferredSupplier(prisma, kept, a);
    await markPreferredSupplier(prisma, merged, b);
    await move(merged, kept);

    assert({
      given: 'a mark on both',
      should: "keep the kept product's",
      actual: await rows(kept, a, b),
      expected: [[true, true, 10], [false, false, 12]],
    });
  });
});
