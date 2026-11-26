/**
 * Editing a product (name, category, description, SKU, barcode) against a real
 * Postgres engine (see testing/pglite.ts) and a recorded Square: Square first,
 * and nothing is saved in either when one refuses.
 */
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { ProductsService } from './products.service';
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
  const product = await prisma.product.create({ data: { name: `Producto-${unique()}`, ...data } });
  if (variation) await prisma.catalogMapping.create({ data: { productId: product.id, squareVariationId: variation, locationId: centro } });
  return product;
}

/** The service with Square recorded; `refuse` makes it fail. */
function productsWithSquare(refuse = false) {
  const products = new ProductsService(prisma);
  const update = vi.spyOn(products, 'updateItemInSquare').mockImplementation(async () => {
    if (refuse) throw new Error('Square is down');
  });
  return { products, update };
}

const reload = (id: string) => prisma.product.findUniqueOrThrow({ where: { id } });
const attempt = (p: Promise<unknown>): Promise<{ status: number; message?: string; response?: unknown }> =>
  p.then(
    () => ({ status: 200 }),
    (e: any) => ({ status: e.status, message: e.message, response: e.getResponse?.() }),
  );

describe('ProductsService.updateProduct (Postgres)', () => {
  test('every field changed', async () => {
    const { products, update } = productsWithSquare();
    const category = await prisma.category.create({ data: { name: `Cat-${unique()}` } });
    const product = await newProduct({ sku: 'OLD', gtin: '111111111111', squareDescription: 'vieja' }, 'VAR-ALL');
    const sku = `SKU-${unique()}`;

    const result = await products.updateProduct(product.id, {
      name: '  Paracetamol 500 mg  ',
      description: 'Para el dolor',
      categoryId: category.id,
      sku,
      gtin: '01234567890128',
    });
    const saved = await reload(product.id);

    assert({
      given: 'a new name, description, category, SKU and barcode',
      should: 'save them trimmed (a 14-digit barcode starting with 0 as 13), send them to Square, and say so',
      actual: [
        [saved.name, saved.squareDescription, saved.categoryId, saved.sku, saved.gtin],
        update.mock.calls,
        result.squareSynced,
        result.product.id,
      ],
      expected: [
        ['Paracetamol 500 mg', 'Para el dolor', category.id, sku, '1234567890128'],
        [[['VAR-ALL'], { name: 'Paracetamol 500 mg', description: 'Para el dolor', sku, upc: '1234567890128' }]],
        true,
        product.id,
      ],
    });
  });

  test('only what changed goes to Square', async () => {
    const { products, update } = productsWithSquare();
    const category = await prisma.category.create({ data: { name: `Cat-${unique()}` } });
    const product = await newProduct({ name: 'Igual', sku: 'SAME' }, 'VAR-SOME');
    await products.updateProduct(product.id, { name: 'Igual', sku: 'SAME', categoryId: category.id });
    await products.updateProduct(product.id, { name: 'Otro' });

    assert({
      given: 'an edit that resends the same name and SKU, and one that changes only the name',
      should: 'not call Square for the category or the unchanged fields, and send only the name the second time',
      actual: update.mock.calls,
      expected: [[['VAR-SOME'], { name: 'Otro' }]],
    });
  });

  test('a medication keeps its edited name', async () => {
    const { products } = productsWithSquare();
    const definition = await prisma.medicationDefinition.create({
      data: { name: 'Paracetamol 500 mg tablet', form: 'TABLET', route: 'ORAL', strength: '500 mg' },
    });
    const product = await newProduct({ medicationDefinitionId: definition.id });
    await products.updateProduct(product.id, { name: 'Marca Propia 10 mg' });
    const saved = await reload(product.id);

    assert({
      given: 'a medication product renamed',
      should: 'keep the name as its manual name, so it is not derived again',
      actual: [saved.name, saved.manualName],
      expected: ['Marca Propia 10 mg', 'Marca Propia 10 mg'],
    });
  });

  test('fields cleared', async () => {
    const { products, update } = productsWithSquare();
    const category = await prisma.category.create({ data: { name: `Cat-${unique()}` } });
    const product = await newProduct({ sku: 'GONE', gtin: '111111111111', squareDescription: 'x', categoryId: category.id }, 'VAR-CLEAR');
    await products.updateProduct(product.id, { description: '', sku: '', gtin: '', categoryId: '' });
    const saved = await reload(product.id);

    assert({
      given: 'a description, SKU, barcode and category sent as empty text',
      should: 'clear them in the app and in Square',
      actual: [[saved.squareDescription, saved.sku, saved.gtin, saved.categoryId], update.mock.calls],
      expected: [[null, null, null, null], [[['VAR-CLEAR'], { description: null, sku: null, upc: null }]]],
    });
  });

  test('Square refuses', async () => {
    const { products } = productsWithSquare(true);
    const product = await newProduct({ name: 'Antes', sku: 'BEFORE' });
    const error = await attempt(products.updateProduct(product.id, { name: 'Después', sku: 'AFTER' }));
    const saved = await reload(product.id);

    assert({
      given: 'an edit Square refuses',
      should: 'answer 502 in Spanish and save nothing in the app',
      actual: [error.status, error.message, [saved.name, saved.sku]],
      expected: [502, 'No se pudo guardar en Square; no se cambió nada', ['Antes', 'BEFORE']],
    });
  });

  test('a SKU another product has', async () => {
    const { products, update } = productsWithSquare();
    const other = await newProduct({ name: 'Ya lo usa', sku: 'TAKEN' });
    const product = await newProduct({ sku: 'MINE' });
    const error = await attempt(products.updateProduct(product.id, { sku: 'TAKEN', name: 'Nuevo nombre' }));
    const saved = await reload(product.id);

    assert({
      given: "a SKU that is another product's",
      should: 'answer 409 SKU_TAKEN naming that product, and change nothing here or in Square',
      actual: [error.status, error.response, [saved.sku, saved.name === 'Nuevo nombre'], update.mock.calls.length],
      expected: [
        409,
        { success: false, code: 'SKU_TAKEN', message: 'Ya existe un producto con el SKU "TAKEN": Ya lo usa', productId: other.id, productName: 'Ya lo usa' },
        ['MINE', false],
        0,
      ],
    });
  });

  test('a SKU another edit takes meanwhile', async () => {
    const { products, update } = productsWithSquare();
    const product = await newProduct({ sku: 'MINE-2' });
    update.mockImplementation(async () => {
      await prisma.product.create({ data: { name: 'Llegó primero', sku: 'RACED' } });
    });
    const error = await attempt(products.updateProduct(product.id, { sku: 'RACED' }));
    const saved = await reload(product.id);

    assert({
      given: 'another product takes the SKU after the check, while Square saves',
      should: 'answer 409 SKU_TAKEN instead of a server error, and keep the old SKU here',
      actual: [error.status, (error.response as { code?: string })?.code, saved.sku],
      expected: [409, 'SKU_TAKEN', 'MINE-2'],
    });
  });

  test('its own SKU again', async () => {
    const { products } = productsWithSquare();
    const product = await newProduct({ sku: 'KEEP' });

    assert({
      given: "a product saved with the SKU it already has",
      should: 'accept it',
      actual: (await attempt(products.updateProduct(product.id, { sku: 'KEEP', name: 'Mismo SKU' }))).status,
      expected: 200,
    });
  });

  test('not in Square', async () => {
    const { products, update } = productsWithSquare();
    const unmapped = await newProduct({}, null);
    const local = await newProduct({}, 'local_pending');
    const service = await newProduct({ tracksInventory: false }, 'VAR-YASTAS');
    const results = [];
    for (const p of [unmapped, local, service]) results.push(await products.updateProduct(p.id, { name: `Solo local ${p.id}` }));

    assert({
      given: 'a product with no Square mapping, one with a local placeholder, and a Yastás service item',
      should: 'save each in the app only, without calling Square',
      actual: [results.map((r) => r.squareSynced), update.mock.calls.length, (await reload(unmapped.id)).name],
      expected: [[false, false, false], 0, `Solo local ${unmapped.id}`],
    });
  });

  test('values that cannot be saved', async () => {
    const { products, update } = productsWithSquare();
    const product = await newProduct({ name: 'Intacto' });
    const bad = async (input: object) => (await attempt(products.updateProduct(product.id, input as any))).status;

    assert({
      given: 'an empty name, a barcode of 5 digits, a name that is not text, an unknown category, null fields and no fields',
      should: 'refuse each with a 400 and change nothing',
      actual: [
        await bad({ name: '   ' }),
        await bad({ gtin: '12345' }),
        await bad({ name: 5 }),
        await bad({ categoryId: '00000000-0000-0000-0000-000000000000' }),
        await bad({ sku: null }),
        await bad({ gtin: null, name: 'Otro' }),
        await bad({}),
        (await reload(product.id)).name,
        update.mock.calls.length,
      ],
      expected: [400, 400, 400, 400, 400, 400, 400, 'Intacto', 0],
    });
  });

  test('a product that does not exist', async () => {
    const { products } = productsWithSquare();
    const error = await attempt(products.updateProduct('00000000-0000-0000-0000-000000000000', { name: 'Nada' }));

    assert({
      given: 'a product id nobody has',
      should: 'answer 404 in Spanish',
      actual: [error.status, error.message],
      expected: [404, 'Producto no encontrado'],
    });
  });
});

describe('ProductsController.updateProduct', () => {
  test('the route', async () => {
    const { products } = productsWithSquare();
    const controller = new ProductsController(products, prisma, null as any, null as any, null as any);
    const product = await newProduct({}, null);
    const body = await controller.updateProduct(product.id, { name: 'Por la ruta' });

    assert({
      given: 'the edit route',
      should: "let only the owner use it, and answer with the product and whether Square has it",
      actual: [Reflect.getMetadata(ROLES_KEY, ProductsController.prototype.updateProduct), body.success, body.data.product.name, body.data.squareSynced],
      expected: [['OWNER'], true, 'Por la ruta', false],
    });
  });
});
