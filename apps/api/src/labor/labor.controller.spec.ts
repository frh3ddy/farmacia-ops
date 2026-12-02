import { assert } from 'riteway/vitest';
import { SquareError } from 'square';
import { LaborController } from './labor.controller';
import { LaborService } from './labor.service';

/** The controller over a recorded payroll service; requests come from a store's staff. */
function setup() {
  const getPayrollSummary = vi.fn().mockResolvedValue({});
  const controller = new LaborController({ getPayrollSummary } as any);
  const requestAs = (role: string, locationId = 'lolita') => {
    const here = { locationId, role, isActive: true };
    return { currentLocation: here, accessibleLocations: [here] } as any; // fixture: only the fields the controller reads
  };
  const summaryFor = (req: any, locationId?: string) =>
    controller.getPayrollSummary(req, 'tm-1', '2026-10-19', '2026-10-25', undefined, locationId).then(
      () => getPayrollSummary.mock.calls[getPayrollSummary.mock.calls.length - 1]?.[1].locationId,
      (e) => e.getStatus?.(),
    );
  return { requestAs, summaryFor };
}

describe('LaborController.getPayrollSummary store scope', () => {
  test('a manager', async () => {
    const { requestAs, summaryFor } = setup();
    const manager = requestAs('MANAGER');

    assert({
      given: 'a manager who names no store',
      should: 'answer for their own store only',
      actual: await summaryFor(manager),
      expected: 'lolita',
    });
    assert({
      given: 'a manager asking for another store',
      should: 'refuse it',
      actual: await summaryFor(manager, 'oriente'),
      expected: 403,
    });
  });

  test('a manager naming a store where they are a cashier', async () => {
    const getPayrollSummary = vi.fn().mockResolvedValue({});
    const controller = new LaborController({ getPayrollSummary } as any);
    const here = { locationId: 'lolita', role: 'MANAGER', isActive: true };
    const cashierThere = { locationId: 'oriente', role: 'CASHIER', isActive: true };
    const req = { currentLocation: here, accessibleLocations: [here, cashierThere], requiredRoles: ['OWNER', 'MANAGER', 'ACCOUNTANT'] } as any;
    assert({
      given: 'a Lolita manager who is only a cashier at Oriente, asking for Oriente',
      should: 'refuse it',
      actual: await controller.getPayrollSummary(req, 'tm-1', '2026-10-19', '2026-10-25', undefined, 'oriente').catch((e) => e.getStatus()),
      expected: 403,
    });
  });

  test('the owner', async () => {
    const { requestAs, summaryFor } = setup();
    const owner = requestAs('OWNER');

    assert({
      given: 'the owner, with and without a store',
      should: 'answer for every store, or the one named',
      actual: [await summaryFor(owner), await summaryFor(owner, 'oriente')],
      expected: [undefined, 'oriente'],
    });
  });
});

describe('LaborController.getActiveShifts store scope', () => {
  /** The store each request reads, or the refusal's status. */
  const activeFor = async (role: string, locationId?: string) => {
    const getActiveShifts = vi.fn().mockResolvedValue([]);
    const controller = new LaborController({ getActiveShifts } as any);
    const here = { locationId: 'lolita', role, isActive: true };
    const req = { currentLocation: here, accessibleLocations: [here] } as any; // fixture: only the fields the controller reads
    return controller.getActiveShifts(req, locationId).then(() => getActiveShifts.mock.calls[0][0], (e) => e.getStatus?.());
  };

  test('a manager and the owner', async () => {
    assert({
      given: 'a manager naming no store, a manager naming another, and the owner with and without one',
      should: "show the manager their own store only, and the owner every store or the one named",
      actual: [await activeFor('MANAGER'), await activeFor('MANAGER', 'oriente'), await activeFor('OWNER'), await activeFor('OWNER', 'oriente')],
      expected: ['lolita', 403, undefined, 'oriente'],
    });
  });
});

describe('LaborController.listTeamMembers store scope', () => {
  const at = (...ids: string[]) => ids.map((id) => ({ locationId: id, locationName: id.toUpperCase() }));
  const members = [
    { id: 'ana', fullName: 'Ana', locations: at('centro') },
    { id: 'beto', fullName: 'Beto', locations: at('norte') },
    { id: 'caro', fullName: 'Caro', locations: at('centro', 'norte') },
  ];
  const listAs = (role: string) => {
    const controller = new LaborController({ listTeamMembers: vi.fn().mockResolvedValue(members) } as any);
    const here = { locationId: 'centro', role, isActive: true };
    const formerlyNorte = { locationId: 'norte', role, isActive: false };
    return controller.listTeamMembers({ currentLocation: here, accessibleLocations: [here, formerlyNorte] } as any);
  };

  test('a manager', async () => {
    const { data, count } = await listAs('MANAGER');
    assert({
      given: 'a Centro manager (no longer at Norte), a Norte-only member, and a member of both stores',
      should: "list only Centro's staff, each showing only Centro",
      actual: [count, data.map((m: any) => [m.id, m.locations.map((l: any) => l.locationId)])],
      expected: [2, [['ana', ['centro']], ['caro', ['centro']]]],
    });
  });

  test('a manager who is a cashier at another store', async () => {
    const controller = new LaborController({ listTeamMembers: vi.fn().mockResolvedValue(members) } as any);
    const here = { locationId: 'centro', role: 'MANAGER', isActive: true };
    const cashierAtNorte = { locationId: 'norte', role: 'CASHIER', isActive: true };
    const { data } = await controller.listTeamMembers({ currentLocation: here, accessibleLocations: [here, cashierAtNorte] } as any);
    assert({
      given: 'a Centro manager who is only a cashier at Norte',
      should: "list only Centro's staff: a cashier doesn't see a store's team",
      actual: data.map((m: any) => [m.id, m.locations.map((l: any) => l.locationId)]),
      expected: [['ana', ['centro']], ['caro', ['centro']]],
    });
  });

  test('the owner and the accountant', async () => {
    assert({
      given: 'the owner and an accountant',
      should: 'list every member with all their stores, as before',
      actual: [(await listAs('OWNER')).data, (await listAs('ACCOUNTANT')).data],
      expected: [members, members],
    });
  });
});

describe('LaborController accountant scope', () => {
  test('no store named', async () => {
    const getPayrollSummary = vi.fn().mockResolvedValue({});
    const controller = new LaborController({ getPayrollSummary } as any);
    const here = { locationId: 'lolita', role: 'ACCOUNTANT', isActive: true };
    const req = { currentLocation: here, accessibleLocations: [here] } as any;
    await controller.getPayrollSummary(req, 'tm-1', '2026-10-19', '2026-10-25');
    await controller.getPayrollSummary(req, 'tm-1', '2026-10-19', '2026-10-25', undefined, 'lolita');
    assert({
      given: 'the accountant asking for payroll-summary without a store, then naming theirs',
      should: 'give every store (C5, Fredy 2026-11-25), then only the one named',
      actual: getPayrollSummary.mock.calls.map((c) => c[1].locationId),
      expected: [undefined, 'lolita'],
    });
  });
});

describe('LaborController shift edits and store access', () => {
  /** A real LaborService over a recorded Square timecard at Oriente (Square L2), and our two stores. */
  const setupShift = () => {
    const shift = { id: 'tc-1', locationId: 'L2', teamMemberId: 'tm-1', startAt: '2026-10-20T09:00:00-06:00', endAt: '2026-10-20T17:00:00-06:00', status: 'CLOSED', version: 3 };
    const labor = {
      retrieveTimecard: vi.fn(async ({ id }: { id: string }) => {
        if (id !== 'tc-1') throw new SquareError({ message: 'Not found', statusCode: 404 });
        return { timecard: shift };
      }),
      updateTimecard: vi.fn(async ({ timecard }: any) => ({ timecard: { ...timecard, version: 4 } })),
      deleteTimecard: vi.fn().mockResolvedValue({}),
    };
    const prisma = { location: { findMany: vi.fn().mockResolvedValue([{ id: 'lolita', squareId: 'L1', name: 'Lolita' }, { id: 'oriente', squareId: 'L2', name: 'Oriente' }]) } };
    const service = new LaborService(prisma as any);
    service['squareClient'] = { labor } as any;
    const controller = new LaborController(service);
    const requestAs = (role: string, locationId: string) => {
      const here = { locationId, role, isActive: true };
      return { currentLocation: here, accessibleLocations: [here] } as any; // fixture: only the fields the controller reads
    };
    const status = (p: Promise<unknown>) => p.then(() => 200, (e) => e.getStatus?.());
    const edit = (req: any, id = 'tc-1') => controller.updateShiftTimes(req, id, { endAt: '2026-10-20T16:00:00-06:00' } as any);
    return { labor, requestAs, status, edit, remove: (req: any, id = 'tc-1') => controller.deleteShift(req, id) };
  };

  test("a manager of another store", async () => {
    const { labor, requestAs, status, edit, remove } = setupShift();
    const lolitaManager = requestAs('MANAGER', 'lolita');

    assert({
      given: "a Lolita manager editing and deleting an Oriente shift by its id",
      should: 'refuse both with 403 and change nothing in Square',
      actual: [await status(edit(lolitaManager)), await status(remove(lolitaManager)), labor.updateTimecard.mock.calls.length, labor.deleteTimecard.mock.calls.length],
      expected: [403, 403, 0, 0],
    });
  });

  test("the shift's own manager, the owner, and an unknown id", async () => {
    const { labor, requestAs, status, edit, remove } = setupShift();
    const orienteManager = requestAs('MANAGER', 'oriente');
    const owner = requestAs('OWNER', 'lolita');
    const saved = (await edit(orienteManager)).data;

    assert({
      given: "Oriente's manager editing the shift, the owner deleting it, and an id Square doesn't know",
      should: 'save the edit with its store, delete it, and answer 404 for the unknown id',
      actual: [saved.locationId, saved.locationName, await status(remove(owner)), labor.deleteTimecard.mock.calls, await status(edit(owner, 'nope')), await status(remove(owner, 'nope'))],
      expected: ['oriente', 'Oriente', 200, [[{ id: 'tc-1' }]], 404, 404],
    });
  });

  test('Square down while reading the shift', async () => {
    const { labor, requestAs, edit, remove } = setupShift();
    labor.retrieveTimecard.mockRejectedValue(new SquareError({ message: 'Internal', statusCode: 500 }));
    const owner = requestAs('OWNER', 'lolita');
    const answer = (p: Promise<unknown>) => p.then(() => 'done', (e) => [e.getStatus?.(), e.getResponse?.().message]);

    assert({
      given: 'Square failing to return the shift, on an edit and on a delete',
      should: 'answer a Spanish 502 for both and send no change to Square',
      actual: [await answer(edit(owner)), await answer(remove(owner)), labor.updateTimecard.mock.calls.length, labor.deleteTimecard.mock.calls.length],
      expected: [[502, 'No pudimos leer el turno en Square; inténtalo de nuevo'], [502, 'No pudimos leer el turno en Square; inténtalo de nuevo'], 0, 0],
    });
  });
});
