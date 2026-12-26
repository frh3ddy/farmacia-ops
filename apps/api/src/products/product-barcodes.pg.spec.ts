/**
 * A product's barcodes (#21) against a real Postgres engine (see testing/pglite.ts)
 * and a recorded Square: the main code is Square's upc and goes there first; extra
 * and retired codes are app only, and every kind scans.
 */
import { assert } from 'riteway/vitest';
import { Reflector } from '@nestjs/core';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { ProductsService } from './products.service';
import { ProductBarcodeService } from './product-barcodes';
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

let serial = 0;
const unique = () => `${Date.now()}${++serial}`;
/** A fresh 13-digit code no other test uses. */
const code = () => `75${String(Date.now()).slice(-8)}${String(++serial).padStart(3, '0')}`;

async function newProduct(data: object = {}) {
  const product = await prisma.product.create({ data: { name: `Codigos-${unique()}`, gtin: code(), ...data } });
  await prisma.catalogMapping.create({ data: { productId: product.id, squareVariationId: `VAR-${unique()}`, locationId: null } });
  return product;
}

/** The barcode service with Square recorded; `refuse` makes Square fail. */
function barcodesWithSquare(refuse = false) {
  const products = new ProductsService(prisma);
  const square = vi.spyOn(products, 'updateItemInSquare').mockImplementation(async () => {
    if (refuse) throw new Error('Square is down');
  });
  return { barcodes: new ProductBarcodeService(prisma, products), products, square };
}

const outcome = (p: Promise<unknown>) =>
  p.then(
    () => 'done',
    (e: any) => [e.getStatus?.(), e.getResponse?.().message ?? e.message],
  );
const codes = (set: { main: { code: string } | null; extra: { code: string }[]; retired: { code: string }[] }) => [
  set.main?.code ?? null,
  set.extra.map((b) => b.code),
  set.retired.map((b) => b.code),
];
const listedIds = async (search: string, exact = false) =>
  (await new ProductsService(prisma).getProducts(centro, { search, exact })).data.map((p: { id: string }) => p.id);

describe('ProductBarcodeService (Postgres)', () => {
  test('a product with only its main code', async () => {
    const { barcodes } = barcodesWithSquare();
    const product = await newProduct();

    assert({
      given: 'a product with a main code and no others',
      should: 'show the main code, on it since the product was created',
      actual: await barcodes.getBarcodes(product.id),
      expected: { main: { code: product.gtin!, since: product.createdAt }, extra: [], retired: [] },
    });
  });

  test('adding extra and retired codes', async () => {
    const { barcodes, square } = barcodesWithSquare();
    const product = await newProduct();
    const [extra, old] = [code(), code()];

    const saved = await barcodes.setBarcodes(product.id, { main: product.gtin, extra: [extra], retired: [old] });
    const [stored] = await prisma.productBarcode.findMany({ where: { productId: product.id, kind: 'RETIRED' } });

    assert({
      given: 'an extra and a retired code added, the main code unchanged',
      should: 'save both in the app only, the retired one dated, without calling Square',
      actual: [codes(saved), stored.retiredAt instanceof Date, saved.retired[0].retiredAt?.getTime() === stored.retiredAt?.getTime(), square.mock.calls.length],
      expected: [[product.gtin, [extra], [old]], true, true, 0],
    });
  });

  test('a new box replaces the old one', async () => {
    const { barcodes, square } = barcodesWithSquare();
    const product = await newProduct();
    const fresh = code();

    const saved = await barcodes.setBarcodes(product.id, { main: fresh, extra: [], retired: [product.gtin!] });

    assert({
      given: '"Es la nueva presentación": a new main code, the old main retired',
      should: "send the new code to Square, keep the old code's date and retire it, and date the new main from now",
      actual: [
        codes(saved),
        square.mock.calls.map((c) => c[1]),
        (await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).gtin,
        saved.retired[0].since.getTime() === product.createdAt.getTime(),
        saved.retired[0].retiredAt instanceof Date,
        saved.main!.since.getTime() > product.createdAt.getTime(),
      ],
      expected: [[fresh, [], [product.gtin]], [{ upc: fresh }], fresh, true, true, true],
    });
  });

  test('dates survive a change of kind', async () => {
    const { barcodes } = barcodesWithSquare();
    const product = await newProduct();
    const [a, b] = [code(), code()];
    const first = await barcodes.setBarcodes(product.id, { main: product.gtin, extra: [a, b], retired: [] });
    const since = (set: typeof first, c: string) => [...(set.main ? [set.main] : []), ...set.extra, ...set.retired].find((x) => x.code === c)!.since.getTime();

    const second = await barcodes.setBarcodes(product.id, { main: a, extra: [], retired: [b] });
    const third = await barcodes.setBarcodes(product.id, { main: a, extra: [b], retired: [] });

    assert({
      given: 'an extra code made main, another retired and then brought back',
      should: 'keep when each code was added, and clear the retirement',
      actual: [since(second, a) === since(first, a), since(second, b) === since(first, b), since(third, b) === since(first, b), third.extra[0].retiredAt ?? null],
      expected: [true, true, true, null],
    });
  });

  test('what refuses a change', async () => {
    const { barcodes, square } = barcodesWithSquare();
    const product = await newProduct();
    const extra = code();

    assert({
      given: 'a code with letters, a code too short, a code listed twice, and an unknown product',
      should: 'refuse each in Spanish and not call Square',
      actual: [
        await outcome(barcodes.setBarcodes(product.id, { main: product.gtin, extra: ['ABC123'], retired: [] })),
        await outcome(barcodes.setBarcodes(product.id, { main: '1234', extra: [], retired: [] })),
        await outcome(barcodes.setBarcodes(product.id, { main: product.gtin, extra: [extra], retired: [extra] })),
        await outcome(barcodes.setBarcodes(product.id, { main: extra, extra: [`0${extra}`], retired: [] })),
        await outcome(barcodes.setBarcodes('no-such-product', { main: null, extra: [], retired: [] })),
        await outcome(barcodes.setBarcodes(product.id, { main: product.gtin, extra: 'x' as any, retired: [] })),
        square.mock.calls.length,
      ],
      expected: [
        [400, 'Código inválido: ABC123'],
        [400, 'Código inválido: 1234'],
        [400, `El código ${extra} está repetido`],
        [400, `El código ${extra} está repetido`],
        [404, 'Producto no encontrado'],
        [400, 'Envía main, extra y retired'],
        0,
      ],
    });
  });

  test('Square refuses a new main code', async () => {
    const { barcodes } = barcodesWithSquare(true);
    const product = await newProduct();

    assert({
      given: 'a new main code and an extra that Square refuses',
      should: 'answer 502 and change nothing',
      actual: [
        await outcome(barcodes.setBarcodes(product.id, { main: code(), extra: [code()], retired: [] })),
        (await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).gtin,
        await prisma.productBarcode.count({ where: { productId: product.id } }),
      ],
      expected: [[502, 'No se pudo guardar en Square; no se cambió nada'], product.gtin, 0],
    });
  });

  test('every code scans', async () => {
    const { barcodes, products } = barcodesWithSquare();
    const product = await newProduct();
    const [extra, old] = [code(), code()];
    const { cursor } = await products.syncProducts(centro, undefined, 100_000);

    await barcodes.setBarcodes(product.id, { main: product.gtin, extra: [extra], retired: [old] });
    const sync = await products.syncProducts(centro, cursor);
    const row = sync.data.find((p: { id: string }) => p.id === product.id) as any;

    assert({
      given: 'a product scanned by its extra code, its retired code and the end of its extra code, and the phone syncing',
      should: 'find it each time and send the phone its codes',
      actual: [
        (await listedIds(extra, true)).includes(product.id),
        (await listedIds(old, true)).includes(product.id),
        (await listedIds(extra.slice(-6))).includes(product.id),
        row?.barcodes?.map((b: { code: string; kind: string }) => [b.code, b.kind]),
      ],
      expected: [true, true, true, [[extra, 'EXTRA'], [old, 'RETIRED']]],
    });
  });

  test('editing the main code in Editar producto', async () => {
    const { products } = barcodesWithSquare();
    const product = await newProduct();
    const fresh = code();

    await products.updateProduct(product.id, { gtin: fresh });
    const set = await new ProductBarcodeService(prisma, products).getBarcodes(product.id);

    assert({
      given: 'the main code changed through PATCH /products/:id',
      should: 'date it from the change',
      actual: [set.main?.code, set.main!.since.getTime() > product.createdAt.getTime()],
      expected: [fresh, true],
    });
  });
});

/** The whole 4xx body, not only the message: BARCODE_TAKEN carries who owns the code. */
const refusal = (p: Promise<unknown>) =>
  p.then(
    () => 'done',
    (e: any) => [e.getStatus?.(), e.getResponse?.()],
  );

describe('ProductBarcodeService: a code another product owns (Postgres)', () => {
  test('a code another product owns is refused', async () => {
    const { barcodes, square } = barcodesWithSquare();
    const mine = await newProduct();
    const owner = await newProduct();
    const [extraOwner, retiredOwner] = [code(), code()];
    await prisma.productBarcode.createMany({
      data: [
        { productId: owner.id, code: extraOwner, kind: 'EXTRA' },
        { productId: owner.id, code: retiredOwner, kind: 'RETIRED', retiredAt: new Date() },
      ],
    });
    const taken = (c: string) => [409, { success: false, code: 'BARCODE_TAKEN', message: `El código ${c} ya es de otro producto: ${owner.name}`, productId: owner.id, productName: owner.name, archived: false }];

    assert({
      given: "an extra code, a retired code and a new main code that another product owns (as its main, extra or retired)",
      should: 'answer 409 BARCODE_TAKEN naming the owner, call Square for none, and save nothing',
      actual: [
        await refusal(barcodes.setBarcodes(mine.id, { main: mine.gtin, extra: [owner.gtin!], retired: [] })),
        await refusal(barcodes.setBarcodes(mine.id, { main: mine.gtin, extra: [], retired: [extraOwner] })),
        await refusal(barcodes.setBarcodes(mine.id, { main: retiredOwner, extra: [], retired: [] })),
        square.mock.calls.length,
        await prisma.productBarcode.count({ where: { productId: mine.id } }),
        (await prisma.product.findUniqueOrThrow({ where: { id: mine.id } })).gtin,
      ],
      expected: [taken(owner.gtin!), taken(extraOwner), taken(retiredOwner), 0, 0, mine.gtin],
    });
  });

  test('an archived product still owns its codes', async () => {
    const { barcodes } = barcodesWithSquare();
    const mine = await newProduct();
    const owner = await newProduct({ isDiscontinued: true });

    assert({
      given: "a code that an archived product owns",
      should: 'refuse it the same way, naming the archived owner',
      actual: (await refusal(barcodes.setBarcodes(mine.id, { main: mine.gtin, extra: [owner.gtin!], retired: [] })) as any)[1]?.productId,
      expected: owner.id,
    });
  });

  test('allowDuplicate no longer lets a shared code through', async () => {
    const { barcodes } = barcodesWithSquare();
    const mine = await newProduct();
    const owner = await newProduct();

    const r = (await refusal(barcodes.setBarcodes(mine.id, { main: mine.gtin, extra: [owner.gtin!], retired: [], allowDuplicate: true } as any))) as any;

    assert({
      given: 'a code another product owns, sent with allowDuplicate: true',
      should: 'refuse it',
      actual: [r[0], r[1]?.productId],
      expected: [409, owner.id],
    });
  });

  test('a product whose SKU is the scanned code owns it too', async () => {
    const { barcodes } = barcodesWithSquare();
    const mine = await newProduct();
    const owner = await newProduct({ gtin: null, sku: code() });

    const r = (await refusal(barcodes.setBarcodes(mine.id, { main: mine.gtin, extra: [owner.sku!], retired: [] }))) as any;

    assert({
      given: "a code that is another product's SKU (exact search finds it)",
      should: 'refuse it, naming the SKU owner',
      actual: [r[0], r[1]?.productId, r[1]?.productName],
      expected: [409, owner.id, owner.name],
    });
  });

  test('only the codes added in this PUT are checked', async () => {
    const { barcodes } = barcodesWithSquare();
    const mine = await newProduct();
    const owner = await newProduct();
    const shared = owner.gtin!;
    const [extra, old] = [code(), code()];
    // Already shared at rest (a Square import, or a merge): saved before the rule existed.
    await prisma.productBarcode.createMany({
      data: [
        { productId: mine.id, code: shared, kind: 'EXTRA' },
        { productId: mine.id, code: old, kind: 'EXTRA' },
      ],
    });

    const keeps = await refusal(barcodes.setBarcodes(mine.id, { main: mine.gtin, extra: [shared, old, extra], retired: [] }));
    const retires = await refusal(barcodes.setBarcodes(mine.id, { main: mine.gtin, extra: [extra], retired: [shared, old] }));
    const removes = await refusal(barcodes.setBarcodes(mine.id, { main: mine.gtin, extra: [], retired: [] }));

    assert({
      given: 'a product that already shares a code, then saved with the code kept, retired and removed',
      should: 'never 409: only a code newly added is checked',
      actual: [typeof keeps === 'string' ? keeps : keeps[0], retires, removes],
      expected: ['done', 'done', 'done'],
    });
  });

  test('a code of its own product is never taken', async () => {
    const { barcodes } = barcodesWithSquare();
    const product = await newProduct();
    const [extra, old] = [code(), code()];
    await barcodes.setBarcodes(product.id, { main: product.gtin, extra: [extra], retired: [old] });

    assert({
      given: "a product's own extra code moved to retired and its retired code brought back",
      should: 'save without a 409: a code the product already holds is not a code added',
      actual: await outcome(barcodes.setBarcodes(product.id, { main: product.gtin, extra: [old], retired: [extra] })),
      expected: 'done',
    });
  });
});

describe('ProductsController barcode and category routes', () => {
  test('roles', () => {
    const roles = (name: keyof ProductsController) => new Reflector().get(ROLES_KEY, ProductsController.prototype[name] as any);

    assert({
      given: 'reading and replacing barcodes, and creating a category',
      should: 'let owner and manager read the codes; only the owner changes them or adds a category',
      actual: [roles('getBarcodes'), roles('setBarcodes'), roles('createCategory')],
      expected: [['OWNER', 'MANAGER'], ['OWNER'], ['OWNER']],
    });
  });
});

describe('ProductsService.createCategory (Postgres)', () => {
  test('a category and a subcategory', async () => {
    const products = new ProductsService(prisma);
    const name = `Curación ${unique()}`;
    const parent = await products.createCategory({ name: `  ${name}  ` });
    const child = await products.createCategory({ name: 'Gasas', parentId: parent.id });

    assert({
      given: 'a new category, trimmed, and a subcategory under it',
      should: 'create both',
      actual: [[parent.name, parent.parentId], [child.name, child.parentId]],
      expected: [[name, null], ['Gasas', parent.id]],
    });

    assert({
      given: 'an empty name, an unknown parent, and the same name again with other accents and case',
      should: 'refuse each in Spanish',
      actual: [
        await outcome(products.createCategory({ name: '  ' })),
        await outcome(products.createCategory({ name: 'Vendas', parentId: 'no-such-category' })),
        await outcome(products.createCategory({ name: 'GASÁS', parentId: parent.id })),
      ],
      expected: [
        [400, 'Escribe el nombre de la categoría'],
        [404, 'Categoría no encontrada'],
        [409, 'Ya existe esa categoría'],
      ],
    });
  });
});

describe('A barcode another product owns, outside the barcode screen', () => {
  const refused = async (p: Promise<unknown>) =>
    p.then(
      () => 'done',
      (e: any) => [e.getStatus?.(), e.getResponse?.().code],
    );

  test('editing a product', async () => {
    const { products, square } = barcodesWithSquare();
    const mine = await newProduct();
    const owner = await newProduct();

    assert({
      given: "another product's barcode typed into Editar producto",
      should: 'refuse it before Square is told',
      actual: [await refused(products.updateProduct(mine.id, { gtin: owner.gtin! })), square.mock.calls.length],
      expected: [[409, 'BARCODE_TAKEN'], 0],
    });
  });

  test('making an extra code the main one when it is already shared', async () => {
    const { products } = barcodesWithSquare();
    const shared = code();
    await newProduct({ gtin: shared });
    const mine = await newProduct();
    await prisma.productBarcode.create({ data: { productId: mine.id, code: shared, kind: 'EXTRA' } });

    assert({
      given: 'a code this product already holds, though another does too',
      should: 'save it as the main code',
      actual: await refused(products.updateProduct(mine.id, { gtin: shared })),
      expected: 'done',
    });
  });

  test('creating a product', async () => {
    const { products } = barcodesWithSquare();
    const owner = await newProduct();
    const name = `Codigos-${unique()}`;

    const actual = await refused(
      products.createProduct({ name, gtin: owner.gtin!, sellingPrice: 10, locationId: centro, syncToSquare: false }),
    );

    assert({
      given: "a new product with another product's barcode",
      should: 'refuse it and create nothing',
      actual: [actual, await prisma.product.count({ where: { name } })],
      expected: [[409, 'BARCODE_TAKEN'], 0],
    });
  });
});

describe('A barcode an archived product owns', () => {
  test('creating a product with it', async () => {
    const { products } = barcodesWithSquare();
    const owner = await newProduct({ isDiscontinued: true });

    const refusal: any = await products
      .createProduct({ name: `Codigos-${unique()}`, gtin: owner.gtin!, sellingPrice: 10, locationId: centro, syncToSquare: false })
      .catch((e: any) => e.getResponse());

    assert({
      given: "an archived product's barcode",
      should: 'say its owner is archived, so staff know why they cannot find it',
      actual: [refusal.archived, refusal.message],
      expected: [true, `El código ${owner.gtin} ya es de otro producto: ${owner.name} (archivado)`],
    });
  });
});
