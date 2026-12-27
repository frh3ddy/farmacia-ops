/**
 * Yastás wallet money movements against a real Postgres engine (see testing/pglite.ts).
 */
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { YastasService } from './yastas.service';

let prisma: PrismaService;
let stop: () => Promise<void>;
let service: YastasService;
let employeeId: string;

beforeAll(async () => {
  ({ prisma, stop } = await startPostgres());
  service = new YastasService(prisma);
  employeeId = (await prisma.employee.create({ data: { name: 'Lupita' } })).id;
}, 120_000);

afterAll(() => stop?.());

/** A store; with `opening` its wallet starts there. */
const store = async (opening?: number) => {
  const { id } = await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name: 'Centro' } });
  if (opening !== undefined) await service.setOpeningBalance(id, opening);
  return id;
};
const balance = async (locationId: string) => (await service.getWallet(locationId)).balance.toNumber();
const movements = async (locationId: string) =>
  (await service.listMovements(locationId)).map((m) => [m.type, m.amount.toNumber()]);
/** 'done', or the refusal's status and message. */
const outcome = (promise: Promise<unknown>) =>
  promise.then(() => 'done', (e: { getStatus?: () => number; message: string }) => [e.getStatus?.(), e.message]);

describe('YastasService opening balance', () => {
  test('a store whose float is empty', async () => {
    const locationId = await store(0);

    assert({
      given: 'an opening balance of zero',
      should: 'record it',
      actual: [await balance(locationId), await movements(locationId)],
      expected: [0, [['OPENING_BALANCE', 0]]],
    });
  });

  test('an impossible amount', async () => {
    const locationId = await store();

    assert({
      given: 'a negative opening balance',
      should: 'refuse it',
      actual: await outcome(service.setOpeningBalance(locationId, -1)),
      expected: [400, 'El monto no puede ser negativo'],
    });
  });
});

describe('YastasService.recordLoad()', () => {
  test('a top-up', async () => {
    const locationId = await store(100);
    await service.recordLoad({ locationId, amount: 250.5, createdBy: employeeId });

    assert({
      given: 'a top-up at a store',
      should: 'raise the balance and record who loaded it',
      actual: [
        await balance(locationId),
        (await service.listMovements(locationId)).filter((m) => m.type === 'LOAD').map((m) => [m.amount.toNumber(), m.createdBy]),
      ],
      expected: [350.5, [[250.5, employeeId]]],
    });
  });

  test('refusals', async () => {
    const seeded = await store(100);
    const unseeded = await store();
    const load = (locationId: string, amount: number) => outcome(service.recordLoad({ locationId, amount, createdBy: employeeId }));

    assert({
      given: 'an amount of zero, a negative one, and a store with no opening balance',
      should: 'refuse each and leave the balance',
      actual: [await load(seeded, 0), await load(seeded, -5), await load(unseeded, 10), await balance(seeded)],
      expected: [
        [400, 'El monto debe ser mayor que cero'],
        [400, 'El monto debe ser mayor que cero'],
        [404, 'Esta sucursal todavía no tiene saldo inicial de Yastás'],
        100,
      ],
    });
  });
});

describe('YastasService.createWalletTransfer()', () => {
  test('two transfers at the same moment', async () => {
    const [from, to] = [await store(100), await store(0)];
    const send = () => outcome(service.createWalletTransfer({ fromLocationId: from, toLocationId: to, amount: 80, createdBy: employeeId }));
    const results = await Promise.all([send(), send()]);

    assert({
      given: 'two transfers that together exceed the balance',
      should: 'book only one',
      actual: [results.filter((r) => r === 'done').length, await balance(from), await balance(to)],
      expected: [1, 20, 80],
    });
  });

  test('the movements of a transfer', async () => {
    const [from, to] = [await store(100), await store(0)];
    await service.createWalletTransfer({ fromLocationId: from, toLocationId: to, amount: 40, createdBy: employeeId });
    const [received] = await service.listMovements(to);

    assert({
      given: 'a transfer between two stores',
      should: 'show in the destination with where it came from',
      actual: [received.type, received.amount.toNumber(), received.transfer?.fromLocationId],
      expected: ['TRANSFER_IN', 40, from],
    });
  });
});

describe('YastasService resends', () => {
  test('a request whose answer was lost', async () => {
    const [from, to] = [await store(100), await store(0)];
    const load = () => service.recordLoad({ locationId: from, amount: 10, createdBy: employeeId, clientRequestId: 'load-1' });
    const out = () => service.recordOutOperation({ locationId: from, faceAmount: 5, employeeId, clientRequestId: 'out-1' });
    const send = () => service.createWalletTransfer({ fromLocationId: from, toLocationId: to, amount: 115, createdBy: employeeId, clientRequestId: 'send-1' });
    const settle = () => service.createSettlement({ locationId: from, periodStart: new Date('2026-12-01'), periodEnd: new Date('2026-12-07'), amountEarned: 30, clientRequestId: 'settle-1' });
    const ids: string[][] = [];
    for (const request of [load, out, send, settle]) {
      const first = (await request()) as { id?: string; operation?: { id: string } };
      const again = (await request()) as typeof first;
      ids.push([first.id ?? first.operation!.id, again.id ?? again.operation!.id]);
    }

    assert({
      given: 'each money request sent twice, the transfer having emptied the wallet',
      should: 'answer with the first record and book it once',
      actual: [ids.map(([a, b]) => a === b), await balance(from), await balance(to), await prisma.yastasSettlement.count({ where: { locationId: from } })],
      expected: [[true, true, true, true], 0, 115, 1],
    });
  });

  test('two copies arriving together', async () => {
    const locationId = await store(0);
    const load = () => outcome(service.recordLoad({ locationId, amount: 10, createdBy: employeeId, clientRequestId: 'load-2' }));

    assert({
      given: 'the same top-up sent twice at once',
      should: 'book it once and answer both',
      actual: [await Promise.all([load(), load()]), await balance(locationId)],
      expected: [['done', 'done'], 10],
    });
  });

  test('an id reused for something else', async () => {
    const [mine, other] = [await store(0), await store(0)];
    const load = (locationId: string, amount: number) =>
      outcome(service.recordLoad({ locationId, amount, createdBy: employeeId, clientRequestId: 'load-3' }));
    await load(mine, 10);

    assert({
      given: 'a request id already used with another amount or store',
      should: 'refuse rather than answer with the other record',
      actual: [await load(mine, 20), await load(other, 10), await balance(other)],
      expected: [
        [409, 'Esa solicitud ya se registró con otros datos'],
        [409, 'Esa solicitud ya se registró con otros datos'],
        0,
      ],
    });
  });
});

describe('YastasService request ids', () => {
  const taken = [409, 'Esa solicitud ya se registró con otros datos'];

  test('the same amount with another receipt', async () => {
    const locationId = await store(0);
    const out = (yastasReceiptRef?: string) =>
      outcome(service.recordOutOperation({ locationId, faceAmount: 200, employeeId, yastasReceiptRef, clientRequestId: 'out-ref' }));
    await out('A');

    assert({
      given: 'a request id already used for a withdrawal with another receipt',
      should: 'refuse rather than report the second as booked',
      actual: [await out('B'), await out(), await out('A'), await balance(locationId)],
      expected: [taken, taken, 'done', 200],
    });
  });

  test('the same settlement with other notes', async () => {
    const locationId = await store(0);
    const settle = (notes?: string) =>
      outcome(service.createSettlement({ locationId, periodStart: new Date('2026-12-01'), periodEnd: new Date('2026-12-07'), amountEarned: 30, notes, clientRequestId: 'settle-notes' }));
    await settle('primera');

    assert({
      given: 'a request id already used for a settlement with other notes',
      should: 'refuse it',
      actual: [await settle('segunda'), await settle('primera')],
      expected: [taken, 'done'],
    });
  });

  test('an empty id', async () => {
    const [from, to] = [await store(100), await store(0)];
    const twice = async (request: () => Promise<unknown>) => [await outcome(request()), await outcome(request())];

    assert({
      given: 'two of each request sent with an empty id',
      should: 'book both, as without an id',
      actual: [
        await twice(() => service.recordLoad({ locationId: from, amount: 1, createdBy: employeeId, clientRequestId: '' })),
        await twice(() => service.recordOutOperation({ locationId: from, faceAmount: 1, employeeId, clientRequestId: '' })),
        await twice(() => service.createWalletTransfer({ fromLocationId: from, toLocationId: to, amount: 1, createdBy: employeeId, clientRequestId: '' })),
        await twice(() => service.createSettlement({ locationId: from, periodStart: new Date('2026-12-01'), periodEnd: new Date('2026-12-07'), amountEarned: 1, clientRequestId: '' })),
      ],
      expected: Array(4).fill(['done', 'done']),
    });
  });
});

describe('YastasService.listMovements()', () => {
  test('who made each movement', async () => {
    const [from, to] = [await store(100), await store(0)];
    await service.createWalletTransfer({ fromLocationId: from, toLocationId: to, amount: 10, createdBy: employeeId });
    await service.recordOutOperation({ locationId: from, faceAmount: 5, employeeId });
    const who = async (locationId: string, type: string) =>
      (await service.listMovements(locationId)).find((m) => m.type === type)?.createdBy;

    assert({
      given: 'a transfer and a withdrawal',
      should: 'carry who made them, on both sides of the transfer',
      actual: [await who(from, 'TRANSFER_OUT'), await who(to, 'TRANSFER_IN'), await who(from, 'OPERATION_CREDIT')],
      expected: [employeeId, employeeId, employeeId],
    });
  });
});
