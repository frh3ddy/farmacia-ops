/**
 * InventoryAdjustmentService against a real Postgres engine (see
 * testing/pglite.ts), so FIFO consumption, the conditional decrement and the
 * non-negative quantity constraint run for real.
 */
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { InventoryAdjustmentService } from './inventory-adjustment.service';
import { nextMovementCursor } from './movement-list';

let prisma: PrismaService;
let stop: () => Promise<void>;
let service: InventoryAdjustmentService;
let locationId: string;

beforeAll(async () => {
  ({ prisma, stop } = await startPostgres());
  service = new InventoryAdjustmentService(prisma);
  ({ id: locationId } = await prisma.location.create({ data: { squareId: 'SQ-CENTRO', name: 'Centro' } }));
  // Finishing a location's cutover writes its lock.
  await prisma.cutoverLock.create({ data: { locationId, cutoverDate: new Date('2026-09-01') } });
}, 120_000);

afterAll(() => stop?.());

/** A fresh product with the given batches, created in the order listed. */
async function productWithBatches(batches: Array<{ quantity: number; unitCost: number; receivedAt: string }>) {
  const product = await prisma.product.create({ data: { name: `P-${Math.random()}` } });
  const created = [];
  for (const b of batches) {
    created.push(await prisma.inventory.create({
      data: { productId: product.id, locationId, quantity: b.quantity, unitCost: b.unitCost, receivedAt: new Date(b.receivedAt) },
    }));
  }
  return { productId: product.id, batches: created };
}
const refusal = (promise: Promise<unknown>) => promise.then(() => 'done', (e: { getStatus?: () => number; response?: { code?: string } }) => [e.getStatus?.(), e.response?.code]);

describe('InventoryAdjustmentService.createAdjustment (Postgres)', () => {
  test('a removal spanning two batches', async () => {
    // Inserted newest-first, so creation order disagrees with receiving order.
    const { productId, batches: [newer, older] } = await productWithBatches([
      { quantity: 10, unitCost: 5, receivedAt: '2026-10-20' },
      { quantity: 4, unitCost: 2, receivedAt: '2026-10-01' },
    ]);

    const result = await service.createAdjustment({ locationId, productId, type: 'DAMAGE', quantity: -6 });
    const remaining = await prisma.inventory.findMany({ where: { productId }, orderBy: { receivedAt: 'asc' } });
    const consumed = await prisma.inventoryConsumption.findMany({ where: { adjustmentId: result.adjustment.id } });

    assert({
      given: 'a removal larger than the oldest-received batch',
      should: 'empty that batch first, then take the rest from the next',
      actual: remaining.map((b) => [b.id, b.quantity]),
      expected: [[older.id, 0], [newer.id, 8]],
    });
    assert({
      given: 'the removal',
      should: 'record each batch taken from at its own cost, totalling the FIFO cost',
      actual: [
        consumed.map((c) => [c.inventoryId, c.quantity, c.unitCost.toString()]).sort(),
        result.adjustment.totalCost,
      ],
      expected: [[[newer.id, 2, '5'], [older.id, 4, '2']].sort(), '18'],
    });
  });

  test('stock taken between reading the batches and decrementing them', async () => {
    const { productId, batches: [batch] } = await productWithBatches([
      { quantity: 5, unitCost: 2, receivedAt: '2026-10-01' },
    ]);
    // Stands in for a concurrent sale: the service inserts the adjustment row
    // after reading the batches and before decrementing them, so this empties
    // the batch at exactly that point, inside the same transaction.
    await prisma.$executeRawUnsafe(`
      CREATE FUNCTION take_stock() RETURNS trigger AS $$
      BEGIN
        UPDATE "Inventory" SET quantity = 0 WHERE id = '${batch.id}';
        RETURN NEW;
      END $$ LANGUAGE plpgsql;
    `);
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER take_stock AFTER INSERT ON "InventoryAdjustment"
      FOR EACH ROW WHEN (NEW."productId" = '${productId}') EXECUTE FUNCTION take_stock();
    `);

    let error: string | undefined;
    try {
      await service.createAdjustment({ locationId, productId, type: 'DAMAGE', quantity: -3 });
    } catch (e) {
      error = (e as Error).message;
    } finally {
      await prisma.$executeRawUnsafe('DROP TRIGGER take_stock ON "InventoryAdjustment"; DROP FUNCTION take_stock();');
    }

    assert({
      given: 'a batch emptied after it was read',
      should: 'refuse the removal as a retryable conflict',
      actual: error,
      expected: 'Las existencias cambiaron mientras se registraba el ajuste. Inténtalo de nuevo.',
    });
    assert({
      given: 'the refused removal',
      should: 'roll everything back, leaving the batch and no adjustment',
      actual: [
        (await prisma.inventory.findUniqueOrThrow({ where: { id: batch.id } })).quantity,
        await prisma.inventoryAdjustment.count({ where: { productId } }),
      ],
      expected: [5, 0],
    });
  });

  test('the same offline request sent twice', async () => {
    const { productId } = await productWithBatches([{ quantity: 10, unitCost: 2, receivedAt: '2026-10-01' }]);
    const request = { locationId, productId, type: 'DAMAGE' as const, quantity: -3, clientRequestId: `req-${productId}` };

    const first = await service.createAdjustment(request);
    const replay = await service.createAdjustment(request);

    assert({
      given: 'a replay of a request that already committed',
      should: 'return the same adjustment and take the stock once',
      actual: [
        replay.adjustment.id,
        (await prisma.inventory.aggregate({ where: { productId }, _sum: { quantity: true } }))._sum.quantity,
      ],
      expected: [first.adjustment.id, 7],
    });
  });

  test('a replay that fails validation', async () => {
    const { productId } = await productWithBatches([{ quantity: 10, unitCost: 2, receivedAt: '2026-10-01' }]);
    const request = { locationId, productId, type: 'OTHER' as const, quantity: -1, notes: 'Roto en mostrador', clientRequestId: `req-${productId}` };
    await service.createAdjustment(request);

    const status = await service.createAdjustment({ ...request, notes: '' }).then(() => 200, (e: any) => e.status);

    assert({
      given: 'a request id resent without the note an Otro adjustment needs',
      should: 'refuse it as invalid, as a receiving would, instead of returning the original',
      actual: status,
      expected: 400,
    });
  });

  test('a request id already used for a different adjustment', async () => {
    const { productId } = await productWithBatches([{ quantity: 10, unitCost: 2, receivedAt: '2026-10-01' }]);
    const { id: elsewhere } = await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name: 'Norte' } });
    const clientRequestId = `req-reused-${productId}`;
    await service.createAdjustment({ locationId, productId, type: 'DAMAGE', quantity: -3, clientRequestId });

    const attempts = [
      { locationId: elsewhere, productId, type: 'DAMAGE' as const, quantity: -3 },
      { locationId, productId, type: 'DAMAGE' as const, quantity: -4 },
      { locationId, productId, type: 'THEFT' as const, quantity: -3 },
    ];
    const outcomes = [];
    for (const attempt of attempts) {
      outcomes.push(await service.createAdjustment({ ...attempt, clientRequestId }).then(
        (r) => `returned ${r.adjustment.id}`,
        (e: Error) => e.message,
      ));
    }

    assert({
      given: 'a request id reused for another location, quantity or type',
      should: "refuse it rather than return the other adjustment or skip this one",
      actual: outcomes,
      expected: Array(3).fill('Esta operación ya se registró con otros datos. Revisa Movimientos antes de repetirla.'),
    });

    assert({
      given: 'a request id reused for another location, quantity or type',
      should: 'answer 409 with the code CLIENT_REQUEST_ID_REUSED',
      actual: await Promise.all(attempts.map((a) => refusal(service.createAdjustment({ ...a, clientRequestId })))),
      expected: Array(3).fill([409, 'CLIENT_REQUEST_ID_REUSED']),
    });
  });

  test('a unit cost sent with a removal', async () => {
    const { productId } = await productWithBatches([{ quantity: 10, unitCost: 3, receivedAt: '2026-10-01' }]);

    const { adjustment } = await service.createAdjustment({ locationId, productId, type: 'DAMAGE', quantity: -2, unitCost: 50 });

    assert({
      given: 'a removal with a client-supplied unit cost',
      should: 'record the FIFO cost, consistent with the total',
      actual: [adjustment.unitCost, adjustment.totalCost],
      expected: ['3', '6'],
    });
  });

  test('stock added to a product with no cost on record', async () => {
    const { productId } = await productWithBatches([]);

    const response = await service
      .createAdjustment({ locationId, productId, type: 'FOUND', quantity: 5 })
      .then(() => undefined, (error) => error.getResponse?.());

    assert({
      given: 'found stock with no unit cost for a product never costed',
      should: 'refuse it with a code the app can act on (it then asks for the cost)',
      actual: { code: response?.code, message: response?.message },
      expected: { code: 'UNIT_COST_REQUIRED', message: 'Indica el costo unitario: este producto no tiene un costo anterior registrado.' },
    });
  });

  test('a free item added at zero cost', async () => {
    // A costed batch exists, so a lookup would have found $4.
    const { productId } = await productWithBatches([{ quantity: 1, unitCost: 4, receivedAt: '2026-10-01' }]);

    const { adjustment } = await service.createAdjustment({ locationId, productId, type: 'FOUND', quantity: 5, unitCost: 0 });

    assert({
      given: 'stock added at a unit cost of zero',
      should: 'record it at zero rather than looking a cost up',
      actual: adjustment.unitCost,
      expected: '0',
    });
  });

  test('stock added', async () => {
    const { productId } = await productWithBatches([]);

    const result = await service.createAdjustment({ locationId, productId, type: 'FOUND', quantity: 4, unitCost: 3 });
    const batch = await prisma.inventory.findUniqueOrThrow({
      where: { id: result.inventoryImpact.batchCreated! },
      include: { createdByAdjustment: true },
    });

    assert({
      given: 'an addition',
      should: 'create one batch of that quantity and cost, linked back to the adjustment',
      actual: [batch.quantity, batch.unitCost.toString(), batch.createdByAdjustment?.id],
      expected: [4, '3', result.adjustment.id],
    });
  });
});

describe('InventoryAdjustmentService.createAdjustment where the product is sold (Postgres)', () => {
  /** A cut-over store, so the cutover gate doesn't decide these tests. */
  async function otherStore() {
    const { id } = await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name: 'Norte' } });
    await prisma.cutoverLock.create({ data: { locationId: id, cutoverDate: new Date('2026-09-01') } });
    return id;
  }

  test('stock found for a product sold only at another store', async () => {
    const elsewhere = await otherStore();
    const { id: productId } = await prisma.product.create({ data: { name: `P-${Math.random()}`, soldOnlyAtLocationId: elsewhere } });

    const response = await service
      .createAdjustment({ locationId, productId, type: 'FOUND', quantity: 2, unitCost: 1 })
      .then(() => undefined, (error) => error.getResponse?.());

    assert({
      given: 'found stock at a store that does not sell the product',
      should: 'refuse it with a code the app can show',
      actual: [response?.code, await prisma.inventory.count({ where: { productId } })],
      expected: ['PRODUCT_NOT_SOLD_AT_LOCATION', 0],
    });
  });

  test('stray stock removed at a store that does not sell the product', async () => {
    const elsewhere = await otherStore();
    const { id: productId } = await prisma.product.create({ data: { name: `P-${Math.random()}`, soldOnlyAtLocationId: elsewhere } });
    // Stock that got here before the guard existed.
    await prisma.inventory.create({ data: { productId, locationId, quantity: 1, unitCost: 8, receivedAt: new Date('2026-10-01') } });

    await service.createAdjustment({ locationId, productId, type: 'DAMAGE', quantity: -1 });

    assert({
      given: 'a damage write-off of stock at a store that does not sell the product',
      should: 'still remove it, so stray stock can be cleaned up',
      actual: (await prisma.inventory.aggregate({ where: { productId, locationId }, _sum: { quantity: true } }))._sum.quantity,
      expected: 0,
    });
  });
});

describe('InventoryAdjustmentService count correction by counted total (Postgres)', () => {
  const stockOf = async (productId: string) =>
    (await prisma.inventory.aggregate({ where: { productId, locationId }, _sum: { quantity: true } }))._sum.quantity;

  test('a count below the stock on hand', async () => {
    const { productId } = await productWithBatches([
      { quantity: 10, unitCost: 5, receivedAt: '2026-10-20' },
      { quantity: 5, unitCost: 2, receivedAt: '2026-10-01' },
    ]);

    const result = await service.createAdjustment({ locationId, productId, type: 'COUNT_CORRECTION', countedQuantity: 12 });

    assert({
      given: 'stock of 15 and a counted total of 12',
      should: 'remove 3 units FIFO, leaving 12',
      actual: [result.adjustment.quantity, await stockOf(productId)],
      expected: [-3, 12],
    });
  });

  test('a stale change sent alongside the counted total', async () => {
    const { productId } = await productWithBatches([{ quantity: 15, unitCost: 2, receivedAt: '2026-10-01' }]);

    // The app computed +5 from a snapshot of 10; stock has since become 15.
    await service.createAdjustment({ locationId, productId, type: 'COUNT_CORRECTION', quantity: 5, countedQuantity: 17 });

    assert({
      given: 'a counted total of 17 and a stale quantity of +5',
      should: 'set stock to the counted total, ignoring the stale quantity',
      actual: await stockOf(productId),
      expected: 17,
    });
  });

  test('a count matching the stock on hand', async () => {
    const { productId } = await productWithBatches([{ quantity: 15, unitCost: 2, receivedAt: '2026-10-01' }]);

    const error = await service
      .createAdjustment({ locationId, productId, type: 'COUNT_CORRECTION', countedQuantity: 15 })
      .then(() => undefined, (e: Error) => e.message);

    assert({
      given: 'a counted total equal to the stock on hand',
      should: 'refuse it and leave stock unchanged',
      actual: [error, await stockOf(productId)],
      expected: ['El conteo coincide con el inventario actual; no hay nada que ajustar', 15],
    });
  });

  test('the same counted request sent twice', async () => {
    const { productId } = await productWithBatches([{ quantity: 15, unitCost: 2, receivedAt: '2026-10-01' }]);
    const request = { locationId, productId, type: 'COUNT_CORRECTION' as const, countedQuantity: 12, clientRequestId: `cc-${Math.random()}` };

    const first = await service.createAdjustment(request);
    const replay = await service.createAdjustment(request);

    assert({
      given: 'an offline replay of a count correction',
      should: 'return the first adjustment without applying it again',
      actual: [replay.adjustment.id, await stockOf(productId)],
      expected: [first.adjustment.id, 12],
    });
  });

  test('a count with no stock on hand', async () => {
    const { productId } = await productWithBatches([]);

    const result = await service.createAdjustment({ locationId, productId, type: 'COUNT_CORRECTION', countedQuantity: 4, unitCost: 2 });

    assert({
      given: 'no stock at the store and a counted total of 4',
      should: 'add the 4 counted units',
      actual: [result.adjustment.quantity, await stockOf(productId)],
      expected: [4, 4],
    });
  });

  test('a count while sales may be recorded', async () => {
    // PGlite can't run a sale concurrently, so this checks the guard: when the
    // adjustment row is written, the product's batches are row-locked by the
    // count's own transaction (xmax holds the locker), so a sale's decrement waits.
    const { productId, batches: [batch] } = await productWithBatches([{ quantity: 10, unitCost: 2, receivedAt: '2026-10-01' }]);
    const { batches: [otherBatch] } = await productWithBatches([{ quantity: 3, unitCost: 2, receivedAt: '2026-10-01' }]);
    await prisma.$executeRawUnsafe('CREATE TABLE lock_seen (batch_id text, locked boolean)');
    await prisma.$executeRawUnsafe(`
      CREATE FUNCTION see_locks() RETURNS trigger AS $$
      BEGIN
        INSERT INTO lock_seen SELECT id, xmax = pg_current_xact_id()::xid FROM "Inventory"
          WHERE id IN ('${batch.id}', '${otherBatch.id}');
        RETURN NEW;
      END $$ LANGUAGE plpgsql;
    `);
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER see_locks AFTER INSERT ON "InventoryAdjustment"
      FOR EACH ROW WHEN (NEW."productId" = '${productId}') EXECUTE FUNCTION see_locks();
    `);

    let seen: Array<{ batch_id: string; locked: boolean }>;
    try {
      await service.createAdjustment({ locationId, productId, type: 'COUNT_CORRECTION', countedQuantity: 14 });
      seen = await prisma.$queryRawUnsafe('SELECT batch_id, locked FROM lock_seen');
    } finally {
      await prisma.$executeRawUnsafe('DROP TRIGGER see_locks ON "InventoryAdjustment"; DROP FUNCTION see_locks(); DROP TABLE lock_seen;');
    }

    assert({
      given: 'a count being applied',
      should: "hold the counted product's batches locked until it commits, and leave other products' batches alone",
      actual: Object.fromEntries(seen.map((s) => [s.batch_id, s.locked])),
      expected: { [batch.id]: true, [otherBatch.id]: false },
    });
    assert({
      given: 'stock of 10 and a counted total of 14',
      should: 'leave stock at the count',
      actual: await stockOf(productId),
      expected: 14,
    });
  });
});

describe('InventoryAdjustmentService Square sync (Postgres)', () => {
  /** The service with Square's inventory call recorded; `errors` makes Square reject it. */
  async function syncedProduct(errors?: Array<{ code: string; detail: string }>) {
    const batchCreateChanges = vi.fn().mockResolvedValue(errors ? { errors } : { counts: [] });
    const synced = new InventoryAdjustmentService(prisma);
    synced['squareClient'] = { inventory: { batchCreateChanges } } as any;
    const { productId } = await productWithBatches([{ quantity: 10, unitCost: 2, receivedAt: '2026-10-01' }]);
    await prisma.catalogMapping.create({ data: { productId, squareVariationId: `v-${productId}` } });
    const sentChange = (call = 0) => {
      const request = batchCreateChanges.mock.calls[call][0];
      const { fromState, toState, quantity, fromLocationId, toLocationId } = request.changes[0].adjustment;
      return { idempotencyKey: request.idempotencyKey, fromState, toState, quantity, fromLocationId, toLocationId };
    };
    return { synced, productId, batchCreateChanges, sentChange };
  }

  test('a removal', async () => {
    const { synced, productId, sentChange } = await syncedProduct();
    const { adjustment, squareSync } = await synced.createAdjustment({ locationId, productId, type: 'DAMAGE', quantity: -2, syncToSquare: true });

    assert({
      given: 'a damage synced to Square',
      should: 'send it as waste at the location, keyed on the adjustment, and record it as synced',
      actual: [sentChange(), squareSync, (await prisma.inventoryAdjustment.findUniqueOrThrow({ where: { id: adjustment.id } })).squareSynced],
      expected: [
        { idempotencyKey: adjustment.id, fromState: 'IN_STOCK', toState: 'WASTE', quantity: '2', fromLocationId: 'SQ-CENTRO', toLocationId: 'SQ-CENTRO' },
        { synced: true },
        true,
      ],
    });
  });

  test('a counted total', async () => {
    const { synced, productId, sentChange } = await syncedProduct();
    const { adjustment, squareSync } = await synced.createAdjustment({
      locationId, productId, type: 'COUNT_CORRECTION', countedQuantity: 7, syncToSquare: true,
    });

    assert({
      given: 'a count of 7 against stock of 10, synced to Square',
      should: 'send the 3-unit change once the count is applied, and record it as synced',
      actual: [sentChange().quantity, squareSync, (await prisma.inventoryAdjustment.findUniqueOrThrow({ where: { id: adjustment.id } })).squareSynced],
      expected: ['3', { synced: true }, true],
    });
  });

  test('a product with a placeholder mapping before its real one', async () => {
    const { synced, productId, batchCreateChanges } = await syncedProduct();
    // Written for Centro's price; the real item above is global.
    await prisma.catalogMapping.create({ data: { productId, squareVariationId: `local_${productId}`, locationId } });

    await synced.createAdjustment({ locationId, productId, type: 'DAMAGE', quantity: -1, syncToSquare: true });

    assert({
      given: 'a local_ placeholder at the location next to the real Square item',
      should: 'send the change under the real item',
      actual: batchCreateChanges.mock.calls[0][0].changes[0].adjustment.catalogObjectId,
      expected: `v-${productId}`,
    });
  });

  test('a product with only a placeholder mapping', async () => {
    const { synced, batchCreateChanges } = await syncedProduct();
    const { productId } = await productWithBatches([{ quantity: 10, unitCost: 2, receivedAt: '2026-10-01' }]);
    await prisma.catalogMapping.create({ data: { productId, squareVariationId: `local_${productId}`, locationId } });

    const { squareSync } = await synced.createAdjustment({ locationId, productId, type: 'DAMAGE', quantity: -1, syncToSquare: true });

    assert({
      given: 'a product with no Square item, only a local_ placeholder',
      should: 'record it as not mapped without calling Square',
      actual: [squareSync, batchCreateChanges.mock.calls.length],
      expected: [{ synced: false, error: 'Product not mapped to Square catalog' }, 0],
    });
  });

  test('a customer return', async () => {
    const { synced, productId, sentChange } = await syncedProduct();
    await synced.createAdjustment({ locationId, productId, type: 'RETURN', quantity: 1, unitCost: 2, syncToSquare: true });

    assert({
      given: 'a return synced to Square',
      should: 'send it as an unlinked return back into stock',
      actual: [sentChange().fromState, sentChange().toState],
      expected: ['UNLINKED_RETURN', 'IN_STOCK'],
    });
  });

  test('boxes broken into loose units', async () => {
    const { synced, productId, sentChange } = await syncedProduct();
    await synced.createAdjustment({ locationId, productId, type: 'BREAK_BULK_OUT', quantity: -1, syncToSquare: true });

    assert({
      given: 'boxes leaving stock to become loose units',
      should: 'send them as removed from tracking, not as waste',
      actual: [sentChange().fromState, sentChange().toState],
      expected: ['IN_STOCK', 'NONE'],
    });
  });

  test("a transfer's outgoing leg", async () => {
    const { synced, productId, batchCreateChanges } = await syncedProduct();
    const { adjustment, squareSync } = await synced.createAdjustment({ locationId, productId, type: 'TRANSFER_OUT', quantity: -1, syncToSquare: true });
    const retried = await synced.retrySquareSync(adjustment.id).then(() => 'retried', (e: any) => [e.status, e.message]);

    assert({
      given: 'a transfer shipment, synced or retried on its own',
      should: 'not reach Square — the transfer sends the move when it is received — and refuse the retry saying why',
      actual: [batchCreateChanges.mock.calls.length, squareSync?.synced, retried],
      expected: [0, false, [400, 'Transfer adjustments sync to Square when the transfer is received, not one by one']],
    });
  });

  test('Square rejecting the change, then a retry', async () => {
    const { synced, productId, batchCreateChanges, sentChange } = await syncedProduct([{ code: 'BAD_REQUEST', detail: 'Nope' }]);
    const { adjustment, squareSync } = await synced.createAdjustment({ locationId, productId, type: 'FOUND', quantity: 3, unitCost: 2, syncToSquare: true });
    const stored = await prisma.inventoryAdjustment.findUniqueOrThrow({ where: { id: adjustment.id } });

    batchCreateChanges.mockResolvedValue({ counts: [] });
    const retried = await synced.retrySquareSync(adjustment.id);

    assert({
      given: 'Square rejecting the change',
      should: 'keep the adjustment and record why Square refused it',
      actual: [squareSync, stored.squareSynced, stored.squareSyncError],
      expected: [{ synced: false, error: 'Nope' }, false, 'Nope'],
    });
    assert({
      given: 'a retry that Square accepts',
      should: 'replay the same idempotency key and record it as synced',
      actual: [retried, sentChange(1).idempotencyKey, (await prisma.inventoryAdjustment.findUniqueOrThrow({ where: { id: adjustment.id } })).squareSynced],
      expected: [{ synced: true }, adjustment.id, true],
    });
  });

  test('retrying an adjustment Square already has', async () => {
    const { synced, productId, batchCreateChanges } = await syncedProduct();
    const { adjustment } = await synced.createAdjustment({ locationId, productId, type: 'FOUND', quantity: 3, unitCost: 2, syncToSquare: true });

    assert({
      given: 'a retry of an adjustment already synced',
      should: 'report it synced, with no error and no second call to Square',
      actual: [await synced.retrySquareSync(adjustment.id), batchCreateChanges.mock.calls.length],
      expected: [{ synced: true }, 1],
    });
  });

  test('retrying an adjustment never sent to Square', async () => {
    const { synced, productId, batchCreateChanges } = await syncedProduct();
    const { adjustment } = await synced.createAdjustment({ locationId, productId, type: 'FOUND', quantity: 3, unitCost: 2, syncToSquare: false });
    const retried = await synced.retrySquareSync(adjustment.id).then(() => 'retried', (e: any) => [e.status, e.message]);

    assert({
      given: 'a retry of an adjustment with no recorded Square failure',
      should: 'refuse it without calling Square, since it may already be there',
      actual: [retried, batchCreateChanges.mock.calls.length],
      expected: [[400, 'Este ajuste no tiene un envío fallido a Square que reintentar'], 0],
    });
  });
});

describe('InventoryAdjustmentService.createAdjustment cutover (Postgres)', () => {
  test('a location not cut over yet', async () => {
    const { id: notCutOver } = await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name: 'Oriente' } });
    const { productId } = await productWithBatches([]);

    let error: string | undefined;
    try {
      await service.createAdjustment({ locationId: notCutOver, productId, type: 'FOUND', quantity: 5, unitCost: 1 });
    } catch (e) {
      error = (e as Error).message;
    }

    assert({
      given: 'a location whose cutover has not finished',
      should: 'refuse the adjustment, since the cutover would count that stock again',
      actual: [error, await prisma.inventory.count({ where: { productId } })],
      expected: ['Esta sucursal aún no ha hecho su corte. Los movimientos de inventario se podrán registrar cuando termine.', 0],
    });
  });

  test('a cut-over location, dated today', async () => {
    const { productId } = await productWithBatches([]);
    const noonToday = new Date();
    noonToday.setHours(12, 0, 0, 0);

    const result = await service.createAdjustment({
      locationId, productId, type: 'FOUND', quantity: 5, unitCost: 1, effectiveDate: noonToday,
    });

    assert({
      given: 'a date-only "today" (parsed as noon) at a cut-over location',
      should: 'record the adjustment',
      actual: result.inventoryImpact.newTotal,
      expected: 5,
    });
  });

  test('a date on or before the cutover', async () => {
    const { productId } = await productWithBatches([]);

    let error: string | undefined;
    try {
      await service.createAdjustment({
        locationId, productId, type: 'FOUND', quantity: 5, unitCost: 1, effectiveDate: new Date('2026-08-15'),
      });
    } catch (e) {
      error = (e as Error).message;
    }

    assert({
      given: 'an adjustment dated before the location\'s cutover',
      should: 'refuse it',
      actual: error,
      expected: 'No se pueden registrar ajustes con fecha anterior al corte: el inventario de esta sucursal está cerrado hasta esa fecha.',
    });
  });
});

describe('Inventory quantity constraint (Postgres)', () => {
  test('any writer driving a batch below zero', async () => {
    const { batches: [batch] } = await productWithBatches([{ quantity: 2, unitCost: 1, receivedAt: '2026-10-01' }]);

    let error: string | undefined;
    try {
      await prisma.inventory.update({ where: { id: batch.id }, data: { quantity: { decrement: 3 } } });
    } catch (e) {
      error = (e as Error).message;
    }

    assert({
      given: 'a write that would leave a batch negative, from outside the adjustment service',
      should: 'be refused by the database',
      actual: error?.includes('Inventory_quantity_nonnegative'),
      expected: true,
    });
  });
});

describe('InventoryAdjustmentService.getAdjustmentsByProduct (Postgres)', () => {
  test("more of a product's adjustments than a list holds", async () => {
    const { productId } = await productWithBatches([]);
    await prisma.inventoryAdjustment.createMany({
      data: Array.from({ length: 101 }, (_, i) => ({
        locationId, productId, type: 'FOUND' as const, quantity: 1, unitCost: 1, totalCost: 1,
        adjustedAt: new Date(Date.UTC(2026, 9, 1, 0, i)),
      })),
    });

    const listed = await service.getAdjustmentsByProduct(productId);

    assert({
      given: "101 adjustments of one product",
      should: 'list the newest 100',
      actual: [listed.length, listed[0].adjustedAt.toISOString()],
      expected: [100, '2026-10-01T01:40:00.000Z'],
    });
  });
});

describe('InventoryAdjustmentService.getAdjustmentsByLocation (Postgres)', () => {
  test('limits outside the allowed range', async () => {
    const { id: sur } = await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name: 'Sur' } });
    const { productId } = await productWithBatches([]);
    const rows = Array.from({ length: 501 }, (_, i) => ({
      locationId: sur, productId, type: 'FOUND' as const, quantity: 1, unitCost: 1, totalCost: 1,
      adjustedAt: new Date(Date.UTC(2026, 9, 1, 0, i)),
    }));
    // In chunks: one 501-row insert crashes PGlite.
    for (let i = 0; i < rows.length; i += 100) {
      await prisma.inventoryAdjustment.createMany({ data: rows.slice(i, i + 100) });
    }

    const counts = [];
    for (const limit of [undefined, 0, -1, 1000]) {
      counts.push((await service.getAdjustmentsByLocation(sur, { limit })).length);
    }

    assert({
      given: 'a missing, zero, negative and too-large limit',
      should: 'apply the same default and cap as every other list',
      actual: counts,
      expected: [100, 100, 100, 500],
    });
  });
});

describe('InventoryAdjustmentService movement lists (Postgres)', () => {
  async function storeWithAdjustments(rows: Array<{ adjustedBy: string | null; at: string }>) {
    const { id: storeId } = await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name: 'Movimientos' } });
    const { productId } = await productWithBatches([]);
    for (const { adjustedBy, at } of rows) {
      await prisma.inventoryAdjustment.create({
        data: { locationId: storeId, productId, type: 'FOUND', quantity: 1, unitCost: 1, totalCost: 1, adjustedBy, adjustedAt: new Date(at) },
      });
    }
    return { storeId, productId };
  }

  test('who made each one', async () => {
    const { id: employeeId } = await prisma.employee.create({ data: { name: 'Lupita' } });
    const { storeId, productId } = await storeWithAdjustments([
      { adjustedBy: employeeId, at: '2026-10-03T00:00:00Z' },
      { adjustedBy: 'SYSTEM', at: '2026-10-02T00:00:00Z' },
      { adjustedBy: null, at: '2026-10-01T00:00:00Z' },
    ]);

    const byLocation = await service.getAdjustmentsByLocation(storeId);
    const byProduct = await service.getAdjustmentsByProduct(productId, storeId);

    assert({
      given: 'adjustments by an employee, by the system and by no one',
      should: "name the employee, and give no name when there's no employee",
      actual: [byLocation.map((r) => r.adjustedByName), byProduct.map((r) => r.adjustedByName)],
      expected: [['Lupita', null, null], ['Lupita', null, null]],
    });
  });

  test('paging with a cursor', async () => {
    const { storeId } = await storeWithAdjustments([
      { adjustedBy: null, at: '2026-10-03T00:00:00Z' },
      { adjustedBy: null, at: '2026-10-02T00:00:00Z' },
      { adjustedBy: null, at: '2026-10-02T00:00:00Z' },
      { adjustedBy: null, at: '2026-10-01T00:00:00Z' },
    ]);
    const all = await service.getAdjustmentsByLocation(storeId);

    const first = await service.getAdjustmentsByLocation(storeId, { limit: 2 });
    const cursor = nextMovementCursor(first, 2, 'adjustedAt');
    const second = await service.getAdjustmentsByLocation(storeId, { limit: 2, cursor: cursor ?? undefined });

    assert({
      given: 'two adjustments at the same time split across a page boundary',
      should: 'list each once, newest first then by id',
      actual: [...first, ...second].map((r) => r.id),
      expected: all.map((r) => r.id),
    });
    assert({ given: 'adjustments at the same time', should: 'order them by id, highest first', actual: all[1].id > all[2].id, expected: true });
  });
});

describe('InventoryAdjustmentService counted correction, a copy that committed after the first lookup (Postgres)', () => {
  /** Sends a count, then a copy whose first lookup misses, as if the two had raced. */
  async function lateCopy(stockChangesBetween: boolean) {
    const { productId, batches: [batch] } = await productWithBatches([{ quantity: 10, unitCost: 2, receivedAt: '2026-10-01' }]);
    const input = { locationId, productId, type: 'COUNT_CORRECTION' as const, countedQuantity: 7, clientRequestId: `late-${productId}`, syncToSquare: true };
    const send = vi.spyOn(service, 'syncCommitted').mockResolvedValue({ synced: true });
    const first = await service.createAdjustment(input);
    if (stockChangesBetween) await prisma.inventory.update({ where: { id: batch.id }, data: { quantity: 5 } });
    send.mockClear();
    vi.spyOn(service as any, 'findByClientRequestId').mockResolvedValueOnce(null);
    const copy = await service.createAdjustment(input).catch((e: Error) => e.message);
    const sends = send.mock.calls.length;
    vi.restoreAllMocks();
    return { copy: typeof copy === 'string' ? copy : [copy.adjustment.id === first.adjustment.id, copy.replayed], sends };
  }

  test('stock moved since the first copy', async () => {
    assert({
      given: 'a late copy of a count',
      should: 'return the first adjustment without sending it to Square again',
      actual: await lateCopy(true),
      expected: { copy: [true, true], sends: 0 },
    });
  });

  test('stock unchanged since the first copy', async () => {
    assert({
      given: 'a late copy when stock already equals the count',
      should: 'return the first adjustment, not refuse it as nothing to adjust',
      actual: await lateCopy(false),
      expected: { copy: [true, true], sends: 0 },
    });
  });
});
