/**
 * Receiving against a real Postgres engine (see testing/pglite.ts).
 */
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { InventoryReceivingService } from './inventory-receiving.service';
import { nextMovementCursor } from './movement-list';

let prisma: PrismaService;
let stop: () => Promise<void>;
let service: InventoryReceivingService;

beforeAll(async () => {
  ({ prisma, stop } = await startPostgres());
  service = new InventoryReceivingService(prisma);
}, 120_000);

afterAll(() => stop?.());

const notCutOverMessage = 'Esta sucursal aún no ha hecho su corte. Los movimientos de inventario se podrán registrar cuando termine.';
const refusal = (promise: Promise<unknown>) => promise.then(() => 'done', (e: { getStatus?: () => number; response?: { code?: string } }) => [e.getStatus?.(), e.response?.code]);

describe('InventoryReceivingService.receiveInventory cutover (Postgres)', () => {
  test('a location not cut over yet', async () => {
    const { id: locationId } = await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name: 'Oriente' } });
    const { id: productId } = await prisma.product.create({ data: { name: `P-${Math.random()}` } });

    const error = await service.receiveInventory({ locationId, productId, quantity: 5, unitCost: 2 })
      .then(() => undefined, (e: Error) => e.message);

    assert({
      given: 'stock received at a location whose cutover has not finished',
      should: 'refuse it, since the cutover would count that stock again',
      actual: [error, await prisma.inventory.count({ where: { productId } })],
      expected: [notCutOverMessage, 0],
    });
  });

  test('a cut-over location', async () => {
    const { id: locationId } = await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name: 'Lolita' } });
    await prisma.cutoverLock.create({ data: { locationId, cutoverDate: new Date('2026-09-01') } });
    const { id: productId } = await prisma.product.create({ data: { name: `P-${Math.random()}` } });

    await service.receiveInventory({ locationId, productId, quantity: 5, unitCost: 2 });

    assert({
      given: 'stock received at a cut-over location',
      should: 'add it as a batch',
      actual: (await prisma.inventory.aggregate({ where: { productId }, _sum: { quantity: true } }))._sum.quantity,
      expected: 5,
    });
  });
});

describe('InventoryReceivingService.receiveInventory request ids (Postgres)', () => {
  /** A cut-over location and a product to receive there. */
  async function setup() {
    const { id: locationId } = await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name: 'Centro' } });
    await prisma.cutoverLock.create({ data: { locationId, cutoverDate: new Date('2026-09-01') } });
    const { id: productId } = await prisma.product.create({ data: { name: `P-${Math.random()}` } });
    return { locationId, productId };
  }

  test('a request id already used for a different receiving', async () => {
    const { locationId, productId } = await setup();
    const clientRequestId = `req-reused-${productId}`;
    await service.receiveInventory({ locationId, productId, quantity: 5, unitCost: 2, clientRequestId });
    const { id: norte } = await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name: 'Norte' } });

    const request = { locationId, productId, quantity: 5, unitCost: 2, clientRequestId };
    const outcomes = [];
    for (const attempt of [{ locationId: norte }, { productId: 'other' }, { quantity: 6 }, { unitCost: 3 }]) {
      outcomes.push(await service.receiveInventory({ ...request, ...attempt }).then(
        () => 'returned',
        (e: Error) => e.message,
      ));
    }

    assert({
      given: 'the request id resent from another location, for another product, with another quantity or another unit cost',
      should: 'refuse each instead of returning the original receiving, and add no stock',
      actual: [outcomes, (await prisma.inventory.aggregate({ where: { productId }, _sum: { quantity: true } }))._sum.quantity],
      expected: [Array(4).fill('This clientRequestId was already used for a different receiving'), 5],
    });

    assert({
      given: 'the receiving request id reused',
      should: 'answer 409 with the code CLIENT_REQUEST_ID_REUSED',
      actual: await Promise.all([{ locationId: norte }, { productId: 'other' }, { quantity: 6 }, { unitCost: 3 }].map((a) => refusal(service.receiveInventory({ ...request, ...a })))),
      expected: Array(4).fill([409, 'CLIENT_REQUEST_ID_REUSED']),
    });
  });

  test('the same replay arriving twice at once', async () => {
    const { locationId, productId } = await setup();
    const request = { locationId, productId, quantity: 5, unitCost: 2, clientRequestId: `req-race-${productId}` };

    const [first, second] = await Promise.all([service.receiveInventory(request), service.receiveInventory(request)]);

    assert({
      given: 'two copies of one offline-queue replay racing',
      should: 'record the receiving once and return it to both',
      actual: [
        second.receiving.id === first.receiving.id,
        (await prisma.inventory.aggregate({ where: { productId }, _sum: { quantity: true } }))._sum.quantity,
      ],
      expected: [true, 5],
    });
  });
});

describe('InventoryReceivingService.receiveInventory input (Postgres)', () => {
  test('a quantity or cost that is not a valid number', async () => {
    const { id: locationId } = await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name: 'Centro' } });
    await prisma.cutoverLock.create({ data: { locationId, cutoverDate: new Date('2026-09-01') } });
    const { id: productId } = await prisma.product.create({ data: { name: `P-${Math.random()}` } });

    const outcomes = [];
    for (const attempt of [{ quantity: 1.5 }, { quantity: undefined }, { unitCost: '2' }, { unitCost: NaN }]) {
      outcomes.push(await service.receiveInventory({ locationId, productId, quantity: 5, unitCost: 2, ...attempt } as any).then(
        () => 'received',
        (e: any) => e.status,
      ));
    }

    assert({
      given: 'a fractional or missing quantity, and a unit cost sent as text or NaN',
      should: 'refuse each with a 400 and add no stock',
      actual: [outcomes, await prisma.inventory.count({ where: { productId } })],
      expected: [[400, 400, 400, 400], 0],
    });
  });
});

describe('InventoryReceivingService Square sync (Postgres)', () => {
  test('Square rejecting a receipt, then a retry', async () => {
    const batchCreateChanges = vi.fn()
      .mockResolvedValueOnce({ errors: [{ code: 'SERVICE_UNAVAILABLE', detail: 'Square is down' }] })
      .mockResolvedValue({ counts: [] });
    const synced = new InventoryReceivingService(prisma);
    synced['squareClient'] = { inventory: { batchCreateChanges } } as any;
    const { id: locationId } = await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name: 'Sur' } });
    await prisma.cutoverLock.create({ data: { locationId, cutoverDate: new Date('2026-09-01') } });
    const { id: productId } = await prisma.product.create({ data: { name: `P-${Math.random()}` } });
    await prisma.catalogMapping.create({ data: { productId, squareVariationId: `v-${productId}` } });

    const { receiving, squareSync } = await synced.receiveInventory({ locationId, productId, quantity: 3, unitCost: 5, syncToSquare: true });
    const afterReceive = await prisma.inventoryReceiving.findUniqueOrThrow({ where: { id: receiving.id } });
    const retry = await synced.retrySquareSync(receiving.id);
    const afterRetry = await prisma.inventoryReceiving.findUniqueOrThrow({ where: { id: receiving.id } });

    assert({
      given: 'a receipt Square rejected, then retried while Square is up',
      should: 'record the failure, then the success, both keyed on the receiving',
      actual: [
        squareSync,
        [afterReceive.squareSynced, afterReceive.squareSyncError],
        retry,
        [afterRetry.squareSynced, afterRetry.squareSyncError, afterRetry.squareSyncedAt instanceof Date],
        batchCreateChanges.mock.calls.map(([r]) => r.idempotencyKey),
      ],
      expected: [
        { synced: false, error: 'Square is down' },
        [false, 'Square is down'],
        { synced: true },
        [true, null, true],
        [receiving.id, receiving.id],
      ],
    });
  });

  test('retrying a receipt never sent to Square', async () => {
    const batchCreateChanges = vi.fn().mockResolvedValue({ counts: [] });
    const synced = new InventoryReceivingService(prisma);
    synced['squareClient'] = { inventory: { batchCreateChanges } } as any;
    const { id: locationId } = await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name: 'Sur' } });
    await prisma.cutoverLock.create({ data: { locationId, cutoverDate: new Date('2026-09-01') } });
    const { id: productId } = await prisma.product.create({ data: { name: `P-${Math.random()}` } });
    await prisma.catalogMapping.create({ data: { productId, squareVariationId: `v-${productId}` } });

    const { receiving } = await synced.receiveInventory({ locationId, productId, quantity: 3, unitCost: 5, syncToSquare: false });
    const retried = await synced.retrySquareSync(receiving.id).then(() => 'retried', (e: any) => [e.status, e.message]);

    assert({
      given: 'a retry of a receipt with no recorded Square failure',
      should: 'refuse it without calling Square, since it may already be there',
      actual: [retried, batchCreateChanges.mock.calls.length],
      expected: [[400, 'Esta recepción no tiene un envío fallido a Square que reintentar'], 0],
    });
  });
});

describe('InventoryReceivingService.getReceivingsByProduct (Postgres)', () => {
  test("more of a product's receivings than a list holds", async () => {
    const { id: locationId } = await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name: 'Poniente' } });
    const { id: productId } = await prisma.product.create({ data: { name: `P-${Math.random()}` } });
    const batchIds = Array.from({ length: 101 }, () => crypto.randomUUID());
    await prisma.inventory.createMany({ data: batchIds.map((id) => ({ id, productId, locationId, quantity: 1, unitCost: 1, receivedAt: new Date('2026-10-01') })) });
    await prisma.inventoryReceiving.createMany({
      data: batchIds.map((inventoryBatchId, i) => ({
        locationId, productId, inventoryBatchId, quantity: 1, unitCost: 1, totalCost: 1,
        receivedAt: new Date(Date.UTC(2026, 9, 1, 0, i)),
      })),
    });

    const listed = await service.getReceivingsByProduct(productId);

    assert({
      given: "101 receivings of one product",
      should: 'list the newest 100',
      actual: [listed.length, listed[0].receivedAt.toISOString()],
      expected: [100, '2026-10-01T01:40:00.000Z'],
    });
  });
});

describe('InventoryReceivingService.receiveInventory where the product is sold (Postgres)', () => {
  async function cutOverStore(name: string) {
    const { id } = await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name } });
    await prisma.cutoverLock.create({ data: { locationId: id, cutoverDate: new Date('2026-09-01') } });
    return id;
  }

  test('a product sold only at another store', async () => {
    const soldAt = await cutOverStore('Centro');
    const here = await cutOverStore('Norte');
    const { id: productId } = await prisma.product.create({ data: { name: `P-${Math.random()}`, soldOnlyAtLocationId: soldAt } });

    const response = await service.receiveInventory({ locationId: here, productId, quantity: 1, unitCost: 8 })
      .then(() => undefined, (e) => e.getResponse?.());

    assert({
      given: 'stock received at a store that does not sell the product',
      should: 'refuse it with a code the app can show, and record nothing',
      actual: [response?.code, await prisma.inventory.count({ where: { productId } })],
      expected: ['PRODUCT_NOT_SOLD_AT_LOCATION', 0],
    });
  });

  test('a product sold only at this store', async () => {
    const here = await cutOverStore('Sur');
    const { id: productId } = await prisma.product.create({ data: { name: `P-${Math.random()}`, soldOnlyAtLocationId: here } });

    await service.receiveInventory({ locationId: here, productId, quantity: 3, unitCost: 2 });

    assert({
      given: 'stock received at the one store that sells the product',
      should: 'add it as a batch',
      actual: (await prisma.inventory.aggregate({ where: { productId }, _sum: { quantity: true } }))._sum.quantity,
      expected: 3,
    });
  });
});

describe('InventoryReceivingService.receiveInventory lot', () => {
  test('a receiving with caducidad and lote', async () => {
    const { id: locationId } = await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name: 'Lolita' } });
    await prisma.cutoverLock.create({ data: { locationId, cutoverDate: new Date('2026-09-01') } });
    const { id: productId } = await prisma.product.create({ data: { name: `P-${Math.random()}` } });

    await service.receiveInventory({ locationId, productId, quantity: 5, unitCost: 2, expiryDate: new Date('2027-01-01'), batchNumber: 'A12' });
    const batch = await prisma.inventory.findFirstOrThrow({ where: { productId } });

    assert({
      given: 'stock received with caducidad ene-2027 and lote A12',
      should: 'carry both on the batch, so they shrink as it sells',
      actual: [batch.expiryDate?.toISOString().slice(0, 10), batch.lotNumber],
      expected: ['2027-01-01', 'A12'],
    });
  });
});

describe('InventoryReceivingService movement lists (Postgres)', () => {
  async function storeWithReceivings(rows: Array<{ receivedBy: string | null; at: string }>) {
    const { id: locationId } = await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name: 'Movimientos' } });
    const { id: productId } = await prisma.product.create({ data: { name: `P-${Math.random()}` } });
    for (const { receivedBy, at } of rows) {
      const batch = await prisma.inventory.create({ data: { productId, locationId, quantity: 1, unitCost: 1, receivedAt: new Date(at) } });
      await prisma.inventoryReceiving.create({
        data: { locationId, productId, inventoryBatchId: batch.id, quantity: 1, unitCost: 1, totalCost: 1, receivedBy, receivedAt: new Date(at) },
      });
    }
    return { locationId, productId };
  }

  test('who received each one', async () => {
    const { id: employeeId } = await prisma.employee.create({ data: { name: 'Lupita' } });
    const { locationId, productId } = await storeWithReceivings([
      { receivedBy: employeeId, at: '2026-10-03T00:00:00Z' },
      { receivedBy: 'SYSTEM', at: '2026-10-02T00:00:00Z' },
      { receivedBy: null, at: '2026-10-01T00:00:00Z' },
    ]);

    const byLocation = await service.getReceivingsByLocation(locationId);
    const byProduct = await service.getReceivingsByProduct(productId);

    assert({
      given: 'receivings by an employee, by the system and by no one',
      should: "name the employee, and give no name when there's no employee",
      actual: [byLocation.map((r) => r.receivedByName), byProduct.map((r) => r.receivedByName)],
      expected: [['Lupita', null, null], ['Lupita', null, null]],
    });
  });

  test('paging with a cursor', async () => {
    const { locationId } = await storeWithReceivings([
      { receivedBy: null, at: '2026-10-03T00:00:00Z' },
      { receivedBy: null, at: '2026-10-02T00:00:00Z' },
      { receivedBy: null, at: '2026-10-02T00:00:00Z' },
      { receivedBy: null, at: '2026-10-01T00:00:00Z' },
    ]);
    const all = await service.getReceivingsByLocation(locationId);

    const first = await service.getReceivingsByLocation(locationId, { limit: 2 });
    const cursor = nextMovementCursor(first, 2, 'receivedAt');
    const second = await service.getReceivingsByLocation(locationId, { limit: 2, cursor: cursor ?? undefined });
    const end = nextMovementCursor(second.slice(0, 1), 2, 'receivedAt');

    assert({
      given: 'two receivings at the same time split across a page boundary',
      should: 'list each once, newest first then by id, with no cursor after a short page',
      actual: [[...first, ...second].map((r) => r.id), end],
      expected: [all.map((r) => r.id), null],
    });
    assert({
      given: 'receivings at the same time',
      should: 'order them by id, highest first',
      actual: all[1].id > all[2].id,
      expected: true,
    });
  });

  test('an unreadable cursor', async () => {
    const { locationId } = await storeWithReceivings([]);
    const error = await service.getReceivingsByLocation(locationId, { cursor: 'nope' }).catch((e) => e);
    assert({ given: 'a cursor the server never made', should: 'refuse with 400', actual: error.status, expected: 400 });
  });
});

describe('InventoryReceivingService.getReceivingSummary labels (#17)', () => {
  test('a receiving with no supplier', async () => {
    const { id: locationId } = await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name: 'Centro' } });
    const { id: productId } = await prisma.product.create({ data: { name: `P-${Math.random()}` } });
    const batch = await prisma.inventory.create({ data: { locationId, productId, quantity: 2, unitCost: 5, receivedAt: new Date() } });
    await prisma.inventoryReceiving.create({ data: { locationId, productId, quantity: 2, unitCost: 5, totalCost: 10, inventoryBatchId: batch.id } });

    const summary = await service.getReceivingSummary(locationId);
    assert({
      given: 'stock received with no supplier',
      should: 'name the supplier in Spanish',
      actual: summary.bySupplier.map((s) => s.supplierName),
      expected: ['Sin proveedor'],
    });
  });
});
