/**
 * Conteo general: the report, the choice at the end between correcting the stock
 * only or letting the differences affect profit, changing it, and past counts.
 */
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { InventoryAdjustmentService } from './inventory-adjustment.service';
import { StockCountService } from './stock-count.service';

let prisma: PrismaService;
let stop: () => Promise<void>;
let adjustments: InventoryAdjustmentService;
let counts: StockCountService;

beforeAll(async () => {
  ({ prisma, stop } = await startPostgres());
  adjustments = new InventoryAdjustmentService(prisma);
  counts = new StockCountService(prisma, adjustments);
}, 120_000);

afterAll(() => stop?.());

async function store() {
  const { id } = await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name: 'Lolita' } });
  await prisma.cutoverLock.create({ data: { locationId: id, cutoverDate: new Date('2026-09-01') } });
  return id;
}

async function product(locationId: string, quantity: number, name: string, unitCost = 10) {
  const { id } = await prisma.product.create({ data: { name } });
  await prisma.inventory.create({ data: { productId: id, locationId, quantity, unitCost, receivedAt: new Date('2026-10-01') } });
  return id;
}

/** A count with: `short` 10→7 recounted to 8, `over` 2→5, `same` 4→4, `gone` 1→0, `left` never counted. */
async function counted() {
  const locationId = await store();
  const short = await product(locationId, 10, 'A short');
  const over = await product(locationId, 2, 'B over');
  const same = await product(locationId, 4, 'C same');
  const gone = await product(locationId, 1, 'D gone', 0);
  const left = await product(locationId, 6, 'E left', 5);
  const { id } = await counts.start(locationId, 'owner');
  const count = (productId: string, countedQuantity: number) => counts.recordCount(id, { locationId, productId, countedQuantity, countedBy: 'e1' });
  await count(short, 7);
  await count(short, 8);
  await count(over, 5);
  await count(same, 4);
  await count(gone, 0);
  return { id, locationId, short, over, same, gone, left, count };
}

const rows = (id: string) =>
  prisma.inventoryAdjustment.findMany({ where: { stockCountId: id }, orderBy: [{ product: { name: 'asc' } }, { adjustedAt: 'asc' }] });
const types = async (id: string) => [...new Set((await rows(id)).map((a) => a.type))];
const refusal = (p: Promise<unknown>) => p.then(() => 'done', (e: any) => [e.status, e.getResponse().code]);

describe('StockCountService.report', () => {
  test('before ending', async () => {
    const c = await counted();
    const report = await counts.report(c.id, c.locationId);

    assert({
      given: 'an open count with a recounted product, an extra, a match, a zeroed and one not counted',
      should: 'net each product, total the differences and list what is left',
      actual: [
        report.totals,
        report.products.map((p) => [p.name, p.units, p.cost, p.unknownCost]),
        report.uncounted?.map((u) => [u.name, u.units, u.value]),
        report.zeroed.map((z) => z.name),
        [report.count.affectsProfit, report.count.canAffectProfit, report.count.complete],
      ],
      expected: [
        { countedProducts: 4, missingUnits: 3, missingCost: 20, extraUnits: 3, extraCost: 30, netCost: -10, unknownCostProducts: 1, uncountedProducts: 1, zeroedProducts: 1 },
        [['A short', -2, -20, false], ['B over', 3, 30, false], ['D gone', -1, 0, true]],
        [['E left', 6, 30]],
        ['D gone'],
        [null, true, true],
      ],
    });
  });

  test('after ending, with stock moving since', async () => {
    const c = await counted();
    await counts.end(c.id, c.locationId, 'owner', false);
    await prisma.inventory.updateMany({ where: { productId: c.left }, data: { quantity: 99 } });
    const report = await counts.report(c.id, c.locationId);

    assert({
      given: 'an ended count whose uncounted product got stock afterwards',
      should: 'keep the uncounted list as it was at the end',
      actual: [report.uncounted?.map((u) => [u.name, u.units]), report.count.affectsProfit],
      expected: [[['E left', 6]], false],
    });
  });

  test("another store's count", async () => {
    const c = await counted();

    assert({
      given: 'a count asked for at another store',
      should: 'not find it',
      actual: await refusal(counts.report(c.id, await store())),
      expected: [404, 'STOCK_COUNT_NOT_FOUND'],
    });
  });
});

describe('StockCountService.end with a choice', () => {
  test('stock only, and no choice at all', async () => {
    const [a, b] = [await counted(), await counted()];
    await counts.end(a.id, a.locationId, 'owner', false);
    await counts.end(b.id, b.locationId, 'owner');
    const ended = await prisma.stockCount.findUniqueOrThrow({ where: { id: a.id } });

    assert({
      given: 'a count ended as stock only, and one ended by an app that sends no choice',
      should: 'keep them out of profit, dated when the count ended',
      actual: [await types(a.id), await types(b.id), [...new Set((await rows(a.id)).map((r) => r.effectiveDate.getTime()))]],
      expected: [['OPENING_COUNT'], ['OPENING_COUNT'], [ended.endedAt!.getTime()]],
    });
  });

  test('affecting profit', async () => {
    const c = await counted();
    await counts.end(c.id, c.locationId, 'owner', true);

    assert({
      given: 'a count ended as affecting profit',
      should: 'turn every one of its adjustments into a count correction, the earlier recount too',
      actual: [await types(c.id), (await rows(c.id)).length],
      expected: [['COUNT_CORRECTION'], 4],
    });
  });

  test('a repeated end', async () => {
    const c = await counted();
    await counts.end(c.id, c.locationId, 'owner', true);
    const first = await prisma.stockCount.findUniqueOrThrow({ where: { id: c.id } });

    const again = await refusal(counts.end(c.id, c.locationId, 'owner', true));
    const other = await refusal(counts.end(c.id, c.locationId, 'owner', false));

    assert({
      given: 'the end sent again after its answer was lost, then with the other choice',
      should: 'accept the repeat unchanged and refuse the other choice',
      actual: [again, other, await types(c.id), (await prisma.stockCount.findUniqueOrThrow({ where: { id: c.id } })).endedAt],
      expected: ['done', [409, 'STOCK_COUNT_ALREADY_ENDED'], ['COUNT_CORRECTION'], first.endedAt],
    });
  });

  test('a count started before adjustments were linked', async () => {
    const c = await counted();
    await prisma.stockCount.update({ where: { id: c.id }, data: { canAffectProfit: false } });
    const blocked = await refusal(counts.end(c.id, c.locationId, 'owner', true));
    const stillOpen = (await counts.active(c.locationId))?.id === c.id;
    await counts.end(c.id, c.locationId, 'owner', false);

    assert({
      given: 'an older count asked to affect profit',
      should: 'refuse, leave it open, allow stock only and refuse a later change',
      actual: [blocked, stillOpen, await refusal(counts.setProfitChoice(c.id, c.locationId, true, 'owner'))],
      expected: [[409, 'STOCK_COUNT_STOCK_ONLY'], true, [409, 'STOCK_COUNT_STOCK_ONLY']],
    });
  });
});

describe('StockCountService.setProfitChoice', () => {
  test('changed after ending, twice each way', async () => {
    const c = await counted();
    await counts.end(c.id, c.locationId, 'owner', false);
    const { id: ownerId } = await prisma.employee.create({ data: { name: 'Dueño' } });

    await counts.setProfitChoice(c.id, c.locationId, true, ownerId);
    await counts.setProfitChoice(c.id, c.locationId, true, ownerId);
    const on = await types(c.id);
    await counts.setProfitChoice(c.id, c.locationId, false, ownerId);

    assert({
      given: 'the choice turned on, repeated, then turned off',
      should: 'retype the adjustments each time it changes and audit only the changes',
      actual: [on, await types(c.id), await prisma.auditLog.count({ where: { action: 'SET_STOCK_COUNT_PROFIT', entityId: c.id } })],
      expected: [['COUNT_CORRECTION'], ['OPENING_COUNT'], 2],
    });
  });

  test('while still open', async () => {
    const c = await counted();

    assert({
      given: 'an open count',
      should: 'refuse to change a choice not yet made',
      actual: await refusal(counts.setProfitChoice(c.id, c.locationId, true, 'owner')),
      expected: [409, 'STOCK_COUNT_OPEN'],
    });
  });

  test('a failed Square send retried after the change', async () => {
    const c = await counted();
    await counts.end(c.id, c.locationId, 'owner', true);
    const [down] = (await rows(c.id)).filter((a) => a.quantity < 0);
    await prisma.inventoryAdjustment.update({ where: { id: down.id }, data: { squareSynced: false, squareSyncError: 'timeout' } });
    const send = vi.spyOn(adjustments as any, 'syncToSquare').mockResolvedValue({ synced: true });
    await adjustments.retrySquareSync(down.id);
    const sentAs = send.mock.calls[0][4];
    send.mockRestore();

    assert({
      given: 'a count adjustment now typed as a correction',
      should: 'still send it as a count, so Square does not book it as waste',
      actual: sentAs,
      expected: 'OPENING_COUNT',
    });
  });
});

describe('StockCountService.list', () => {
  test('the past and open counts of a store', async () => {
    const c = await counted();
    const { id: employeeId } = await prisma.employee.create({ data: { name: 'Dueña' } });
    await counts.end(c.id, c.locationId, employeeId, true);
    const next = await counts.start(c.locationId, employeeId);

    assert({
      given: 'an ended count and a newer open one',
      should: 'list both newest first with who ended it, its size and its choice',
      actual: (await counts.list(c.locationId)).map((x) => [x.id, x.countedProducts, x.affectsProfit, x.canAffectProfit, x.endedByName, x.endedAt != null]),
      expected: [[next.id, 0, null, true, null, false], [c.id, 4, true, true, 'Dueña', true]],
    });
  });
});
