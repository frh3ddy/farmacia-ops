/**
 * Purchase needs (Por pedir): what a store orders from suppliers for itself and
 * for the stores that buy through it, after what it can send them; and, at a
 * store that buys through another, what that store sends or orders for it
 * (see testing/pglite.ts). Default settings: 14 days of cover; 90 sold = 1 a day.
 */
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { purchaseNeeds } from './purchase-needs';

let prisma: PrismaService;
let stop: () => Promise<void>;

beforeAll(async () => {
  ({ prisma, stop } = await startPostgres());
}, 120_000);

afterAll(() => stop?.());

const NOW = new Date('2026-11-21T18:00:00Z');

interface At { stock?: number; sold?: number; typical?: number; weeks?: number; paused?: boolean }

/** A receiving store and one that buys through it (or none), all active, with a way to add products. */
async function stores(o: { linked?: boolean } = {}) {
  await prisma.location.updateMany({ data: { isActive: false } }); // earlier tests' stores aren't destinations
  const location = async (name: string) => (await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name } })).id;
  const hub = await location('Centro');
  const spoke = await location('Norte');
  if (o.linked !== false) await prisma.stockAlertSettings.create({ data: { locationId: spoke, receivingLocationId: hub } });
  const product = async (name: string, at: Record<string, At>) => {
    const { id } = await prisma.product.create({ data: { name } });
    for (const [locationId, a] of Object.entries(at)) {
      if (a.stock) await prisma.inventory.create({ data: { productId: id, locationId, quantity: a.stock, unitCost: 1, receivedAt: new Date('2026-10-01') } });
      await prisma.productStockStats.create({
        data: { productId: id, locationId, windowDays: 90, unitsSold: a.sold ?? 0, weeksWithSales: a.weeks ?? 10, typicalOnHand: a.typical ?? 0, daysAtZero: 0, stockOuts: 0, computedAt: NOW },
      });
      if (a.paused) await prisma.productStoreStatus.create({ data: { productId: id, locationId, pausedAt: NOW, pauseReason: 'OTHER' } });
    }
    return id;
  };
  return { hub, spoke, product, needs: (locationId: string) => purchaseNeeds(prisma, locationId, { now: NOW }) };
}

describe('purchaseNeeds', () => {
  test('a store that buys for itself', async () => {
    const { hub, spoke, product, needs } = await stores({ linked: false });
    const id = await product('Agotado', { [hub]: { sold: 90, typical: 5 } });
    await product('Surtido', { [hub]: { stock: 50, sold: 90, typical: 5 } });

    assert({
      given: 'a store no other buys through, with a regular seller out of stock and one well stocked',
      should: 'order what the alerting one needs for its cover, for itself only',
      actual: await needs(hub),
      expected: {
        receivingLocationId: null, suppliesLocationIds: [],
        rows: [{ product: { id, name: 'Agotado' }, level: 'out', priority: 1, needHere: 14, forOthers: [], toOrderTotal: 14, supplier: null }],
      },
    });
    assert({ given: 'the other store', should: 'have nothing to order', actual: (await needs(spoke)).rows, expected: [] });
  });

  test('the receiving store', async () => {
    const { hub, spoke, product, needs } = await stores();
    // Centro keeps max(7, 5) = 7 of 20: spares 13 of the 14 Norte needs.
    const spare = await product('Sobra', { [hub]: { stock: 20, sold: 45, typical: 5 }, [spoke]: { sold: 90, typical: 5 } });
    // Out at both: nothing to spare, order for both.
    const both = await product('Ambas', { [hub]: { sold: 90, typical: 5 }, [spoke]: { sold: 45, typical: 5 } });
    // Out here, well stocked at Norte: nothing for Norte.
    const onlyHere = await product('SoloAqui', { [hub]: { sold: 90, typical: 5 }, [spoke]: { stock: 50, sold: 90, typical: 5 } });

    assert({
      given: 'a product only Norte is short of, which Centro can mostly send, one both are out of, and one only Centro is out of',
      should: 'order for itself and what it can\'t send Norte, most urgent first',
      actual: (await needs(hub)).rows.map((r) => [r.product.id, 'needHere' in r && r.needHere, 'forOthers' in r && r.forOthers, 'toOrderTotal' in r && r.toOrderTotal]),
      expected: [
        [both, 14, [{ locationId: spoke, need: 7, fromSpare: 0, toOrder: 7 }], 21],
        [spare, 0, [{ locationId: spoke, need: 14, fromSpare: 13, toOrder: 1 }], 1],
        [onlyHere, 14, [], 14],
      ],
    });
    assert({ given: 'the receiving store', should: 'list the store that buys through it', actual: (await needs(hub)).suppliesLocationIds, expected: [spoke] });
  });

  test('short here without an alert here', async () => {
    const { hub, spoke, product, needs } = await stores();
    // At Centro, under its typical 10 (so a need) but paused, or not a regular seller: no alert there. Norte is out.
    const paused = await product('PausadoAqui', { [hub]: { stock: 5, sold: 9, typical: 10, paused: true }, [spoke]: { sold: 90, typical: 5 } });
    const irregular = await product('IrregularAqui', { [hub]: { stock: 5, sold: 9, typical: 10, weeks: 2 }, [spoke]: { sold: 90, typical: 5 } });
    const rows = (await needs(hub)).rows;
    const row = (id: string) => rows.find((r) => r.product.id === id) as { needHere: number; toOrderTotal: number; forOthers: Array<{ toOrder: number }> };

    assert({
      given: 'products Norte is out of, short of typical at Centro but paused there, or not a regular seller there',
      should: 'order nothing for Centro itself, only Norte\'s part',
      actual: [paused, irregular].map((id) => [row(id).needHere, row(id).toOrderTotal, row(id).forOthers[0].toOrder]),
      expected: [[0, 14, 14], [0, 14, 14]],
    });
  });

  test('a closed store that buys through it', async () => {
    const { hub, spoke, product, needs } = await stores();
    await product('SoloNorte', { [hub]: { stock: 50, sold: 9, typical: 5 }, [spoke]: { sold: 90, typical: 5 } });
    await prisma.location.update({ where: { id: spoke }, data: { isActive: false } });
    const r = await needs(hub);

    assert({
      given: 'Norte buying through Centro and then closed, out of a product Centro has plenty of',
      should: 'not list Norte, and order nothing for it',
      actual: [r.suppliesLocationIds, r.rows],
      expected: [[], []],
    });
  });

  test('a store that buys through another', async () => {
    const { hub, spoke, product, needs } = await stores();
    const spare = await product('Sobra', { [hub]: { stock: 20, sold: 45, typical: 5 }, [spoke]: { sold: 90, typical: 5 } });
    const both = await product('Ambas', { [hub]: { sold: 90, typical: 5 }, [spoke]: { sold: 45, typical: 5 } });
    const r = await needs(spoke);

    assert({
      given: 'Norte, which buys through Centro',
      should: 'say what Centro sends and what it orders for each alerting product, matching Centro\'s view',
      actual: [r.receivingLocationId, r.rows],
      expected: [hub, [
        { product: { id: spare, name: 'Sobra' }, level: 'out', priority: 1, need: 14, receivingSends: 13, receivingOrders: 1, supplier: null },
        { product: { id: both, name: 'Ambas' }, level: 'out', priority: 0.5, need: 7, receivingSends: 0, receivingOrders: 7, supplier: null },
      ]],
    });
  });

  test("each row's supplier and cost", async () => {
    const { hub, spoke, product, needs } = await stores();
    const out = (name: string) => product(name, { [hub]: { sold: 90, typical: 5 }, [spoke]: { sold: 90, typical: 5 } });
    const supplier = async (name: string, isActive = true) => (await prisma.supplier.create({ data: { name, normalizedName: `${name}-${Math.random()}`, isActive } })).id;
    const [lev, nad, old] = [await supplier('Levic'), await supplier('Nadro'), await supplier('Cerrado', false)];
    const sells = (productId: string, supplierId: string, cost: number, isPreferred = false) =>
      prisma.supplierProduct.create({ data: { productId, supplierId, cost, isPreferred } });
    const receivedFrom = async (productId: string, supplierId: string, day: string) => {
      const batch = await prisma.inventory.create({ data: { productId, locationId: hub, quantity: 0, unitCost: 1, receivedAt: new Date(day) } });
      await prisma.inventoryReceiving.create({
        data: { locationId: hub, productId, supplierId, quantity: 1, unitCost: 1, totalCost: 1, receivedAt: new Date(day), inventoryBatchId: batch.id },
      });
    };

    const preferred = await out('A-preferido');
    await sells(preferred, lev, 10);
    await sells(preferred, nad, 12.5, true);
    const only = await out('B-unico');
    await sells(only, lev, 8.25);
    const recent = await out('C-reciente');
    await sells(recent, lev, 5);
    await sells(recent, nad, 6);
    await receivedFrom(recent, nad, '2026-09-01');
    await receivedFrom(recent, lev, '2026-10-01');
    const unknown = await out('D-sin-criterio');
    await sells(unknown, lev, 1);
    await sells(unknown, nad, 2);
    const closed = await out('E-cerrado');
    await sells(closed, old, 3, true);

    const noCost = await out('F-sin-costo'); // setPreferredSupplier writes 0 when it has no cost
    await sells(noCost, lev, 0, true);
    const twice = await out('G-dos-preferidos');
    await sells(twice, lev, 4, true);
    await sells(twice, nad, 4.5, true);
    await receivedFrom(twice, nad, '2026-10-01');

    const got = async (store: string) => {
      const rows = (await needs(store)).rows;
      return [preferred, only, recent, unknown, closed, noCost, twice].map((id) => rows.find((r) => r.product.id === id)!.supplier);
    };
    const expected = [{ id: nad, name: 'Nadro', cost: 12.5 }, { id: lev, name: 'Levic', cost: 8.25 }, { id: lev, name: 'Levic', cost: 5 }, null, null, { id: lev, name: 'Levic', cost: null }, { id: nad, name: 'Nadro', cost: 4.5 }];

    assert({
      given: 'a preferred supplier, a single one, two with the newest receiving, two never received, an inactive one, one with a cost of 0, and two preferred',
      should: 'name the preferred, else the only one, else the last received from, else none, with a null cost for 0 and the last received among several preferred, on both row shapes',
      actual: [await got(hub), await got(spoke)],
      expected: [expected, expected],
    });
  });
});
