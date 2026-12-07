/**
 * Merging products carries the merged product's attributes to the kept one
 * (#21 6c): the kept product's value wins on a repeated key (ignoring case),
 * the merged product keeps none, and the 20-attribute cap holds.
 */
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { ProductArchiveService } from './product-archive';
import { ProductMergeService } from './product-merge';
import { ProductAttributeService } from './product-attributes';

let prisma: PrismaService;
let stop: () => Promise<void>;
let attributes: ProductAttributeService;
let merge: ProductMergeService;

beforeAll(async () => {
  ({ prisma, stop } = await startPostgres());
  attributes = new ProductAttributeService(prisma);
  const archive = new ProductArchiveService(prisma);
  vi.spyOn(archive, 'setArchivedInSquare').mockResolvedValue(undefined as never);
  merge = new ProductMergeService(prisma, archive);
}, 120_000);

afterAll(() => stop?.());

let serial = 0;
const newProduct = (attrs: [string, string][]) =>
  prisma.product.create({ data: { name: `Unible-${Date.now()}${++serial}` } }).then(async (p) => {
    await attributes.setAttributes(p.id, { attributes: attrs.map(([key, value]) => ({ key, value })) });
    return p;
  });

describe('merge — attributes', () => {
  test('the merged product’s attributes move; the kept one wins a clash', async () => {
    const kept = await newProduct([['Color', 'Azul'], ['Talla', 'M']]);
    const merged = await newProduct([['color', 'Rojo'], ['Material', 'Algodón']]);

    await merge.merge(merged.id, kept.id);

    assert({
      given: 'a kept product with Color and Talla and a merged one with color (same key, other case) and Material',
      should: 'keep Color: Azul, add Material after the kept ones, and leave the merged product with none',
      actual: [await attributes.getAttributes(kept.id), await attributes.getAttributes(merged.id)],
      expected: [[{ key: 'Color', value: 'Azul' }, { key: 'Talla', value: 'M' }, { key: 'Material', value: 'Algodón' }], []],
    });
  });

  test('the 20-attribute cap holds', async () => {
    const kept = await newProduct(Array.from({ length: 19 }, (_, i) => [`k${i}`, 'v'] as [string, string]));
    const merged = await newProduct([['a', '1'], ['b', '2']]);

    await merge.merge(merged.id, kept.id);

    assert({
      given: 'a kept product with 19 attributes and a merged one with 2 new keys',
      should: 'carry over only what fits under 20, in order',
      actual: (await attributes.getAttributes(kept.id)).slice(18).map((a) => a.key),
      expected: ['k18', 'a'],
    });
  });
});
