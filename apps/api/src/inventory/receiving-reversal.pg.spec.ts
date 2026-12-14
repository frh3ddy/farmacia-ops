/**
 * Undoing a receiving made a few minutes ago ("Deshacer"), against a real
 * Postgres engine (see testing/pglite.ts): the receiving and its batch go away,
 * the audit log keeps the record, and nothing counts as a loss.
 */
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { InventoryReceivingService } from './inventory-receiving.service';

let prisma: PrismaService;
let stop: () => Promise<void>;
let service: InventoryReceivingService;

beforeAll(async () => {
  ({ prisma, stop } = await startPostgres());
  service = new InventoryReceivingService(prisma);
}, 120_000);

afterAll(() => stop?.());

const uid = () => `${Date.now()}-${Math.random()}`;

async function received(quantity = 10) {
  const { id: locationId } = await prisma.location.create({ data: { squareId: `SQ-${uid()}`, name: 'Lolita' } });
  await prisma.cutoverLock.create({ data: { locationId, cutoverDate: new Date('2026-09-01') } });
  const { id: productId } = await prisma.product.create({ data: { name: `Dolprin ${uid()}` } });
  const result = await service.receiveInventory({ locationId, productId, quantity, unitCost: 62.67 });
  return { locationId, productId, receivingId: result.receiving.id, batchId: result.inventoryBatch.id };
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

describe('InventoryReceivingService.reverseReceiving', () => {
  test('a receiving nothing was taken from', async () => {
    const r = await received();
    const result = await service.reverseReceiving(r.receivingId, undefined);
    const [receiving, batch, audit, adjustments] = await Promise.all([
      prisma.inventoryReceiving.findUnique({ where: { id: r.receivingId } }),
      prisma.inventory.findUnique({ where: { id: r.batchId } }),
      prisma.auditLog.findMany({ where: { action: 'REVERSE_RECEIVING', entityId: r.receivingId } }),
      prisma.inventoryAdjustment.count({ where: { productId: r.productId } }),
    ]);

    assert({
      given: 'a fresh receiving that nothing was taken from',
      should: 'delete the receiving and its batch, leave one audit row, and create no adjustment',
      actual: [receiving, batch, audit.length, adjustments, result.alreadyReversed, result.quantity, result.inventoryTotal],
      expected: [null, null, 1, 0, false, 10, 0],
    });
  });

  test('what the audit row keeps', async () => {
    const r = await received();
    await service.reverseReceiving(r.receivingId, undefined);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'REVERSE_RECEIVING', entityId: r.receivingId } });
    const details = audit.details as Record<string, unknown>;

    assert({
      given: 'a reversed receiving',
      should: 'record what was received so the numbers survive the delete',
      actual: [audit.entityType, audit.locationId, details.quantity, details.unitCost],
      expected: ['InventoryReceiving', r.locationId, 10, '62.67'],
    });
  });

  test('the same call twice', async () => {
    const r = await received();
    await service.reverseReceiving(r.receivingId, undefined);
    const again = await service.reverseReceiving(r.receivingId, undefined);
    const audit = await prisma.auditLog.count({ where: { action: 'REVERSE_RECEIVING', entityId: r.receivingId } });

    assert({
      given: 'a retry after the receiving was already reversed',
      should: 'succeed with alreadyReversed and not write a second audit row',
      actual: [again.alreadyReversed, again.receivingId, audit],
      expected: [true, r.receivingId, 1],
    });
  });

  test('an unknown receiving', async () => {
    assert({
      given: 'an id that was never a receiving',
      should: 'answer 404',
      actual: (await refused(service.reverseReceiving('nope', undefined)))?.status,
      expected: 404,
    });
  });

  test('older than the window', async () => {
    const r = await received();
    await prisma.inventoryReceiving.update({ where: { id: r.receivingId }, data: { receivedAt: new Date(Date.now() - 61 * 60_000) } });

    assert({
      given: 'a receiving made 61 minutes ago',
      should: 'refuse with RECEIVING_REVERSAL_EXPIRED and keep the stock',
      actual: [await refused(service.reverseReceiving(r.receivingId, undefined)), (await prisma.inventory.findUnique({ where: { id: r.batchId } }))?.quantity],
      expected: [{ status: 409, code: 'RECEIVING_REVERSAL_EXPIRED' }, 10],
    });
  });

  test('units already taken out', async () => {
    const r = await received();
    const adjustment = await prisma.inventoryAdjustment.create({
      data: { locationId: r.locationId, productId: r.productId, type: 'DAMAGE', quantity: -1, unitCost: 62.67, totalCost: 62.67 },
    });
    await prisma.inventoryConsumption.create({ data: { inventoryId: r.batchId, adjustmentId: adjustment.id, quantity: 1, unitCost: 62.67, totalCost: 62.67 } });
    await prisma.inventory.update({ where: { id: r.batchId }, data: { quantity: { decrement: 1 } } });

    assert({
      given: 'a receiving one unit of which was written off',
      should: 'refuse with RECEIVING_ALREADY_USED and keep the receiving',
      actual: [await refused(service.reverseReceiving(r.receivingId, undefined)), !!(await prisma.inventoryReceiving.findUnique({ where: { id: r.receivingId } }))],
      expected: [{ status: 409, code: 'RECEIVING_ALREADY_USED' }, true],
    });
  });

  test('quantity short with no consumption record', async () => {
    const r = await received();
    await prisma.inventory.update({ where: { id: r.batchId }, data: { quantity: 9 } });

    assert({
      given: 'a batch holding less than was received',
      should: 'refuse with RECEIVING_ALREADY_USED',
      actual: (await refused(service.reverseReceiving(r.receivingId, undefined)))?.code,
      expected: 'RECEIVING_ALREADY_USED',
    });
  });

  test('a lot piece split from it', async () => {
    const r = await received();
    await prisma.inventory.create({
      data: { locationId: r.locationId, productId: r.productId, quantity: 2, receivedAt: new Date(), unitCost: 62.67, splitFromId: r.batchId, splitInitialQuantity: 2 },
    });

    assert({
      given: 'a receiving with a lot piece split from its batch',
      should: 'refuse with RECEIVING_ALREADY_USED',
      actual: (await refused(service.reverseReceiving(r.receivingId, undefined)))?.code,
      expected: 'RECEIVING_ALREADY_USED',
    });
  });

  test('a caller without access to the location', async () => {
    const r = await received();
    const denied = () => {
      throw new Error('forbidden');
    };

    assert({
      given: "an access check that rejects the receiving's location",
      should: 'reject and leave the receiving in place',
      actual: [
        await service.reverseReceiving(r.receivingId, undefined, denied).catch((e) => e.message),
        !!(await prisma.inventoryReceiving.findUnique({ where: { id: r.receivingId } })),
      ],
      expected: ['forbidden', true],
    });
  });

  test('the original receive replayed after the undo', async () => {
    const { id: locationId } = await prisma.location.create({ data: { squareId: `SQ-${uid()}`, name: 'Lolita' } });
    await prisma.cutoverLock.create({ data: { locationId, cutoverDate: new Date('2026-09-01') } });
    const { id: productId } = await prisma.product.create({ data: { name: `Dolprin ${uid()}` } });
    const input = { locationId, productId, quantity: 10, unitCost: 62.67, clientRequestId: `req-${uid()}` };
    const first = await service.receiveInventory(input);
    await service.reverseReceiving(first.receiving.id, undefined);

    assert({
      given: 'a queued duplicate of the receive POST that arrives after Deshacer',
      should: 'refuse with RECEIVING_REVERSED and not bring the stock back',
      actual: [await refused(service.receiveInventory(input)), await prisma.inventoryReceiving.count({ where: { productId } }), await prisma.inventory.count({ where: { productId } })],
      expected: [{ status: 409, code: 'RECEIVING_REVERSED' }, 0, 0],
    });
  });
});
