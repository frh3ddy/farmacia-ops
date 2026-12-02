/**
 * Expenses against a real Postgres engine (see testing/pglite.ts): what a
 * client may send, and offline-queue replays.
 */
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { ExpenseService } from './expense.service';

let prisma: PrismaService;
let stop: () => Promise<void>;
let service: ExpenseService;

beforeAll(async () => {
  ({ prisma, stop } = await startPostgres());
  service = new ExpenseService(prisma);
}, 120_000);

afterAll(() => stop?.());

const newLocation = async (name = 'Centro') =>
  (await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name } })).id;

/** 'done', or the refusal's message. */
const outcome = (promise: Promise<unknown>) => promise.then(() => 'done', (e: Error) => e.message);
const refusal = (promise: Promise<unknown>) => promise.then(() => 'done', (e: { getStatus?: () => number; response?: { code?: string } }) => [e.getStatus?.(), e.response?.code]);

const invalidAmountMessage = 'El monto del gasto debe ser un número mayor que cero';

describe('ExpenseService amount', () => {
  test('creating with an amount that is not a positive number', async () => {
    const locationId = await newLocation();
    const date = new Date('2026-10-01');

    const outcomes = [];
    for (const amount of [-500, 0, Number.NaN, '500' as any]) {
      outcomes.push(await outcome(service.createExpense({ locationId, type: 'RENT', amount, date })));
    }

    assert({
      given: 'a negative, zero, NaN or string amount',
      should: 'refuse each and record nothing (a negative expense would raise net profit)',
      actual: [outcomes, await prisma.expense.count({ where: { locationId } })],
      expected: [Array(4).fill(invalidAmountMessage), 0],
    });
  });

  test('editing the amount', async () => {
    const locationId = await newLocation();
    const { id } = await service.createExpense({ locationId, type: 'RENT', amount: 500, date: new Date('2026-10-01') });

    assert({
      given: 'an edit to a negative amount, then to a positive one',
      should: 'refuse the negative and keep the positive',
      actual: [
        await outcome(service.updateExpense(id, { amount: -500 })),
        await outcome(service.updateExpense(id, { amount: 600 })),
        (await prisma.expense.findUniqueOrThrow({ where: { id } })).amount.toString(),
      ],
      expected: [invalidAmountMessage, 'done', '600'],
    });
  });
});

describe('ExpenseService request ids', () => {
  test('a request id already used for a different expense', async () => {
    const locationId = await newLocation();
    const norte = await newLocation('Norte');
    const clientRequestId = `req-reused-${locationId}`;
    const request = { locationId, type: 'RENT' as const, amount: 500, date: new Date('2026-10-01'), clientRequestId };
    await service.createExpense(request);

    const outcomes = [];
    for (const attempt of [{ locationId: norte }, { type: 'UTILITIES' as const }, { amount: 501 }]) {
      outcomes.push(await outcome(service.createExpense({ ...request, ...attempt })));
    }

    assert({
      given: 'the request id resent from another location, with another type, or with another amount',
      should: 'refuse each instead of returning the original expense',
      actual: outcomes,
      expected: Array(3).fill('This clientRequestId was already used for a different expense'),
    });

    assert({
      given: 'the same reused request ids',
      should: 'answer 409 with the code CLIENT_REQUEST_ID_REUSED',
      actual: [
        ...(await Promise.all([{ locationId: norte }, { type: 'UTILITIES' as const }, { amount: 501 }].map((a) => refusal(service.createExpense({ ...request, ...a }))))),
      ],
      expected: Array(3).fill([409, 'CLIENT_REQUEST_ID_REUSED']),
    });
  });

  test('the same replay arriving twice at once', async () => {
    const locationId = await newLocation();
    const request = { locationId, type: 'RENT' as const, amount: 500, date: new Date('2026-10-01'), clientRequestId: `req-race-${locationId}` };

    const [first, second] = await Promise.all([service.createExpense(request), service.createExpense(request)]);

    assert({
      given: 'two copies of one offline-queue replay racing',
      should: 'record the expense once and return it to both',
      actual: [second.id === first.id, await prisma.expense.count({ where: { locationId } })],
      expected: [true, 1],
    });
  });
});

describe('ExpenseService period', () => {
  test('a period with one end, or ending before it starts', async () => {
    const locationId = await newLocation();
    const base = { locationId, type: 'RENT' as const, amount: 500, date: new Date('2026-11-28T12:00:00-06:00') };

    assert({
      given: 'only a start, only an end, or an end before the start',
      should: 'refuse each and record nothing',
      actual: [
        await outcome(service.createExpense({ ...base, periodStart: '2026-12-01' })),
        await outcome(service.createExpense({ ...base, periodEnd: '2026-12-31' })),
        await outcome(service.createExpense({ ...base, periodStart: '2026-12-31', periodEnd: '2026-12-01' })),
        await outcome(service.createExpense({ ...base, periodStart: 'diciembre', periodEnd: '2026-12-31' })),
        await prisma.expense.count({ where: { locationId } }),
      ],
      expected: [
        'El periodo necesita inicio y fin',
        'El periodo necesita inicio y fin',
        'El fin del periodo no puede ser antes del inicio',
        'El periodo debe tener fechas AAAA-MM-DD',
        0,
      ],
    });
  });

  test('rent paid in November for December', async () => {
    const locationId = await newLocation();
    await service.createExpense({
      locationId, type: 'RENT', amount: 8000, date: new Date('2026-11-28T12:00:00-06:00'),
      periodStart: '2026-12-01', periodEnd: '2026-12-31',
    });
    const november = { locationId, startDate: new Date('2026-11-01T00:00:00-06:00'), endDate: new Date('2026-11-30T23:59:59.999-06:00') };
    const december = { locationId, startDate: new Date('2026-12-01T00:00:00-06:00'), endDate: new Date('2026-12-31T23:59:59.999-06:00') };

    assert({
      given: 'rent paid on 28 November for December',
      should: 'list and total it in December, not November',
      actual: [
        (await service.listExpenses(november)).length,
        (await service.listExpenses(december)).length,
        (await service.getExpenseSummary(november)).totals.totalExpenses,
        (await service.getExpenseSummary(december)).totals.totalExpenses,
      ],
      expected: [0, 1, '0', '8000'],
    });
  });

  test('a payroll week across two months, by month', async () => {
    const locationId = await newLocation();
    await service.createExpense({
      locationId, type: 'PAYROLL', amount: 700, date: new Date('2026-12-07T12:00:00-06:00'),
      periodStart: '2026-11-30', periodEnd: '2026-12-06',
    });

    const summary = await service.getExpenseSummary({ locationId, includeMonthly: true });

    assert({
      given: 'a payroll week from 30 November to 6 December',
      should: 'put one day in November and six in December',
      actual: summary.byMonth,
      expected: [{ month: '2026-11', total: '100', count: 1 }, { month: '2026-12', total: '600', count: 1 }],
    });
  });
});

describe('ExpenseService general expenses', () => {
  test('an expense with no store', async () => {
    const locationId = await newLocation();
    const date = new Date('2026-11-10T12:00:00-06:00');
    await service.createExpense({ locationId, type: 'RENT', amount: 500, date });
    const general = await service.createExpense({ locationId: null, type: 'PROFESSIONAL', amount: 1200, date, clientRequestId: `gen-${locationId}` });

    assert({
      given: 'a store expense and a general one',
      should: 'keep the general one out of the store and list it under general',
      actual: [
        general.locationId,
        (await service.listExpenses({ locationId })).map((e) => e.type),
        (await service.listExpenses({ locationId: null })).some((e) => e.id === general.id),
        (await service.listExpenses({ locationId: null })).every((e) => e.locationId === null),
      ],
      expected: [null, ['RENT'], true, true],
    });
  });
});

describe('ExpenseService payroll by store', () => {
  const payroll = (stores: { locationId: string; workedMinutes: number }[], extra: Record<string, unknown> = {}) => ({
    teamMemberId: `TM-${Math.random()}`, periodStart: '2026-11-30', periodEnd: '2026-12-06',
    amount: 1000, date: new Date('2026-12-07T12:00:00-06:00'), hours: async () => stores,
    assertAccess: () => {}, personName: async () => 'Karla Ruiz', ...extra,
  });

  test('a person who worked at two stores', async () => {
    const centro = await newLocation();
    const norte = await newLocation('Norte');
    const input = payroll([{ locationId: centro, workedMinutes: 120 }, { locationId: norte, workedMinutes: 60 }]);

    const expenses = await service.createPayrollExpenses(input);

    assert({
      given: 'a $1,000 payment and twice the hours at one store as at the other',
      should: 'record one payroll expense per store by hours, with cents adding up to the payment',
      actual: expenses.map((e) => [e.locationId === centro ? 'centro' : 'norte', e.amount.toString(), e.type, e.teamMemberId, e.periodStart?.toISOString().slice(0, 10), e.periodEnd?.toISOString().slice(0, 10)]),
      expected: [
        ['centro', '666.67', 'PAYROLL', input.teamMemberId, '2026-11-30', '2026-12-06'],
        ['norte', '333.33', 'PAYROLL', input.teamMemberId, '2026-11-30', '2026-12-06'],
      ],
    });
  });

  test('no hours in the period', async () => {
    const centro = await newLocation();

    assert({
      given: 'no hours at any store, or only zero-minute shifts',
      should: 'refuse and record nothing',
      actual: [
        await outcome(service.createPayrollExpenses(payroll([]))),
        await outcome(service.createPayrollExpenses(payroll([{ locationId: centro, workedMinutes: 0 }]))),
        await prisma.expense.count({ where: { locationId: centro } }),
      ],
      expected: ['Sin horas registradas en el periodo', 'Sin horas registradas en el periodo', 0],
    });
  });

  test('a payment with no period', async () => {
    const centro = await newLocation();

    assert({
      given: 'a payroll payment missing the end of its period',
      should: 'refuse it',
      actual: await outcome(service.createPayrollExpenses(payroll([{ locationId: centro, workedMinutes: 60 }], { periodEnd: undefined }))),
      expected: 'El periodo necesita inicio y fin',
    });
  });

  test('the same payment replayed', async () => {
    const centro = await newLocation();
    const norte = await newLocation('Norte');
    const input = payroll([{ locationId: centro, workedMinutes: 60 }, { locationId: norte, workedMinutes: 60 }], { clientRequestId: `pay-${centro}` });

    const first = await service.createPayrollExpenses(input);
    const [second, third] = await Promise.all([service.createPayrollExpenses(input), service.createPayrollExpenses(input)]);

    assert({
      given: 'an offline-queue replay of a payroll payment, twice at once',
      should: 'record the expenses once and return the same ones',
      actual: [
        second.map((e) => e.id).sort(),
        third.map((e) => e.id).sort(),
        await prisma.expense.count({ where: { teamMemberId: input.teamMemberId } }),
      ],
      expected: [first.map((e) => e.id).sort(), first.map((e) => e.id).sort(), 2],
    });
  });

  test('the first send and its replay arriving at once', async () => {
    const centro = await newLocation();
    const norte = await newLocation('Norte');
    const input = payroll([{ locationId: centro, workedMinutes: 60 }, { locationId: norte, workedMinutes: 60 }], { clientRequestId: `pay-race-${centro}` });
    // Both copies look up the request id before either has committed.
    const original = prisma.expense.findMany.bind(prisma.expense);
    let lookups = 0;
    let bothLooked!: () => void;
    const gate = new Promise<void>((resolve) => { bothLooked = resolve; });
    const spy = vi.spyOn(prisma.expense, 'findMany').mockImplementation((async (args: never) => {
      const rows = await original(args);
      if (++lookups === 2) bothLooked();
      if (lookups <= 2) await gate;
      return rows;
    }) as never);

    const ids = (rows: { id: string }[]) => rows.map((e) => e.id).sort();
    const settled = await Promise.allSettled([service.createPayrollExpenses(input), service.createPayrollExpenses(input)]);
    spy.mockRestore();
    const [first, second] = settled.map((s) => (s.status === 'fulfilled' ? ids(s.value) : s.reason.message));
    const stored = ids(await prisma.expense.findMany({ where: { teamMemberId: input.teamMemberId } }));

    assert({
      given: 'a payroll payment and its offline-queue replay, both past the request-id lookup before either commits',
      should: 'record the expenses once and return those rows to both',
      actual: [first, second, lookups >= 2],
      expected: [stored, stored, true],
    });
  });

  test('a replay after the hours changed in Square', async () => {
    const centro = await newLocation();
    const norte = await newLocation('Norte');
    const input = payroll([{ locationId: centro, workedMinutes: 60 }], { clientRequestId: `pay-moved-${centro}` });
    const first = await service.createPayrollExpenses(input);
    let asked = 0;

    const onlyNorte = await service.createPayrollExpenses({ ...input, hours: async () => { asked++; return [{ locationId: norte, workedMinutes: 60 }]; } });
    const squareDown = await outcome(service.createPayrollExpenses({ ...input, hours: async () => { asked++; throw new Error('Square down'); } }));

    assert({
      given: 'the payment replayed after its hours moved to another store, and again with Square down',
      should: 'return the original expenses both times without asking Square, and pay nothing twice',
      actual: [
        onlyNorte.map((e) => e.id),
        squareDown,
        asked,
        await prisma.expense.count({ where: { teamMemberId: input.teamMemberId } }),
      ],
      expected: [first.map((e) => e.id), 'done', 0, 1],
    });
  });

  test('a request id reused for a different payment', async () => {
    const centro = await newLocation();
    const input = payroll([{ locationId: centro, workedMinutes: 60 }], { clientRequestId: `pay-reused-${centro}` });
    await service.createPayrollExpenses(input);

    assert({
      given: 'the same request id with another amount, or for another person',
      should: 'refuse instead of returning the original payment',
      actual: [
        await outcome(service.createPayrollExpenses({ ...input, amount: 999 })),
        await outcome(service.createPayrollExpenses({ ...input, teamMemberId: 'someone-else' })),
      ],
      expected: Array(2).fill('This clientRequestId was already used for a different expense'),
    });

    assert({
      given: 'the payroll request id reused',
      should: 'answer 409 with the code CLIENT_REQUEST_ID_REUSED',
      actual: [
        await refusal(service.createPayrollExpenses({ ...input, amount: 999 })),
      ],
      expected: Array(1).fill([409, 'CLIENT_REQUEST_ID_REUSED']),
    });
  });
});

describe('ExpenseService payroll guards (ask 25)', () => {
  const pay = (stores: { locationId: string; workedMinutes: number }[], extra: Record<string, unknown> = {}) => {
    const calls = { hours: 0, access: [] as string[] };
    return {
      calls,
      input: {
        teamMemberId: `TM-${Math.random()}`, periodStart: '2026-11-30', periodEnd: '2026-12-06',
        amount: 1000, date: new Date('2026-12-07T12:00:00-06:00'),
        hours: async () => { calls.hours++; return stores; },
        assertAccess: (locationId: string) => { calls.access.push(locationId); },
        personName: async () => 'Karla Ruiz',
        ...extra,
      },
    };
  };
  const booked = async (teamMemberId: string) =>
    (await prisma.expense.findMany({ where: { teamMemberId }, orderBy: { amount: 'desc' } })).map((e) => [e.locationId, e.amount.toString()]);

  test('a fixed salary', async () => {
    const centro = await newLocation();
    const norte = await newLocation('Norte');
    const { input, calls } = pay([{ locationId: norte, workedMinutes: 60 }]);
    await prisma.payrollConfig.create({ data: { teamMemberId: input.teamMemberId, mode: 'FIXED', fixedAmount: 1000, homeLocationId: centro } });

    const result = await outcome(service.createPayrollExpenses(input));

    assert({
      given: 'a fixed-salary person, even with hours at another store',
      should: 'book the whole amount at the home store without asking Square, checking access to that store only',
      actual: [result, await booked(input.teamMemberId), calls.hours, calls.access],
      expected: ['done', [[centro, '1000']], 0, [centro]],
    });
  });

  test('a fixed salary with no shifts', async () => {
    const centro = await newLocation();
    const { input } = pay([]);
    await prisma.payrollConfig.create({ data: { teamMemberId: input.teamMemberId, mode: 'FIXED', fixedAmount: 1000, homeLocationId: centro } });

    assert({
      given: 'a fixed-salary person with no hours in the period',
      should: 'still book the payment',
      actual: [await outcome(service.createPayrollExpenses(input)), await booked(input.teamMemberId)],
      expected: ['done', [[centro, '1000']]],
    });
  });

  test('a fixed salary paid at another store', async () => {
    const centro = await newLocation();
    const norte = await newLocation('Norte');
    const { input, calls } = pay([{ locationId: norte, workedMinutes: 60 }]);
    await prisma.payrollConfig.create({ data: { teamMemberId: input.teamMemberId, mode: 'FIXED', fixedAmount: 1000, homeLocationId: centro } });

    const result = await outcome(service.createPayrollExpenses({ ...input, locationId: norte }));

    assert({
      given: "a locationId that isn't the fixed-salary person's home store, from a payer with access to both",
      should: 'book the whole amount at the home store, without asking Square',
      actual: [result, await booked(input.teamMemberId), calls.hours, calls.access],
      expected: ['done', [[centro, '1000']], 0, [norte, centro]],
    });
  });

  test('one store of a two-store person', async () => {
    const centro = await newLocation();
    const norte = await newLocation('Norte');
    const { input, calls } = pay([{ locationId: centro, workedMinutes: 120 }, { locationId: norte, workedMinutes: 60 }]);

    const result = await outcome(service.createPayrollExpenses({ ...input, amount: 400, locationId: norte }));

    assert({
      given: "a locationId and that store's part of the pay",
      should: 'book the whole amount there only, checking access to that store only',
      actual: [result, await booked(input.teamMemberId), calls.access],
      expected: ['done', [[norte, '400']], [norte]],
    });
  });

  test('a store with no hours, or unknown', async () => {
    const centro = await newLocation();
    const norte = await newLocation('Norte');
    const { input } = pay([{ locationId: centro, workedMinutes: 60 }]);

    assert({
      given: 'a locationId where the person has no hours, and one that is not a store',
      should: 'refuse each and book nothing',
      actual: [
        await outcome(service.createPayrollExpenses({ ...input, locationId: norte })),
        await outcome(service.createPayrollExpenses({ ...input, locationId: crypto.randomUUID() })),
        await booked(input.teamMemberId),
      ],
      expected: ['Sin horas registradas en Norte en el periodo', 'Sucursal no encontrada', []],
    });
  });

  test('an unknown store is refused before Square is asked', async () => {
    const centro = await newLocation();
    const { input, calls } = pay([{ locationId: centro, workedMinutes: 60 }]);

    assert({
      given: 'a payer with access naming an id that is not a store',
      should: 'refuse with Sucursal no encontrada without asking Square for hours',
      actual: [await outcome(service.createPayrollExpenses({ ...input, locationId: crypto.randomUUID() })), calls.hours],
      expected: ['Sucursal no encontrada', 0],
    });
  });

  test('a fixed salary paid at a store the payer cannot access', async () => {
    const centro = await newLocation();
    const norte = await newLocation('Norte');
    const sur = await newLocation('Sur');
    const { input } = pay([]);
    await prisma.payrollConfig.create({ data: { teamMemberId: input.teamMemberId, mode: 'FIXED', fixedAmount: 1000, homeLocationId: centro } });
    const onlyNorte = (id: string) => { if (id !== norte) throw new Error('No tienes acceso a esta sucursal'); };

    assert({
      given: "a payer with access only to Norte naming a third store for a person paid fixed at Centro",
      should: 'refuse for access (not reveal the home store) and book nothing',
      actual: [await outcome(service.createPayrollExpenses({ ...input, locationId: sur, assertAccess: onlyNorte })), await booked(input.teamMemberId)],
      expected: ['No tienes acceso a esta sucursal', []],
    });
  });

  test('access is checked before Square is asked', async () => {
    const centro = await newLocation();
    const { input, calls } = pay([{ locationId: centro, workedMinutes: 60 }]);
    const deny = () => { throw new Error('No tienes acceso a esta sucursal'); };

    assert({
      given: "a payer without access to the named store",
      should: 'refuse without asking Square for hours',
      actual: [await outcome(service.createPayrollExpenses({ ...input, locationId: centro, assertAccess: deny })), calls.hours],
      expected: ['No tienes acceso a esta sucursal', 0],
    });
  });

  test('a person already paid for an overlapping period', async () => {
    const centro = await newLocation();
    const norte = await newLocation('Norte');
    const { input } = pay([{ locationId: centro, workedMinutes: 60 }, { locationId: norte, workedMinutes: 60 }]);
    // Paid earlier at Centro (by /upcoming/:id/pay or before this deploy), for dates that overlap.
    await prisma.expense.create({ data: {
      locationId: centro, type: 'PAYROLL', amount: 500, date: new Date('2026-12-05'), teamMemberId: input.teamMemberId,
      periodStart: new Date('2026-12-01'), periodEnd: new Date('2026-12-07'),
    } });

    assert({
      given: 'a split payment touching a store already paid, then only the store still owed',
      should: 'refuse the first with 409 and book the second',
      actual: [
        await service.createPayrollExpenses(input).then(() => 'done', (e) => [e.getStatus?.(), e.message]),
        await outcome(service.createPayrollExpenses({ ...input, amount: 500, locationId: norte })),
        await booked(input.teamMemberId),
      ],
      expected: [
        [409, 'Ya se le pagó a Karla Ruiz en Centro por un periodo que se cruza'],
        'done',
        [[centro, '500'], [norte, '500']],
      ],
    });
  });

  test('the name for a 409 is asked after the lock is let go', async () => {
    const centro = await newLocation();
    const { input } = pay([{ locationId: centro, workedMinutes: 60 }]);
    await prisma.expense.create({ data: {
      locationId: centro, type: 'PAYROLL', amount: 500, date: new Date('2026-12-05'), teamMemberId: input.teamMemberId,
      periodStart: new Date('2026-12-01'), periodEnd: new Date('2026-12-07'),
    } });
    // personName asks Square; it must not hold the payroll lock (or the 5 s transaction) while it waits.
    let txOpen = false;
    const original = prisma.$transaction.bind(prisma);
    const spy = vi.spyOn(prisma, '$transaction').mockImplementation(((fn: never) => {
      txOpen = true;
      return original(fn).finally(() => { txOpen = false; });
    }) as never);
    const askedDuringTx: boolean[] = [];
    const personName = async () => { askedDuringTx.push(txOpen); return 'Karla Ruiz'; };

    const result = await service.createPayrollExpenses({ ...input, personName }).then(() => 'done', (e) => [e.getStatus?.(), e.message]);
    spy.mockRestore();

    assert({
      given: 'an overlapping payment found inside the payroll lock',
      should: 'refuse with the same 409, asking the name only once the transaction is closed',
      actual: [result, askedDuringTx],
      expected: [[409, 'Ya se le pagó a Karla Ruiz en Centro por un periodo que se cruza'], [false]],
    });
  });

  test('a replay is not a double pay', async () => {
    const centro = await newLocation();
    const { input } = pay([{ locationId: centro, workedMinutes: 60 }], { clientRequestId: `guard-${Math.random()}` });
    const first = await service.createPayrollExpenses(input);

    assert({
      given: 'the same payment resent with its request id',
      should: 'return the first rows instead of refusing as already paid',
      actual: (await service.createPayrollExpenses(input)).map((e) => e.id),
      expected: first.map((e) => e.id),
    });
  });
});

describe('ExpenseService who paid (#23)', () => {
  test('an expense recorded by an employee, one by nobody known', async () => {
    const locationId = await newLocation();
    const { id: dolores } = await prisma.employee.create({ data: { name: 'Dolores' } });
    const date = new Date('2026-11-16T12:00:00-06:00');
    const paid = await service.createExpense({ locationId, type: 'UTILITIES', amount: 300, date, createdBy: dolores });
    const unknown = await service.createExpense({ locationId, type: 'RENT', amount: 500, date, createdBy: 'gone' });

    const byId = Object.fromEntries((await service.listExpenses({ locationId })).map((e) => [e.id, e.createdByName]));
    assert({
      given: 'an expense recorded by Dolores and one whose creator is unknown',
      should: "name who recorded it in the list and by id, or null",
      actual: [byId[paid.id], byId[unknown.id], (await service.getExpense(paid.id)).createdByName, (await service.getExpense(unknown.id)).createdByName],
      expected: ['Dolores', null, 'Dolores', null],
    });
  });
});
