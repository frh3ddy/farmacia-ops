import { assert } from 'riteway/vitest';
import { InventoryReportsController } from './inventory-reports.controller';
import { startOfBusinessMonth } from './business-date';

const requestAs = (role: string) => ({
  employee: { id: 'e1' },
  currentLocation: { role, locationId: 'centro' },
  accessibleLocations: [{ locationId: 'centro', isActive: true }],
}) as any; // fixture: only the fields the controller reads

function setup() {
  const reports = {
    getCOGSReport: vi.fn().mockResolvedValue({ summary: {} }),
    getProfitMarginReport: vi.fn().mockResolvedValue({}),
    getInventoryValuationReport: vi.fn().mockResolvedValue({ summary: {}, agingSummary: {} }),
    getAdjustmentImpactReport: vi.fn().mockResolvedValue({ summary: {} }),
    getReceivingSummaryReport: vi.fn().mockResolvedValue({ summary: {} }),
    getProfitAndLossReport: vi.fn().mockResolvedValue({
      revenue: { sales: '100000', returns: '2000', netSales: '98000', yastasServiceRevenue: '3000', total: '101000' },
      costOfGoodsSold: { productCosts: '61000', returns: '1000', total: '60000' },
      operatingExpenses: { total: '500', byType: [{ type: 'PAYROLL', amount: '500' }], shrinkage: '0' },
      netProfit: { amount: '1000', marginPercent: '20.00' },
    }),
  };
  return { reports, controller: new InventoryReportsController(reports as any, {} as any, {} as any) };
}

const profitLossKeys = (data: object) => ['operatingExpenses', 'netProfit'].filter((key) => key in data);

describe('InventoryReportsController.getDashboardSummary', () => {
  test('roles that may not open the P&L', async () => {
    const { reports, controller } = setup();
    const dashboards = await Promise.all(['MANAGER', 'CASHIER'].map((role) => controller.getDashboardSummary(requestAs(role))));

    assert({
      given: 'a manager and a cashier opening the dashboard',
      should: 'leave out net profit and operating expenses (payroll, rent)',
      actual: dashboards.map(({ data }) => profitLossKeys(data)),
      expected: [[], []],
    });
    assert({
      given: 'the same dashboards',
      should: 'not compute the P&L at all',
      actual: reports.getProfitAndLossReport.mock.calls.length,
      expected: 0,
    });
  });

  test('roles that may open the P&L', async () => {
    const { controller } = setup();
    const dashboards = await Promise.all(['OWNER', 'ACCOUNTANT'].map((role) => controller.getDashboardSummary(requestAs(role))));

    assert({
      given: 'an owner and an accountant opening the dashboard',
      should: 'include net profit and operating expenses',
      actual: dashboards.map(({ data }) => profitLossKeys(data)),
      expected: [['operatingExpenses', 'netProfit'], ['operatingExpenses', 'netProfit']],
    });
  });

  test('the P&L lines behind net profit', async () => {
    // Net profit adds Yastás revenue (service income kept out of sales/gross profit),
    // and comes from sale totals, while `sales` sums sale items — which differ when a
    // discount is on the whole sale. The app builds the P&L card from these so its
    // rows add up to net profit.
    const { controller } = setup();
    const { data } = await controller.getDashboardSummary(requestAs('OWNER'));

    assert({
      given: 'an owner and a P&L with sales 100000, returns 2000, net cost 60000 and Yastás 3000',
      should: 'carry net sales (what net profit is computed from) and the returns behind them in netProfit',
      actual: (data as any).netProfit,
      expected: { amount: '1000', marginPercent: '20.00', yastasServiceRevenue: '3000', salesRevenue: '98000', salesReturns: '2000', costOfSales: '60000' },
    });
  });
});

describe('InventoryReportsController.getDashboardSummary for a cashier', () => {
  // Same policy as withoutCosts on products: a cashier sees stock, sales and
  // counts, nothing the pharmacy paid.
  function withFigures() {
    const { reports, controller } = setup();
    reports.getCOGSReport.mockResolvedValue({ summary: { totalRevenue: '100000', totalCOGS: '60000', grossProfit: '40000', grossMarginPercent: '40.00', totalUnitsSold: 420, totalSales: 152 } });
    reports.getInventoryValuationReport.mockResolvedValue({
      summary: { totalUnits: 3800, totalValue: '250000', totalProducts: 610, averageCostPerUnit: '65.79' },
      agingSummary: { under30Days: { units: 1000, value: '60000' } },
    });
    reports.getAdjustmentImpactReport.mockResolvedValue({ summary: { totalAdjustments: 7, totalLoss: '2000', totalGain: '150', netImpact: '-1850', shrinkage: '1900' } });
    reports.getReceivingSummaryReport.mockResolvedValue({ summary: { totalReceivings: 12, totalQuantity: 900, totalCost: '58000' } });
    return controller;
  }
  const fieldsOf = (data: any) => ({
    sales: Object.keys(data.sales),
    inventory: Object.keys(data.inventory),
    adjustments: Object.keys(data.adjustments),
    receivings: Object.keys(data.receivings),
  });

  test('a cashier', async () => {
    const { data } = await withFigures().getDashboardSummary(requestAs('CASHIER'));
    assert({
      given: 'a cashier opening the dashboard',
      should: 'carry sales, stock and counts, and no cost, gross profit, inventory value or aging value',
      actual: fieldsOf(data),
      expected: {
        sales: ['totalRevenue', 'totalUnitsSold', 'totalSales'],
        inventory: ['totalUnits', 'totalProducts'],
        adjustments: ['totalAdjustments'],
        receivings: ['totalReceivings', 'totalQuantity'],
      },
    });
  });

  test('a manager here who is a cashier at the store asked for', async () => {
    const here = { locationId: 'centro', role: 'MANAGER', isActive: true };
    const req = { ...requestAs('MANAGER'), currentLocation: here, accessibleLocations: [here, { locationId: 'norte', role: 'CASHIER', isActive: true }] };
    const { data } = await withFigures().getDashboardSummary(req, 'norte');
    assert({
      given: "a Centro manager who is a cashier at Norte opening Norte's dashboard",
      should: 'see it as a cashier: no cost fields',
      actual: fieldsOf(data),
      expected: {
        sales: ['totalRevenue', 'totalUnitsSold', 'totalSales'],
        inventory: ['totalUnits', 'totalProducts'],
        adjustments: ['totalAdjustments'],
        receivings: ['totalReceivings', 'totalQuantity'],
      },
    });
  });

  test('an accountant here who is a cashier at the store asked for', async () => {
    const here = { locationId: 'centro', role: 'ACCOUNTANT', isActive: true };
    const req = { ...requestAs('ACCOUNTANT'), currentLocation: here, accessibleLocations: [here, { locationId: 'norte', role: 'CASHIER', isActive: true }] };
    const { data } = await withFigures().getDashboardSummary(req, 'norte');
    assert({
      given: "a Centro accountant who is a cashier at Norte opening Norte's dashboard",
      should: 'leave out net profit and expenses',
      actual: profitLossKeys(data),
      expected: [],
    });
  });

  test('a manager', async () => {
    const { data } = await withFigures().getDashboardSummary(requestAs('MANAGER'));
    assert({
      given: 'a manager opening the dashboard',
      should: 'keep every cost field',
      actual: fieldsOf(data),
      expected: {
        sales: ['totalRevenue', 'totalCOGS', 'grossProfit', 'grossMarginPercent', 'totalUnitsSold', 'totalSales'],
        inventory: ['totalUnits', 'totalValue', 'totalProducts', 'averageCostPerUnit', 'aging'],
        adjustments: ['totalAdjustments', 'totalLoss', 'totalGain', 'netImpact'],
        receivings: ['totalReceivings', 'totalQuantity', 'totalCost'],
      },
    });
  });
});

describe('InventoryReportsController.getBatchDetail', () => {
  test('a batch by id', async () => {
    const outcomeAt = (locationId: string) => {
      const reports = { getBatchDetail: vi.fn().mockResolvedValue({ batchId: 'b1', locationId }) };
      return new InventoryReportsController(reports as any, {} as any, {} as any)
        .getBatchDetail('b1', requestAs('MANAGER'))
        .then(() => 'done', (e: any) => e.response?.message ?? e.message);
    };

    assert({
      given: "a manager of Centro opening one of Norte's batches, then one of Centro's",
      should: "refuse Norte's and show Centro's",
      actual: [await outcomeAt('norte'), await outcomeAt('centro')],
      expected: ['No tienes acceso a esta sucursal', 'done'],
    });
  });
});

describe('InventoryReportsController.getDashboardSummary period and location', () => {
  afterEach(() => vi.useRealTimers());

  test('no dates given', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-01T03:00:00Z') }); // 9 pm Oct 31 in Mexico City
    const { reports, controller } = setup();
    await controller.getDashboardSummary(requestAs('OWNER'));

    assert({
      given: 'a dashboard opened on the evening of Oct 31 without a date range',
      should: 'cover October so far in Mexico City, not every sale ever recorded',
      actual: reports.getCOGSReport.mock.calls[0][0].startDate.toISOString(),
      expected: '2026-10-01T06:00:00.000Z',
    });
  });

  test('a manager of two locations picking one', async () => {
    const { reports, controller } = setup();
    const manager = { ...requestAs('MANAGER'), accessibleLocations: [{ locationId: 'centro', isActive: true }, { locationId: 'norte', isActive: true }] };
    await controller.getDashboardSummary(manager, 'norte');

    assert({
      given: 'a manager at Centro and Norte asking for Norte (the guard has checked access)',
      should: "show Norte's numbers, not Centro's",
      actual: reports.getCOGSReport.mock.calls[0][0].locationId,
      expected: 'norte',
    });
  });
});

describe('InventoryReportsController.getCOGSReport', () => {
  test('no dates', async () => {
    const { reports, controller } = setup();
    await controller.getCOGSReport(requestAs('OWNER'));

    assert({
      given: 'a COGS report asked for without dates',
      should: 'cover the current business month, not every sale ever',
      actual: reports.getCOGSReport.mock.calls[0][0].startDate?.toISOString(),
      expected: startOfBusinessMonth().toISOString(),
    });
  });
});

describe('InventoryReportsController.getProfitAndLossReport', () => {
  const pendingFor = (result: unknown) => {
    const { reports } = setup();
    const recurring = { pending: vi.fn().mockResolvedValue(result) };
    return { recurring, controller: new InventoryReportsController(reports as any, recurring as any, {} as any) };
  };

  test('a month that has not ended', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-24T03:00:00Z')); // still Nov 23 at the store
    const pending = { total: '8000', count: 1, items: [], payrollUnavailable: false };
    const { recurring, controller } = pendingFor(pending);

    const { data } = await controller.getProfitAndLossReport(requestAs('OWNER'), undefined, '2026-11-01', '2026-11-30');
    vi.useRealTimers();
    const { staff, ...asked } = recurring.pending.mock.calls[0][0];

    assert({
      given: 'the whole-business P&L for the current month',
      should: "ask for the bills not yet recorded in the range's store days, as of the store's today, and add them beside net profit",
      actual: [asked, (data as any).pendingExpenses, data.netProfit.amount],
      expected: [{ locationId: undefined, startDay: '2026-11-01', endDay: '2026-11-30', today: '2026-11-23' }, pending, '1000'],
    });
  });

  test('a closed month', async () => {
    const pending = { total: '8000', count: 1, items: [], payrollUnavailable: false };
    const { recurring, controller } = pendingFor(pending);

    const { data } = await controller.getProfitAndLossReport(requestAs('OWNER'), undefined, '2026-10-01', '2026-10-31');
    const { startDay, endDay } = recurring.pending.mock.calls[0][0];

    assert({
      given: 'a month that already ended',
      should: 'still ask for its unrecorded bills and add them beside net profit',
      actual: [startDay, endDay, (data as any).pendingExpenses],
      expected: ['2026-10-01', '2026-10-31', pending],
    });
  });
});

describe('InventoryReportsController accountant scope', () => {
  /** The store each report was asked for, as the accountant at Centro (assigned to Norte too) names `locationId`. */
  async function storesAsked(locationId?: string) {
    const { reports } = setup();
    const recurring = { pending: vi.fn().mockResolvedValue({}) };
    const controller = new InventoryReportsController(reports as any, recurring as any, { getShiftsByPerson: vi.fn() } as any);
    const here = { locationId: 'centro', role: 'ACCOUNTANT', isActive: true };
    const req = { ...requestAs('ACCOUNTANT'), currentLocation: here, accessibleLocations: [here, { ...here, locationId: 'norte' }] };
    await controller.getCOGSReport(req, locationId);
    await controller.getInventoryValuationReport(req, locationId);
    await controller.getProfitMarginReport(req, locationId);
    await controller.getProfitAndLossReport(req, locationId);
    await controller.getDashboardSummary(req, locationId);
    return [
      reports.getCOGSReport.mock.calls[0][0].locationId,
      reports.getInventoryValuationReport.mock.calls[0][0].locationId,
      reports.getProfitMarginReport.mock.calls[0][0].locationId,
      reports.getProfitAndLossReport.mock.calls[0][0].locationId,
      recurring.pending.mock.calls[0][0].locationId,
      reports.getCOGSReport.mock.calls[1][0].locationId, // the dashboard's
    ];
  }

  test('no store named', async () => {
    assert({
      given: "the accountant asking for cogs, valuation, profit-margin, profit-loss and the dashboard without a store",
      should: 'read the whole business, like the owner (Fredy, 2026-11-25)',
      actual: await storesAsked(),
      expected: Array(6).fill(undefined),
    });
  });

  test('one store named', async () => {
    assert({
      given: 'the accountant naming Norte',
      should: "read only Norte's",
      actual: await storesAsked('norte'),
      expected: Array(6).fill('norte'),
    });
  });

  test('a manager', async () => {
    const { reports, controller } = setup();
    await controller.getCOGSReport(requestAs('MANAGER'));
    assert({
      given: 'a manager asking without a store',
      should: 'still get their own store',
      actual: reports.getCOGSReport.mock.calls[0][0].locationId,
      expected: 'centro',
    });
  });
});

describe('InventoryReportsController.getDashboardSummary merma', () => {
  function withMerma() {
    const { reports, controller } = setup();
    reports.getAdjustmentImpactReport.mockResolvedValue({ summary: { shrinkage: '-35.5' } });
    return controller;
  }

  test('who sees it', async () => {
    const seen = await Promise.all(
      ['OWNER', 'MANAGER', 'ACCOUNTANT', 'CASHIER'].map(async (role) => ((await withMerma().getDashboardSummary(requestAs(role))).data as any)),
    );

    assert({
      given: 'a month where more was recovered than lost',
      should: 'send the net merma to all but the cashier, who gets no field at all',
      actual: seen.map((data) => ['shrinkage' in data, data.shrinkage]),
      expected: [[true, '-35.5'], [true, '-35.5'], [true, '-35.5'], [false, undefined]],
    });
  });
});
