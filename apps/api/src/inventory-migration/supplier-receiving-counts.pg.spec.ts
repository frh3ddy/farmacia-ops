/**
 * How much each supplier delivered to the session's store, on the supplier list,
 * against a real Postgres engine (see testing/pglite.ts).
 */
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { InventoryReceivingService } from '../inventory/inventory-receiving.service';
import type { GuardedRequest } from '../auth/guards/auth.guard';
import { InventoryMigrationController } from './inventory-migration.controller';

let prisma: PrismaService;
let stop: () => Promise<void>;

beforeAll(async () => {
  ({ prisma, stop } = await startPostgres());
}, 120_000);

afterAll(() => stop?.());

const store = async (name: string) => {
  const { id } = await prisma.location.create({ data: { squareId: `SQ-${name}`, name } });
  await prisma.cutoverLock.create({ data: { locationId: id, cutoverDate: new Date('2026-01-01') } });
  return id;
};
const supplier = async (name: string) => (await prisma.supplier.create({ data: { name, normalizedName: name.toLowerCase() } })).id;
const daysAgo = (n: number) => new Date(Date.now() - n * 24 * 60 * 60 * 1000);

describe('GET /admin/inventory/cutover/suppliers', () => {
  test('receivings per supplier at the session store', async () => {
    const [here, there] = [await store('Lolita'), await store('Oriente')];
    const [a, b, c] = [await supplier('A'), await supplier('B'), await supplier('C')];
    const { id: productId } = await prisma.product.create({ data: { name: 'P' } });
    const receiving = new InventoryReceivingService(prisma);
    const receive = async (locationId: string, supplierId: string, ago: number) => {
      const { receiving: r } = await receiving.receiveInventory({ locationId, productId, supplierId, quantity: 1, unitCost: 5 });
      return prisma.inventoryReceiving.update({ where: { id: r.id }, data: { receivedAt: daysAgo(ago) } });
    };
    const newest = await receive(here, a, 1);
    await receive(here, a, 89);
    await receive(here, a, 91);
    const old = await receive(here, b, 200);
    await receive(there, c, 1);

    const controller = new InventoryMigrationController({} as never, {} as never, prisma);
    const { suppliers } = await controller.getAllSuppliers({ currentLocation: { locationId: here } } as GuardedRequest);

    assert({
      given: 'receivings inside and outside 90 days, and at another store',
      should: "count this store's last 90 days and date its latest receiving ever",
      actual: suppliers.map((s) => [s.name, s.receivings90d, s.lastReceivedAt]),
      expected: [
        ['A', 2, newest.receivedAt.toISOString()],
        ['B', 0, old.receivedAt.toISOString()],
        ['C', 0, null],
      ],
    });
  });
});
