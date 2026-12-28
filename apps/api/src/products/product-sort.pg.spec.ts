/**
 * GET /products?sort= against a real Postgres engine (see testing/pglite.ts): the whole
 * list is ordered by the figures each row shows, before it is cut into pages.
 */
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { ProductsService } from './products.service';
import { ProductsController } from './products.controller';

let prisma: PrismaService;
let stop: () => Promise<void>;
let controller: ProductsController;
let store: string;
let categoryId: string;

beforeAll(async () => {
  ({ prisma, stop } = await startPostgres());
  ({ id: store } = await prisma.location.create({ data: { squareId: 'SQ-CENTRO', name: 'Centro' } }));
  const { id: other } = await prisma.location.create({ data: { squareId: 'SQ-NORTE', name: 'Norte' } });
  const none = {} as any;
  controller = new ProductsController(new ProductsService(prisma), prisma, none, none, none, none, none, none, none, none);

  const { id: category } = await prisma.category.create({ data: { name: 'Analgésicos' } });
  categoryId = category;

  // name, price here (cents), price everywhere (cents), units here (two batches), units at Norte
  const rows: Array<[string, number | null, number | null, number[], number]> = [
    ['Aspirina', 50000, 100, [1, 1], 0],
    ['Bismuto', null, 20000, [5], 99],
    ['Clorfenamina', 22000, null, [], 50],
    ['Diclofenaco', null, null, [3, 4], 0],
    ['Electrolit', 20000, null, [2], 0],
  ];
  for (const [name, here, everywhere, batches, norte] of rows) {
    const { id: productId } = await prisma.product.create({ data: { name, categoryId: ['Aspirina', 'Diclofenaco', 'Electrolit'].includes(name) ? category : null } });
    for (const [locationId, priceCents] of [[store, here], [null, everywhere]] as const) {
      if (priceCents !== null) await prisma.catalogMapping.create({ data: { productId, locationId, priceCents, squareVariationId: `V-${name}-${locationId}` } });
    }
    for (const [locationId, quantity] of [...batches.map((q) => [store, q] as const), [other, norte] as const]) {
      await prisma.inventory.create({ data: { productId, locationId, quantity, unitCost: 1, receivedAt: new Date() } });
    }
  }
  // A mapping that never got a price from Square: no price, not $0.
  const { id: unpriced } = await prisma.product.findFirstOrThrow({ where: { name: 'Diclofenaco' } });
  await prisma.catalogMapping.create({ data: { productId: unpriced, locationId: store, priceCents: null, squareVariationId: 'V-sin-precio' } });
}, 120_000);

afterAll(() => stop?.());

const list = (query: Record<string, string> = {}, role = 'OWNER') => {
  const { page, limit, search, filter, sort } = query;
  const req = { currentLocation: { locationId: store, role }, employee: { id: 'e' } } as any;
  return controller.getProducts(store, page, limit, search, 'false', req, filter, query, sort) as Promise<any>;
};
const names = (result: any) => result.data.map((p: any) => p.name);
const paged = async (sort: string) => {
  const pages = await Promise.all(['1', '2', '3'].map((page) => list({ sort, page, limit: '2' })));
  return pages.flatMap(names);
};

describe('ProductsController.getProducts sort', () => {
  test('by price', async () => {
    assert({
      given: 'prices set per store, everywhere or not at all, read two to a page',
      should: 'order the whole list by the price the row shows, ties by name, unpriced last',
      actual: [await paged('priceDesc'), await paged('priceAsc')],
      expected: [
        ['Aspirina', 'Clorfenamina', 'Bismuto', 'Electrolit', 'Diclofenaco'],
        ['Bismuto', 'Electrolit', 'Clorfenamina', 'Aspirina', 'Diclofenaco'],
      ],
    });
  });

  test('a mapping without a price', async () => {
    const row = (await list({ sort: 'priceAsc' })).data.at(-1);
    const detail: any = await new ProductsService(prisma).getProduct(row.id, store);

    assert({
      given: 'a product whose mapping has no price',
      should: 'show no price rather than 0, in the list and on the product',
      actual: [row.name, row.sellingPrice, detail.data.sellingPrice],
      expected: ['Diclofenaco', null, null],
    });
  });

  test('with a category', async () => {
    const result = await list({ sort: 'priceDesc', categoryId });

    assert({
      given: 'a sort along with a category',
      should: 'order the products of that category',
      actual: [result.sort, result.totalCount, names(result)],
      expected: ['priceDesc', 3, ['Aspirina', 'Electrolit', 'Diclofenaco']],
    });
  });

  test('by stock', async () => {
    assert({
      given: 'stock in several batches here and at another store',
      should: "order by this store's total, ties by name",
      actual: [await paged('stockDesc'), await paged('stockAsc')],
      expected: [
        ['Diclofenaco', 'Bismuto', 'Aspirina', 'Electrolit', 'Clorfenamina'],
        ['Clorfenamina', 'Aspirina', 'Electrolit', 'Bismuto', 'Diclofenaco'],
      ],
    });
  });

  test('the response says which order it applied', async () => {
    const [plain, sorted, searched, filtered] = [
      await list(),
      await list({ sort: 'priceDesc' }),
      await list({ sort: 'priceDesc', search: 'a' }),
      await list({ sort: 'priceDesc', filter: 'outOfStock' }),
    ];

    assert({
      given: 'no sort, a sort, and a sort along with a search or a filter',
      should: 'name the order only when it was applied',
      actual: [plain.sort, sorted.sort, searched.sort, filtered.sort, 'sort' in plain],
      expected: [undefined, 'priceDesc', undefined, undefined, false],
    });
    assert({
      given: 'a search or a filter with a sort',
      should: 'keep its own order',
      actual: [names(searched), names(filtered)],
      expected: [names(await list({ search: 'a' })), names(await list({ filter: 'outOfStock' }))],
    });
  });

  test('a cashier', async () => {
    const result = await list({ sort: 'priceDesc' }, 'CASHIER');

    assert({
      given: 'a cashier sorting by price',
      should: 'get the order with no costs',
      actual: [result.sort, names(result)[0], 'averageCost' in result.data[0]],
      expected: ['priceDesc', 'Aspirina', false],
    });
  });

  test('an unknown value', async () => {
    const error = await list({ sort: 'marginDesc' }).catch((e) => e);

    assert({
      given: 'a sort the server does not have',
      should: 'refuse it',
      actual: [error.getStatus?.(), error.getResponse?.().code],
      expected: [400, 'INVALID_SORT'],
    });
  });
});
