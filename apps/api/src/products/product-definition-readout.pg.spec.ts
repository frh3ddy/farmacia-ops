/**
 * GET /products/:id shows the linked medication (`medicationDefinition`) and the name
 * "Usar nombre generado" would save (`generatedName`, built by the same deriveName).
 */
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { ProductMedicationLinkService } from './product-medication-link';
import { ProductsService } from './products.service';

let prisma: PrismaService;
let stop: () => Promise<void>;

beforeAll(async () => {
  ({ prisma, stop } = await startPostgres());
}, 120_000);
afterAll(() => stop?.());

const unique = () => `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const products = () => new ProductsService(prisma);

describe('ProductsService.getProduct medication readout', () => {
  test('a linked product returns its definition with ingredients and the generated name', async () => {
    const ingredient = `Loratadina-${unique()}`;
    const product = await prisma.product.create({ data: { name: `Laritol-${unique()}` } });
    await new ProductMedicationLinkService(prisma).link(product.id, {
      definition: { form: 'TABLET', route: 'ORAL', strength: '10 mg', ingredients: [{ name: ingredient, concentrationValue: 10, concentrationUnit: 'mg' }] },
    });

    const { data } = (await products().getProduct(product.id)) as any;

    assert({
      given: 'a product linked to a one-ingredient tablet',
      should: 'return form, route, strength, ingredients with concentration, and a generatedName',
      actual: [
        data.medicationDefinition.form,
        data.medicationDefinition.route,
        data.medicationDefinition.strength,
        data.medicationDefinition.ingredients,
        typeof data.generatedName,
        data.generatedName.includes(ingredient),
        data.medicationDefinition.productCount,
      ],
      expected: ['TABLET', 'ORAL', '10 mg', [{ name: ingredient, concentrationValue: 10, concentrationUnit: 'mg', order: 1 }], 'string', true, 1],
    });
  });

  test('an unlinked product has neither', async () => {
    const product = await prisma.product.create({ data: { name: `Gasa-${unique()}` } });
    const { data } = (await products().getProduct(product.id)) as any;

    assert({
      given: 'a product with no definition',
      should: 'return null for both',
      actual: [data.medicationDefinition, data.generatedName],
      expected: [null, null],
    });
  });
});
