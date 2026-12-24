/** Traspasar and expired stock: a send that would take any of it is refused, and each product's position can be read beforehand. */
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { InventoryAdjustmentService } from './inventory-adjustment.service';
import { TransferService } from './transfer.service';
import { businessDay } from './business-date';

let prisma: PrismaService;
let stop: () => Promise<void>;
let transfers: TransferService;
let centro: string;
let norte: string;

beforeAll(async () => {
  ({ prisma, stop } = await startPostgres());
  ({ id: centro } = await prisma.location.create({ data: { squareId: 'SQ-CENTRO', name: 'Centro' } }));
  ({ id: norte } = await prisma.location.create({ data: { squareId: 'SQ-NORTE', name: 'Norte' } }));
  await prisma.cutoverLock.createMany({ data: [centro, norte].map((locationId) => ({ locationId, cutoverDate: new Date('2026-09-01') })) });
  transfers = new TransferService(prisma, new InventoryAdjustmentService(prisma));
}, 120_000);

afterAll(() => stop?.());

const inDays = (days: number) => new Date(`${businessDay(new Date(Date.now() + days * 86_400_000))}T18:00:00Z`);

/** A product at Centro with these lots, oldest received first: [units, days until expiry or null]. */
async function product(name: string, lots: [number, number | null][]) {
  const { id } = await prisma.product.create({ data: { name } });
  for (const [i, [quantity, days]] of lots.entries()) {
    await prisma.inventory.create({
      data: { productId: id, locationId: centro, quantity, unitCost: 2, receivedAt: new Date(Date.UTC(2026, 9, i + 1)), expiryDate: days === null ? null : inDays(days) },
    });
  }
  return id;
}

const stock = async (productId: string) =>
  (await prisma.inventory.aggregate({ where: { productId, locationId: centro }, _sum: { quantity: true } }))._sum.quantity;

const send = (items: [string, number][], clientRequestId = `req-${Math.random()}`) =>
  transfers.shipBatch({ fromLocationId: centro, toLocationId: norte, clientRequestId, receiveOnSend: false, items: items.map(([productId, quantity]) => ({ productId, quantity })) });

const refusal = (p: Promise<unknown>) => p.then(() => 'done' as const, (e: any) => ({ status: e.status, ...e.getResponse() }));

describe('TransferService send of expired stock', () => {
  test('an expired lot further down the take', async () => {
    const id = await product('Aspirina', [[3, 200], [4, -1], [5, 300]]);
    const clean = await refusal(send([[id, 3]]));
    const tooFar = (await refusal(transfers.ship({ productId: id, fromLocationId: centro, toLocationId: norte, quantity: 2 }))) as any;

    assert({
      given: 'a send that stays on good lots, then one that would reach an expired lot',
      should: 'allow the first and refuse the second with the expired units, taking nothing',
      actual: [clean, [tooFar.status, tooFar.code, tooFar.productId, tooFar.productName, tooFar.expiredUnits], await stock(id)],
      expected: ['done', [409, 'EXPIRED_STOCK', id, 'Aspirina', 2], 9],
    });
  });

  test('expiring today and tomorrow', async () => {
    const today = await product('Hoy', [[1, 0]]);
    const tomorrow = await product('Mañana', [[1, 1]]);

    assert({
      given: 'a lot expiring today and one expiring tomorrow',
      should: 'refuse the first only',
      actual: [((await refusal(send([[today, 1]]))) as any).code, await refusal(send([[tomorrow, 1]]))],
      expected: ['EXPIRED_STOCK', 'done'],
    });
  });

  test('several expired products in one send', async () => {
    const a = await product('Bromuro', [[2, -5]]);
    const good = await product('Curitas', [[2, null]]);
    const b = await product('Dolac', [[1, -1], [1, 50]]);
    const r = (await refusal(send([[a, 2], [good, 1], [b, 2]]))) as any;

    assert({
      given: 'two expired products and a good one',
      should: 'name every expired product and send nothing',
      actual: [
        r.code,
        [...r.products].sort((x: any, y: any) => x.productName.localeCompare(y.productName)).map((p: any) => [p.productId, p.productName, p.expiredUnits]),
        r.productId === r.products[0].productId,
        r.message.includes('Bromuro') && r.message.includes('Dolac'),
        [await stock(a), await stock(good), await stock(b)],
      ],
      expected: ['EXPIRED_STOCK', [[a, 'Bromuro', 2], [b, 'Dolac', 1]], true, true, [2, 2, 2]],
    });
  });

  test('a repeat of a send whose stock has expired since', async () => {
    const id = await product('Eutirox', [[5, 10]]);
    const first = await send([[id, 2]], 'repeat-1');
    await prisma.inventory.updateMany({ where: { productId: id }, data: { expiryDate: inDays(-1) } });
    const again = await send([[id, 2]], 'repeat-1');

    assert({
      given: 'the same clientRequestId sent again after the lot expired',
      should: 'return the first shipment',
      actual: [again.id, await stock(id)],
      expected: [first.id, 3],
    });
  });
});

describe('TransferService.positions', () => {
  test('a product with an expired lot behind a good one, with a destination', async () => {
    const id = await product('Flanax', [[3, 20], [4, -2]]);
    await prisma.inventory.create({ data: { productId: id, locationId: norte, quantity: 1, unitCost: 2, receivedAt: new Date('2026-10-01') } });
    await prisma.productStockStats.create({ data: { productId: id, locationId: norte, unitsSold: 10, windowDays: 28, typicalOnHand: 5, weeksWithSales: 4, daysAtZero: 0, stockOuts: 0, computedAt: new Date() } });
    const bare = await product('Gelan', []);

    assert({
      given: 'two products, one with stock and stats and one with neither',
      should: "give each one's origin stock and first lot out, and the destination's stock and weekly sales",
      actual: await transfers.positions({ fromLocationId: centro, toLocationId: norte, productIds: [id, bare, 'nope'] }),
      expected: {
        [id]: { sellable: 3, expired: 4, firstLotDaysToExpiry: 20, firstLotQuantity: 3, destination: { sellable: 1, expired: 0, inTransit: 0, ratePerWeek: 2.5 } },
        [bare]: { sellable: 0, expired: 0, firstLotDaysToExpiry: null, firstLotQuantity: 0, destination: { sellable: 0, expired: 0, inTransit: 0, ratePerWeek: null } },
      },
    });
  });

  test('without a destination', async () => {
    const id = await product('Histiacil', [[2, null]]);

    assert({
      given: 'no destination',
      should: 'answer the origin alone',
      actual: (await transfers.positions({ fromLocationId: centro, productIds: [id] }))[id],
      expected: { sellable: 2, expired: 0, firstLotDaysToExpiry: null, firstLotQuantity: 2, destination: null },
    });
  });
});
