/**
 * Loss reports against a real Postgres engine (see testing/pglite.ts): which
 * adjustments count as shrinkage.
 */
import { assert } from 'riteway/vitest';
import { AdjustmentType, Prisma } from '@prisma/client';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { InventoryReportsService } from './inventory-reports.service';

let prisma: PrismaService;
let stop: () => Promise<void>;

beforeAll(async () => {
  ({ prisma, stop } = await startPostgres());
}, 120_000);

afterAll(() => stop?.());

/** A location whose only adjustments are the given [type, quantity] pairs, each at $10/unit. */
async function locationWith(adjustments: [AdjustmentType, number][]) {
  const { id: locationId } = await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name: 'Centro' } });
  const { id: productId } = await prisma.product.create({ data: { name: `P-${Math.random()}` } });
  await prisma.inventoryAdjustment.createMany({
    data: adjustments.map(([type, quantity]) => ({ locationId, productId, type, quantity, unitCost: 10, totalCost: Math.abs(quantity) * 10 })),
  });
  return locationId;
}

describe('InventoryReportsService shrinkage', () => {
  test('stock that moved, next to stock that was lost', async () => {
    const reports = new InventoryReportsService(prisma);
    const locationId = await locationWith([
      ['DAMAGE', -1],
      ['TRANSFER_OUT', -5],
      ['BREAK_BULK_OUT', -2],
      ['BREAK_BULK_IN', 40],
      ['RETURN', 3],
    ]);

    const [pnl, impact] = await Promise.all([
      reports.getProfitAndLossReport({ locationId }),
      reports.getAdjustmentImpactReport({ locationId }),
    ]);

    assert({
      given: 'a damaged unit, a transfer out and a box broken into loose units',
      should: 'count only the damage as shrinkage in the P&L',
      actual: pnl.operatingExpenses.shrinkage,
      expected: '10',
    });
    assert({
      given: 'the same adjustments',
      should: 'leave transfers and break-bulk out of the loss and gain report',
      actual: [impact.summary.totalAdjustments, impact.summary.totalLoss, impact.summary.totalGain],
      expected: [2, '10', '30'],
    });
  });

  test('a miscount fixed later, next to stock that was not recovered', async () => {
    const reports = new InventoryReportsService(prisma);
    const locationId = await locationWith([
      ['COUNT_CORRECTION', -5],
      ['COUNT_CORRECTION', 5],
      ['THEFT', -2],
      ['FOUND', 1],
      ['RETURN', 4],
      ['AUTO_SALE_COVER', 6],
    ]);

    const pnl = await reports.getProfitAndLossReport({ locationId });

    assert({
      given: 'a recount down 5 then up 5, 2 stolen and 1 found, plus a customer return and a sale cover',
      should: 'net found and recounted-up stock against losses, leaving returns and sale covers out',
      actual: pnl.operatingExpenses.shrinkage,
      expected: '10',
    });
    assert({
      given: 'the same adjustments',
      should: 'report losses and recoveries separately so screens never show a negative merma',
      actual: [pnl.operatingExpenses.shrinkageLosses, pnl.operatingExpenses.shrinkageRecovered],
      expected: ['70', '60'],
    });
  });
});

describe('InventoryReportsService opening count', () => {
  test('migration stock fixed by a Conteo inicial, next to a real loss', async () => {
    const reports = new InventoryReportsService(prisma);
    const locationId = await locationWith([
      ['OPENING_COUNT', -6],
      ['OPENING_COUNT', 2],
      ['DAMAGE', -1],
    ]);

    const [pnl, impact] = await Promise.all([
      reports.getProfitAndLossReport({ locationId }),
      reports.getAdjustmentImpactReport({ locationId }),
    ]);

    assert({
      given: 'a Conteo inicial down 6 and up 2, and one damaged unit',
      should: 'count only the damage as shrinkage',
      actual: [pnl.operatingExpenses.shrinkageLosses, pnl.operatingExpenses.shrinkageRecovered],
      expected: ['10', '0'],
    });
    assert({
      given: 'the same adjustments',
      should: 'leave the Conteo inicial out of the loss and gain report',
      actual: [impact.summary.totalAdjustments, impact.summary.totalLoss, impact.summary.totalGain],
      expected: [1, '10', '0'],
    });
  });
});

describe('InventoryReportsService backdated adjustments', () => {
  test('damage entered in October for a September date', async () => {
    const reports = new InventoryReportsService(prisma);
    const { id: locationId } = await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name: 'Centro' } });
    const { id: productId } = await prisma.product.create({ data: { name: `P-${Math.random()}` } });
    await prisma.inventoryAdjustment.create({
      data: {
        locationId, productId, type: 'DAMAGE', quantity: -1, unitCost: 10, totalCost: 10,
        effectiveDate: new Date('2026-09-15T18:00:00Z'), adjustedAt: new Date('2026-10-02T18:00:00Z'),
      },
    });
    const september = { locationId, startDate: new Date('2026-09-01T06:00:00Z'), endDate: new Date('2026-10-01T05:59:59.999Z') };
    const october = { locationId, startDate: new Date('2026-10-01T06:00:00Z'), endDate: new Date('2026-11-01T05:59:59.999Z') };

    const shrinkage = async (period: typeof september) => [
      (await reports.getProfitAndLossReport(period)).operatingExpenses.shrinkage,
      (await reports.getAdjustmentImpactReport(period)).summary.totalAdjustments,
    ];

    assert({
      given: 'a damaged unit dated Sep 15 but entered on Oct 2',
      should: "count in September's P&L and loss report, not October's",
      actual: [await shrinkage(september), await shrinkage(october)],
      expected: [['10', 1], ['0', 0]],
    });
  });
});

describe('InventoryReportsService returns in their own month', () => {
  test('an October sale, returned in November', async () => {
    const reports = new InventoryReportsService(prisma);
    const { id: locationId } = await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name: 'Centro' } });
    const product = await prisma.product.create({ data: { name: 'Jarabe' } });
    // 3 jarabes at $45 (cost 33) on Oct 10; one back by hand on Nov 5 and $5 refunded in Square on Nov 6.
    const sale = await prisma.sale.create({
      data: {
        squareId: `p-${Math.random()}`,
        locationId,
        totalRevenue: 135,
        totalCost: 33,
        grossProfit: 102,
        createdAt: new Date('2026-10-10T18:00:00Z'),
        items: { create: { productId: product.id, quantity: 3, price: 45, cost: 33 } },
      },
      include: { items: true },
    });
    const adjustment = await prisma.inventoryAdjustment.create({
      data: { locationId, productId: product.id, type: 'RETURN', quantity: 1, unitCost: 11, totalCost: 11 },
    });
    await prisma.saleReturn.create({
      data: {
        saleId: sale.id,
        clientRequestId: `r-${Math.random()}`,
        returnedAt: new Date('2026-11-05T18:00:00Z'),
        revenue: 45,
        cost: 11,
        cashRefunded: 45,
        items: { create: { saleItemId: sale.items[0].id, adjustmentId: adjustment.id, quantity: 1, revenue: 45, cost: 11 } },
      },
    });
    await prisma.saleReturn.create({
      data: { saleId: sale.id, clientRequestId: `square-refund:${Math.random()}`, returnedAt: new Date('2026-11-06T18:00:00Z'), revenue: 5, cost: 0 },
    });
    const october = { locationId, startDate: new Date('2026-10-01T06:00:00Z'), endDate: new Date('2026-11-01T05:59:59Z') };
    const november = { locationId, startDate: new Date('2026-11-01T06:00:00Z'), endDate: new Date('2026-12-01T05:59:59Z') };
    const month = async (period: typeof october) => {
      const [cogs, margin, pnl] = await Promise.all([
        reports.getCOGSReport(period),
        reports.getProfitMarginReport(period),
        reports.getProfitAndLossReport(period),
      ]);
      return {
        cogs: [cogs.summary.totalUnitsSold, cogs.summary.totalRevenue, cogs.summary.totalCOGS, cogs.summary.grossProfit],
        cogsByProduct: cogs.byProduct.map((p) => [p.productName, p.unitsSold, p.totalRevenue, p.totalCost]),
        margin: margin.byProduct.map((p) => [p.productName, p.unitsSold, p.revenue, p.cost]),
        marginByDay: margin.trends.map((d) => [d.date, d.revenue, d.cost]),
        pnl: [pnl.revenue.sales, pnl.revenue.returns, pnl.revenue.netSales, pnl.costOfGoodsSold.productCosts, pnl.costOfGoodsSold.returns, pnl.costOfGoodsSold.total, pnl.grossProfit.amount],
      };
    };

    assert({
      given: 'the month of the sale',
      should: 'count the sale as sold, whatever came back later',
      actual: await month(october),
      expected: {
        cogs: [3, '135', '33', '102'],
        cogsByProduct: [['Jarabe', 3, '135', '33']],
        margin: [['Jarabe', 3, '135', '33']],
        marginByDay: [['2026-10-10', '135', '33']],
        pnl: ['135', '0', '135', '33', '0', '33', '102'],
      },
    });
    assert({
      given: 'the month of the returns',
      should: 'count what came back as Devoluciones, by product and on the day it came back',
      actual: await month(november),
      expected: {
        cogs: [-1, '-45', '-11', '-34'],
        cogsByProduct: [['Jarabe', -1, '-45', '-11']],
        margin: [['Jarabe', -1, '-45', '-11']],
        marginByDay: [['2026-11-05', '-45', '-11']],
        // the $5 refund has no product, so only the P&L carries it
        pnl: ['0', '50', '-50', '0', '11', '-11', '-39'],
      },
    });
  });
});

describe('relabel of the 2026-11-04 Lolita migration fixes', () => {
  test('the six count corrections, next to one that is not on the list', async () => {
    const { readFileSync } = await import('fs');
    const { join } = await import('path');
    const reports = new InventoryReportsService(prisma);
    const { id: locationId } = await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name: 'Lolita' } });
    const { id: productId } = await prisma.product.create({ data: { name: `P-${Math.random()}` } });
    const listed = ['31e5eb4b-d39e-4896-b18a-7102f5e589b4', 'ba17fe40-0d78-4e3c-9445-661070c645fe'];
    await prisma.inventoryAdjustment.createMany({
      data: [...listed, 'not-on-the-list'].map((id) => ({ id, locationId, productId, type: 'COUNT_CORRECTION' as const, quantity: -2, unitCost: 10, totalCost: 20 })),
    });

    await prisma.$executeRawUnsafe(readFileSync(
      join(__dirname, '../../../../prisma/migrations/20261105120100_relabel_lolita_migration_counts/migration.sql'), 'utf8'));
    const pnl = await reports.getProfitAndLossReport({ locationId });

    assert({
      given: 'two listed count corrections and one that is not',
      should: 'leave only the unlisted one as shrinkage',
      actual: pnl.operatingExpenses.shrinkage,
      expected: '20',
    });
    assert({
      given: 'the relabel',
      should: 'leave one audit entry per relabeled adjustment',
      actual: (await prisma.auditLog.findMany({ where: { entityId: { in: listed } } })).map((a) => a.action),
      expected: ['RELABEL_ADJUSTMENT_TYPE', 'RELABEL_ADJUSTMENT_TYPE'],
    });
  });
});

describe('InventoryReportsService valuation lots', () => {
  test('a lot set by a Conteo inicial', async () => {
    const reports = new InventoryReportsService(prisma);
    const { id: locationId } = await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name: 'Lolita' } });
    const { id: productId } = await prisma.product.create({ data: { name: `P-${Math.random()}` } });
    await prisma.inventory.create({
      data: { productId, locationId, quantity: 4, unitCost: 10, receivedAt: new Date('2026-10-01'), expiryDate: new Date('2027-01-01T18:00:00Z'), lotNumber: 'A12' },
    });

    const report: any = await reports.getInventoryValuationReport({ locationId, productId });
    const [batch] = report.byProduct[0].batches;

    assert({
      given: 'a batch with a lot and no receiving',
      should: 'show its caducidad and lote',
      actual: [batch.expiryDate?.toISOString().slice(0, 10), batch.batchNumber],
      expected: ['2027-01-01', 'A12'],
    });
  });
});

describe('InventoryReportsService expenses in the P&L', () => {
  const december = { startDate: new Date('2026-12-01T00:00:00-06:00'), endDate: new Date('2026-12-31T23:59:59.999-06:00') };

  test('rent paid in one month for the next, and a payroll week across months', async () => {
    const reports = new InventoryReportsService(prisma);
    const { id: locationId } = await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name: 'Centro' } });
    await prisma.expense.createMany({
      data: [
        { locationId, type: 'RENT', amount: 8000, date: new Date('2026-11-28T12:00:00-06:00'), periodStart: new Date('2026-12-01'), periodEnd: new Date('2026-12-31') },
        { locationId, type: 'PAYROLL', amount: 700, date: new Date('2026-12-07T12:00:00-06:00'), periodStart: new Date('2026-11-30'), periodEnd: new Date('2026-12-06') },
        { locationId, type: 'OTHER', amount: 50, date: new Date('2026-11-30T22:00:00-06:00') },
      ],
    });

    const pnl = await reports.getProfitAndLossReport({ locationId, ...december });

    assert({
      given: "December rent paid in November, a payroll week from 30 Nov, and a late-night 30 Nov expense with no period",
      should: "count the rent whole, six days of the payroll and nothing of the 30 Nov expense",
      actual: [pnl.operatingExpenses.byType.map((t: { type: string; amount: string }) => [t.type, t.amount]), pnl.operatingExpenses.total],
      expected: [[['RENT', '8000'], ['PAYROLL', '600']], '8600'],
    });
  });

  test('general expenses', async () => {
    const reports = new InventoryReportsService(prisma);
    const { id: locationId } = await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name: 'Centro' } });
    const date = new Date('2027-01-10T12:00:00-06:00');
    await prisma.expense.createMany({
      data: [
        { locationId, type: 'RENT', amount: 500, date },
        { locationId: null, type: 'PROFESSIONAL', amount: 1200, date },
      ],
    });
    const january = { startDate: new Date('2027-01-01T00:00:00-06:00'), endDate: new Date('2027-01-31T23:59:59.999-06:00') };

    const [store, business] = await Promise.all([
      reports.getProfitAndLossReport({ locationId, ...january }),
      reports.getProfitAndLossReport(january),
    ]);

    assert({
      given: 'a store expense and a general one',
      should: "leave the general one out of the store's P&L",
      actual: [store.operatingExpenses.total, store.operatingExpenses.general],
      expected: ['500', undefined],
    });
    assert({
      given: 'the same month for the whole business',
      should: 'show the general expense as its own line, included in the total',
      actual: [
        business.operatingExpenses.byType.map((t: { type: string }) => t.type),
        business.operatingExpenses.general,
        business.operatingExpenses.total,
      ],
      expected: [['RENT'], { byType: [{ type: 'PROFESSIONAL', amount: '1200', percentage: '100.00' }], total: '1200' }, '1700'],
    });
  });
});

describe('InventoryReportsService adjustment impact matches P&L shrinkage (#16)', () => {
  test('losses and gains per type, and the P&L shrinkage lines', async () => {
    const reports = new InventoryReportsService(prisma);
    const locationId = await locationWith([
      ['COUNT_CORRECTION', -5],
      ['COUNT_CORRECTION', 2],
      ['THEFT', -2],
      ['FOUND', 1],
      ['RETURN', 4],
      ['AUTO_SALE_COVER', 6],
    ]);

    const [pnl, impact] = await Promise.all([
      reports.getProfitAndLossReport({ locationId }),
      reports.getAdjustmentImpactReport({ locationId }),
    ]);
    const types = Object.fromEntries(impact.byType.map((t: any) => [t.type, [t.lossCost, t.gainCost]]));

    assert({
      given: 'a recount down 5 and up 2, 2 stolen, 1 found, a customer return and a sale cover',
      should: 'split each type into its loss and its gain instead of adding both signs together',
      actual: types,
      expected: { COUNT_CORRECTION: ['50', '20'], THEFT: ['20', '0'], FOUND: ['0', '10'], RETURN: ['0', '40'], AUTO_SALE_COVER: ['0', '60'] },
    });
    assert({
      given: 'the same adjustments',
      should: 'report recovered and shrinkage exactly as the P&L does',
      actual: [impact.summary.recovered, impact.summary.shrinkage],
      expected: [pnl.operatingExpenses.shrinkageRecovered, pnl.operatingExpenses.shrinkage],
    });
    assert({
      given: 'the same adjustments',
      should: 'come out to losses 70 minus recovered 30',
      actual: [impact.summary.recovered, impact.summary.shrinkage],
      expected: ['30', '40'],
    });
  });
});

describe('InventoryReportsService Resultados labels and custom amounts (#17, #18)', () => {
  test('a product with no category, a custom amount and a refund with no product', async () => {
    const reports = new InventoryReportsService(prisma);
    const { id: locationId } = await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name: 'Centro' } });
    const product = await prisma.product.create({ data: { name: `Suelto-${Math.random()}` } });
    // $100 sale: one $60 product line plus a $40 custom amount; $5 refunded in Square with no product.
    const sale = await prisma.sale.create({
      data: {
        squareId: `p-${Math.random()}`, locationId, totalRevenue: 100, totalCost: 30, grossProfit: 70, createdAt: new Date(),
        items: { create: { productId: product.id, quantity: 1, price: 60, cost: 30 } },
      },
    });
    await prisma.saleReturn.create({ data: { saleId: sale.id, clientRequestId: `square-refund:${Math.random()}`, revenue: 5, cost: 0 } });

    const [cogs, pnl] = await Promise.all([
      reports.getCOGSReport({ locationId, groupByCategory: true }),
      reports.getProfitAndLossReport({ locationId }),
    ]);

    assert({
      given: 'a product with no category',
      should: 'name its category in Spanish',
      actual: cogs.byCategory?.map((c) => c.categoryName),
      expected: ['Sin categoría'],
    });
    assert({
      given: 'a $40 custom amount and a $5 refund with no product',
      should: 'report the sales the product lines leave out, so cogs + it = P&L net sales',
      actual: [cogs.summary.unmatchedCustomRevenue, new Prisma.Decimal(cogs.summary.totalRevenue).add(cogs.summary.unmatchedCustomRevenue).toString(), pnl.revenue.netSales],
      expected: ['35', '95', '95'],
    });
  });

  test('a receiving with no supplier', async () => {
    const reports = new InventoryReportsService(prisma);
    const { id: locationId } = await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name: 'Centro' } });
    const { id: productId } = await prisma.product.create({ data: { name: `P-${Math.random()}` } });
    const batch = await prisma.inventory.create({ data: { locationId, productId, quantity: 2, unitCost: 5, receivedAt: new Date() } });
    await prisma.inventoryReceiving.create({ data: { locationId, productId, quantity: 2, unitCost: 5, totalCost: 10, inventoryBatchId: batch.id } });

    const summary = await reports.getReceivingSummaryReport({ locationId });
    assert({
      given: 'stock received with no supplier',
      should: 'name the supplier in Spanish',
      actual: summary.bySupplier.map((s) => s.supplierName),
      expected: ['Sin proveedor'],
    });
  });
});

describe('InventoryReportsService.getBatchDetail', () => {
  test("a lot's own caducidad", async () => {
    const reports = new InventoryReportsService(prisma);
    const { id: locationId } = await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name: 'Centro' } });
    const { id: productId } = await prisma.product.create({ data: { name: `P-${Math.random()}` } });
    const batch = await prisma.inventory.create({
      data: { locationId, productId, quantity: 3, receivedAt: new Date('2026-11-01T12:00:00Z'), unitCost: 10, expiryDate: new Date('2027-03-15T18:00:00Z') },
    });
    const detail = await reports.getBatchDetail(batch.id);

    assert({
      given: 'a lot that no receiving created, with a caducidad set on the lot itself',
      should: "send that date at the top level, where the lot's edits land, next to a null receiving",
      actual: [detail?.expiryDate?.toISOString(), detail?.receiving],
      expected: ['2027-03-15T18:00:00.000Z', null],
    });
  });
});
