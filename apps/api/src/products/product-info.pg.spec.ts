/**
 * Non-medication product info (marca, medida, estéril, piezas) and building a
 * product's name from parts (#21), against a real Postgres engine (see
 * testing/pglite.ts) and a recorded Square: Square only ever sees the whole
 * built name, and nothing changes in either when Square refuses.
 */
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { ProductsService } from './products.service';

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
const outcome = (p: Promise<unknown>) =>
  p.then(
    () => 'done',
    (e: any) => [e.getStatus?.(), e.getResponse?.().message ?? e.message],
  );

describe('ProductsService.updateProduct — product info (Postgres)', () => {
  test('marca by id, medida, estéril, piezas', async () => {
    const { products, update } = productsWithSquare();
    const lab = await prisma.laboratory.create({ data: { name: `Lab-${unique()}` } });
    const product = await newProduct();

    const result = await products.updateProduct(product.id, { labId: lab.id, size: '10x10 cm', isSterile: true, pieces: 10 });
    const saved = await reload(product.id);

    assert({
      given: 'marca (by id), medida, estéril and piezas set on a product with no other change',
      should: 'save them without touching Square or the name',
      actual: [saved.labId, saved.size, saved.isSterile, saved.pieces, update.mock.calls.length, result.squareSynced],
      expected: [lab.id, '10x10 cm', true, 10, 0, false],
    });
  });

  test('marca by name, found or created', async () => {
    const { products } = productsWithSquare();
    const existing = await prisma.laboratory.create({ data: { name: `Genomma-${unique()}` } });
    const a = await newProduct();
    const b = await newProduct();
    const freshName = `Nueva Marca ${unique()}`;

    await products.updateProduct(a.id, { labName: existing.name });
    await products.updateProduct(b.id, { labName: freshName });
    const created = await prisma.laboratory.findFirst({ where: { name: freshName } });

    assert({
      given: 'labName matching an existing laboratory, and labName for a brand-new one',
      should: 'reuse the existing laboratory and create the new one',
      actual: [(await reload(a.id)).labId, (await reload(b.id)).labId],
      expected: [existing.id, created?.id],
    });
  });

  test('marca by name matches an existing one case-insensitively, keeping its stored casing', async () => {
    const { products } = productsWithSquare();
    const existing = await prisma.laboratory.create({ data: { name: 'Bayer' } });
    const product = await newProduct();

    await products.updateProduct(product.id, { nameMode: 'PARTS', baseName: 'Gasa', labName: 'bayer', nameParts: ['brand'] });

    assert({
      given: 'labName "bayer" matching the existing laboratory "Bayer", used to build a PARTS name',
      should: 'link the existing laboratory and build the name with its stored casing, not what was typed',
      actual: [(await reload(product.id)).labId, (await reload(product.id)).name],
      expected: [existing.id, 'Gasa Bayer'],
    });
  });

  test('clearing size and marca', async () => {
    const { products } = productsWithSquare();
    const lab = await prisma.laboratory.create({ data: { name: `Lab-${unique()}` } });
    const product = await newProduct({ labId: lab.id, size: '10x10 cm' });

    await products.updateProduct(product.id, { labId: '', size: '' });
    const saved = await reload(product.id);

    assert({
      given: 'an empty string for marca and medida',
      should: 'clear both',
      actual: [saved.labId, saved.size],
      expected: [null, null],
    });
  });

  test('what refuses product info', async () => {
    const { products } = productsWithSquare();
    const product = await newProduct();

    assert({
      given: 'a non-integer piezas, a zero piezas, and a non-boolean estéril',
      should: 'refuse each in Spanish',
      actual: [
        await outcome(products.updateProduct(product.id, { pieces: 1.5 })),
        await outcome(products.updateProduct(product.id, { pieces: 0 })),
        await outcome(products.updateProduct(product.id, { isSterile: 'yes' as any })),
      ],
      expected: [
        [400, 'Las piezas deben ser un número entero mayor que cero'],
        [400, 'Las piezas deben ser un número entero mayor que cero'],
        [400, 'Estéril debe ser verdadero o falso'],
      ],
    });
  });
});

describe('ProductsService.updateProduct — name from parts (Postgres)', () => {
  test('building the whole name, sent to Square', async () => {
    const { products, update } = productsWithSquare();
    const product = await newProduct({ name: 'Gasa' });

    const result = await products.updateProduct(product.id, {
      nameMode: 'PARTS',
      baseName: 'Gasa',
      nameParts: ['size', 'pieces'],
      size: '10x10 cm',
      pieces: 10,
    });
    const saved = await reload(product.id);

    assert({
      given: 'PARTS mode with a base name, medida and piezas included',
      should: 'build "Gasa 10x10 cm c/10", save it as the whole name, and send that whole name to Square',
      actual: [saved.name, saved.baseName, saved.nameParts, saved.nameMode, update.mock.calls, result.product.name],
      expected: ['Gasa 10x10 cm c/10', 'Gasa', ['size', 'pieces'], 'PARTS', [[[(await prisma.catalogMapping.findFirstOrThrow({ where: { productId: product.id } })).squareVariationId], { name: 'Gasa 10x10 cm c/10' }]], 'Gasa 10x10 cm c/10'],
    });
  });

  test('brand and estéril included', async () => {
    const { products } = productsWithSquare();
    const lab = await prisma.laboratory.create({ data: { name: 'Quirmex' } });
    const product = await newProduct();

    await products.updateProduct(product.id, { nameMode: 'PARTS', baseName: 'Gasa', labId: lab.id, isSterile: true, nameParts: ['brand', 'sterile'] });

    assert({
      given: 'PARTS mode with brand and estéril included, estéril true',
      should: 'build "Gasa Quirmex Estéril"',
      actual: (await reload(product.id)).name,
      expected: 'Gasa Quirmex Estéril',
    });
  });

  test('a part included but not chosen is left out', async () => {
    const { products } = productsWithSquare();
    const product = await newProduct();

    await products.updateProduct(product.id, { nameMode: 'PARTS', baseName: 'Venda', size: '5 cm', pieces: 3, nameParts: ['pieces'] });

    assert({
      given: 'medida set but not in nameParts, piezas set and in nameParts',
      should: 'build "Venda c/3", leaving medida out',
      actual: (await reload(product.id)).name,
      expected: 'Venda c/3',
    });
  });

  test('estéril false, or a part with no value, add nothing', async () => {
    const { products } = productsWithSquare();
    const product = await newProduct();

    await products.updateProduct(product.id, { nameMode: 'PARTS', baseName: 'Venda', isSterile: false, nameParts: ['sterile', 'brand', 'size', 'pieces'] });

    assert({
      given: 'every part chosen, but estéril false and no marca, medida or piezas set',
      should: 'build just the base name',
      actual: (await reload(product.id)).name,
      expected: 'Venda',
    });
  });

  test('changing a part later recomputes the name without resending nameMode', async () => {
    const { products } = productsWithSquare();
    const product = await newProduct();
    await products.updateProduct(product.id, { nameMode: 'PARTS', baseName: 'Gasa', pieces: 10, nameParts: ['pieces'] });

    await products.updateProduct(product.id, { pieces: 20 });

    assert({
      given: 'a product already in PARTS mode, piezas changed with no nameMode in the request',
      should: 'rebuild the name with the new piezas',
      actual: (await reload(product.id)).name,
      expected: 'Gasa c/20',
    });
  });

  test('switching back to a whole name', async () => {
    const { products } = productsWithSquare();
    const product = await newProduct();
    await products.updateProduct(product.id, { nameMode: 'PARTS', baseName: 'Gasa', pieces: 10, nameParts: ['pieces'] });

    await products.updateProduct(product.id, { nameMode: 'WHOLE', name: 'Gasa estéril especial' });
    const saved = await reload(product.id);

    assert({
      given: 'a PARTS product switched back to WHOLE with a direct name',
      should: 'save the given name, keeping baseName and nameParts stored for later',
      actual: [saved.name, saved.nameMode, saved.baseName, saved.nameParts],
      expected: ['Gasa estéril especial', 'WHOLE', 'Gasa', ['pieces']],
    });
  });

  test('a bare rename on an already-PARTS product', async () => {
    const { products } = productsWithSquare();
    const product = await newProduct();
    await products.updateProduct(product.id, { nameMode: 'PARTS', baseName: 'Gasa', pieces: 10, nameParts: ['pieces'] });

    assert({
      given: 'a product already in PARTS mode, renamed directly or asked to use the generated name, with no nameMode in the request',
      should: 'refuse both the same as sending nameMode: PARTS explicitly, and leave the built name as it was',
      actual: [
        await outcome(products.updateProduct(product.id, { name: 'Gasa especial' })),
        await outcome(products.updateProduct(product.id, { useGeneratedName: true })),
        (await reload(product.id)).name,
      ],
      expected: [
        [400, 'En modo de partes el nombre se construye solo; no mandes name ni useGeneratedName'],
        [400, 'En modo de partes el nombre se construye solo; no mandes name ni useGeneratedName'],
        'Gasa c/10',
      ],
    });
  });

  test('what refuses a PARTS name', async () => {
    const { products } = productsWithSquare();
    const whole = await newProduct();
    const noBase = await newProduct();
    const amox = await prisma.activeIngredient.create({ data: { name: `Amoxicilina-${unique()}` } });
    const definition = await prisma.medicationDefinition.create({
      data: { name: `Amoxi-${unique()}`, form: 'TABLET', route: 'ORAL', strength: '500 mg', ingredients: { create: [{ activeIngredientId: amox.id, concentrationValue: 500, concentrationUnit: 'mg', order: 0 }] } },
    });
    const medication = await newProduct({ medicationDefinitionId: definition.id });

    assert({
      given: 'PARTS with a direct name too, PARTS with no base name ever set, an unknown nameParts entry, and PARTS on a medication',
      should: 'refuse each in Spanish',
      actual: [
        await outcome(products.updateProduct(whole.id, { nameMode: 'PARTS', name: 'Algo' })),
        await outcome(products.updateProduct(noBase.id, { nameMode: 'PARTS', nameParts: ['size'] })),
        await outcome(products.updateProduct(whole.id, { nameParts: ['color'] })),
        await outcome(products.updateProduct(medication.id, { nameMode: 'PARTS', baseName: 'X' })),
      ],
      expected: [
        [400, 'En modo de partes el nombre se construye solo; no mandes name ni useGeneratedName'],
        [400, 'Escribe el nombre base'],
        [400, 'nameParts inválido: color'],
        [400, 'Los medicamentos no usan nombre por partes'],
      ],
    });
  });

  test('Square refuses a PARTS build', async () => {
    const { products } = productsWithSquare(true);
    const product = await newProduct({ name: 'Gasa' });

    assert({
      given: 'a PARTS name that Square refuses',
      should: 'answer 502 and save nothing',
      actual: [await outcome(products.updateProduct(product.id, { nameMode: 'PARTS', baseName: 'Gasa', pieces: 10, nameParts: ['pieces'] })), (await reload(product.id)).name, (await reload(product.id)).nameMode],
      expected: [[502, 'No se pudo guardar en Square; no se cambió nada'], 'Gasa', 'WHOLE'],
    });
  });
});

describe('ProductsService.getProduct — brand name (Postgres)', () => {
  test('the laboratory comes back with the product', async () => {
    const products = new ProductsService(prisma);
    const lab = await prisma.laboratory.create({ data: { name: `Lab-${unique()}` } });
    const product = await newProduct({ labId: lab.id });

    const { data } = await products.getProduct(product.id, centro);

    assert({
      given: 'a product with a marca',
      should: "include the laboratory's name",
      actual: data.laboratory?.name,
      expected: lab.name,
    });
  });
});
