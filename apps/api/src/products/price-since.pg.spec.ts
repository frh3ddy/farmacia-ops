/**
 * Since when a product has had its price: `CatalogMapping.priceChangedAt`, set
 * only by a real change (DB trigger) or a new product, null when unknown.
 */
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { DataController } from '../data/data.controller';
import { mappingPriceFields } from '../catalog/catalog.service';
import { ProductsService, withoutCosts } from './products.service';

let prisma: PrismaService;
let stop: () => Promise<void>;
let centro: string;
let norte: string;
let products: ProductsService;

beforeAll(async () => {
  ({ prisma, stop } = await startPostgres());
  ({ id: centro } = await prisma.location.create({ data: { squareId: 'SQ-CENTRO', name: 'Centro' } }));
  ({ id: norte } = await prisma.location.create({ data: { squareId: 'SQ-NORTE', name: 'Norte' } }));
  products = new ProductsService(prisma);
}, 120_000);

afterAll(() => stop?.());

const OLD = new Date('2026-01-15T12:00:00Z');

/** A product priced $30 everywhere, its date unknown unless given. */
async function priced(priceChangedAt: Date | null = null) {
  const { id } = await prisma.product.create({ data: { name: `Precio-${Math.random()}` } });
  await prisma.catalogMapping.create({ data: { productId: id, squareVariationId: `local_${id}`, locationId: null, priceCents: 3000, currency: 'MXN', priceChangedAt } });
  return id;
}
const reprice = (productId: string, sellingPrice: number, o: { locationId?: string; all?: boolean } = {}) =>
  products.updatePrice({ productId, sellingPrice, locationId: o.locationId ?? centro, applyToAllLocations: o.all ?? true, syncToSquare: false });
const since = async (productId: string, locationId = centro) => (await products.getProduct(productId, locationId)).data.priceSince;
const isNow = (at: unknown) => at instanceof Date && Math.abs(Date.now() - at.getTime()) < 60_000;

describe('priceSince', () => {
  test('a price that does not change', async () => {
    const dated = await priced(OLD);
    const unknown = await priced();
    await reprice(dated, 30);
    await reprice(unknown, 30);
    await prisma.catalogMapping.updateMany({ where: { productId: dated }, data: mappingPriceFields(3000, 'MXN') });
    assert({
      given: 'the same price saved again and synced again',
      should: 'keep the date, and keep an unknown one unknown',
      actual: [await since(dated), await since(unknown)],
      expected: [OLD, null],
    });
  });

  test('a real change', async () => {
    const byPatch = await priced(OLD);
    const bySync = await priced();
    await reprice(byPatch, 35);
    await prisma.catalogMapping.updateMany({ where: { productId: bySync }, data: mappingPriceFields(3500, 'MXN') });
    assert({ given: 'a new price from the app and from a sync', should: 'date it now', actual: [isNow(await since(byPatch)), isNow(await since(bySync))], expected: [true, true] });
  });

  test("one store's own price", async () => {
    const changed = await priced(OLD);
    const same = await priced(OLD);
    await reprice(changed, 35, { locationId: norte, all: false });
    await reprice(same, 30, { locationId: norte, all: false });
    assert({
      given: 'a store given its own price, new or the one it already had',
      should: 'date only the new one, at that store',
      actual: [isNow(await since(changed, norte)), await since(changed, centro), await since(same, norte)],
      expected: [true, OLD, OLD],
    });
  });

  test('a new product and a recreated link', async () => {
    const { product } = await products.createProduct({ name: 'Nuevo', sellingPrice: 20, locationId: centro, syncToSquare: false } as never);
    const recreated = await priced();
    assert({
      given: 'a product just created, and a link written for an existing product',
      should: 'date the new product and leave the other unknown',
      actual: [isNow(await since(product!.id)), await since(recreated)],
      expected: [true, null],
    });
  });

  test('a cashier', async () => {
    const id = await priced(OLD);
    const seen = withoutCosts((await products.getProduct(id, centro)).data);
    assert({
      given: 'the product as a cashier gets it',
      should: 'carry no price date, on the product or its links',
      actual: ['priceSince' in seen, seen.catalogMappings!.some((m) => 'priceChangedAt' in m)],
      expected: [false, false],
    });
  });

  test('the whole product list', async () => {
    await priced(OLD);
    const { data } = await new DataController(prisma).getProducts({ currentLocation: { role: 'CASHIER' } } as any);
    assert({
      given: 'the list cashiers also read',
      should: 'carry no price date on any link',
      actual: data.some((p) => p.catalogMappings.some((m) => 'priceChangedAt' in m)),
      expected: false,
    });
  });
});
