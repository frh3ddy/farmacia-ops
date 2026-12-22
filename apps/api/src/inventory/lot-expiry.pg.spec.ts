/**
 * Adding, changing or clearing the caducidad of one existing lot ("Agregar / Editar caducidad"),
 * against a real Postgres engine (see testing/pglite.ts). Stock, cost and the receiving
 * record stay as they were; the audit log keeps what the date was.
 */
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { StockCountService } from './stock-count.service';

let prisma: PrismaService;
let stop: () => Promise<void>;
let service: StockCountService;

beforeAll(async () => {
  ({ prisma, stop } = await startPostgres());
  service = new StockCountService(prisma, {} as any);
}, 120_000);

afterAll(() => stop?.());

const uid = () => `${Date.now()}-${Math.random()}`;

async function lot(expiryDate: Date | null = null) {
  const { id: locationId } = await prisma.location.create({ data: { squareId: `SQ-${uid()}`, name: 'Lolita' } });
  const { id: productId } = await prisma.product.create({ data: { name: `Dolprin ${uid()}` } });
  const batch = await prisma.inventory.create({
    data: { locationId, productId, quantity: 7, receivedAt: new Date('2026-11-01T12:00:00Z'), unitCost: 62.67, expiryDate, lotNumber: 'L-9' },
  });
  return { locationId, productId, batchId: batch.id };
}

/** The error a call rejects with, as { status, code }. */
async function refused(call: Promise<unknown>) {
  try {
    await call;
  } catch (e) {
    const err = e as { status?: number; getResponse?: () => { code?: string } };
    return { status: err.status, code: err.getResponse?.().code };
  }
  return null;
}

describe('StockCountService.setLotExpiry', () => {
  test('adding a date to a lot without one', async () => {
    const l = await lot();
    const result = await service.setLotExpiry(l.batchId, '2027-03-15', undefined);
    const [stored, audit] = await Promise.all([
      prisma.inventory.findUnique({ where: { id: l.batchId } }),
      prisma.auditLog.findMany({ where: { action: 'SET_LOT_EXPIRY', entityId: l.batchId } }),
    ]);

    assert({
      given: 'a lot with no caducidad and a date-only value',
      should: "store that Mexico City day, leave quantity and cost alone, answer with the lot, and keep one audit row of old and new",
      actual: [
        stored?.expiryDate?.toISOString(),
        stored?.quantity,
        stored?.unitCost.toString(),
        [result.batchId, result.productId, result.locationId, result.quantity, result.expiryDate, result.batchNumber, result.isExpired],
        audit.map((a) => a.details),
      ],
      expected: [
        '2027-03-15T18:00:00.000Z',
        7,
        '62.67',
        [l.batchId, l.productId, l.locationId, 7, '2027-03-15', 'L-9', false],
        [{ productId: l.productId, oldExpiryDate: null, newExpiryDate: '2027-03-15' }],
      ],
    });
  });

  test('changing and clearing a date', async () => {
    const l = await lot(new Date('2027-01-10T18:00:00Z'));
    await service.setLotExpiry(l.batchId, '2027-02-20', undefined);
    const cleared = await service.setLotExpiry(l.batchId, null, undefined);
    const [stored, audit] = await Promise.all([
      prisma.inventory.findUnique({ where: { id: l.batchId } }),
      prisma.auditLog.findMany({ where: { entityId: l.batchId }, orderBy: { timestamp: 'asc' } }),
    ]);

    assert({
      given: 'a lot with a date that is changed and then cleared',
      should: 'end with no date, answer with null and no days, and keep a row for each change',
      actual: [stored?.expiryDate, cleared.expiryDate, cleared.daysUntilExpiry, cleared.isExpired, audit.map((a) => [(a.details as any).oldExpiryDate, (a.details as any).newExpiryDate])],
      expected: [null, null, null, false, [['2027-01-10', '2027-02-20'], ['2027-02-20', null]]],
    });
  });

  test('a date that is already there', async () => {
    const l = await lot(new Date('2027-01-10T18:00:00Z'));
    await service.setLotExpiry(l.batchId, '2027-01-10', undefined);

    assert({
      given: 'the same day sent again (a retry)',
      should: 'succeed without writing another audit row',
      actual: await prisma.auditLog.count({ where: { entityId: l.batchId } }),
      expected: 0,
    });
  });

  test('a lot already past its date', async () => {
    const l = await lot();
    const result = await service.setLotExpiry(l.batchId, '2020-01-01', undefined);

    assert({
      given: 'a day in the past',
      should: 'accept it and say the lot is expired',
      actual: [result.isExpired, result.daysUntilExpiry! < 0],
      expected: [true, true],
    });
  });

  test('values that are not a date', async () => {
    const l = await lot();
    const bad = await Promise.all(
      ['', '2027-02-31', '2027-3-5', '2027-03-15T10:00:00Z', 'mañana', undefined, 20270315, '1999-12-31', '0026-03-01', '2207-03-01'].map((v) => refused(service.setLotExpiry(l.batchId, v as any, undefined))),
    );

    assert({
      given: 'an empty string, an impossible day, a loose format, a timestamp, text, a missing field, a number, and years before 2000 or more than 15 years out',
      should: 'refuse each with 400 INVALID_EXPIRY_DATE',
      actual: bad,
      expected: bad.map(() => ({ status: 400, code: 'INVALID_EXPIRY_DATE' })),
    });
  });

  test('an unknown lot and a store the caller may not touch', async () => {
    const l = await lot();
    const unknown = await refused(service.setLotExpiry('nope', '2027-03-15', undefined));
    const denied = await refused(
      service.setLotExpiry(l.batchId, '2027-03-15', undefined, (locationId) => {
        if (locationId === l.locationId) throw Object.assign(new Error('Solo el dueño puede hacer esto en otras sucursales'), { status: 403 });
      }),
    );

    assert({
      given: 'an id that is no lot, and a lot at a store the access check refuses',
      should: 'answer 404 BATCH_NOT_FOUND, and 403 without changing the lot',
      actual: [unknown, denied?.status, (await prisma.inventory.findUnique({ where: { id: l.batchId } }))?.expiryDate],
      expected: [{ status: 404, code: 'BATCH_NOT_FOUND' }, 403, null],
    });
  });
});
