import { assert } from 'riteway/vitest';
import { ROLES_KEY } from '../auth/guards/auth.guard';
import { StockCountController } from './stock-count.controller';

/** The roles AuthGuard requires for a handler. */
const roles = (handler: keyof StockCountController) =>
  Reflect.getMetadata(ROLES_KEY, StockCountController.prototype[handler]);

describe('StockCountController roles', () => {
  test('who may run a Conteo inicial', () => {
    assert({
      given: 'a manager',
      should: 'be forbidden to start, end, list uncounted or zero, but allowed to read and count',
      actual: (['start', 'end', 'uncounted', 'zero', 'active', 'recordCount'] as const).map((h) => roles(h).includes('MANAGER')),
      expected: [false, false, false, false, true, true],
    });
  });
});

describe('StockCountController.recordCount', () => {
  test('a count sent for the session’s store', async () => {
    const counts = { recordCount: vi.fn().mockResolvedValue({ entry: {}, adjustment: null, squareSync: undefined }) };
    const controller = new StockCountController(counts as any);
    const req = { employee: { id: 'e1' }, currentLocation: { role: 'MANAGER', locationId: 'lolita' } } as any;

    await controller.recordCount('c1', { productId: 'p1', countedQuantity: 3 }, req);

    assert({
      given: 'no locationId in the body',
      should: 'count at the session’s store, as the employee',
      actual: (([id, { locationId, productId, countedQuantity, countedBy }]) => [id, { locationId, productId, countedQuantity, countedBy }])(counts.recordCount.mock.calls[0]),
      expected: ['c1', { locationId: 'lolita', productId: 'p1', countedQuantity: 3, countedBy: 'e1' }],
    });
  });
});

describe('StockCountController another store', () => {
  test('a manager here who is only a cashier at Norte', async () => {
    const counts = { recordCount: vi.fn(), active: vi.fn() };
    const controller = new StockCountController(counts as any);
    const req = { employee: { id: 'e1' }, currentLocation: { role: 'MANAGER', locationId: 'centro' } } as any;
    const refusal = (p: Promise<unknown>) => p.then(() => 'done', (e: Error) => e.message);

    assert({
      given: 'a count or a session read sent for Norte from a Centro manager session',
      should: 'refuse both and count nothing',
      actual: [
        await refusal(controller.recordCount('c1', { locationId: 'norte', productId: 'p1', countedQuantity: 0 }, req)),
        await refusal(controller.active('norte', req)),
        counts.recordCount.mock.calls.length,
      ],
      expected: ['Solo el dueño puede hacer esto en otras sucursales', 'Solo el dueño puede hacer esto en otras sucursales', 0],
    });
  });
});


describe('StockCountController lots', () => {
  test('a count with lots', async () => {
    const counts = { recordCount: vi.fn().mockResolvedValue({ entry: {}, adjustment: null, squareSync: undefined }) };
    const controller = new StockCountController(counts as any);
    const req = { employee: { id: 'e1' }, currentLocation: { role: 'MANAGER', locationId: 'lolita' } } as any;
    const lots = [{ quantity: 4, expiryDate: '2027-01-01' }];

    await controller.recordCount('c1', { productId: 'p1', countedQuantity: 4, lots }, req);

    assert({
      given: 'lots in the body',
      should: 'pass them to the count',
      actual: counts.recordCount.mock.calls[0][1].lots,
      expected: lots,
    });
  });
});

describe('StockCountController.entry', () => {
  test("a product's count", async () => {
    const counts = { entry: vi.fn().mockResolvedValue(null) };
    const controller = new StockCountController(counts as any);
    const manager = { employee: { id: 'e1' }, currentLocation: { role: 'MANAGER', locationId: 'centro' } } as any;

    assert({
      given: 'a manager reading a product not counted yet, then asking for another store',
      should: "read the session's store and return null, open to owners and managers, and refuse another store",
      actual: [
        await controller.entry('c1', 'p1', undefined, manager),
        counts.entry.mock.calls[0],
        roles('entry'),
        await controller.entry('c1', 'p1', 'norte', manager).then(() => 'done', (e: Error) => e.message),
      ],
      expected: [{ success: true, data: null }, ['c1', 'centro', 'p1'], ['OWNER', 'MANAGER'], 'Solo el dueño puede hacer esto en otras sucursales'],
    });
  });
});

describe('StockCountController reason and notes', () => {
  test('a count with a reason and notes', async () => {
    const counts = { recordCount: vi.fn().mockResolvedValue({ entry: {}, adjustment: null, squareSync: undefined }) };
    const controller = new StockCountController(counts as any);
    const req = { employee: { id: 'e1' }, currentLocation: { role: 'MANAGER', locationId: 'lolita' } } as any;

    await controller.recordCount('c1', { productId: 'p1', countedQuantity: 4, reason: 'Caja vacía', notes: 'Estante 3' }, req);

    assert({
      given: 'a reason and notes in the body',
      should: 'pass them to the count',
      actual: [counts.recordCount.mock.calls[0][1].reason, counts.recordCount.mock.calls[0][1].notes],
      expected: ['Caja vacía', 'Estante 3'],
    });
  });
});

describe('StockCountController.zero', () => {
  test('including products received during the count', async () => {
    const counts = { zero: vi.fn().mockResolvedValue([]) };
    const controller = new StockCountController(counts as any);
    const req = { employee: { id: 'owner' }, currentLocation: { role: 'OWNER', locationId: 'lolita' } } as any;

    await controller.zero('c1', { productIds: ['p1'], includeReceived: true }, req);
    await controller.zero('c1', { productIds: ['p1'], includeReceived: 'yes' as any }, req);
    await controller.zero('c1', { productIds: ['p1'] }, req);

    assert({
      given: 'includeReceived as true, as something else, and left out',
      should: 'include the received products only when it is exactly true',
      actual: counts.zero.mock.calls.map((call) => call[4]),
      expected: [{ includeReceived: true }, { includeReceived: false }, { includeReceived: false }],
    });
  });
});

describe('StockCountController Conteo general', () => {
  const owner = { employee: { id: 'o1' }, currentLocation: { role: 'OWNER', locationId: 'lolita' } } as any;
  const status = (p: Promise<unknown>) => p.then(() => 200, (e: any) => [e.status, e.getResponse().code]);

  test('who may see and choose', () => {
    assert({
      given: 'the report, the list and changing the choice',
      should: 'be OWNER only',
      actual: (['report', 'list', 'setProfitChoice'] as const).map(roles),
      expected: [['OWNER'], ['OWNER'], ['OWNER']],
    });
  });

  test('the choice in the body', async () => {
    const counts = { end: vi.fn(), setProfitChoice: vi.fn() };
    const controller = new StockCountController(counts as any);
    await controller.end('c1', {}, owner);
    await controller.end('c1', { affectsProfit: true }, owner);

    assert({
      given: 'an end with no choice, with one, a text one, and a change with none',
      should: 'pass the first two on and refuse the others',
      actual: [
        counts.end.mock.calls.map((c) => c[3]),
        await status(controller.end('c1', { affectsProfit: 'true' as never }, owner)),
        await status(controller.setProfitChoice('c1', {} as never, owner)),
        counts.end.mock.calls.length + counts.setProfitChoice.mock.calls.length,
      ],
      expected: [[undefined, true], [400, 'INVALID_PROFIT_CHOICE'], [400, 'INVALID_PROFIT_CHOICE'], 2],
    });
  });
});
