/**
 * Custom product attributes and per-category attribute templates (#21 slice 6c),
 * against a real Postgres engine (see testing/pglite.ts).
 */
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { ProductAttributeService } from './product-attributes';
import { ProductsService } from './products.service';

let prisma: PrismaService;
let stop: () => Promise<void>;
let service: ProductAttributeService;

beforeAll(async () => {
  ({ prisma, stop } = await startPostgres());
  service = new ProductAttributeService(prisma);
}, 120_000);

afterAll(() => stop?.());

const unique = () => `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const newProduct = (data: object = {}) => prisma.product.create({ data: { name: `Producto-${unique()}`, ...data } });
const newCategory = () => prisma.category.create({ data: { name: `Cat-${unique()}` } });
const failure = (p: Promise<unknown>) =>
  p.then(
    () => 'done',
    (e: any) => [e.getStatus?.(), e.getResponse?.().code ?? e.getResponse?.().message, e.getResponse?.().key],
  );

describe('ProductAttributeService — attributes', () => {
  test('replace the whole list, in order, trimmed', async () => {
    const product = await newProduct();

    await service.setAttributes(product.id, { attributes: [{ key: ' Talla ', value: ' M ' }, { key: 'Color', value: 'Azul' }] });
    const first = await service.getAttributes(product.id);
    await service.setAttributes(product.id, { attributes: [{ key: 'Talla', value: 'L' }] });

    assert({
      given: 'a list saved, then a shorter list saved over it',
      should: 'keep the order and trimmed text, and the second list replaces the first',
      actual: [first, await service.getAttributes(product.id)],
      expected: [[{ key: 'Talla', value: 'M' }, { key: 'Color', value: 'Azul' }], [{ key: 'Talla', value: 'L' }]],
    });
  });

  test('the product detail carries them in order, [] when none', async () => {
    const withAttrs = await newProduct();
    const without = await newProduct();
    await service.setAttributes(withAttrs.id, { attributes: [{ key: 'Talla', value: 'M' }, { key: 'Color', value: 'Azul' }] });
    const products = new ProductsService(prisma);

    assert({
      given: 'GET product detail for a product with two attributes and one with none',
      should: 'return attributes in the order set, and [] for the other',
      actual: [(await products.getProduct(withAttrs.id)).data.attributes, (await products.getProduct(without.id)).data.attributes],
      expected: [[{ key: 'Talla', value: 'M' }, { key: 'Color', value: 'Azul' }], []],
    });
  });

  test('an empty list clears them; a product with none reads []', async () => {
    const product = await newProduct();
    await service.setAttributes(product.id, { attributes: [{ key: 'Color', value: 'Rojo' }] });

    await service.setAttributes(product.id, { attributes: [] });

    assert({
      given: 'an empty list on a product that had one attribute',
      should: 'leave none, read as []',
      actual: await service.getAttributes(product.id),
      expected: [],
    });
  });

  test('refusals carry a code and change nothing', async () => {
    const product = await newProduct();
    await service.setAttributes(product.id, { attributes: [{ key: 'Color', value: 'Rojo' }] });
    const archived = await newProduct({ isDiscontinued: true });
    const tooMany = Array.from({ length: 21 }, (_, i) => ({ key: `k${i}`, value: 'v' }));

    const results = [
      await failure(service.setAttributes(product.id, { attributes: [{ key: 'color', value: 'x' }, { key: 'COLOR', value: 'y' }] })),
      await failure(service.setAttributes(product.id, { attributes: tooMany })),
      await failure(service.setAttributes(product.id, { attributes: [{ key: '  ', value: 'x' }] })),
      await failure(service.setAttributes(product.id, { attributes: [{ key: 'Peso', value: 'x'.repeat(201) }] })),
      await failure(service.setAttributes(product.id, { attributes: [{ key: 'k'.repeat(41), value: 'x' }] })),
      await failure(service.setAttributes(product.id, { attributes: 'no' as any })),
      await failure(service.setAttributes(archived.id, { attributes: [{ key: 'Color', value: 'x' }] })),
      await failure(service.setAttributes('missing-id', { attributes: [] })),
    ];

    assert({
      given: 'a repeated key, 21 attributes, a blank key, a long value, a long key, a non-list, an archived product and an unknown product',
      should: 'answer with the matching code (or 404), and the product keeps its attribute',
      actual: [results, await service.getAttributes(product.id)],
      expected: [
        [
          [400, 'ATTRIBUTE_KEY_DUPLICATE', 'COLOR'],
          [400, 'ATTRIBUTE_LIMIT', undefined],
          [400, 'ATTRIBUTE_INVALID', ''],
          [400, 'ATTRIBUTE_INVALID', 'Peso'],
          [400, 'ATTRIBUTE_INVALID', 'k'.repeat(41)],
          [400, 'ATTRIBUTE_INVALID', undefined],
          [400, 'PRODUCT_ARCHIVED', undefined],
          [404, 'Producto no encontrado', undefined],
        ],
        [{ key: 'Color', value: 'Rojo' }],
      ],
    });
  });
});

describe('ProductAttributeService — templates and suggestions', () => {
  test('a category template is replaced whole and read in order', async () => {
    const category = await newCategory();

    await service.setTemplate(category.id, { keys: [' Talla ', 'Color'] });
    const first = await service.getTemplate(category.id);
    await service.setTemplate(category.id, { keys: ['Material'] });

    assert({
      given: 'a template saved, then a shorter one saved over it',
      should: 'read in order, trimmed, then replaced',
      actual: [first, await service.getTemplate(category.id)],
      expected: [{ keys: ['Talla', 'Color'] }, { keys: ['Material'] }],
    });
  });

  test('template refusals carry a code', async () => {
    const category = await newCategory();
    const results = [
      await failure(service.setTemplate(category.id, { keys: ['Color', 'color'] })),
      await failure(service.setTemplate(category.id, { keys: Array.from({ length: 21 }, (_, i) => `k${i}`) })),
      await failure(service.setTemplate(category.id, { keys: [''] })),
      await failure(service.setTemplate('missing-id', { keys: [] })),
      await failure(service.getTemplate('missing-id')),
    ];

    assert({
      given: 'a repeated key, 21 keys, a blank key, and an unknown category for PUT and for GET',
      should: 'answer ATTRIBUTE_KEY_DUPLICATE, ATTRIBUTE_LIMIT, ATTRIBUTE_INVALID and 404 twice',
      actual: results.map((r) => (Array.isArray(r) ? [r[0], r[1]] : r)),
      expected: [[400, 'ATTRIBUTE_KEY_DUPLICATE'], [400, 'ATTRIBUTE_LIMIT'], [400, 'ATTRIBUTE_INVALID'], [404, 'Categoría no encontrada'], [404, 'Categoría no encontrada']],
    });
  });

  test('suggestions: the category template first, then used keys by count, case-insensitive', async () => {
    const category = await newCategory();
    await service.setTemplate(category.id, { keys: ['Sabor-' + category.id.slice(0, 4)] });
    const tag = unique();
    for (const [a, b] of [[`Marca${tag}`, `Peso${tag}`], [`marca${tag}`, `Peso${tag}`], [`Marca${tag}`, `Raro${tag}`]]) {
      const product = await newProduct();
      await service.setAttributes(product.id, { attributes: [{ key: a, value: '1' }, { key: b, value: '2' }] });
    }

    const { keys } = await service.attributeKeys(category.id);
    const mine = keys.filter((k) => k.key.endsWith(tag) || k.key.startsWith('Sabor-'));

    assert({
      given: 'a category template and keys used on products with different casing',
      should: 'list the template key first (count 0), then the rest by count, casing merged',
      actual: mine.map((k) => [k.key.toLowerCase(), k.count]),
      expected: [['sabor-' + category.id.slice(0, 4), 0], [`marca${tag}`, 3], [`peso${tag}`, 2], [`raro${tag}`, 1]],
    });
  });
});
