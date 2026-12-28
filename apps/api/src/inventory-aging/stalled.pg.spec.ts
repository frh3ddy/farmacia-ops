/** Stock that isn't selling ("Dinero detenido") against a real Postgres engine (see testing/pglite.ts). */
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { stalledStock, stalledProductIds } from './stalled';

let prisma: PrismaService;
let stop: () => Promise<void>;

beforeAll(async () => {
  ({ prisma, stop } = await startPostgres());
}, 120_000);

afterAll(() => stop?.());

const NOW = new Date('2027-03-01T18:00:00Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);

const newStore = async () =>
  (await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name: `T-${Math.random()}` } })).id;
const newProduct = async (name: string, data: Record<string, unknown> = {}) =>
  (await prisma.product.create({ data: { name, ...data } })).id;
/** A lot; bought long ago unless said otherwise. */
const lot = (locationId: string, productId: string, over: Record<string, unknown> = {}) =>
  prisma.inventory.create({
    data: { locationId, productId, quantity: 2, unitCost: 10, receivedAt: daysAtZeroDefault, source: 'OPENING_BALANCE', ...over },
  });
const daysAtZeroDefault = daysAgo(200);
/** An imported Square sale. */
const sold = (locationId: string, productId: string, days: number) =>
  prisma.salesHistoryLine.create({
    data: { squareOrderId: `O-${Math.random()}`, squareLineUid: `L-${Math.random()}`, locationId, productId, quantity: 1, soldAt: daysAgo(days) },
  });

/** name -> the group it is in, for every stalled product of a store. */
const grouped = async (locationId: string) => {
  const found: Record<string, string> = {};
  for (const group of ['OVER_180', 'DAYS_90_179', 'NO_SALE'] as const) {
    const { groups } = await stalledStock(prisma, locationId, { group, limit: 200 }, NOW);
    for (const item of groups.find((g) => g.group === group)!.items) found[item.name] = group;
  }
  return found;
};

describe('stalledStock() membership', () => {
  test('by last sale', async () => {
    const store = await newStore();
    for (const [name, days] of [['hoy', 0], ['89', 89], ['90', 90], ['179', 179], ['180', 180], ['nunca', null]] as const) {
      const id = await newProduct(name);
      await lot(store, id);
      if (days !== null) await sold(store, id, days);
    }
    const empty = await newProduct('sin existencias');
    await lot(store, empty, { quantity: 0 });

    assert({
      given: 'products with stock last sold 0, 89, 90, 179, 180 days ago and never, and one without stock',
      should: 'put those 90 days or more in their group',
      actual: await grouped(store),
      expected: { '90': 'DAYS_90_179', '179': 'DAYS_90_179', '180': 'OVER_180', nunca: 'NO_SALE' },
    });
  });

  test('recent purchases', async () => {
    const store = await newStore();
    const other = await newStore();
    const bought = { source: 'PURCHASE', receivedAt: daysAgo(10) };
    await lot(store, await newProduct('recién comprado'), bought);
    const mixed = await newProduct('compra vieja y nueva');
    await lot(store, mixed, bought);
    await lot(store, mixed, { source: 'PURCHASE', receivedAt: daysAgo(90) });
    const adjusted = await newProduct('ajuste reciente');
    await lot(store, adjusted, { source: 'ADJUSTMENT', receivedAt: daysAgo(10) });
    await lot(store, await newProduct('apertura reciente'), { receivedAt: daysAgo(10), migrationId: 'cutover-1' });
    // A product created with stock on hand: its opening lot is its real arrival.
    await lot(store, await newProduct('producto nuevo'), { receivedAt: daysAgo(10) });
    await lot(store, await newProduct('producto creado hace meses'), { receivedAt: daysAgo(90) });
    // Bought 10 days ago at another store and moved here twice.
    const moved = await newProduct('traspasado');
    const move = async (from: { id: string }, toStore: string) => {
      const to = await lot(toStore, moved, { source: 'ADJUSTMENT', receivedAt: daysAgo(10) });
      const { id: transferId } = await prisma.transfer.create({
        data: { fromLocationId: other, toLocationId: toStore, productId: moved, quantity: 2, createdBy: 'x' } as any,
      });
      await prisma.transferLine.create({
        data: { transferId, sourceInventoryId: from.id, quantity: 2, unitCost: 10, originalReceivedAt: daysAgo(10), destinationInventoryId: to.id },
      });
      return to;
    };
    const origin = await lot(other, moved, { ...bought, quantity: 0 });
    await move(await move(origin, other), store);
    // A piece split from a transferred recent purchase (a count that set two caducidades).
    const split = await newProduct('pieza de traspaso');
    const bought2 = await lot(other, split, { ...bought, quantity: 0 });
    const arrived = await lot(store, split, { source: 'ADJUSTMENT', receivedAt: daysAgo(10) });
    const { id: transferId } = await prisma.transfer.create({
      data: { fromLocationId: other, toLocationId: store, productId: split, quantity: 4, createdBy: 'x' } as any,
    });
    await prisma.transferLine.create({
      data: { transferId, sourceInventoryId: bought2.id, quantity: 4, unitCost: 10, originalReceivedAt: daysAgo(10), destinationInventoryId: arrived.id },
    });
    await lot(store, split, { source: 'ADJUSTMENT', receivedAt: daysAgo(10), splitFromId: arrived.id });
    await prisma.inventory.updateMany({ where: { locationId: other, productId: moved }, data: { quantity: 0 } });

    assert({
      given: 'recent purchases and a new product\'s stock, beside older, adjusted and migrated lots',
      should: 'leave out only the products whose every lot really arrived recently',
      actual: Object.keys(await grouped(store)).sort(),
      expected: ['ajuste reciente', 'apertura reciente', 'compra vieja y nueva', 'producto creado hace meses'],
    });
  });

  test('paused, discontinued and boxes sold loose', async () => {
    const store = await newStore();
    const paused = await newProduct('en pausa');
    await lot(store, paused);
    await prisma.productStoreStatus.create({ data: { productId: paused, locationId: store, pausedAt: daysAgo(1) } });
    await lot(store, await newProduct('descontinuado', { isDiscontinued: true }));
    await lot(store, await newProduct('solo de otra sucursal', { soldOnlyAtLocationId: await newStore() }));
    const box = await newProduct('caja que se vende suelta');
    const loose = await newProduct('suelto');
    await lot(store, box);
    await sold(store, loose, 3);
    await prisma.productLooseLink.create({ data: { locationId: store, boxProductId: box, looseProductId: loose } });

    assert({
      given: 'a paused product, a discontinued one, one sold only elsewhere, and a box whose pieces sold this week',
      should: 'list none of them',
      actual: await grouped(store),
      expected: {},
    });
  });
});

describe('stalledStock() totals and pages', () => {
  test('figures and actions', async () => {
    const store = await newStore();
    const other = await newStore();
    const cheap = await newProduct('barato');
    await lot(store, cheap, { quantity: 1, unitCost: 5 });
    await sold(store, cheap, 200);
    const dear = await newProduct('caro');
    await lot(store, dear, { quantity: 3, unitCost: 10.5 });
    await lot(store, dear, { quantity: 1, unitCost: 10 });
    await sold(store, dear, 200);
    await sold(other, dear, 5);
    for (const name of ['a', 'b', 'c', 'd']) await lot(store, await newProduct(name), { quantity: 1, unitCost: 100 });

    const all = await stalledStock(prisma, store, {}, NOW);
    const page = await stalledStock(prisma, store, { group: 'NO_SALE', limit: 3, offset: 3 }, NOW);
    const [over] = all.groups;

    assert({
      given: 'two products last sold long ago and four never sold',
      should: 'total everything and order each group by cash, with three items each',
      actual: [all.total, all.groups.map((g) => [g.group, g.products, g.cash, g.items.length])],
      expected: [
        { products: 6, cash: '446.50' },
        [['OVER_180', 2, '46.50', 2], ['DAYS_90_179', 0, '0.00', 0], ['NO_SALE', 4, '400.00', 3]],
      ],
    });
    assert({
      given: 'one that sells at the other store and one that does not',
      should: 'suggest a transfer for the first and no reorder for the second',
      actual: over.items.map((i) => [i.name, i.units, i.cash, i.daysWithoutSale, i.lastSoldAt, i.actionCodes]),
      expected: [
        ['caro', 4, '41.50', 200, daysAgo(200).toISOString(), ['DISCOUNT', 'TRANSFER']],
        ['barato', 1, '5.00', 200, daysAgo(200).toISOString(), ['DISCOUNT', 'STOP_REORDER']],
      ],
    });
    assert({
      given: 'the second page of a group',
      should: 'hold the rest, with the totals unchanged and only that group filled',
      actual: [page.total.products, page.groups.map((g) => g.items.length), page.groups[2].items[0].actionCodes],
      expected: [6, [0, 0, 1], ['REVIEW_ASSORTMENT']],
    });
  });

  test('ids across stores', async () => {
    const [one, two] = [await newStore(), await newStore()];
    const first = await newProduct('uno');
    const second = await newProduct('dos');
    await lot(one, first);
    await lot(two, second);

    const ids = await stalledProductIds(prisma, one, NOW);
    const everywhere = await stalledProductIds(prisma, undefined, NOW);

    assert({
      given: 'a store, and no store named',
      should: "give that store's stalled products, or every active store's",
      actual: [ids, [first, second].every((id) => everywhere.includes(id))],
      expected: [[first], true],
    });
  });
});
