/**
 * Archiving a product (#21) against a real Postgres engine (see testing/pglite.ts)
 * and a recorded Square: Square first, nothing changes in either when one refuses,
 * and an archived product leaves the list, search, scan and the phone's sync.
 */
import { assert } from 'riteway/vitest';
import { Reflector } from '@nestjs/core';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { ProductsService } from './products.service';
import { ProductArchiveService } from './product-archive';
import { ProductsController } from './products.controller';
import { ROLES_KEY } from '../auth/guards/auth.guard';

let prisma: PrismaService;
let stop: () => Promise<void>;
let centro: string;

beforeAll(async () => {
  ({ prisma, stop } = await startPostgres());
  ({ id: centro } = await prisma.location.create({ data: { squareId: 'SQ-CENTRO', name: 'Centro' } }));
}, 120_000);

afterAll(() => stop?.());

const unique = () => `${Date.now()}${Math.floor(Math.random() * 1e6)}`;

/** A product, mapped to a Square variation unless `variation` is null. */
async function newProduct(data: object = {}, variation: string | null = `VAR-${unique()}`) {
  const product = await prisma.product.create({ data: { name: `Archivable-${unique()}`, gtin: `75${unique()}`.slice(0, 13), ...data } });
  if (variation) await prisma.catalogMapping.create({ data: { productId: product.id, squareVariationId: variation, locationId: null } });
  return product;
}

/** The archive service with Square recorded; `refuse` makes Square fail. */
function archiveWithSquare(refuse = false) {
  const archive = new ProductArchiveService(prisma);
  const square = vi.spyOn(archive, 'setArchivedInSquare').mockImplementation(async () => {
    if (refuse) throw new Error('Square is down');
  });
  return { archive, square };
}

const reload = (id: string) => prisma.product.findUniqueOrThrow({ where: { id } });
const outcome = (p: Promise<unknown>) =>
  p.then(
    () => 'done',
    (e: any) => [e.getStatus?.(), e.getResponse?.().message ?? e.message],
  );
const listedIds = async (options: object = {}) =>
  (await new ProductsService(prisma).getProducts(centro, { limit: 200, ...options })).data.map((p: { id: string }) => p.id);

describe('ProductArchiveService (Postgres)', () => {
  test('archiving and unarchiving', async () => {
    const { archive, square } = archiveWithSquare();
    const product = await newProduct({}, 'VAR-ARCH-1');

    const archived = await archive.archive(product.id);
    const whileArchived = [(await reload(product.id)).isDiscontinued, await listedIds(), await listedIds({ archived: true })];
    const restored = await archive.unarchive(product.id);

    assert({
      given: 'a product with no stock, archived and then unarchived',
      should: 'archive it in Square first, hide it from the list but show it in the archived list, then bring it back',
      actual: [
        archived.product.isDiscontinued,
        whileArchived[0],
        (whileArchived[1] as string[]).includes(product.id),
        (whileArchived[2] as string[]).includes(product.id),
        restored.product.isDiscontinued,
        (await listedIds()).includes(product.id),
        square.mock.calls,
      ],
      expected: [true, true, false, true, false, true, [[['VAR-ARCH-1'], true, null], [['VAR-ARCH-1'], false, null]]],
    });
  });

  test('what refuses an archive', async () => {
    const { archive, square } = archiveWithSquare();
    const stocked = await newProduct();
    await prisma.inventory.create({ data: { productId: stocked.id, locationId: centro, quantity: 2, receivedAt: new Date(), unitCost: 5 } });
    const yastas = await newProduct({ tracksInventory: false });
    const already = await newProduct({ isDiscontinued: true });
    const listed = await newProduct();

    assert({
      given: 'a product with stock, a Yastás service, an archived product, an unknown id, and unarchiving a listed product',
      should: 'refuse each in Spanish, change nothing, and not call Square',
      actual: [
        await outcome(archive.archive(stocked.id)),
        await outcome(archive.archive(yastas.id)),
        await outcome(archive.archive(already.id)),
        await outcome(archive.archive('no-such-product')),
        await outcome(archive.unarchive(listed.id)),
        (await reload(stocked.id)).isDiscontinued,
        square.mock.calls.length,
      ],
      expected: [
        [409, 'Tiene existencias; ajústalas antes de archivar'],
        [400, 'Los productos de Yastás no se archivan'],
        [409, 'Ya está archivado'],
        [404, 'Producto no encontrado'],
        [409, 'No está archivado'],
        false,
        0,
      ],
    });
  });

  test('stock at one store only', async () => {
    const { archive, square } = archiveWithSquare();
    const product = await newProduct();
    const { id: norte } = await prisma.location.create({ data: { squareId: `SQ-NORTE-${unique()}`, name: 'Norte' } });
    await prisma.inventory.create({ data: { productId: product.id, locationId: centro, quantity: 0, receivedAt: new Date(), unitCost: 5 } });
    await prisma.inventory.create({ data: { productId: product.id, locationId: norte, quantity: 1, receivedAt: new Date(), unitCost: 5 } });

    assert({
      given: 'an empty lot at one store and one unit left at another',
      should: 'refuse the archive',
      actual: [await outcome(archive.archive(product.id)), square.mock.calls.length],
      expected: [[409, 'Tiene existencias; ajústalas antes de archivar'], 0],
    });
  });

  test('a product sold at one store', async () => {
    const { archive, square } = archiveWithSquare();
    const product = await newProduct({ soldOnlyAtLocationId: centro }, `VAR-ONE-${unique()}`);

    await archive.archive(product.id);
    await archive.unarchive(product.id);

    assert({
      given: 'a product sold only at Centro, archived and brought back',
      should: "tell Square to bring it back only at Centro's Square location",
      actual: square.mock.calls.map((c) => [c[1], c[2]]),
      expected: [[true, 'SQ-CENTRO'], [false, 'SQ-CENTRO']],
    });
  });

  test('Square refuses', async () => {
    const { archive } = archiveWithSquare(true);
    const product = await newProduct();

    assert({
      given: 'an archive that Square refuses',
      should: 'answer 502 and leave the product listed',
      actual: [await outcome(archive.archive(product.id)), (await reload(product.id)).isDiscontinued],
      expected: [[502, 'No se pudo guardar en Square; no se cambió nada'], false],
    });
  });

  test('a product not in Square', async () => {
    const { archive, square } = archiveWithSquare();
    const unmapped = await newProduct({}, null);
    const local = await newProduct({}, `local_${unique()}`);

    await archive.archive(unmapped.id);
    await archive.archive(local.id);

    assert({
      given: 'a product with no Square link and one with only a local link',
      should: 'archive both in the app without calling Square',
      actual: [(await reload(unmapped.id)).isDiscontinued, (await reload(local.id)).isDiscontinued, square.mock.calls.length],
      expected: [true, true, 0],
    });
  });

  test('search, scan and the phone sync', async () => {
    const { archive } = archiveWithSquare();
    const products = new ProductsService(prisma);
    const name = `Zarzaparrilla-${unique()}`;
    const product = await newProduct({ name, gtin: '7509999000017', sku: `SKU-${unique()}` });
    const { cursor } = await products.syncProducts(centro, undefined, 100_000);

    await archive.archive(product.id);
    const sync = await products.syncProducts(centro, cursor);

    assert({
      given: 'an archived product searched by name, scanned by barcode and SKU, and the phone syncing after the archive',
      should: 'find it nowhere and tell the phone to drop it',
      actual: [
        await listedIds({ search: name }),
        await listedIds({ search: '7509999000017', exact: true }),
        await listedIds({ search: product.sku!, exact: true }),
        sync.removedIds.includes(product.id),
        sync.data.some((p: { id: string }) => p.id === product.id),
      ],
      expected: [[], [], [], true, false],
    });

    await archive.unarchive(product.id);
    const back = await products.syncProducts(centro, sync.cursor);
    assert({
      given: 'the product unarchived and the phone syncing again',
      should: 'send it back to the phone',
      actual: back.data.some((p: { id: string }) => p.id === product.id),
      expected: true,
    });
  });
});

describe('ProductsController archive routes', () => {
  test('roles', () => {
    const roles = (name: keyof ProductsController) => new Reflector().get(ROLES_KEY, ProductsController.prototype[name] as any);

    assert({
      given: 'the archive and unarchive routes',
      should: 'be for the owner only',
      actual: [roles('archiveProduct'), roles('unarchiveProduct')],
      expected: [['OWNER'], ['OWNER']],
    });
  });

  test('the archived list', async () => {
    const controller = new ProductsController(new ProductsService(prisma), prisma, {} as any, {} as any, {} as any, new ProductArchiveService(prisma), {} as any, {} as any, {} as any, {} as any);
    const product = await newProduct({ isDiscontinued: true });
    const as = (role: string) => {
      const here = { locationId: centro, role, isActive: true };
      return { currentLocation: here, accessibleLocations: [here] } as any; // fixture: only the fields the controller reads
    };
    const list = (role: string) =>
      controller.getProducts(centro, '1', '200', '', '', as(role), 'archived').then(
        (r: any) => r.data.map((p: { id: string }) => p.id).includes(product.id),
        (e: any) => e.getStatus?.(),
      );

    assert({
      given: 'the owner, a manager and a cashier asking for the archived list',
      should: 'show it to the owner and refuse the others',
      actual: [await list('OWNER'), await list('MANAGER'), await list('CASHIER')],
      expected: [true, 403, 403],
    });
  });
});
