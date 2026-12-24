/**
 * A suelto with boxes behind it: only the box alerts, counting both sales; the
 * suelto's rows say how many boxes can be opened; transfers move boxes; and
 * neither is suggested for pause. Default settings: 14 days of cover, 90 sold in 90 days = 1 a day.
 */
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { ProductsService } from '../products/products.service';
import { purchaseNeeds } from '../inventory/purchase-needs';
import { transferSuggestions } from '../inventory/transfer-suggestions';
import { pauseSuggestions } from './pause-suggestions';

let prisma: PrismaService;
let stop: () => Promise<void>;
let products: ProductsService;

beforeAll(async () => {
  ({ prisma, stop } = await startPostgres());
  products = new ProductsService(prisma);
}, 120_000);

afterAll(() => stop?.());

interface At { pieces?: number; boxes?: number; expiredBoxes?: number; looseSold?: number; boxSold?: number; lastSold?: string }

/** A receiving store and one that buys through it, and a suelto with its box of 10 linked at both. */
async function setup(at: { hub: At; spoke?: At }) {
  await prisma.location.updateMany({ data: { isActive: false } });
  const location = async (name: string) => (await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name } })).id;
  const hub = await location('Centro');
  const spoke = await location('Norte');
  await prisma.stockAlertSettings.create({ data: { locationId: spoke, receivingLocationId: hub } });
  const loose = (await prisma.product.create({ data: { name: `Suelto ${Math.random()}` } })).id;
  const box = (await prisma.product.create({ data: { name: `Caja ${Math.random()}`, quantity: 10 } })).id;
  for (const [locationId, a] of [[hub, at.hub], [spoke, at.spoke ?? {}]] as const) {
    await prisma.productLooseLink.create({ data: { locationId, boxProductId: box, looseProductId: loose } });
    const lot = (productId: string, quantity: number, expiry?: string) =>
      prisma.inventory.create({ data: { productId, locationId, quantity, unitCost: 1, receivedAt: new Date('2026-10-01'), expiryDate: expiry ? new Date(expiry) : null } });
    if (a.pieces) await lot(loose, a.pieces);
    if (a.boxes) await lot(box, a.boxes);
    if (a.expiredBoxes) await lot(box, a.expiredBoxes, '2020-01-01T18:00:00Z');
    for (const [productId, sold] of [[loose, a.looseSold ?? 0], [box, a.boxSold ?? 0]] as const) {
      await prisma.productStockStats.create({
        data: {
          productId, locationId, windowDays: 90, unitsSold: sold, weeksWithSales: sold ? 10 : 0, typicalOnHand: productId === box ? 5 : 20,
          daysAtZero: 0, stockOuts: 0, computedAt: new Date(), lastSoldAt: sold ? new Date(a.lastSold ?? Date.now()) : null,
        },
      });
    }
  }
  const row = async (id: string, locationId = hub) => (await products.getProduct(id, locationId)).data as any;
  const listed = async (filter: string) => {
    const page = (await products.getProducts(hub, { filter: filter as never, limit: 200 })) as any;
    return page.data.map((p: any) => p.id).filter((id: string) => id === loose || id === box).map((id: string) => (id === loose ? 'loose' : 'box'));
  };
  return { hub, spoke, loose, box, row, listed };
}

describe('a suelto with boxes behind it', () => {
  test('at 0 pieces with boxes', async () => {
    const s = await setup({ hub: { boxes: 2, expiredBoxes: 1, looseSold: 900 } });
    const [loose, box] = [await s.row(s.loose), await s.row(s.box)];

    assert({
      given: 'no pieces, two good boxes and an expired one, and sueltos selling 10 a day',
      should: 'not alert the suelto, say what can be opened, and alert the box for that use',
      actual: [
        loose.stockAlert.level, loose.totalInventory, loose.boxesAvailable, loose.piecesPerBox, loose.boxProductId,
        box.stockAlert.level, box.stockAlert.rate, box.boxesAvailable,
      ],
      expected: ['none', 0, 2, 10, s.box, 'low', 1, null],
    });
    assert({
      given: 'the stock lists',
      should: 'count the suelto as in stock and the box as low',
      actual: [await s.listed('outOfStock'), await s.listed('inStock'), await s.listed('lowStock'), await s.listed('lowAlert'), await s.listed('outAlert')],
      expected: [[], ['loose'], ['box'], ['box'], []],
    });
  });

  test('at 0 pieces and 0 boxes', async () => {
    const s = await setup({ hub: { looseSold: 90 } });

    assert({
      given: 'neither pieces nor boxes',
      should: 'keep the suelto in out of stock, with only the box alerting',
      actual: [(await s.listed('outOfStock')).sort(), await s.listed('outAlert'), (await s.row(s.loose)).boxesAvailable],
      expected: [['box', 'loose'], ['box'], 0],
    });
  });

  test('purchase needs', async () => {
    const s = await setup({ hub: { looseSold: 450, boxSold: 90 } });
    const { rows } = (await purchaseNeeds(prisma, s.hub)) as any;

    assert({
      given: 'a box selling 1 a day whose sueltos sell 5 a day, none left',
      should: 'order the box only, for both uses: 14 days of 1.5 boxes',
      actual: rows.map((r: any) => [r.product.id, r.needHere]),
      expected: [[s.box, 21]],
    });
  });

  test('transfer suggestions', async () => {
    const s = await setup({ hub: { boxes: 30, pieces: 500, looseSold: 450 }, spoke: { looseSold: 900 } });
    const { suggestions } = await transferSuggestions(prisma, { fromLocationId: s.hub });

    assert({
      given: 'a store with spare sueltos and boxes, and another out of both',
      should: 'suggest boxes only: the origin keeps 7 for its sueltos, the destination needs 14',
      actual: suggestions.filter((x) => [s.box, s.loose].includes(x.product.id)).map((x) => [x.product.id, x.suggested]),
      expected: [[s.box, 14]],
    });
  });

  test('pause suggestions', async () => {
    const s = await setup({ hub: { boxes: 0, looseSold: 90 } });
    await prisma.productStockStats.updateMany({ where: { productId: s.box }, data: { lastSoldAt: null } });
    const withUse = await pauseSuggestions(prisma, s.hub);
    const t = await setup({ hub: { boxes: 2 } });
    const unsold = await pauseSuggestions(prisma, t.hub);

    assert({
      given: 'a box only ever opened, at 0; and a suelto never sold, at 0 with boxes',
      should: 'suggest neither the box in use nor the suelto with boxes behind it',
      actual: [
        withUse.data.filter((x) => x.product.id === s.box).length,
        unsold.data.filter((x) => x.product.id === t.loose).length,
      ],
      expected: [0, 0],
    });
  });

  test('a suelto whose only box the store no longer lists', async () => {
    const s = await setup({ hub: { looseSold: 900 } });
    await prisma.product.update({ where: { id: s.box }, data: { isDiscontinued: true } });
    const empty = await s.row(s.loose);
    await prisma.inventory.create({ data: { productId: s.box, locationId: s.hub, quantity: 2, unitCost: 1, receivedAt: new Date('2026-10-01') } });
    const stocked = await s.row(s.loose);

    assert({
      given: 'a discontinued box, first with no stock and then with some left',
      should: 'alert the suelto itself only while there is nothing to open',
      actual: [empty.stockAlert.level, empty.boxesAvailable, stocked.stockAlert.level, stocked.boxesAvailable],
      expected: ['out', null, 'none', 2],
    });
  });

  test('a box change re-sends its suelto', async () => {
    const s = await setup({ hub: { boxes: 2 } });
    const stamp = async () => (await prisma.$queryRaw<Array<{ x: string }>>`SELECT "changeXid"::text AS x FROM "Product" WHERE id = ${s.loose}`)[0].x;
    const before = await stamp();
    await prisma.inventory.updateMany({ where: { productId: s.box }, data: { quantity: 1 } });
    const afterStock = await stamp();
    await prisma.product.update({ where: { id: s.box }, data: { quantity: 12 } });
    const afterPieces = await stamp();
    await prisma.product.update({ where: { id: s.box }, data: { isDiscontinued: true } });
    const afterDiscontinued = await stamp();
    await prisma.inventory.deleteMany({ where: { productId: s.box } });
    const afterDelete = await stamp();

    assert({
      given: "a box's stock, then its pieces per box, changing",
      should: 'stamp the suelto so phones sync its row again',
      actual: [afterStock !== before, afterPieces !== afterStock, afterDiscontinued !== afterPieces, afterDelete !== afterDiscontinued],
      expected: [true, true, true, true],
    });
  });
});
