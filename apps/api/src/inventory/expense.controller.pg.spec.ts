/**
 * POST /expenses/payroll through the controller, against a real Postgres
 * engine (see testing/pglite.ts). Only Square (the labor service) is stubbed.
 */
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { ExpenseService } from './expense.service';
import { ExpenseController } from './expense.controller';

let prisma: PrismaService;
let stop: () => Promise<void>;

beforeAll(async () => {
  ({ prisma, stop } = await startPostgres());
}, 120_000);

afterAll(() => stop?.());

const newLocation = async (name: string) =>
  (await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name } })).id;

/** A manager assigned only to this store. */
const managerOf = (locationId: string) => ({
  employee: { id: 'e1' },
  currentLocation: { role: 'MANAGER', locationId },
  accessibleLocations: [{ locationId, isActive: true }],
}) as any; // fixture: only the fields the controller reads

/** Square stub: this person's minutes per store, and the team list. */
const square = (stores: { locationId: string; workedMinutes: number }[], people: { id: string; fullName: string }[] = []) => ({
  getPayrollSummary: async () => ({ stores }),
  listTeamMembers: async () => people,
});

const payBody = (extra: Record<string, unknown> = {}) => ({
  teamMemberId: `TM-${Math.random()}`, periodStart: '2026-11-30', periodEnd: '2026-12-06',
  amount: 400, date: '2026-12-07', ...extra,
});

describe('ExpenseController POST /expenses/payroll', () => {
  test('a one-store manager paying a two-store person', async () => {
    const centro = await newLocation('Centro');
    const norte = await newLocation('Norte');
    const body = payBody({ locationId: centro });
    const controller = new ExpenseController(new ExpenseService(prisma), square([
      { locationId: centro, workedMinutes: 120 }, { locationId: norte, workedMinutes: 60 },
    ]) as any);

    const result = await controller.createPayrollExpense(body, managerOf(centro));

    assert({
      given: "a manager of one store naming their store for someone who also worked at another",
      should: "book the whole amount at the manager's store only",
      actual: result.data.expenses.map((e) => [e.locationId, e.amount]),
      expected: [[centro, '400']],
    });
  });

  test('a person already paid, named from Square', async () => {
    const centro = await newLocation('Centro');
    const body = payBody({ locationId: centro });
    await prisma.expense.create({ data: {
      locationId: centro, type: 'PAYROLL', amount: 400, date: new Date('2026-12-07'), teamMemberId: body.teamMemberId,
      periodStart: new Date('2026-11-30'), periodEnd: new Date('2026-12-06'),
    } });
    const controller = new ExpenseController(new ExpenseService(prisma), square(
      [{ locationId: centro, workedMinutes: 60 }],
      [{ id: body.teamMemberId, fullName: 'Karla Ruiz' }],
    ) as any);

    assert({
      given: 'a second payment for the same person, store and week',
      should: 'refuse with a 409 that names the person as Square knows them',
      actual: await controller.createPayrollExpense(body, managerOf(centro)).then(() => 'done', (e) => [e.getStatus(), e.message]),
      expected: [409, 'Ya se le pagó a Karla Ruiz en Centro por un periodo que se cruza'],
    });
  });

  test('a person already paid, with Square down for names', async () => {
    const centro = await newLocation('Centro');
    const body = payBody({ locationId: centro });
    await prisma.expense.create({ data: {
      locationId: centro, type: 'PAYROLL', amount: 400, date: new Date('2026-12-07'), teamMemberId: body.teamMemberId,
      periodStart: new Date('2026-11-30'), periodEnd: new Date('2026-12-06'),
    } });
    const labor = { ...square([{ locationId: centro, workedMinutes: 60 }]), listTeamMembers: async () => { throw new Error('Square down'); } };
    const controller = new ExpenseController(new ExpenseService(prisma), labor as any);

    assert({
      given: "a second payment when Square's team list can't be read",
      should: 'still refuse with a 409, naming the person by their id',
      actual: await controller.createPayrollExpense(body, managerOf(centro)).then(() => 'done', (e) => [e.getStatus(), e.message]),
      expected: [409, `Ya se le pagó a ${body.teamMemberId} en Centro por un periodo que se cruza`],
    });
  });

  test("a manager naming another store", async () => {
    const centro = await newLocation('Centro');
    const norte = await newLocation('Norte');
    const body = payBody({ locationId: norte });
    const controller = new ExpenseController(new ExpenseService(prisma), square([{ locationId: norte, workedMinutes: 60 }]) as any);

    assert({
      given: "a manager of one store paying hours at a store they don't run",
      should: 'refuse with a 403 and book nothing',
      actual: [
        await controller.createPayrollExpense(body, managerOf(centro)).then(() => 'done', (e) => [e.getStatus(), e.message]),
        await prisma.expense.count({ where: { teamMemberId: body.teamMemberId } }),
      ],
      expected: [[403, 'No tienes acceso a esta sucursal'], 0],
    });
  });

  test("a manager paying a fixed-salary person from another store", async () => {
    const centro = await newLocation('Centro');
    const norte = await newLocation('Norte');
    const body = payBody({ locationId: centro });
    await prisma.payrollConfig.create({ data: { teamMemberId: body.teamMemberId, mode: 'FIXED', fixedAmount: 400, homeLocationId: norte } });
    let namesAsked = 0;
    const labor = { ...square([]), listTeamMembers: async () => { namesAsked++; return [{ id: body.teamMemberId, fullName: 'Karla Ruiz' }]; } };
    const controller = new ExpenseController(new ExpenseService(prisma), labor as any);

    assert({
      given: "a manager of Centro only, naming Centro for a person paid fixed at Norte",
      should: "refuse with the access 403 (not reveal the fixed salary or home store), book nothing, and not ask for the name",
      actual: [
        await controller.createPayrollExpense(body, managerOf(centro)).then(() => 'done', (e) => [e.getStatus(), e.message]),
        await prisma.expense.count({ where: { teamMemberId: body.teamMemberId } }),
        namesAsked,
      ],
      expected: [[403, 'No tienes acceso a esta sucursal'], 0, 0],
    });
  });

  test('a two-store manager paying a fixed-salary person from the other store', async () => {
    const centro = await newLocation('Centro');
    const norte = await newLocation('Norte');
    const body = payBody({ locationId: norte });
    await prisma.payrollConfig.create({ data: { teamMemberId: body.teamMemberId, mode: 'FIXED', fixedAmount: 400, homeLocationId: centro } });
    const controller = new ExpenseController(new ExpenseService(prisma), square([{ locationId: norte, workedMinutes: 60 }]) as any);
    const manager = {
      employee: { id: 'e1' },
      currentLocation: { role: 'MANAGER', locationId: norte },
      accessibleLocations: [{ locationId: centro, isActive: true }, { locationId: norte, isActive: true }],
    } as any; // fixture: only the fields the controller reads

    const result = await controller.createPayrollExpense(body, manager).then((r) => r.data.expenses.map((e) => [e.locationId, e.amount]), (e) => [e.getStatus(), e.message]);

    assert({
      given: 'a manager of Centro and Norte, sending Norte (their session store) for a person paid fixed at Centro',
      should: 'book the whole amount at Centro',
      actual: result,
      expected: [[centro, '400']],
    });
  });

  test('an id that is not a store', async () => {
    const centro = await newLocation('Centro');
    const body = payBody({ locationId: crypto.randomUUID() });
    const controller = new ExpenseController(new ExpenseService(prisma), square([{ locationId: centro, workedMinutes: 60 }]) as any);
    const owner = { employee: { id: 'o1' }, currentLocation: { role: 'OWNER', locationId: centro }, accessibleLocations: [] } as any;
    const status = (user: any) => controller.createPayrollExpense(body, user).then(() => 'done', (e) => [e.getStatus(), e.message]);

    assert({
      given: "an unknown locationId from a one-store manager, then from the owner",
      should: "give the manager the same 403 as a real store they don't run (no probing which ids exist), and the owner a 404",
      actual: [await status(managerOf(centro)), await status(owner)],
      expected: [[403, 'No tienes acceso a esta sucursal'], [404, 'Sucursal no encontrada']],
    });
  });
});
