import { assert } from 'riteway/vitest';
import { BreakBulkController } from './break-bulk.controller';

/** A request from an employee whose session is at `at`, with that store's role. */
const requestAt = (role: string, at = 'centro') => ({ employee: { id: 'emp-1' }, currentLocation: { locationId: at, role, isActive: true } }) as never;

const routes = () => {
  const service = { breakBulk: vi.fn(async (_input: { locationId: string }) => ({ looseUnitsCreated: 20 })), automaticOpenings: vi.fn(async (_locationId: string) => []) };
  return { service, controller: new BreakBulkController(service as never) };
};

const statusOf = (p: Promise<unknown>) => p.then(() => 200, (e: { getStatus: () => number }) => e.getStatus());

describe('BreakBulkController', () => {
  test('opening boxes at another store', async () => {
    const { controller, service } = routes();

    assert({
      given: 'a manager opening boxes at a store other than their session\'s',
      should: 'refuse with 403 and open nothing',
      actual: [await statusOf(controller.breakBulk({ boxProductId: 'p-1', boxQuantity: 1, locationId: 'oriente' }, requestAt('MANAGER'))), service.breakBulk.mock.calls.length],
      expected: [403, 0],
    });
  });

  test('an owner at another store', async () => {
    const { controller, service } = routes();
    await controller.breakBulk({ boxProductId: 'p-1', boxQuantity: 1, locationId: 'oriente' }, requestAt('OWNER'));
    await controller.automatic('oriente', requestAt('OWNER'));

    assert({
      given: 'an owner opening boxes and reading the openings at another store',
      should: 'do both at that store',
      actual: [service.breakBulk.mock.calls[0][0].locationId, service.automaticOpenings.mock.calls[0]],
      expected: ['oriente', ['oriente', undefined]],
    });
  });

  test('openings without a store', async () => {
    const { controller, service } = routes();
    await controller.automatic(undefined, requestAt('MANAGER'));

    assert({
      given: 'a manager reading the boxes sales opened without naming a store',
      should: 'read their session\'s store',
      actual: service.automaticOpenings.mock.calls[0],
      expected: ['centro', undefined],
    });
  });

  test('openings at another store', async () => {
    const { controller, service } = routes();

    assert({
      given: 'a manager reading the boxes sales opened at a store other than their session\'s',
      should: 'refuse with 403',
      actual: [await statusOf(controller.automatic('oriente', requestAt('MANAGER'))), service.automaticOpenings.mock.calls.length],
      expected: [403, 0],
    });
  });

  test('openings since a time', async () => {
    const { controller, service } = routes();
    await controller.automatic(undefined, requestAt('MANAGER'), '2026-11-20T15:00:00.000Z');

    assert({
      given: 'a manager reading the openings since the last time they looked',
      should: 'read only those after that time',
      actual: service.automaticOpenings.mock.calls[0],
      expected: ['centro', new Date('2026-11-20T15:00:00.000Z')],
    });
  });

  test('openings since something that is not a time', async () => {
    const { controller, service } = routes();

    assert({
      given: 'a since that is not a date',
      should: 'refuse with 400 and read nothing',
      actual: [await statusOf(controller.automatic(undefined, requestAt('MANAGER'), 'ayer')), service.automaticOpenings.mock.calls.length],
      expected: [400, 0],
    });
  });
});

describe('BreakBulkController clientRequestId', () => {
  test('a body with one', async () => {
    const { controller, service } = routes();
    await controller.breakBulk({ boxProductId: 'p-1', boxQuantity: 1, clientRequestId: 'k-1' }, requestAt('MANAGER'));
    const bad = await statusOf(controller.breakBulk({ boxProductId: 'p-1', boxQuantity: 1, clientRequestId: 7 as never }, requestAt('MANAGER')));

    assert({
      given: 'an opening sent with a clientRequestId, then one that is not a string',
      should: 'pass the first on and refuse the second',
      actual: [(service.breakBulk.mock.calls[0][0] as { clientRequestId?: string }).clientRequestId, bad, service.breakBulk.mock.calls.length],
      expected: ['k-1', 400, 1],
    });
  });
});
