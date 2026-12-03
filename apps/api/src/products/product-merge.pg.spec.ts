/**
 * Merging two products into one (#21) against a real Postgres engine (see
 * testing/pglite.ts) and a recorded Square: the merged product's stock and
 * history move to the kept product in one transaction, its Square item is
 * archived first, and it ends archived. No undo.
 */
import { assert } from 'riteway/vitest';
import { Reflector } from '@nestjs/core';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { ProductArchiveService } from './product-archive';
import { ProductMergeService } from './product-merge';
import { ProductsController } from './products.controller';
import { ROLES_KEY } from '../auth/guards/auth.guard';

let prisma: PrismaService;
let stop: () => Promise<void>;
let centro: string;
let norte: string;

beforeAll(async () => {
  ({ prisma, stop } = await startPostgres());
  ({ id: centro } = await prisma.location.create({ data: { squareId: 'SQ-CENTRO', name: 'Centro' } }));
  ({ id: norte } = await prisma.location.create({ data: { squareId: 'SQ-NORTE', name: 'Norte' } }));
}, 120_000);

afterAll(() => stop?.());

let serial = 0;
const unique = () => `${Date.now()}${++serial}`;
const code = () => `75${String(Date.now()).slice(-8)}${String(++serial).padStart(3, '0')}`;

async function newProduct(data: object = {}) {
  const product = await prisma.product.create({ data: { name: `Unible-${unique()}`, gtin: code(), ...data } });
  await prisma.catalogMapping.create({ data: { productId: product.id, squareVariationId: `VAR-${unique()}`, locationId: null } });
  return product;
}
const lot = (productId: string, locationId: string, quantity: number, receivedAt = new Date()) =>
  prisma.inventory.create({ data: { productId, locationId, quantity, receivedAt, unitCost: 10 } });
const supplier = () => prisma.supplier.create({ data: { name: `Prov ${unique()}`, normalizedName: `prov-${unique()}` } });

/** The merge service with Square recorded; `refuse` makes Square fail. */
function mergeWithSquare(refuse = false) {
  const archive = new ProductArchiveService(prisma);
  const square = vi.spyOn(archive, 'setArchivedInSquare').mockImplementation(async () => {
    if (refuse) throw new Error('Square is down');
  });
  return { merge: new ProductMergeService(prisma, archive), square };
}

const outcome = (p: Promise<unknown>) =>
  p.then(
    () => 'done',
    (e: any) => [e.getStatus?.(), e.getResponse?.().message ?? e.message],
  );
const count = (model: any, productId: string) => model.count({ where: { productId } });

describe('ProductMergeService.merge (Postgres)', () => {
  test('everything moves to the kept product', async () => {
    const { merge, square } = mergeWithSquare();
    const kept = await newProduct();
    const merged = await newProduct();
    const [shared, own] = [await supplier(), await supplier()];
    const extra = code();

    await lot(kept.id, centro, 26, new Date('2026-10-01'));
    const mergedLot = await lot(merged.id, centro, 12, new Date('2026-09-01'));
    await prisma.inventoryReceiving.create({ data: { locationId: centro, productId: merged.id, quantity: 12, unitCost: 10, totalCost: 120, inventoryBatchId: mergedLot.id } });
    await prisma.inventoryAdjustment.create({ data: { locationId: centro, productId: merged.id, type: 'DAMAGE', quantity: 1, unitCost: 10, totalCost: 10 } });
    const sale = await prisma.sale.create({ data: { squareId: `pay-${unique()}`, locationId: centro, totalRevenue: 15, totalCost: 10, grossProfit: 5, createdAt: new Date() } });
    await prisma.saleItem.create({ data: { saleId: sale.id, productId: merged.id, quantity: 1, price: 15, cost: 10 } });
    await prisma.transfer.create({ data: { productId: merged.id, fromLocationId: centro, toLocationId: norte, quantity: 2, status: 'RECEIVED' } });
    await prisma.supplierProduct.create({ data: { supplierId: shared.id, productId: kept.id, cost: 11 } });
    await prisma.supplierProduct.create({ data: { supplierId: shared.id, productId: merged.id, cost: 9 } });
    await prisma.supplierProduct.create({ data: { supplierId: own.id, productId: merged.id, cost: 11.45 } });
    await prisma.supplierCostHistory.create({ data: { productId: merged.id, supplierId: own.id, unitCost: 11.45, effectiveAt: new Date(), source: 'RECEIVING' } });
    await prisma.productBarcode.create({ data: { productId: merged.id, code: extra, kind: 'EXTRA' } });
    await prisma.productStoreStatus.create({ data: { productId: merged.id, locationId: norte, pausedAt: new Date(), pauseReason: 'SLOW_MOVER' } });
    const mergedVariation = (await prisma.catalogMapping.findFirstOrThrow({ where: { productId: merged.id } })).squareVariationId;

    const result = await merge.merge(merged.id, kept.id);
    const keptCodes = await prisma.productBarcode.findMany({ where: { productId: kept.id }, orderBy: { code: 'asc' } });
    const suppliers = await prisma.supplierProduct.findMany({ where: { productId: kept.id }, orderBy: { cost: 'asc' } });
    const after = await prisma.product.findUniqueOrThrow({ where: { id: merged.id } });

    assert({
      given: 'a product with stock, history, suppliers, codes and a pause, merged into another',
      should: "move all of it to the kept product, keep the kept product's supplier cost, archive the merged one in Square and in the app",
      actual: [
        (await prisma.inventory.aggregate({ where: { productId: kept.id, locationId: centro }, _sum: { quantity: true } }))._sum.quantity,
        await Promise.all([prisma.inventory, prisma.inventoryReceiving, prisma.inventoryAdjustment, prisma.saleItem, prisma.transfer, prisma.supplierCostHistory].map((m) => count(m, merged.id))),
        await Promise.all([prisma.inventoryReceiving, prisma.inventoryAdjustment, prisma.saleItem, prisma.transfer, prisma.supplierCostHistory].map((m) => count(m, kept.id))),
        suppliers.map((s) => [s.supplierId === shared.id ? 'shared' : 'own', Number(s.cost)]),
        keptCodes.map((b) => [b.code, b.kind]).sort(),
        (await prisma.productStoreStatus.findMany({ where: { productId: kept.id } })).map((s) => s.locationId),
        [after.isDiscontinued, await count(prisma.catalogMapping, merged.id)],
        square.mock.calls,
        [result.mergedId, result.kept.id, result.moved, result.squareLinks],
      ],
      expected: [
        38,
        [0, 0, 0, 0, 0, 0],
        [1, 1, 1, 1, 1],
        [['shared', 11], ['own', 11.45]],
        [[extra, 'EXTRA'], [merged.gtin, 'EXTRA']].sort(),
        [norte],
        [true, 0],
        [[[mergedVariation], true, null]],
        [merged.id, kept.id, { lots: 1, adjustments: 1, receivings: 1, saleItems: 1, transfers: 1, countLines: 0, barcodes: 2 }, 1],
      ],
    });
  });

  test('daily stock history', async () => {
    const { merge } = mergeWithSquare();
    const kept = await newProduct();
    const merged = await newProduct();
    const day = (d: string) => new Date(`${d}T00:00:00Z`);
    await prisma.stockDay.createMany({
      data: [
        { productId: kept.id, locationId: centro, day: day('2026-11-01'), quantity: 5 },
        { productId: kept.id, locationId: centro, day: day('2026-11-03'), quantity: 4 },
        { productId: merged.id, locationId: centro, day: day('2026-11-02'), quantity: 10, restocked: true },
        { productId: merged.id, locationId: norte, day: day('2026-11-02'), quantity: 3 },
      ],
    });

    await merge.merge(merged.id, kept.id);
    const rows = await prisma.stockDay.findMany({ where: { productId: { in: [kept.id, merged.id] } }, orderBy: [{ locationId: 'asc' }, { day: 'asc' }] });

    assert({
      given: "two products' end-of-day stock, each stored only on the days it changed",
      should: 'add them up day by day on the kept product, carrying each forward',
      actual: rows
        .map((r) => [r.productId === kept.id, r.locationId === centro ? 'centro' : 'norte', r.day.toISOString().slice(0, 10), r.quantity, r.restocked])
        .sort((a, b) => `${a[1]}${a[2]}`.localeCompare(`${b[1]}${b[2]}`)),
      expected: [
        [true, 'centro', '2026-11-01', 5, false],
        [true, 'centro', '2026-11-02', 15, true],
        [true, 'centro', '2026-11-03', 14, false],
        [true, 'norte', '2026-11-02', 3, false],
      ],
    });
  });

  test('what refuses a merge', async () => {
    const { merge, square } = mergeWithSquare();
    const kept = await newProduct();
    const yastas = await newProduct({ tracksInventory: false });
    const archived = await newProduct({ isDiscontinued: true });
    const box = await newProduct({ primaryPackaging: 'BOX', quantity: 20, presentation: 'Caja c/20' });
    const box10 = await newProduct({ primaryPackaging: 'BOX', quantity: 10, presentation: 'Caja c/10' });
    const moving = await newProduct();
    await prisma.transfer.create({ data: { productId: moving.id, fromLocationId: centro, toLocationId: norte, quantity: 1, status: 'IN_TRANSIT' } });
    const counted = await newProduct();
    const openCount = await prisma.stockCount.create({ data: { locationId: norte, openLocationId: norte } });
    await prisma.stockCountEntry.create({ data: { stockCountId: openCount.id, productId: counted.id, countedQuantity: 1, previousQuantity: 1 } });
    const onlyCentro = await newProduct({ soldOnlyAtLocationId: centro });
    const atNorte = await newProduct();
    await lot(atNorte.id, norte, 3);

    assert({
      given: 'itself, a missing product, Yastás, an archived product, different units, an open transfer, an open count, and stock at a store the kept product is not sold at',
      should: 'refuse each in Spanish without calling Square',
      actual: [
        await outcome(merge.merge(kept.id, kept.id)),
        await outcome(merge.merge('no-such-product', kept.id)),
        await outcome(merge.merge(yastas.id, kept.id)),
        await outcome(merge.merge(archived.id, kept.id)),
        await outcome(merge.merge(box10.id, box.id)),
        await outcome(merge.merge(moving.id, kept.id)),
        await outcome(merge.merge(counted.id, kept.id)),
        await outcome(merge.merge(atNorte.id, onlyCentro.id)),
        square.mock.calls.length,
      ],
      expected: [
        [400, 'No se puede unir un producto consigo mismo'],
        [404, 'Producto no encontrado'],
        [400, 'Los productos de Yastás no se unen'],
        [409, `${archived.name} está archivado`],
        [409, 'Las unidades no coinciden (Caja c/10 vs Caja c/20); no se pueden unir'],
        [409, `Hay un traslado o conteo abierto con ${moving.name}`],
        [409, `Hay un traslado o conteo abierto con ${counted.name}`],
        [409, `${onlyCentro.name} se vende solo en Centro y ${atNorte.name} tiene existencias en Norte`],
        0,
      ],
    });
  });

  test('Square refuses', async () => {
    const { merge } = mergeWithSquare(true);
    const kept = await newProduct();
    const merged = await newProduct();
    await lot(merged.id, centro, 4);

    assert({
      given: 'a merge that Square refuses',
      should: 'answer 502 and move nothing',
      actual: [
        await outcome(merge.merge(merged.id, kept.id)),
        await count(prisma.inventory, merged.id),
        (await prisma.product.findUniqueOrThrow({ where: { id: merged.id } })).isDiscontinued,
      ],
      expected: [[502, 'No se pudo guardar en Square; no se cambió nada'], 1, false],
    });
  });
});

describe('ProductMergeService.preview (Postgres)', () => {
  test('what a merge would do', async () => {
    const { merge, square } = mergeWithSquare();
    const kept = await newProduct();
    const merged = await newProduct();
    const own = await supplier();
    await lot(kept.id, centro, 26);
    await lot(merged.id, centro, 12);
    const sale = await prisma.sale.create({ data: { squareId: `pay-${unique()}`, locationId: centro, totalRevenue: 15, totalCost: 10, grossProfit: 5, createdAt: new Date() } });
    await prisma.saleItem.create({ data: { saleId: sale.id, productId: merged.id, quantity: 1, price: 15, cost: 10 } });
    await prisma.supplierProduct.create({ data: { supplierId: own.id, productId: merged.id, cost: 11.45 } });

    const preview = await merge.preview(merged.id, kept.id);

    assert({
      given: 'a product with 12 units at Centro, a sale and a supplier, previewed into one with 26',
      should: 'show what would move and the stock after, without changing anything',
      actual: [
        preview.barcodes,
        preview.lots,
        preview.movements,
        preview.supplierCosts,
        preview.squareLinks,
        await count(prisma.inventory, merged.id),
        square.mock.calls.length,
      ],
      expected: [
        [{ code: merged.gtin, becomes: 'EXTRA' }],
        { count: 1, units: 12, byStore: [{ locationId: centro, name: 'Centro', units: 12, keptBefore: 26, keptAfter: 38 }] },
        { saleItems: 1, receivings: 0, adjustments: 0, transfers: 0, countLines: 0 },
        [{ supplierName: own.name, cost: 11.45 }],
        1,
        1,
        0,
      ],
    });
  });

  test('a refused merge', async () => {
    const { merge } = mergeWithSquare();
    const kept = await newProduct();

    assert({
      given: 'a preview of a merge that would be refused',
      should: 'refuse it the same way',
      actual: await outcome(merge.preview(kept.id, kept.id)),
      expected: [400, 'No se puede unir un producto consigo mismo'],
    });
  });
});

describe('ProductsController merge routes', () => {
  test('roles', () => {
    const roles = (name: keyof ProductsController) => new Reflector().get(ROLES_KEY, ProductsController.prototype[name] as any);

    assert({
      given: 'the merge and its preview',
      should: 'be for the owner only',
      actual: [roles('mergeProduct'), roles('mergePreview')],
      expected: [['OWNER'], ['OWNER']],
    });
  });
});
